// Auth service: mecha's auth routes (core.ts) on Postgres, and the sync path's
// gatekeeper for Electric shapes. The token contract three components share is
// README.md; endpoints are mounted WITH the /auth prefix (Caddy strips
// nothing). app_user is a program entity created by database migrations; this
// service self-migrates its own tables in mecha_auth (schema.ts).
import postgres from "postgres";
import { admitsWhole, requestedWhole, wholeWhere } from "./whole.ts";
import {
  type AdminPolicy,
  type AuthDb,
  type Passkeys,
  authCore,
  type Query,
  type RecoveryConfig,
  REFRESH_TOKEN_TTL_S,
  resolveRecoveryConfig,
  type Row,
} from "./core.ts";
import {
  androidOrigins,
  isPersonSession,
  isSession,
  isStackService,
  nativeSchemesFrom,
  signJwt as sign,
  verifyJwt as verify,
} from "./jwt.ts";
import {
  ANON_PUBLIC_SHAPE_SQL,
  isSubsetWhere,
  PUBLIC_WHERE,
  SHAPE_FIXED_PARAMS,
  restrictedShape,
  rowWhere,
  shapePredicate,
  shapeWhere,
  validTable,
  SUBSET_LIMIT,
  SUBSET_ORDER,
  SUBSET_PARAMS,
  strictQuery,
  subsetParams,
} from "./where.ts";
import { authorizeStoredDocument } from "./blob-read.ts";
import {
  checkExportColumnsParam,
  checkExportSubsetParams,
  createDemandLeaseNotifier,
  DemandLeaseError,
  type ExportAuthConfig,
  type ExportsMap,
  mintExportShapeToken,
  parseExportsMap,
  resolveExportAuthConfig,
  resolveExportCaller,
} from "./exports.ts";
import { type Provider } from "./oidc.ts";
import { liveHandler } from "./live.ts";
import { deploymentIdentity } from "./deployment.ts";
import { type Exchange } from "./exchange.ts";
import { AUTH_TABLES, EVOLVE_AUTH_TABLES, prepareAuthTables, LINK_PER_PROVIDER, sealAuthTables, ENSURE_EFFECT_TRIGGER, EFFECT_STAMP_FUNCTION } from "./schema.ts";
export { androidOrigins, nativeSchemesFrom, REFRESH_TOKEN_TTL_S, rowWhere, shapeWhere };

function required(name: string): string {
  const value = Deno.env.get(name);
  if (!value) throw new Error(`${name} is required`);
  return value;
}
const DATABASE_URL = required("DATABASE_URL");
// auth runs as the owner, which no role setting bounds: its connection carries
// the clients' statement bound itself.
const STATEMENT_TIMEOUT_MS = Number(required("AUTH_STATEMENT_TIMEOUT_MS"));
if (!(STATEMENT_TIMEOUT_MS > 0)) throw new Error(`AUTH_STATEMENT_TIMEOUT_MS is ${STATEMENT_TIMEOUT_MS}, not milliseconds`);
const JWT_SECRET = required("PGRST_JWT_SECRET");
/** The dev cluster's door: localhost, on whatever port the host published. */
const DEV_DOOR = "https://localhost:*";

/**
 * The origin ceremonies are checked against, refused at startup where it can
 * admit none: WebAuthn verifies a ceremony only on the relying party's domain
 * or under it, and both settings have compose defaults, so a deployment that
 * names one and forgets the other would otherwise boot and answer every
 * ceremony with a 401; so is one no ceremony's origin can equal. DEV_DOOR
 * stands for localhost.
 */
export function admittedOrigin(rpId: string, origin: string, name = "WEBAUTHN_ORIGIN"): string {
  if (origin === DEV_DOOR) {
    if (rpId === "localhost") return origin;
    throw new Error(
      `${name} is the dev door ${DEV_DOOR}, which serves only WEBAUTHN_RP_ID=localhost; ` +
        `set ${name} to the origin ${rpId}'s pages are served from`,
    );
  }
  // A ceremony's origin is bare, scheme://host[:port], and WebAuthn runs only
  // in a secure context: https, or http on localhost.
  const url = new URL(origin);
  if (url.origin !== origin) {
    throw new Error(`${name} ${origin} is not an origin, which no ceremony's equals; set it to ${url.origin}`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) {
    throw new Error(`${name} ${origin} is not https, where no browser makes a ceremony`);
  }
  if (url.hostname === rpId || url.hostname.endsWith(`.${rpId}`)) return origin;
  throw new Error(
    `${name} ${origin} is not on WEBAUTHN_RP_ID ${rpId}, so no ceremony made there verifies; ` +
      `set WEBAUTHN_RP_ID to the domain its pages are served under`,
  );
}

export function admittedOrigins(rpId: string, primary: string, raw?: string | readonly string[]): ReadonlyMap<string, string> {
  const sites = new Map<string, string>();
  const register = (origin: string) => {
    const url = new URL(origin);
    if (primary === DEV_DOOR && url.hostname === "localhost" && url.protocol !== "https:") {
      throw new Error(`${origin} conflicts with ${DEV_DOOR}`);
    }
    const hosts = [url.host];
    if (!url.port) hosts.push(`${url.hostname}:${url.protocol === "https:" ? 443 : 80}`);
    for (const host of hosts) {
      const previous = sites.get(host);
      if (previous && previous !== origin) throw new Error(`Host ${host} matches both ${previous} and ${origin}`);
      sites.set(host, origin);
    }
  };
  if (admittedOrigin(rpId, primary) !== DEV_DOOR) register(primary);
  const entries = typeof raw === "string" ? raw.split(",") : raw ?? [];
  for (const entry of entries) {
    const origin = entry.trim();
    if (!origin) continue;
    if (origin === DEV_DOOR) throw new Error(`only WEBAUTHN_ORIGIN may name ${DEV_DOOR}`);
    register(admittedOrigin(rpId, origin, "WEBAUTHN_ORIGINS entry"));
  }
  return sites;
}

const RP_ID = required("WEBAUTHN_RP_ID");
const ORIGIN = required("WEBAUTHN_ORIGIN");
const ORIGINS = Deno.env.get("WEBAUTHN_ORIGINS");
const SITES = admittedOrigins(RP_ID, ORIGIN, ORIGINS);
const ANDROID_ORIGINS = androidOrigins(Deno.env.get("ANDROID_APK_KEY_HASHES"));
const NATIVE_SCHEMES = nativeSchemesFrom(Deno.env.get("NATIVE_SCHEMES"));
const { providers: PROVIDERS, passkeys: PASSKEYS, exchanges: EXCHANGES } = await deploymentIdentity(Deno.env.toObject());
const ENV_RECOVERY = resolveRecoveryConfig({
  envDelay: Deno.env.get("AUTH_RECOVERY_DELAY_S"),
  envCodes: Deno.env.get("AUTH_RECOVERY_CODES"),
  envNotifyUrl: Deno.env.get("SECURITY_NOTIFY_URL"),
  envNotifySecret: Deno.env.get("SECURITY_NOTIFY_SECRET"),
  envCodeSecret: Deno.env.get("RECOVERY_CODE_SECRET"),
});

/**
 * The origin a ceremony must have been made on. A configured origin is exact.
 * The dev cluster's door is published on a port the host picks, so there
 * DEV_DOOR stands for the door the request came through, named by the Host
 * it forwards; a Host other than localhost leaves DEV_DOOR itself, which no
 * page's origin equals.
 */
export function ceremonyOrigin(configured: string, host: string | null, sites?: ReadonlyMap<string, string>): string {
  const site = host === null ? undefined : sites?.get(host.toLowerCase());
  if (site !== undefined) return site;
  if (configured !== DEV_DOOR) return configured;
  return host !== null && /^localhost(:\d+)?$/.test(host) ? `https://${host}` : configured;
}

/**
 * The origin a page the door served has, which its cookies and same-origin
 * checks are for. A further origin (WEBAUTHN_ORIGINS) is the one
 * whose host the request's Host names exactly, for a door serving several
 * sites by Host; any other Host leaves the configured origin. A configured
 * origin is exact. Behind the dev door the Host forwarded names it: localhost,
 * or a container network's one-label name such as `caddy`, where a stack's own
 * browser reaches the door, though no passkey on localhost verifies there. A
 * dotted Host leaves DEV_DOOR itself.
 */
export function doorOrigin(configured: string, host: string | null, sites?: ReadonlyMap<string, string>): string {
  const site = host === null ? undefined : sites?.get(host.toLowerCase());
  if (site !== undefined) return site;
  if (configured !== DEV_DOOR) return configured;
  return host !== null && /^[a-z0-9-]+(:\d+)?$/.test(host) ? `https://${host}` : configured;
}

/** The origins a ceremony may come from: the door's, and an Android app's. */
export function ceremonyOrigins(
  configured: string,
  host: string | null,
  android: readonly string[] = ANDROID_ORIGINS,
  sites?: ReadonlyMap<string, string>,
): string[] {
  return [ceremonyOrigin(configured, host, sites), ...android];
}

// A shape token outlives one long-poll cycle and little else: Electric holds a
// request open for 300s, so a token shorter than that expires mid-stream, and a
// long one is a scope set that cannot be revoked.
const SHAPE_TOKEN_TTL_S = 900;

// No array types fetched on connect: postgres.js runs that query of its own
// from a handler that drops its promise, so a statement timeout there is an
// unhandled rejection that ends the process. An array is read as JSON instead.
export const sql = postgres(DATABASE_URL, { fetch_types: false, connection: { statement_timeout: STATEMENT_TIMEOUT_MS } });

const AUTH_SCHEMA_VERSION = 2;

async function upgradeAuthSchema(tx: postgres.TransactionSql): Promise<void> {
  await tx.unsafe(prepareAuthTables(AUTH_TABLES));
  await tx.unsafe(EVOLVE_AUTH_TABLES);
  await tx`ALTER TABLE mecha_auth.identity_link ADD COLUMN IF NOT EXISTS issuer text`;
  // A legacy provider label may have named any issuer. Its owner must supply
  // that issuer before these accounts can safely accept another sign-in.
  const [legacy] = await tx`SELECT EXISTS (SELECT 1 FROM mecha_auth.identity_link WHERE issuer IS NULL) AS unassigned`;
  if (legacy.unassigned) throw new Error("identity_link has unassigned issuers: add and populate its issuer column from the original identity provider before starting auth");
  await tx`ALTER TABLE mecha_auth.identity_link ALTER COLUMN issuer SET NOT NULL`;
  await tx`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'mecha_auth.identity_link'::regclass AND c.contype = 'p' AND a.attname = 'issuer') THEN
      ALTER TABLE mecha_auth.identity_link DROP CONSTRAINT identity_link_pkey;
      ALTER TABLE mecha_auth.identity_link ADD PRIMARY KEY (provider, issuer, sub);
    END IF;
  END $$`;
  await tx.unsafe(LINK_PER_PROVIDER);
  await tx.unsafe(EFFECT_STAMP_FUNCTION);
}

export async function migrate(): Promise<void> {
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext('mecha auth: migrate'))`;
    await tx`SET LOCAL pgroll.no_inferred_migrations = 'TRUE'`;
    const [ledger] = await tx`SELECT to_regclass('mecha_auth.schema_migrations') IS NOT NULL AS present`;
    const version = ledger.present
      ? (await tx`SELECT coalesce(max(version), 0) AS version FROM mecha_auth.schema_migrations`)[0].version
      : 0;
    if (version < AUTH_SCHEMA_VERSION) {
      await upgradeAuthSchema(tx);
      if (!ledger.present) await tx`CREATE TABLE mecha_auth.schema_migrations (version integer PRIMARY KEY)`;
      await tx`INSERT INTO mecha_auth.schema_migrations VALUES (${AUTH_SCHEMA_VERSION})`;
    }
    await tx`INSERT INTO mecha.rls_exempt VALUES ('mecha_auth.schema_migrations', 'the private auth migration ledger')
      ON CONFLICT DO NOTHING`;
    await tx.unsafe(ENSURE_EFFECT_TRIGGER);
    await tx.unsafe(sealAuthTables(AUTH_TABLES));
  });
}

// --- The sync path's gatekeeper ---

async function bearerClaims(req: Request): Promise<Record<string, unknown> | null> {
  const auth = req.headers.get("authorization");
  if (!auth || !auth.startsWith("Bearer ")) return null;
  return await verifyJwt(auth.slice("Bearer ".length));
}

// One question of the catalog per table at a time: a page's polls of one
// public table arrive together, and each is this question. None is kept once
// answered, since the next request may follow the table's closing to anon.
const anonPublic = new Map<string, Promise<boolean>>();
function isAnonPublicTable(table: string): Promise<boolean> {
  if (!validTable(table)) return Promise.resolve(false);
  let asked = anonPublic.get(table);
  if (asked === undefined) {
    asked = sql.unsafe<{ admitted: boolean }[]>(ANON_PUBLIC_SHAPE_SQL, [table])
      .then((rows) => Boolean(rows[0]?.admitted))
      .finally(() => anonPublic.delete(table));
    anonPublic.set(table, asked);
  }
  return asked;
}

// A request's subject: a session's claims, no claims when no token was sent,
// and refused when a token was sent and is not a session.
type Subject = { claims: Record<string, unknown> | null } | "refused";
async function subjectOf(req: Request): Promise<Subject> {
  if (!req.headers.get("authorization")) return { claims: null };
  const claims = await bearerClaims(req);
  if (!claims || claims.role !== "app_user") return "refused";
  return { claims };
}

type AccountGate = (claims: Row | null) => Promise<boolean>;

async function selectable(table: string): Promise<boolean> {
  const [row] = await sql`SELECT has_table_privilege('app_user', to_regclass(format('public.%I', ${table}::text)), 'SELECT') AS allowed`;
  return row.allowed === true;
}

async function isDeclaredTokenRole(role: string): Promise<boolean> {
  const [present] = await sql`SELECT to_regclass('mecha.token_role') IS NOT NULL AS ok`;
  if (!present?.ok) return false;
  const [row] = await sql`SELECT 1 FROM mecha.token_role WHERE role_name = ${role}`;
  return Boolean(row);
}

function loadExportsFromEnv(): ExportsMap | undefined {
  const exportsPath = Deno.env.get("EXPORTS_PATH");
  if (!exportsPath) return undefined;
  return parseExportsMap(JSON.parse(Deno.readTextFileSync(exportsPath)));
}

function exportAuthConfig(exportsMap: ExportsMap | undefined, opts: AuthHandlerOptions): ExportAuthConfig | null {
  const configuredOrigin = opts.origin ?? ORIGIN;
  return resolveExportAuthConfig(exportsMap, {
    origin: configuredOrigin,
    devDoor: DEV_DOOR,
    trustedJwks: opts.trustedJwks ?? Deno.env.get("TRUSTED_JWKS") ?? undefined,
    trustedIssuer: opts.trustedIssuer ?? Deno.env.get("TRUSTED_ISSUER") ?? undefined,
    shapeAudience: opts.shapeAudience ?? (Deno.env.get("SHAPE_AUDIENCE") || undefined),
    devSecret: JWT_SECRET,
    allowDevTokens: Deno.env.get("ALLOW_DEV_TOKENS") === "true",
    deployment: Deno.env.get("PRONTO_DEPLOYMENT") ?? undefined,
    isDeclaredRole: opts.isDeclaredRole ?? isDeclaredTokenRole,
    signShapeToken: signJwt,
  });
}

// Mints one token per shape, so a token names the table it was issued for and
// carries no reach beyond it.
async function shapeToken(
  req: Request,
  account?: AccountGate,
  exportCfg: ExportAuthConfig | null = null,
  renewLease?: (table: string) => Promise<void>,
): Promise<Response> {
  const subject = await subjectOf(req);
  if (subject === "refused" || subject.claims === null) {
    if (exportCfg !== null && req.headers.get("authorization")) {
      const caller = await resolveExportCaller(req, exportCfg);
      if (caller !== null) {
        const body = await readBody(req);
        if (!body) return jsonError(400, "table required");
        const minted = await mintExportShapeToken(caller, body, exportCfg);
        return json(minted.status, minted.body);
      }
    }
    return jsonError(401, "invalid token");
  }
  const sub = subject.claims.sub as string;
  // A token outlives its account's deletion; the account's shapes do not.
  const [live] = await sql`select 1 from app_user where id = ${sub}`;
  if (!live) return jsonError(401, "no such account");
  const body = await readBody(req);
  if (!body || !validTable(body.table)) return jsonError(400, "table required");

  if (account && (!(await account(subject.claims)) || !(await selectable(body.table)))) return jsonError(403, "table not authorized");

  // A shape is asked for by its table alone: an older page's request for one
  // row of it is refused, not answered with the table.
  if (body.key !== undefined) return jsonError(400, "a shape is named by its table");
  // A whole is its own authority: the app's rule admits the key, or nothing is served.
  const whole = requestedWhole(body);
  if (whole === null) return jsonError(400, "a whole is one column and one value");
  if (whole !== undefined) {
    if (!(await admitsWhole(sql, body.table, whole, sub))) return jsonError(403, "whole not admitted");
    try {
      await renewLease?.(body.table);
    } catch (e) {
      if (e instanceof DemandLeaseError) return jsonError(503, e.message);
      throw e;
    }
    const where = wholeWhere(whole);
    const token = await signJwt({
      typ: "shape",
      table: body.table,
      where,
      whole,
      sub,
      ...(account ? { session: subject.claims } : {}),
      exp: Math.min(Number(subject.claims.exp), Math.floor(Date.now() / 1000) + SHAPE_TOKEN_TTL_S),
    });
    return json(200, { token, table: body.table, where, expires_in: SHAPE_TOKEN_TTL_S });
  }
  // A shape carries the floor and nothing above it, unless the table states
  // its reach. Both need a session: it is the permissive layer above the
  // floor that keeps anon out of a table on the CRUD path.
  const { where, restricted } = await shapePredicate(sql, body.table, sub, subject.claims);
  if (where === null) return jsonError(403, "table not authorized");
  if (where === undefined) {
    return jsonError(
      409,
      `${body.table} carries no scope_id: it is exempt from the tenancy floor, ` +
        `so no shape over it can be scoped`,
    );
  }
  try {
    await renewLease?.(body.table);
  } catch (e) {
    if (e instanceof DemandLeaseError) return jsonError(503, e.message);
    throw e;
  }
  const token = await signJwt({
    typ: "shape",
    table: body.table,
    where,
    sub,
    ...(account ? { session: subject.claims } : {}),
    ...(restricted ? { authority: {
      iss: subject.claims.iss, sub, role: subject.claims.role, acr: subject.claims.acr, amr: subject.claims.amr,
    } } : {}),
    exp: Math.min(Number(subject.claims.exp), Math.floor(Date.now() / 1000) + SHAPE_TOKEN_TTL_S),
  });
  // `where` goes back so the client sends exactly what was authorized: the
  // check below is equality, and a client that rebuilds the string differently
  // is refused for a reason it cannot see.
  return json(200, { token, table: body.table, where, expires_in: SHAPE_TOKEN_TTL_S });
}

// The parameters a shape request may carry besides the two the token names:
// Electric's paging and streaming, none of which widens what a row predicate
// admits, and a subset snapshot's, which only narrows it. Anything else is
// refused, `columns`, `params` and the secret among them: a parameter this
// list does not know has a reach it does not know either.
//
// A subset returns no row the token does not reach, on these premises, each
// held by tests/entrypoint.sh against Electric itself:
// - Electric ANDs `subset__where` onto the shape's `where` as two parsed
//   expressions, never as text, so a subset cannot close the shape's
//   parenthesis and OR around it.
// - The shape's `where` is the token's, compared by equality below, and the
//   mint writes it as a literal with no `$n` a subset's `subset__params` could
//   bind into.
// - Electric's where parser admits its own operators and functions only, and
//   refuses a subquery in a subset though it admits one in a shape's `where`
//   (which the mint alone writes), so a subset cannot read another table,
//   call pg_sleep or reach a function Postgres would run as Electric's
//   BYPASSRLS role. The grammar below refuses one too.
// - The verify is GET-only, so a subset sent as a POST body never passes.
// Returning is not evaluating: Postgres orders the two predicates by its own
// costs, so a subset's runs on rows the token's excludes too, and an error it
// raises there comes back with the row's value in its text. Electric's parser
// admits casts, and a LIKE whose pattern raises once a row's value matches it
// up to a trailing escape, so the gate holds a subset to the grammar its
// client compiles to (jwt.ts), in which no error depends on a row's value, and
// refuses the rest as Electric refuses a subset.
// The `*_expr` and `subset__offset` variants are left out: the client never
// sends them (electric-db-collection 0.4.0 compiles the string form and pages
// by cursor), and an admitted parameter nothing exercises is reach nobody
// tests.
const SHAPE_FREE_PARAMS = new Set([
  "offset",
  "handle",
  "live",
  "live_sse",
  "experimental_live_sse",
  "cursor",
  "expired_handle",
  "log",
  "cache-buster",
]);

/** A subset refused as Electric refuses one, a 400 whose `errors.subset`
 * names the parameter: the store takes it for a predicate the program stated
 * wrong, which no retry answers. */
const subsetError = (param: string, message: string) =>
  json(400, { message: "Invalid request", errors: { subset: { [param]: [message] } } });

// What Caddy asks before proxying to Electric. It answers about the request
// Caddy actually received, not about one the client describes: the method and
// URI arrive in X-Forwarded-Method and X-Forwarded-Uri, and every parameter
// that decides reach is compared.
function shapeVerify(req: Request, account?: AccountGate, renewLease?: (table: string) => Promise<void>): Promise<Response> {
  return judgeShape(req.headers.get("x-forwarded-method"), req.headers.get("x-forwarded-uri"), req.headers.get("authorization"), account, renewLease);
}

// The gate's answer for one shape request, however it arrived: Caddy's
// forward_auth, or one poll of a batch (live.ts).
async function judgeShape(
  method: string | null,
  forwarded: string | null,
  authHeader: string | null,
  account?: AccountGate,
  renewLease?: (table: string) => Promise<void>,
): Promise<Response> {
  const claims = authHeader?.startsWith("Bearer ") ? await verifyJwt(authHeader.slice("Bearer ".length)) : null;
  // Invalid or expired tokens are always refused 401; absent Authorization may
  // still read public `anon`-selectable shapes with `PUBLIC_WHERE`.
  if (authHeader && (!claims || (claims.typ !== "shape" && !isSession(claims)))) return jsonError(401, "invalid shape token");

  if (method !== "GET") return jsonError(403, "method not allowed");
  if (!forwarded) return jsonError(403, "no forwarded uri");
  // The shape route and nothing beside it: the proxy adds the secret to
  // whatever passes, and a token for a shape says nothing about any other
  // route Electric serves.
  if (!/^\/v1\/shape(\?|$)/.test(forwarded)) return jsonError(403, "not the shape route");
  // The raw query, not a parsed URL: a request line has no fragment, so `#`
  // is query text here as it is to Electric.
  if (forwarded.includes("#")) return jsonError(403, "fragment in uri");
  const q = forwarded.indexOf("?");
  // What passes is re-encoded by Caddy (`uri query`) through Go's
  // url.ParseQuery, which drops a pair holding a `;` or an escape that does
  // not decode, where URLSearchParams keeps both: a `where` compared here
  // would never reach Electric, and Electric would serve the whole table. A
  // query the two could read differently is refused.
  const params = strictQuery(q === -1 ? "" : forwarded.slice(q + 1));
  if (params === null) return jsonError(403, "query Caddy would read differently");

  // Electric keeps the last copy of a repeated parameter, so a parameter is
  // compared only once it is known to have one value. Every refusal of a
  // subset parameter is Electric's 400 for one, which the store raises as
  // the program's error, where it asks again after a 403.
  for (const [key, values] of params) {
    if (values.length !== 1) {
      return key.startsWith("subset__") ? subsetError(key.slice("subset__".length), `${key} repeated`) : jsonError(403, `${key} repeated`);
    }
    if (key in SHAPE_FIXED_PARAMS) {
      if (values[0] !== SHAPE_FIXED_PARAMS[key]) return jsonError(403, `${key} must be ${SHAPE_FIXED_PARAMS[key]}`);
      continue;
    }
    if (key.startsWith("subset__") && !SUBSET_PARAMS.has(key)) return subsetError(key.slice("subset__".length), `${key} is not served`);
    if (key !== "table" && key !== "where" && key !== "columns" && !SHAPE_FREE_PARAMS.has(key) && !SUBSET_PARAMS.has(key)) {
      return jsonError(403, `${key} is not a shape parameter`);
    }
  }
  const get = (key: string) => params.get(key)?.[0] ?? null;
  const colCheck = checkExportColumnsParam(get("columns"), claims);
  if (!colCheck.ok) return jsonError(colCheck.status, colCheck.error);
  const subsetCheck = checkExportSubsetParams(params.keys(), claims);
  if (!subsetCheck.ok) return jsonError(subsetCheck.status, subsetCheck.error);
  // A missing parameter is not a matching one. `??` would let an absent `where`
  // read as authorized against a claim that named a predicate.
  const target = get("table");
  if (!validTable(target)) return jsonError(403, "table not authorized");
  const isExportRole = claims?.typ === "shape" && claims?.export_role === true;
  if (account && !isExportRole) {
    if (!claims) return jsonError(401, "sign-in required");
    const session = claims.typ === "shape" ? claims.session as Row | undefined : claims;
    if (!session || session.sub !== claims.sub || !(await account(session)) || !(await selectable(target))) return jsonError(403, "table not authorized");
  }
  // A whole is renewed by its own rule on every poll, in place of the hook.
  const whole = claims?.typ === "shape" ? claims.whole as { column: string; value: string } | undefined : undefined;
  if (whole !== undefined) {
    if (!(await admitsWhole(sql, target, whole, claims!.sub as string))) return jsonError(403, "whole not admitted");
  } else if (!isExportRole) {
    const restricted = await restrictedShape(sql, target, claims?.authority);
    if (restricted !== undefined && (!restricted || claims?.typ !== "shape" || restricted !== claims.where)) {
      return jsonError(403, "table not authorized");
    }
  }
  if (!authHeader) {
    const table = get("table");
    if (!validTable(table) || get("where") !== PUBLIC_WHERE || !(await isAnonPublicTable(table))) {
      return jsonError(401, "invalid shape token");
    }
  } else if (claims!.typ === "shape") {
    if (get("table") !== claims!.table) return jsonError(403, "table not authorized");
    if (get("where") !== claims!.where) return jsonError(403, "where not authorized");
  } else {
    if (!validTable(get("table"))) return jsonError(403, "table not authorized");
    if (get("where") !== PUBLIC_WHERE) return jsonError(403, "where not authorized");
  }
  if (subsetParams(get("subset__params")) === undefined) return subsetError("params", "subset__params is not an object of positions to strings");
  const subsetWhere = get("subset__where");
  if (subsetWhere !== null && !isSubsetWhere(subsetWhere)) return subsetError("where", "subset__where is not a predicate a subset may state");
  const subsetOrder = get("subset__order_by");
  if (subsetOrder !== null && !SUBSET_ORDER.test(subsetOrder)) return subsetError("order_by", "subset__order_by is not a list of columns");
  const subsetLimit = get("subset__limit");
  if (subsetLimit !== null && !SUBSET_LIMIT.test(subsetLimit)) return subsetError("limit", "subset__limit is not a count");
  try {
    await renewLease?.(target);
  } catch (e) {
    if (e instanceof DemandLeaseError) return jsonError(503, e.message);
    throw e;
  }
  return json(200, { ok: true });
}

// --- HTTP surface ---

function json(status: number, body: unknown, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/json" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}

function jsonError(status: number, error: string): Response {
  return json(status, { error });
}

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const body = await req.json();
    return typeof body === "object" && body !== null ? body : null;
  } catch {
    return null;
  }
}

export const signJwt = (claims: Record<string, unknown>) => sign(JWT_SECRET, claims);
export const verifyJwt = (token: string) => verify(JWT_SECRET, token);

// postgres.js as core.ts's AuthDb.
const pg = (run: postgres.Sql | postgres.TransactionSql): Query => (text, params = []) =>
  run.unsafe(text, params as never[]) as unknown as Promise<Row[]>;
const authDb: AuthDb = { query: pg(sql), tx: (fn) => sql.begin((tx) => fn(pg(tx))) as never };

// Where there is an Electric to hold polls against, the cluster names it
// (cluster.cue) and hands over the secret the door adds; elsewhere the route
// does not exist. Each poll is held on a connection of its own: the cap this
// route lifts is the browser's, and between two services there is none, where
// one HTTP/2 connection shares its server's bound on streams among every
// page's polls.
const ELECTRIC_URL = Deno.env.get("ELECTRIC_URL");
export type AuthHandlerOptions = {
  accountsOnly?: boolean;
  admission?: boolean;
  admissionGuests?: boolean;
  guestMintsPerMinute?: number;
  guestTtlSeconds?: number;
  passkeys?: Passkeys;
  eventsUrl?: string;
  admin?: AdminPolicy;
  rpId?: string;
  origin?: string;
  origins?: string | readonly string[];
  androidApkKeyHashes?: string | readonly string[];
  nativeSchemes?: string | readonly string[];
  providers?: Record<string, Provider>;
  exchanges?: Record<string, Exchange>;
  fetcher?: typeof fetch;
  recovery?: RecoveryConfig;
  exports?: ExportsMap;
  trustedJwks?: string;
  trustedIssuer?: string;
  shapeAudience?: string;
  isDeclaredRole?: (role: string) => Promise<boolean>;
  demandMirrorTables?: ReadonlySet<string>;
  mirrorUrl?: string;
  serviceJwt?: string;
  demandFetcher?: typeof fetch;
  demandThrottleMs?: number;
};

export function coreFor(opts: AuthHandlerOptions) {
  const rpId = opts.rpId ?? RP_ID;
  const configured = opts.origin ?? ORIGIN;
  const sites = rpId === RP_ID && configured === ORIGIN && opts.origins === undefined
    ? SITES
    : admittedOrigins(rpId, configured, opts.origins ?? ORIGINS);
  const android = opts.androidApkKeyHashes !== undefined ? androidOrigins(opts.androidApkKeyHashes) : ANDROID_ORIGINS;
  const recovery = opts.recovery
    ? resolveRecoveryConfig({
      envDelay: Deno.env.get("AUTH_RECOVERY_DELAY_S"),
      envCodes: Deno.env.get("AUTH_RECOVERY_CODES"),
      envNotifyUrl: Deno.env.get("SECURITY_NOTIFY_URL"),
      envNotifySecret: Deno.env.get("SECURITY_NOTIFY_SECRET"),
      envCodeSecret: Deno.env.get("RECOVERY_CODE_SECRET"),
      override: opts.recovery,
      fetcher: opts.fetcher,
    })
    : ENV_RECOVERY;
  return authCore({
    accountsOnly: opts.accountsOnly ?? ACCOUNTS_ONLY,
    admission: opts.admission ?? ADMISSION,
    admissionGuests: opts.admissionGuests ?? ADMISSION_GUESTS,
    ...(opts.guestMintsPerMinute !== undefined ? { guestMintsPerMinute: opts.guestMintsPerMinute } : {}),
    ...(opts.guestTtlSeconds !== undefined ? { guestTtlSeconds: opts.guestTtlSeconds } : {}),
    passkeys: opts.passkeys ?? PASSKEYS,
    db: authDb,
    publishFlagEvent: async (event) => {
      const response = await (opts.fetcher ?? fetch)(new URL("/audit", opts.eventsUrl ?? required("AUTH_EVENTS_URL")), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(event),
      });
      if (!response.ok) throw new Error(`flag audit delivery returned ${response.status}`);
      await response.body?.cancel();
    },
    admin: opts.admin ?? (Deno.env.get("ADMIN_POLICY") ? JSON.parse(Deno.env.get("ADMIN_POLICY")!) : undefined),
    secret: JWT_SECRET,
    rpId: () => rpId,
    origin: (req) => doorOrigin(configured, req.headers.get("host"), sites),
    ceremonyOrigins: (req) => ceremonyOrigins(configured, req.headers.get("host"), android, sites),
    providers: opts.providers ?? PROVIDERS,
    exchanges: opts.exchanges ?? EXCHANGES,
    nativeSchemes: opts.nativeSchemes !== undefined ? nativeSchemesFrom(opts.nativeSchemes) : NATIVE_SCHEMES,
    fetcher: opts.fetcher,
    recovery,
    log: console.error,
  });
}

const ADMISSION = Deno.env.get("AUTH_ADMISSION") === "true";
const ADMISSION_GUESTS = Deno.env.get("AUTH_ADMISSION_GUESTS") === "true";
const ACCOUNTS_ONLY = Deno.env.get("AUTH_ACCOUNTS_ONLY") === "true";
const core = coreFor({});
export const { links, tickets, issueUserToken } = core;

const MIRROR_URL = Deno.env.get("MIRROR_URL") || undefined;
const SERVICE_JWT = Deno.env.get("SERVICE_JWT") || undefined;
const DEMAND_MIRROR_TABLES = new Set<string>(
  (() => {
    const p = Deno.env.get("MIRRORS_PATH");
    if (!p) return [];
    const list = JSON.parse(Deno.readTextFileSync(p)) as { table: string; lifecycle?: string }[];
    return list.filter((m) => m.lifecycle === "demand").map((m) => m.table);
  })(),
);

const ENV_EXPORTS = loadExportsFromEnv();
export function createHandler(opts: AuthHandlerOptions = {}): (req: Request) => Promise<Response> {
  const auth = Object.keys(opts).length === 0 ? core : coreFor(opts);
  const account = auth.accountsOnly ? auth.account : undefined;
  const exportCfg = exportAuthConfig(opts.exports ?? ENV_EXPORTS, opts);
  const renewLease = createDemandLeaseNotifier({
    mirrorUrl: opts.mirrorUrl ?? MIRROR_URL,
    demandTables: opts.demandMirrorTables ?? DEMAND_MIRROR_TABLES,
    serviceJwt: opts.serviceJwt ?? SERVICE_JWT,
    fetcher: opts.demandFetcher,
    throttleMs: opts.demandThrottleMs,
  });
  const live = ELECTRIC_URL
    ? liveHandler({
      verify: (method, uri, authorization) => judgeShape(method, uri, authorization, account, renewLease),
      electricUrl: ELECTRIC_URL,
      secret: required("ELECTRIC_SECRET"),
    })
    : null;
  return async function handle(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    try {
      const answered = auth.route(req);
      if (answered !== null) return await answered;
      if (req.method === "POST" && path === "/auth/shape") return await shapeToken(req, account, exportCfg, renewLease);
      if (req.method === "GET" && path === "/auth/account/verify") {
        const claims = await bearerClaims(req);
        // The accounts-only gate admits people; the cluster's own service token
        // (its workers and clocks writing through CRUD) passes as the stack.
        if (isStackService(claims)) return new Response(null, { status: 204 });
        const status = await auth.accountStatus(claims);
        if (status !== 204) return jsonError(status, status === 401 ? "sign-in required" : "account required");
        return new Response(null, { status: 204 });
      }
      if (req.method === "GET" && path === "/auth/blob/verify") {
        const objectPath = (req.headers.get("x-forwarded-uri") ?? "").split("?")[0];
        const method = req.headers.get("x-forwarded-method") ?? req.method;
        const buckets = (Deno.env.get("PRONTO_BLOB_BUCKETS") ?? "mecha-objects")
          .split("|")
          .map(b => b.replaceAll("\\.", "."))
          .filter(Boolean);
        const status = await authorizeStoredDocument(req, objectPath, request => auth.route(request)!, async (authorization, checkedPath) => {
          if (!authorization.startsWith("Bearer ")) return false;
          const claims = await verifyJwt(authorization.slice("Bearer ".length));
          if (!isPersonSession(claims)) return false;
          if (account && !(await account(claims))) return false;
          return await sql.begin(async tx => {
            const [policy] = await tx`SELECT to_regprocedure('public.blob_read_allowed(text)') IS NOT NULL AS present`;
            if (!policy.present) return false;
            await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify(claims)}, true),
              set_config('app.scopes', array_to_string(public.subject_scopes(${claims.sub}), ','), true)`;
            await tx`SET LOCAL ROLE app_user`;
            const [result] = await tx`SELECT public.blob_read_allowed(${checkedPath}) AS allowed`;
            return result.allowed === true;
          });
        }, buckets, method);
        return new Response(null, { status, headers: { "cache-control": "private, no-store" } });
      }
      if (req.method === "GET" && path === "/auth/shape/verify") return await shapeVerify(req, account, renewLease);
      if (req.method === "POST" && path === "/auth/shape/live" && live !== null) return await live(req);
      return jsonError(404, "not found");
    } catch (e) {
      console.error(e);
      return jsonError(500, "internal error");
    }
  };
}

export const handler = createHandler();

if (import.meta.main) {
  await migrate();
  if (core.hasFlagAudit) {
    const deliver = async () => {
      try { await core.drainFlagEvents(); }
      catch (error) { console.error("flag audit delivery will retry", error); }
      setTimeout(deliver, 30_000);
    };
    void deliver();
  }
  Deno.serve({ hostname: Deno.env.get("SAYT_PLATFORM") === "host" ? "127.0.0.1" : "0.0.0.0", port: Number(Deno.env.get("PORT") || 9999) }, handler);
}
