// The auth routes every mecha cluster serves, written once over the database it
// is handed: the Deno service's Postgres (main.ts) and the edge's PGlite
// (mecha-edge's cluster.ts) adapt their drivers to AuthDb, so the two answer
// alike by construction. WebAuthn passkeys, provider sign-in (oidc.ts), the
// device's session (session.ts), refresh tokens for native hosts, renaming,
// deleting, and the guest mint. The contract is README.md.
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { GUEST_ACR, guestProof, isGuest, passkeyProof, type Person, type Proof, proofOf, recoveryCodeProof, sessionClaims } from "./claims.ts";
import { type Exchange, exchangeClaims, SUBJECT_TOKEN_TYPE } from "./exchange.ts";
import { guestHandle, nameHandle, nameOf } from "./handles.ts";
import { encodeBase64Url, isSession, randomToken, sha256url, signJwt, STACK_ISSUER, verifyJwt } from "./jwt.ts";
import {
  buildSecurityEventToken,
  CAEP_CREDENTIAL_CHANGE,
  type NotificationRecipient,
  RISC_RECOVERY_CHANGED,
  type SecurityEventType,
  type SecurityNotification,
  selectRecipients,
  webhookNotifier,
} from "./notify.ts";
import { type Authority, type Links, oidc, PREFIX as OIDC_PREFIX, type Profile, type Provider, providerStill, type Tickets } from "./oidc.ts";
import { deviceSession, type User, type Way } from "./session.ts";

export type Row = Record<string, unknown>;
/** One statement and the rows it returns (a write's, by RETURNING). */
export type Query = (text: string, params?: unknown[]) => Promise<Row[]>;
/** What the routes need of a database: a statement, and a transaction whose
 * statements go through the Query it is handed. */
export type AuthDb = {
  query: Query;
  tx<T>(fn: (q: Query) => Promise<T>): Promise<T>;
};

export type AdminPolicy = {
  emails: string[];
  membership: { table: string; group: string; user: string };
  /** The program declares conversions, so Admin reads its `conversion` table. */
  conversions?: boolean;
  flags?: boolean;
};
export const ADMIN_GROUP = "pronto/app/admin";
/** The longest window Admin reads, in days. */
const ADMIN_MAX_DAYS = 90;
const DAY_MS = 86400_000;
/** A `YYYY-MM-DD` calendar day as its UTC midnight, or null. */
function utcDay(v: unknown): number | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const t = Date.parse(`${v}T00:00:00Z`);
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === v ? t : null;
}

export const DEFAULT_RECOVERY_DELAY_S = 24 * 3600;
export const DEFAULT_RECOVERY_WINDOW_S = 7 * 24 * 3600;
export type RecoveryConfig = {
  delaySeconds?: number;
  windowSeconds?: number;
  codes?: boolean;
  codeSecret?: string;
  onSecurityEvent?: (event: SecurityNotification) => void | Promise<void>;
};

/** Resolve recovery timing, code policy, and security-event webhook settings from env and overrides. */
export function resolveRecoveryConfig(opts: {
  envDelay?: string;
  envCodes?: string;
  envNotifyUrl?: string;
  envNotifySecret?: string;
  envCodeSecret?: string;
  override?: RecoveryConfig;
  fetcher?: typeof fetch;
}): RecoveryConfig | undefined {
  let delaySeconds = opts.override?.delaySeconds;
  if (delaySeconds === undefined && opts.envDelay !== undefined && opts.envDelay !== "") {
    const parsed = Number(opts.envDelay);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`AUTH_RECOVERY_DELAY_S is ${opts.envDelay}, not non-negative integer seconds`);
    }
    delaySeconds = parsed;
  }
  let codes = opts.override?.codes;
  if (codes === undefined && opts.envCodes !== undefined && opts.envCodes !== "") {
    if (opts.envCodes !== "true" && opts.envCodes !== "false") {
      throw new Error(`AUTH_RECOVERY_CODES is ${opts.envCodes}, not true or false`);
    }
    codes = opts.envCodes === "true";
  }
  const notifyUrl = opts.envNotifyUrl?.trim();
  if (notifyUrl) {
    const parsed = URL.parse(notifyUrl);
    const loopback = parsed !== null && (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]");
    if (!parsed || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback))) {
      throw new Error("SECURITY_NOTIFY_URL must use https (http is allowed only for loopback)");
    }
    if (!opts.override?.onSecurityEvent && !opts.envNotifySecret) {
      throw new Error("SECURITY_NOTIFY_SECRET is required when SECURITY_NOTIFY_URL is set");
    }
  }
  const onSecurityEvent = opts.override?.onSecurityEvent ??
    (notifyUrl ? webhookNotifier(notifyUrl, opts.envNotifySecret!, opts.fetcher) : undefined);
  const codeSecret = opts.override?.codeSecret ?? (opts.envCodeSecret || undefined);
  if (opts.override === undefined && delaySeconds === undefined) return undefined;
  return {
    ...(delaySeconds !== undefined ? { delaySeconds } : {}),
    ...(opts.override?.windowSeconds !== undefined ? { windowSeconds: opts.override.windowSeconds } : {}),
    codes: codes ?? true,
    ...(codeSecret ? { codeSecret } : {}),
    ...(onSecurityEvent ? { onSecurityEvent } : {}),
  };
}

class AdmissionDenied extends Error {}
/** An exchanged token whose subject another account holds, or whose account
 * holds another subject of the issuer: the transaction's writes are undone. */
class ExchangeConflict extends Error {}

/** The address a request came from, as the door forwards it. */
export function clientAddress(req: Request): string {
  return req.headers.get("cf-connecting-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";
}

/** At most `limit` events per address in a sliding minute, in this
 * process's memory (the edge object's, or one auth service's). */
export function perMinute(limit: number, now: () => number = Date.now) {
  const seen = new Map<string, number[]>();
  return (key: string): boolean => {
    const t = now();
    if (seen.size > 10_000) seen.clear();
    const recent = (seen.get(key) ?? []).filter((at) => t - at < 60_000);
    const ok = recent.length < limit;
    if (ok) recent.push(t);
    seen.set(key, recent);
    return ok;
  };
}

export const GUEST_MINTS_PER_MINUTE = 10;
export const GUEST_TTL_S = 24 * 3600;
/** A link's removal that would leave the account's passkeys unadmitted. */
class StrandsPasskeys extends Error {}

/** What a passkey may do: make an account and sign into it (`signup`),
 * only sign into an account it was enrolled in from its ways in
 * (`enrolled`), serve only for in-session step-up (`step-up`), or stay
 * disabled for provider-only deployments (`off`). */
export type Passkeys = "signup" | "enrolled" | "step-up" | "off";

const ENROLLED_ONLY = "a passkey here is enrolled from an account's ways in";
const PASSKEYS_STEP_UP_ONLY = "passkeys here are for step-up only";
const PASSKEYS_OFF = "passkeys are turned off here";

export type AuthCoreConfig = {
  admission?: boolean;
  /** Admission decides guests too (pronto's `admission: {guests: true}`):
   * a guest is minted for whoever asks, at most `guestMintsPerMinute` from one
   * address, and is an account wherever `admit_session` admits it by its
   * account. One never admitted is deleted `guestTtlSeconds` after its mint.
   * A browser is still given no guest: the terminal's `guests: false` holds. */
  admissionGuests?: boolean;
  guestMintsPerMinute?: number;
  guestTtlSeconds?: number;
  passkeys?: Passkeys;
  accountsOnly?: boolean;
  db: AuthDb;
  secret: string;
  /** The relying party a ceremony through this request is made for. */
  rpId: (req: Request) => string;
  /** The door this request came through. */
  origin: (req: Request) => string;
  /** The origins a WebAuthn ceremony may have been made on. */
  ceremonyOrigins: (req: Request) => string[];
  providers: Record<string, Provider>;
  nativeSchemes: readonly string[];
  fetcher?: typeof fetch;
  admin?: AdminPolicy;
  armFlagAudit?: () => Promise<void>;
  publishFlagEvent?: (event: Row) => Promise<void>;
  recovery?: RecoveryConfig;
  log?: (line: string) => void;
  /** Sign-in by another service's token (exchange.ts), by name. */
  exchanges?: Record<string, Exchange>;
};

const USER_TOKEN_TTL_S = 7 * 24 * 3600;
export const REFRESH_TOKEN_TTL_S = 90 * 24 * 3600;
const STATE_TTL_S = 300;
/** How recent the sign-in that adds or removes a way stands: NIST's
 * reauthentication before binding an authenticator, the step-up default. */
export const RECENT_S = 600;
/** Not now puts asking to set up recovery off a day, then two, four, … 2^6. */
const LATER_MAX_EXP = 6;
const NAME_EMPTY = "a name needs a letter or a digit";

const enc = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const unique = (e: unknown) => (e as { code?: string }).code === "23505";
const BASE32_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RECOVERY_CODE_COUNT = 10;

function generateRecoveryCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let raw = "";
  for (let i = 0; i < bytes.length; i++) {
    raw += BASE32_CROCKFORD[bytes[i] & 31];
  }
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

function normalizeRecoveryCode(raw: string): string {
  return raw.replace(/[\s-]+/g, "").toUpperCase().replace(/[IL]/g, "1").replace(/O/g, "0");
}

function json(status: number, body: unknown, cookies: string[] = []): Response {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(JSON.stringify(body), { status, headers });
}
const jsonError = (status: number, error: string) => json(status, { error });

async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const text = await req.text();
  if (text === "") return {};
  try {
    const body = JSON.parse(text);
    return typeof body === "object" && body !== null && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function emailVerification(p: Profile) {
  const proof = p.proof.signin;
  return proof?.method === "provider" && proof.email_verification && proof.email === p.email &&
      proof.issuer === p.issuer && proof.sub === p.sub ? JSON.stringify(proof.email_verification) : null;
}

/** Whether `id` is still a guest, holding neither a passkey nor a link, under
 * a lock its promotion takes too: a guest becomes an account once. */
async function stillGuest(q: Query, id: string): Promise<boolean> {
  await q("select pg_advisory_xact_lock(hashtext($1))", [`mecha auth: promote ${id}`]);
  const [row] = await q(
    `select not exists (select 1 from mecha_auth.webauthn_credential where user_id = $1::uuid)
       and not exists (select 1 from mecha_auth.identity_link where user_id = $1::uuid) as guest`,
    [id],
  );
  return row.guest as boolean;
}

/** An account still under the name it was drawn takes the one its provider
 * gives, where no other account goes by it; one renamed since keeps its own. */
async function namedByProvider(q: Query, id: string, called: string): Promise<void> {
  const named = nameHandle(called, id);
  if (named === null) return;
  await q(
    `update app_user set handle = $1 where id = $2::uuid and handle = $3
       and not exists (select 1 from app_user where handle = $1)`,
    [named, id, guestHandle(id)],
  );
}

const freshPasskey = ({ way, proof }: Authority) => way.kind === "passkey" && proof?.acr === "phr" &&
  proof.amr?.includes("mfa") === true && typeof proof.auth_time === "number" &&
  proof.auth_time <= now() && proof.auth_time >= now() - RECENT_S;

async function hasPasskey(q: Query, id: string): Promise<boolean> {
  const [row] = await q("select exists (select 1 from mecha_auth.webauthn_credential where user_id = $1::uuid) as held", [id]);
  return row.held === true;
}

async function expirePendingRecovery(q: Query, id: string): Promise<void> {
  await q(
    `update mecha_auth.pending_recovery set expired_at = expires_at
       where user_id = $1::uuid and cancelled_at is null and completed_at is null
         and expired_at is null and expires_at <= now()`,
    [id],
  );
}

/** A challenge spent: the first answer to it signs in, any other is a replay. */
async function spend(q: Query, challenge: string, exp: number): Promise<boolean> {
  await q("delete from mecha_auth.webauthn_challenge where expires_at < now()");
  const fresh = await q(
    `insert into mecha_auth.webauthn_challenge (challenge, expires_at) values ($1, to_timestamp($2))
       on conflict do nothing returning 1`,
    [challenge, exp],
  );
  return fresh.length === 1;
}

export function authCore(cfg: AuthCoreConfig) {
  const { db, secret } = cfg;
  const accountsOnly = cfg.accountsOnly || cfg.admission;
  const passkeysOff = cfg.passkeys === "off";
  const passkeysStepUpOnly = cfg.passkeys === "step-up";
  const passkeySignsIn = !passkeysOff && !passkeysStepUpOnly;
  const activePasskey = (q: Query, id: string) => passkeysOff ? Promise.resolve(false) : hasPasskey(q, id);
  // Guests are admission's to decide only where the app says so.
  const admittedGuests = cfg.admission === true && cfg.admissionGuests === true;
  const guestMints = perMinute(cfg.guestMintsPerMinute ?? GUEST_MINTS_PER_MINUTE);
  const guestTtl = cfg.guestTtlSeconds ?? GUEST_TTL_S;
  const sign = (claims: Row) => signJwt(secret, claims);
  const recoveryEnabled = cfg.recovery !== undefined;
  const recoveryCodesEnabled = recoveryEnabled && cfg.recovery!.codes !== false;
  const delaySeconds = cfg.recovery?.delaySeconds ?? DEFAULT_RECOVERY_DELAY_S;
  const windowSeconds = cfg.recovery?.windowSeconds ?? DEFAULT_RECOVERY_WINDOW_S;
  if (!Number.isInteger(delaySeconds) || delaySeconds < 0) throw new Error(`invalid recovery.delaySeconds: ${delaySeconds}`);
  if (!Number.isInteger(windowSeconds) || windowSeconds <= 0) throw new Error(`invalid recovery.windowSeconds: ${windowSeconds}`);

  async function hasReadyRecovery(q: Query, id: string): Promise<{ id: string; sessionBinding: string | null } | null> {
    if (!recoveryEnabled) return null;
    const nowIso = new Date().toISOString();
    const [row] = await q(
      `select p.id, p.session_binding
         from mecha_auth.pending_recovery p
        where p.user_id = $1::uuid and p.cancelled_at is null and p.completed_at is null
          and p.expired_at is null and p.notified_at is not null
          and p.ready_at <= $2::timestamptz and p.expires_at > $2::timestamptz
        order by p.created_at desc limit 1`,
      [id, nowIso],
    );
    return row ? { id: row.id as string, sessionBinding: (row.session_binding as string | null) ?? null } : null;
  }

  /** The account's ways taken in hand, and whether the sign-in that authorized
   * a change to them is still recent and its way still signs it in: a way
   * removed, or a deadline passed while the change waited, changes nothing.
   * Only explicit credential-recovery operations (`allowRecovery`) may use a
   * ready delayed recovery without fresh passkey proof, either from a recent
   * session or from the standing session that initiated that request. */
  async function authorize(
    q: Query,
    id: string,
    by: Authority,
    recent = true,
    allowRecovery = false,
  ): Promise<{ ok: boolean; readyRecoveryId: string | null }> {
    const { way, since, binding } = by;
    await q("select pg_advisory_xact_lock(hashtext($1))", [`mecha auth: ways ${id}`]);
    const isRecent = since !== null && since >= Math.floor(Date.now() / 1000) - RECENT_S;
    let readyRecoveryId: string | null = null;
    if (recent) {
      if (await activePasskey(q, id) && !freshPasskey(by)) {
        if (!allowRecovery) return { ok: false, readyRecoveryId: null };
        const ready = await hasReadyRecovery(q, id);
        if (!ready) return { ok: false, readyRecoveryId: null };
        const sameStandingSession = binding !== undefined && ready.sessionBinding !== null && ready.sessionBinding === binding;
        if (!isRecent && !sameStandingSession) return { ok: false, readyRecoveryId: null };
        readyRecoveryId = ready.id;
      } else if (!isRecent) {
        return { ok: false, readyRecoveryId: null };
      }
    }
    const rows = way.kind === "passkey"
      ? await q("select 1 from mecha_auth.webauthn_credential where id = $1 and user_id = $2::uuid", [way.credential, id])
      : way.kind === "provider"
      ? await q("select 1 from mecha_auth.identity_link where issuer = $1 and sub = $2 and user_id = $3::uuid limit 1", [way.issuer, way.sub, id])
      : way.kind === "recovery_code" && recoveryCodesEnabled
      ? await q(
        "select 1 from mecha_auth.recovery_code where id = $1 and user_id = $2::uuid and used_at is not null and revoked_at is null",
        [way.codeId, id],
      )
      : [];
    return { ok: rows.length === 1, readyRecoveryId };
  }

  async function authorizedBy(q: Query, id: string, by: Authority, recent = true, allowRecovery = false): Promise<boolean> {
    return (await authorize(q, id, by, recent, allowRecovery)).ok;
  }

  let hmacKey: Promise<CryptoKey> | undefined;
  const hashRecoveryCode = async (normalized: string): Promise<string> => {
    hmacKey ??= (async () => {
      const baseKey = await crypto.subtle.importKey(
        "raw",
        enc.encode(cfg.recovery?.codeSecret ?? secret),
        "HKDF",
        false,
        ["deriveKey"],
      );
      return await crypto.subtle.deriveKey(
        {
          name: "HKDF",
          hash: "SHA-256",
          salt: enc.encode("mecha-auth:recovery-code-salt:v1"),
          info: enc.encode("mecha-auth:recovery-code-hmac:v1"),
        },
        baseKey,
        { name: "HMAC", hash: "SHA-256", length: 256 },
        false,
        ["sign"],
      );
    })();
    const sig = await crypto.subtle.sign("HMAC", await hmacKey, enc.encode("recovery-code:" + normalized));
    return encodeBase64Url(new Uint8Array(sig));
  };

  async function buildNotification(
    q: Query,
    userId: string,
    eventType: SecurityEventType,
    ssfType: typeof CAEP_CREDENTIAL_CHANGE | typeof RISC_RECOVERY_CHANGED,
    actorWay: Way | null,
    detail: Record<string, unknown> = {},
    cancelToken?: string,
    precomputedRecipients?: NotificationRecipient[],
    fixedId?: string,
  ): Promise<SecurityNotification> {
    const id = fixedId ?? randomToken(16);
    const createdAtSeconds = now();
    const recipients = precomputedRecipients ?? selectRecipients(
      (await q(
        `select provider, issuer, sub, email from mecha_auth.identity_link
           where user_id = $1::uuid order by created_at, provider`,
        [userId],
      )).map((r) => ({
        provider: r.provider as string,
        issuer: r.issuer as string,
        sub: r.sub as string,
        email: (r.email as string | null) ?? null,
      })),
      actorWay,
    );
    return {
      id,
      userId,
      eventType,
      ssfType,
      actorWay,
      detail,
      recipients,
      ...(cancelToken ? { cancelToken } : {}),
      set: buildSecurityEventToken(STACK_ISSUER, { id, userId, eventType, ssfType, detail, createdAtSeconds }),
      createdAt: new Date(createdAtSeconds * 1000).toISOString(),
    };
  }

  async function recordEvent(
    q: Query,
    userId: string,
    eventType: SecurityEventType,
    ssfType: typeof CAEP_CREDENTIAL_CHANGE | typeof RISC_RECOVERY_CHANGED,
    actorWay: Way | null,
    detail: Record<string, unknown> = {},
    cancelToken?: string,
    precomputedRecipients?: NotificationRecipient[],
    notified = false,
    fixedId?: string,
  ): Promise<SecurityNotification> {
    const notification = await buildNotification(
      q,
      userId,
      eventType,
      ssfType,
      actorWay,
      detail,
      cancelToken,
      precomputedRecipients,
      fixedId,
    );
    await q(
      `insert into mecha_auth.security_event (id, user_id, event_type, ssf_type, actor_way, detail, notified_at)
         values ($1, $2::uuid, $3, $4, $5::text::jsonb, $6::text::jsonb, case when $7 then now() else null end)`,
      [
        notification.id,
        userId,
        eventType,
        ssfType,
        actorWay ? JSON.stringify(actorWay) : null,
        JSON.stringify(detail),
        notified,
      ],
    );
    return notification;
  }

  async function completeRecovery(
    q: Query,
    userId: string,
    recoveryId: string | null,
    actorWay: Way | null,
    events: SecurityNotification[],
  ): Promise<void> {
    if (!recoveryId) return;
    const [done] = await q(
      `update mecha_auth.pending_recovery set completed_at = now()
         where id = $1 and user_id = $2::uuid and cancelled_at is null and completed_at is null and expired_at is null
         returning id`,
      [recoveryId, userId],
    );
    if (done) {
      events.push(await recordEvent(q, userId, "recovery_completed", RISC_RECOVERY_CHANGED, actorWay, { recoveryId }));
    }
  }

  async function dispatchNotifications(events: SecurityNotification[]): Promise<boolean> {
    const notify = cfg.recovery?.onSecurityEvent;
    if (!notify || events.length === 0) return false;
    let allNotified = true;
    for (const event of events) {
      let sent = false;
      try {
        await notify(event);
        sent = true;
      } catch (err) {
        allNotified = false;
        const msg = err instanceof Error ? err.message : String(err);
        cfg.log?.(`security notification ${event.id} (${event.eventType}) delivery failed: ${msg}`);
      }
      if (sent) {
        await db.query(`update mecha_auth.security_event set notified_at = now() where id = $1`, [event.id]);
      }
    }
    return allNotified;
  }

  function direct(provider: string, issuer: string) {
    // An exchange verifies its own service's token: its person is that
    // service's, as a provider's own client's is.
    if (cfg.exchanges !== undefined && Object.hasOwn(cfg.exchanges, provider)) return cfg.exchanges[provider].issuer === issuer;
    const route = Object.hasOwn(cfg.providers, provider) ? cfg.providers[provider] : undefined;
    return route?.issuer === issuer && !route.brokered;
  }

  // Older sessions stored the requested route as the authenticated provider.
  function admissionProof(proof: Proof): Proof {
    const s = proof.signin;
    if (s?.method !== "provider" || !s.provider || direct(s.provider, s.issuer)) return proof;
    return { ...proof, signin: { method: "provider", requested_provider: s.provider, issuer: s.issuer, sub: s.sub,
      ...(s.email ? { email: s.email } : {}) } };
  }

  /** Whether the app admits `user` signed in as `proof` says. A passkey or a
   * recovery code proves an account, not an identity elsewhere, so its
   * evidence names the account and the providers linked to it, which an app
   * admitting a provider's identity admits it by. */
  async function admitted(user: string | null, proof: Proof, query: Query = db.query, claim?: string): Promise<boolean> {
    if (accountsOnly && proof.acr === GUEST_ACR) {
      // A guest is admitted by the account it is, which a mint has yet to make.
      if (!admittedGuests || user === null) return false;
      const [u] = await query(
        `select u.handle,
                not exists (select 1 from mecha_auth.webauthn_credential where user_id = u.id)
                  and not exists (select 1 from mecha_auth.identity_link where user_id = u.id) as guest
           from app_user u where u.id = $1::uuid`,
        [user],
      );
      if (!u || u.guest !== true) return false;
      // A claim the guest presented at its mint (an invitation, a pairing
      // the owner started) is shown to admission then, and never again.
      const evidence = { method: "guest", account: user, handle: u.handle, ...(claim !== undefined ? { claim } : {}) };
      const [row] = await query("SELECT mecha_auth.admit_session($1::text::jsonb) AS admitted", [JSON.stringify(evidence)]);
      if (row.admitted !== true) return false;
      await query("update mecha_auth.guest_admission set admitted_at = coalesce(admitted_at, now()) where user_id = $1::uuid", [user]);
      return true;
    }
    if (!cfg.admission) return true;
    proof = admissionProof(proof);
    if (!proof.signin) return false;
    let evidence: Row = proof.signin;
    if (user !== null && (proof.signin.method === "passkey" || proof.signin.method === "recovery_code")) {
      const links = await query(
        `select provider, issuer, sub, email, email_verification from mecha_auth.identity_link
           where user_id = $1::uuid order by provider, issuer, sub`,
        [user],
      );
      evidence = {
        ...proof.signin,
        account: user,
        links: links.map((l) => ({
          ...(direct(l.provider as string, l.issuer as string) ? { provider: l.provider } : { requested_provider: l.provider }),
          ...(l.email_verification && cfg.providers[l.provider as string]?.brokered && cfg.providers[l.provider as string].issuer === l.issuer
            ? { email_verification: l.email_verification } : {}),
          issuer: l.issuer, sub: l.sub, ...(l.email ? { email: l.email } : {}),
        })),
      };
    }
    const [row] = await query("SELECT mecha_auth.admit_session($1::text::jsonb) AS admitted", [JSON.stringify(evidence)]);
    return row.admitted === true;
  }

  async function accountStatus(claims: Row | null): Promise<401 | 403 | 204> {
    if (!isSession(claims) || claims.iss !== STACK_ISSUER) return 401;
    const guest = claims.acr === GUEST_ACR || claims.guest === true;
    if (guest && !admittedGuests) return 403;
    if (!(await admitted(claims.sub as string, guest ? { ...proofOf(claims), acr: GUEST_ACR } : proofOf(claims)))) return 403;
    // An admitted guest is an account by its admission alone: it has no way in to count.
    if (guest) return 204;
    const [row] = await db.query(
      `SELECT EXISTS (SELECT 1 FROM mecha_auth.webauthn_credential WHERE user_id = $1::uuid)
           OR EXISTS (SELECT 1 FROM mecha_auth.identity_link WHERE user_id = $1::uuid) AS registered`, [claims.sub]);
    return row.registered === true ? 204 : 403;
  }

  const account = async (claims: Row | null) => (await accountStatus(claims)) === 204;

  async function admit(user: string | null, proof: Proof, query: Query = db.query) {
    if (!(await admitted(user, proof, query))) throw new AdmissionDenied();
  }

  /** A session for `user`, signed in as `proof` says, until `exp`, issued as
   * the stack (the database floor acts only on the stack's tokens). */
  async function issueUserToken(user: Person, proof: Proof, exp = now() + USER_TOKEN_TTL_S) {
    await admit(user.id, proof);
    return sign(sessionClaims(STACK_ISSUER, user, admissionProof(proof), exp));
  }

  // A request's subject: a session's claims, no claims when no token was sent,
  // and refused when a token was sent and is not a session.
  type Subject = { claims: Row | null } | "refused";
  async function subjectOf(req: Request): Promise<Subject> {
    const auth = req.headers.get("authorization");
    if (!auth) return { claims: null };
    const claims = auth.startsWith("Bearer ") ? await verifyJwt(secret, auth.slice("Bearer ".length)) : null;
    if (!claims || claims.role !== "app_user") return "refused";
    if (accountsOnly && !(await account(claims))) return "refused";
    return { claims };
  }

  async function readState(body: Row, purpose: string): Promise<Row | null> {
    if (typeof body.state !== "string") return null;
    const st = await verifyJwt(secret, body.state);
    return st && st.purpose === purpose ? st : null;
  }

  /** What the browser hands the WebAuthn Signal API to name a person's
   * passkeys: the relying party and the user handle they were made under. */
  const passkeyOf = (req: Request, userId: string) => ({ rpId: cfg.rpId(req), userId: encodeBase64Url(enc.encode(userId)) });

  // --- Who signs in -------------------------------------------------------

  const links: Links = {
    userFor(p: Profile, guest: string | null) {
      return db.tx(async (q) => {
        // Lock by (issuer, sub) so sibling provider entries sharing an issuer
        // (e.g. google and email on the same broker) resolve to one person.
        await q("select pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([p.issuer, p.sub])]);
        const [existing] = await q(
          `select provider, user_id from mecha_auth.identity_link
             where issuer = $1 and sub = $2
             order by (provider = $3) desc, created_at asc limit 1`,
          [p.issuer, p.sub, p.provider],
        );
        const [link] = existing
          ? await q(
            `update mecha_auth.identity_link set name = $1, picture = $2, email = $3, email_verification = $7::text::jsonb
               where provider = $4 and issuer = $5 and sub = $6 returning user_id`,
            [p.name, p.picture, p.email, existing.provider as string, p.issuer, p.sub, emailVerification(p)],
          )
          : [];
        // The name the provider gives, the first name before the whole one.
        const called = p.given ?? p.name ?? "";
        const link_ = async (id: string) =>
          await q(
            `insert into mecha_auth.identity_link (provider, issuer, sub, user_id, name, picture, email, email_verification)
               values ($1, $2, $3, $4::uuid, $5, $6, $7, $8::text::jsonb)`,
            [p.provider, p.issuer, p.sub, id, p.name, p.picture, p.email, emailVerification(p)],
          );
        const handleOf = async (id: string) => (await q("select handle from app_user where id = $1::uuid", [id]))[0].handle as string;
        if (link) {
          const id = link.user_id as string;
          await namedByProvider(q, id, called);
          const user = { id, handle: await handleOf(id), name: p.name, email: p.email };
          return guest !== null && guest !== id ? { taken: user } : user;
        }
        // A guest keeps its own name where another account goes by the provider's.
        if (guest !== null && (await stillGuest(q, guest))) {
          const named = nameHandle(called, guest);
          if (named !== null) {
            await q(
              "update app_user set handle = $1 where id = $2::uuid and not exists (select 1 from app_user where handle = $1)",
              [named, guest],
            );
          }
          await link_(guest);
          return { id: guest, handle: await handleOf(guest), name: p.name, email: p.email };
        }
        // A name another account goes by is a draw of another id, whose suffix differs.
        for (let attempt = 0; attempt < 3; attempt++) {
          const id = crypto.randomUUID();
          const handle = nameHandle(called, id) ?? guestHandle(id);
          await q("savepoint alloc");
          try {
            await q("insert into app_user (id, handle) values ($1::uuid, $2)", [id, handle]);
            await q("release savepoint alloc");
          } catch (e) {
            await q("rollback to savepoint alloc");
            if (unique(e)) continue;
            throw e;
          }
          await link_(id);
          return { id, handle, name: p.name, email: p.email };
        }
        throw new Error("could not allocate identity");
      });
    },
    async addTo(p: Profile, owner: string, by: Authority) {
      const events: SecurityNotification[] = [];
      const outcome = await db.tx(async (q) => {
        await q("select pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([p.issuer, p.sub])]);
        const authz = await authorize(q, owner, by, true, true);
        if (!authz.ok) return "revoked";
        const [existing] = await q(
          `select provider, user_id from mecha_auth.identity_link
             where issuer = $1 and sub = $2
             order by (provider = $3) desc, created_at asc limit 1`,
          [p.issuer, p.sub, p.provider],
        );
        const [link] = existing
          ? await q(
            `update mecha_auth.identity_link set name = $1, picture = $2, email = $3, email_verification = $7::text::jsonb
               where provider = $4 and issuer = $5 and sub = $6 returning user_id`,
            [p.name, p.picture, p.email, existing.provider as string, p.issuer, p.sub, emailVerification(p)],
          )
          : [];
        if (link) return link.user_id === owner ? "added" : "taken";
        // One link per issuer: a second subject from the same issuer would outlive
        // removing the first, and sibling providers at a shared broker share one sub.
        const [held] = await q("select 1 from mecha_auth.identity_link where issuer = $1 and user_id = $2::uuid", [p.issuer, owner]);
        if (held) return "held";
        await q(
          `insert into mecha_auth.identity_link (provider, issuer, sub, user_id, name, picture, email, email_verification)
             values ($1, $2, $3, $4::uuid, $5, $6, $7, $8::text::jsonb)`,
          [p.provider, p.issuer, p.sub, owner, p.name, p.picture, p.email, emailVerification(p)],
        );
        events.push(await recordEvent(q, owner, "credential_added", CAEP_CREDENTIAL_CHANGE, by.way, {
          credentialType: "oidc",
          provider: p.provider,
          issuer: p.issuer,
        }));
        await completeRecovery(q, owner, authz.readyRecoveryId, by.way, events);
        return "added";
      });
      await dispatchNotifications(events);
      return outcome;
    },
    async handleOf(provider: string, issuer: string, sub: string, id: string) {
      return await db.tx(async (q) => {
        const [l] = await q(
          `select name from mecha_auth.identity_link
             where user_id = $1::uuid and issuer = $2 and sub = $3
             order by (provider = $4) desc, created_at asc limit 1`,
          [id, issuer, sub, provider],
        );
        if (l?.name) await namedByProvider(q, id, l.name as string);
        const [u] = await q(
          `select u.handle, l.name, l.email from app_user u
             join mecha_auth.identity_link l on l.user_id = u.id and l.issuer = $2 and l.sub = $3
             where u.id = $1::uuid
             order by (l.provider = $4) desc, l.created_at asc limit 1`,
          [id, issuer, sub, provider],
        );
        return u ? { handle: u.handle as string, name: (u.name as string | null) ?? null, email: (u.email as string | null) ?? null } : null;
      });
    },
    async syncFor(p: Profile, owner: string, by: Way) {
      const events: SecurityNotification[] = [];
      const result = await db.tx(async (q) => {
        await q("select pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([p.issuer, p.sub])]);
        await q("select pg_advisory_xact_lock(hashtext($1))", [`mecha auth: ways ${owner}`]);
        const [existing] = await q(
          `select provider, email from mecha_auth.identity_link
             where issuer = $1 and sub = $2 and user_id = $3::uuid
             order by (provider = $4) desc, created_at asc limit 1`,
          [p.issuer, p.sub, owner, p.provider],
        );
        if (!existing) return { ok: false as const };
        const previousEmail = (existing.email as string | null) ?? null;
        const nextEmail = p.email ?? null;
        const emailChanged = (previousEmail?.toLowerCase() ?? null) !== (nextEmail?.toLowerCase() ?? null);
        await q(
          `update mecha_auth.identity_link set name = $1, picture = $2, email = $3, email_verification = $8::text::jsonb
             where provider = $4 and issuer = $5 and sub = $6 and user_id = $7::uuid`,
          [p.name, p.picture, nextEmail, existing.provider as string, p.issuer, p.sub, owner, emailVerification(p)],
        );
        if (emailChanged) {
          events.push(await recordEvent(q, owner, "email_changed", CAEP_CREDENTIAL_CHANGE, by, {
            credentialType: "oidc",
            provider: p.provider,
            issuer: p.issuer,
            previousEmail,
            email: nextEmail,
          }));
        }
        return { ok: true as const, emailChanged, previousEmail };
      });
      await dispatchNotifications(events);
      return result;
    },
  };

  // An exchange's sessions stand on its link as a provider's do, under one
  // namespace of names, so neither may take the other's.
  for (const name of Object.keys(cfg.exchanges ?? {})) {
    if (Object.hasOwn(cfg.providers, name)) throw new Error(`${name} is both a provider and an exchange: name one of them otherwise`);
  }
  const providerStands = providerStill({ ...cfg.providers, ...cfg.exchanges }, links);

  /** The account a way still signs in: its passkey still the account's, its
   * provider's link still there, its used recovery code unrevoked, its guest still a guest. */
  async function still(way: Way, sub: string): Promise<User | null> {
    if (accountsOnly && way.kind === "guest" && !admittedGuests) return null;
    if (way.kind === "provider") return await providerStands(way, sub);
    return await db.tx(async (q) => {
      if (way.kind === "passkey") {
        if (passkeysOff) return null;
        const [u] = await q(
          `select u.handle from mecha_auth.webauthn_credential c join app_user u on u.id = c.user_id
             where c.id = $1 and c.user_id = $2::uuid`,
          [way.credential, sub],
        );
        return u ? { id: sub, handle: u.handle as string } : null;
      }
      if (way.kind === "recovery_code") {
        if (!recoveryCodesEnabled) return null;
        const [u] = await q(
          `select u.handle from mecha_auth.recovery_code c join app_user u on u.id = c.user_id
             where c.id = $1 and c.user_id = $2::uuid and c.used_at is not null and c.revoked_at is null`,
          [way.codeId, sub],
        );
        return u ? { id: sub, handle: u.handle as string } : null;
      }
      if (!(await stillGuest(q, sub))) return null;
      const [u] = await q("select handle from app_user where id = $1::uuid", [sub]);
      return u ? { id: sub, handle: u.handle as string, guest: true } : null;
    });
  }

  const device = deviceSession({ secret, origin: cfg.origin, still, admitted: (user, proof) => admitted(user, proof), issue: (user, proof) => issueUserToken(user, proof) });

  // --- Ways in: an account's, added and removed while signed in -----------
  //
  // On the strength of this device's own session, never a bearer token, which
  // outlives its sign-out: the cookie, from the door's own origin, of an
  // account (a guest's ways are signing in), and for a change one signed in
  // within RECENT_S, so a session left open is no way to add a way in.

  type Owner = { user: User; way: Way; since: number | null; binding: string; proof: Proof };
  async function owner(req: Request, recent: boolean, guestStatus = 403, allowRecovery = false): Promise<Owner | Response> {
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== cfg.origin(req)) return jsonError(403, "another origin");
    const own = await device.current(req);
    if (own === null) return jsonError(401, "not signed in");
    if (own.way.kind === "guest") return jsonError(guestStatus, "a guest's ways in are signing in");
    if (recent) {
      const isRecent = own.since !== null && own.since >= now() - RECENT_S;
      if (await activePasskey(db.query, own.user.id) && !freshPasskey(own)) {
        if (!allowRecovery) {
          return json(401, isRecent
            ? { error: "insufficient_user_authentication", acr_values: "phr", max_age: RECENT_S }
            : { error: "insufficient_user_authentication", max_age: RECENT_S });
        }
        const ready = await hasReadyRecovery(db.query, own.user.id);
        if (!ready) {
          return json(401, isRecent
            ? { error: "insufficient_user_authentication", acr_values: "phr", max_age: RECENT_S }
            : { error: "insufficient_user_authentication", max_age: RECENT_S });
        }
        const sameStandingSession = ready.sessionBinding !== null && ready.sessionBinding === own.binding;
        if (!isRecent && !sameStandingSession) {
          return json(401, { error: "insufficient_user_authentication", max_age: RECENT_S });
        }
      } else if (!isRecent) {
        return json(401, { error: "insufficient_user_authentication", max_age: RECENT_S });
      }
    }
    return own;
  }

  type Listed =
    | { kind: "passkey"; id: string; added: string | null }
    | { kind: "provider"; provider: string; issuer: string; sub: string; name: string | null; email: string | null; added: string };
  async function waysOf(q: Query, id: string): Promise<Listed[]> {
    const passkeys = await q("select id, created_at from mecha_auth.webauthn_credential where user_id = $1::uuid order by created_at nulls first, id", [id]);
    const providers = await q(
      "select provider, issuer, sub, name, email, created_at from mecha_auth.identity_link where user_id = $1::uuid order by created_at, provider",
      [id],
    );
    const at = (t: unknown) => t === null ? null : new Date(t as string).toISOString();
    return [
      ...passkeys.map((r) => ({ kind: "passkey" as const, id: r.id as string, added: at(r.created_at) })),
      ...providers.map((r) => ({
        kind: "provider" as const,
        provider: r.provider as string,
        issuer: r.issuer as string,
        sub: r.sub as string,
        name: (r.name as string | null) ?? null,
        email: (r.email as string | null) ?? null,
        added: at(r.created_at)!,
      })),
    ];
  }
  const isWay = (listed: Listed, way: Way) =>
    listed.kind === "passkey" ? way.kind === "passkey" && way.credential === listed.id
    : way.kind === "provider" && way.issuer === listed.issuer && way.sub === listed.sub;

  /** The account's ways in, which one this device came in by, whether a
   * change needs a sign-in first, recovery codes/pending delayed recovery,
   * and whether to ask to set up recovery: an account whose one way in is all
   * it has, that had an external effect before this sign-in, unless Not now put
   * the question off. */
  async function ways(req: Request): Promise<Response> {
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    const state = await db.tx(async (q) => {
      const listed = await waysOf(q, own.user.id);
      const [codes] = await q(
        `select count(*) filter (where used_at is null)::int as remaining,
                count(*) filter (where batch_id = (
                  select batch_id from mecha_auth.recovery_code
                   where user_id = $1::uuid and revoked_at is null
                   order by (used_at is null) desc, created_at desc limit 1
                ))::int as total,
                max(created_at) as created_at
           from mecha_auth.recovery_code
          where user_id = $1::uuid and revoked_at is null`,
        [own.user.id],
      );
      await expirePendingRecovery(q, own.user.id);
      const [pending] = await q(
        `select p.id, p.requested_by, p.session_binding, p.ready_at, p.expires_at,
                (p.ready_at <= now()) as ready, p.created_at
           from mecha_auth.pending_recovery p
          where p.user_id = $1::uuid and p.cancelled_at is null and p.completed_at is null
            and p.expired_at is null and p.notified_at is not null and p.expires_at > now()
          order by p.created_at desc limit 1`,
        [own.user.id],
      );
      const recentEvents = await q(
        `select id, event_type, ssf_type, created_at
           from mecha_auth.security_event
          where user_id = $1::uuid
          order by created_at desc limit 5`,
        [own.user.id],
      );
      const [r] = await q(
        `select effected_at < to_timestamp($2) and (ask_after is null or ask_after <= now()) as ask
           from mecha_auth.account_recovery where user_id = $1::uuid`,
        [own.user.id, own.since ?? 0],
      );
      return { listed, codes, pending, recentEvents, r };
    });
    const { listed, codes, pending, recentEvents, r } = state;
    // A provider this deployment no longer signs in by is no way back in.
    const usable = listed.filter((w) => w.kind === "passkey" ? passkeySignsIn : Object.values(cfg.providers).some((p) => p.issuer === w.issuer));
    const remaining = recoveryCodesEnabled ? Number(codes?.remaining ?? 0) : 0;
    const total = recoveryCodesEnabled ? Number(codes?.total ?? 0) : 0;
    const passkeyCount = passkeysOff ? 0 : listed.filter((w) => w.kind === "passkey").length;
    const hasPasskeyWay = passkeyCount > 0;
    const notifierConfigured = Boolean(cfg.recovery?.onSecurityEvent);
    const providerLinks = listed.filter((w): w is Extract<Listed, { kind: "provider" }> => w.kind === "provider");
    const fallbackWays: Way[] = [
      ...usable
        .filter((w): w is Extract<Listed, { kind: "provider" }> => w.kind === "provider")
        .map((w): Way => ({ kind: "provider", provider: w.provider, issuer: w.issuer, sub: w.sub })),
      ...(remaining > 0 ? [{ kind: "recovery_code" as const, codeId: "" }] : []),
    ];
    const hasDelayedRecoveryPath = recoveryEnabled && notifierConfigured &&
      fallbackWays.some((way) => selectRecipients(providerLinks, way).some((rec) => rec.independent));
    const canRestoreLostPasskey = passkeyCount >= 2 || hasDelayedRecoveryPath;
    const hasBackupSignIn = usable.length >= 2 || remaining > 0;
    const recoverable = passkeyCount === 0
      ? hasBackupSignIn
      : (recoveryEnabled ? canRestoreLostPasskey && (!passkeysStepUpOnly || hasBackupSignIn) : usable.length >= 2);
    const recoveryPrerequisite = recoveryEnabled && passkeyCount === 1 && fallbackWays.length > 0 && !canRestoreLostPasskey
      ? (notifierConfigured ? "contact" : "notifier")
      : null;
    const recentOk = own.since !== null && own.since >= now() - RECENT_S;
    const activePending = recoveryEnabled && !passkeysOff ? pending : null;
    const pendingReady = Boolean(activePending?.ready);
    const sameRecoverySession = Boolean(
      activePending && activePending.session_binding !== null && activePending.session_binding === own.binding,
    );
    const hasIndependentChannel = notifierConfigured &&
      selectRecipients(providerLinks, own.way).some((rec) => rec.independent);
    return json(200, {
      ways: listed.map((w) => ({
        ...w,
        current: isWay(w, own.way),
        removable: !isWay(w, own.way) && usable.some((u) => u !== w),
        ...(w.kind === "provider" && cfg.providers[w.provider]?.brokered === true && cfg.providers[w.provider]?.issuer === w.issuer
          ? { manageUrl: `${OIDC_PREFIX}/${encodeURIComponent(w.provider)}/manage` }
          : {}),
      })),
      recent: (recentOk && (!hasPasskeyWay || freshPasskey(own))) ||
        (pendingReady && (recentOk || sameRecoverySession)),
      recovery: !recoverable && own.since !== null && r?.ask === true,
      recoverable,
      recoveryPrerequisite,
      canRequestRecovery: recoveryEnabled && recentOk && hasPasskeyWay && !freshPasskey(own) && !activePending && hasIndependentChannel,
      recoveryCodes: {
        enabled: recoveryCodesEnabled,
        remaining,
        total,
        createdAt: recoveryCodesEnabled && codes?.created_at ? new Date(codes.created_at as string).toISOString() : null,
      },
      pendingRecovery: activePending
        ? {
          id: activePending.id as string,
          requestedBy: activePending.requested_by as Way,
          readyAt: new Date(activePending.ready_at as string).toISOString(),
          expiresAt: new Date(activePending.expires_at as string).toISOString(),
          ready: pendingReady,
          createdAt: new Date(activePending.created_at as string).toISOString(),
        }
        : null,
      events: recentEvents.map((e) => ({
        id: e.id as string,
        eventType: e.event_type as string,
        ssfType: e.ssf_type as string,
        createdAt: new Date(e.created_at as string).toISOString(),
      })),
    });
  }

  /** A way removed while another stays, never the one this device came in
   * by: signing in by another removes it. Every session that came in by it
   * ends at its next exchange (still). */
  async function removeWay(req: Request): Promise<Response> {
    const own = await owner(req, true, 403, true);
    if (own instanceof Response) return own;
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const events: SecurityNotification[] = [];
    let outcome: string;
    try {
      outcome = await removing(own, body, events);
    } catch (e) {
      if (!(e instanceof StrandsPasskeys)) throw e;
      return jsonError(409, "the link that admits this account's passkeys");
    }
    if (outcome === "revoked") return jsonError(401, "not signed in");
    if (outcome === "none") return jsonError(404, "no such way in");
    if (outcome === "current") return jsonError(409, "the way this device signed in by");
    if (outcome === "last") return jsonError(409, "the last way in");
    await dispatchNotifications(events);
    return json(200, { removed: true });
  }

  function removing(own: Owner, body: Row, events: SecurityNotification[]) {
    return db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, true, true);
      if (!authz.ok) return "revoked";
      const listed = await waysOf(q, own.user.id);
      const target = listed.find((w) =>
        w.kind === "passkey" ? body.kind === "passkey" && body.id === w.id
        : body.kind === "provider" && body.provider === w.provider && body.issuer === w.issuer && body.sub === w.sub
      );
      if (target === undefined) return "none";
      if (isWay(target, own.way)) return "current";
      const remainingUsable = listed.filter((w) =>
        w !== target && (w.kind === "passkey" ? passkeySignsIn : Object.values(cfg.providers).some((p) => p.issuer === w.issuer))
      );
      if (remainingUsable.length === 0) return "last";
      if (target.kind === "passkey") await q("delete from mecha_auth.webauthn_credential where id = $1 and user_id = $2::uuid", [target.id, own.user.id]);
      else {
        // An app admitting passkeys by the account's links would refuse them
        // once the link that admits them goes; the removal rolls back.
        const asPasskey: Proof = { signin: { method: "passkey" } };
        const guarded = !passkeysOff && cfg.admission === true && listed.some((w) => w.kind === "passkey");
        const before = guarded && await admitted(own.user.id, asPasskey, q);
        await q(
          "delete from mecha_auth.identity_link where issuer = $1 and sub = $2 and user_id = $3::uuid",
          [target.issuer, target.sub, own.user.id],
        );
        if (before && !(await admitted(own.user.id, asPasskey, q))) throw new StrandsPasskeys();
      }
      events.push(
        await recordEvent(
          q,
          own.user.id,
          "credential_removed",
          CAEP_CREDENTIAL_CHANGE,
          own.way,
          target.kind === "passkey"
            ? { credentialType: "webauthn", credentialId: target.id }
            : { credentialType: "oidc", provider: target.provider, issuer: target.issuer },
        ),
      );
      await completeRecovery(q, own.user.id, authz.readyRecoveryId, own.way, events);
      return "removed";
    });
  }

  /** Mint a fresh batch of single-use recovery codes, revoking any previous
   * unrevoked codes for this account. */
  async function generateRecoveryCodes(req: Request): Promise<Response> {
    const own = await owner(req, true, 403, true);
    if (own instanceof Response) return own;
    const codes = Array.from({ length: RECOVERY_CODE_COUNT }, generateRecoveryCode);
    const hashes = await Promise.all(codes.map((c) => hashRecoveryCode(normalizeRecoveryCode(c))));
    const batchId = crypto.randomUUID();
    const events: SecurityNotification[] = [];
    const createdAt = new Date().toISOString();
    const outcome = await db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, true, true);
      if (!authz.ok) return "revoked";
      if (own.way.kind === "recovery_code") {
        await q(
          "update mecha_auth.recovery_code set revoked_at = now() where user_id = $1::uuid and revoked_at is null and id <> $2",
          [own.user.id, own.way.codeId],
        );
      } else {
        await q(
          "update mecha_auth.recovery_code set revoked_at = now() where user_id = $1::uuid and revoked_at is null",
          [own.user.id],
        );
      }
      for (const hash of hashes) {
        await q(
          "insert into mecha_auth.recovery_code (id, user_id, batch_id, code_hash) values ($1, $2::uuid, $3::uuid, $4)",
          [randomToken(16), own.user.id, batchId, hash],
        );
      }
      events.push(
        await recordEvent(q, own.user.id, "recovery_codes_generated", RISC_RECOVERY_CHANGED, own.way, {
          batchId,
          count: codes.length,
        }),
      );
      await completeRecovery(q, own.user.id, authz.readyRecoveryId, own.way, events);
      return "generated";
    });
    if (outcome === "revoked") return jsonError(401, "not signed in");
    await dispatchNotifications(events);
    return json(200, { codes, total: codes.length, remaining: codes.length, createdAt });
  }

  /** Revoke all recovery codes for this account and invalidate active
   * recovery-code sessions on their next exchange. */
  async function revokeRecoveryCodes(req: Request): Promise<Response> {
    const own = await owner(req, true, 403, true);
    if (own instanceof Response) return own;
    const events: SecurityNotification[] = [];
    const outcome = await db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, true, true);
      if (!authz.ok) return "revoked";
      await q(
        "update mecha_auth.recovery_code set revoked_at = now() where user_id = $1::uuid and revoked_at is null",
        [own.user.id],
      );
      events.push(await recordEvent(q, own.user.id, "recovery_codes_revoked", RISC_RECOVERY_CHANGED, own.way));
      await completeRecovery(q, own.user.id, authz.readyRecoveryId, own.way, events);
      return "revoked_codes";
    });
    if (outcome === "revoked") return jsonError(401, "not signed in");
    await dispatchNotifications(events);
    return json(200, { revoked: true });
  }

  /** Redeem one single-use recovery code to establish a session. Never grants
   * `phr`/`mfa`, so an account holding a passkey still completes delayed
   * recovery before altering ways. */
  async function recoveryCodeSignIn(req: Request): Promise<Response> {
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== cfg.origin(req)) return jsonError(403, "another origin");
    const subject = await subjectOf(req);
    if (subject === "refused") return jsonError(401, "invalid token");
    const hinted = subject.claims !== null && isGuest(subject.claims) ? subject.claims.sub as string : null;
    const body = await readBody(req);
    if (!body || typeof body.code !== "string") return jsonError(400, "recovery code required");
    const proof = recoveryCodeProof(now());
    const normalized = normalizeRecoveryCode(body.code);
    if (normalized.length < 8) return jsonError(401, "invalid recovery code");
    const codeHash = await hashRecoveryCode(normalized);
    const events: SecurityNotification[] = [];
    const redeemed = await db.tx(async (q) => {
      const [row] = await q(
        `update mecha_auth.recovery_code set used_at = now()
           where code_hash = $1 and used_at is null and revoked_at is null
           returning id, user_id`,
        [codeHash],
      );
      if (!row) return null;
      const userId = row.user_id as string;
      const [u] = await q("select handle from app_user where id = $1::uuid", [userId]);
      if (!u) return null;
      // Refused, the code stays unspent with the rollback.
      await admit(userId, proof, q);
      const [rem] = await q(
        `select count(*)::int as remaining from mecha_auth.recovery_code
           where user_id = $1::uuid and used_at is null and revoked_at is null`,
        [userId],
      );
      const way: Way = { kind: "recovery_code", codeId: row.id as string };
      const remaining = Number(rem?.remaining ?? 0);
      events.push(await recordEvent(q, userId, "recovery_code_used", RISC_RECOVERY_CHANGED, way, { remaining }));
      return { user: { id: userId, handle: u.handle as string }, way, remaining };
    });
    if (!redeemed) return jsonError(401, "invalid recovery code");
    await dispatchNotifications(events);
    if (hinted !== null && hinted !== redeemed.user.id) {
      const { cookies, offer } = await device.held(req, redeemed.user.id, redeemed.way, proof);
      return json(409, { error: "login_required", user: { handle: redeemed.user.handle }, offer }, cookies);
    }
    return json(
      200,
      {
        ...(await sessionFor(redeemed.user, proof, redeemed.way, body.refresh === true)),
        user: redeemed.user,
        remaining: redeemed.remaining,
      },
      await device.signedIn(req, redeemed.user.id, redeemed.way, proof),
    );
  }

  /** Request delayed recovery of a strong-credential account from a recent
   * weaker way (e.g. recovery code or OIDC provider). Reserves the single-use
   * cancellation hash before delivering the notice so recipients can cancel
   * even while delivery is in flight, and activates the recovery window only
   * once delivery succeeds without an intervening cancellation. */
  async function requestDelayedRecovery(req: Request): Promise<Response> {
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    if (own.since === null || own.since < now() - RECENT_S) {
      return json(401, { error: "insufficient_user_authentication", max_age: RECENT_S });
    }
    const notify = cfg.recovery?.onSecurityEvent;
    if (!notify) {
      return jsonError(409, "delayed recovery requires a configured notification channel");
    }
    const recoveryId = randomToken(16);
    const eventId = randomToken(16);
    const cancelToken = randomToken(32);
    const cancelHash = await sha256url(cancelToken);
    const pre = await db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, false);
      if (!authz.ok) return { error: jsonError(401, "not signed in") };
      if (!(await activePasskey(q, own.user.id))) return { error: jsonError(409, "no passkey to recover") };
      if (freshPasskey(own)) return { error: jsonError(409, "already verified with passkey") };
      const linkRows = await q(
        `select provider, issuer, sub, email from mecha_auth.identity_link
           where user_id = $1::uuid order by created_at, provider`,
        [own.user.id],
      );
      const recipients = selectRecipients(
        linkRows.map((r) => ({
          provider: r.provider as string,
          issuer: r.issuer as string,
          sub: r.sub as string,
          email: (r.email as string | null) ?? null,
        })),
        own.way,
      );
      if (!recipients.some((rec) => rec.independent)) {
        return { error: jsonError(409, "delayed recovery requires an independent contactable way to cancel") };
      }
      await expirePendingRecovery(q, own.user.id);
      const [active] = await q(
        `select id from mecha_auth.pending_recovery
           where user_id = $1::uuid and cancelled_at is null and completed_at is null and expired_at is null`,
        [own.user.id],
      );
      if (active) return { error: jsonError(409, "recovery already pending") };
      await q(
        `insert into mecha_auth.pending_recovery
           (id, user_id, requested_by, session_binding, cancel_token_hash, notified_at, ready_at, expires_at)
           values ($1, $2::uuid, $3::text::jsonb, $4, $5, null, now() + make_interval(secs => $6), now() + interval '60 seconds')`,
        [recoveryId, own.user.id, JSON.stringify(own.way), own.binding, cancelHash, delaySeconds],
      );
      return { recipients };
    });
    if ("error" in pre && pre.error) return pre.error;

    const notification = await buildNotification(
      db.query,
      own.user.id,
      "recovery_requested",
      RISC_RECOVERY_CHANGED,
      own.way,
      { recoveryId, delaySeconds },
      cancelToken,
      pre.recipients,
      eventId,
    );
    try {
      await notify(notification);
    } catch (err) {
      await db.query(
        `delete from mecha_auth.pending_recovery where id = $1 and notified_at is null and cancelled_at is null`,
        [recoveryId],
      );
      const msg = err instanceof Error ? err.message : String(err);
      cfg.log?.(`security notification ${eventId} (recovery_requested) delivery failed: ${msg}`);
      return jsonError(503, "could not send recovery notification");
    }

    const notifiedIndependent = new Set(pre.recipients.filter((r) => r.independent).map((r) => r.email));
    const outcome = await db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, false);
      if (!authz.ok) {
        await q(`delete from mecha_auth.pending_recovery where id = $1 and notified_at is null and cancelled_at is null`, [recoveryId]);
        return { error: jsonError(401, "not signed in") };
      }
      if (!(await activePasskey(q, own.user.id))) {
        await q(`delete from mecha_auth.pending_recovery where id = $1 and notified_at is null and cancelled_at is null`, [recoveryId]);
        return { error: jsonError(409, "no passkey to recover") };
      }
      if (freshPasskey(own)) {
        await q(`delete from mecha_auth.pending_recovery where id = $1 and notified_at is null and cancelled_at is null`, [recoveryId]);
        return { error: jsonError(409, "already verified with passkey") };
      }
      const currentRows = await q(
        `select provider, issuer, sub, email from mecha_auth.identity_link
           where user_id = $1::uuid order by created_at, provider`,
        [own.user.id],
      );
      const currentRecipients = selectRecipients(
        currentRows.map((r) => ({
          provider: r.provider as string,
          issuer: r.issuer as string,
          sub: r.sub as string,
          email: (r.email as string | null) ?? null,
        })),
        own.way,
      );
      if (!currentRecipients.some((rec) => rec.independent && notifiedIndependent.has(rec.email))) {
        await q(`delete from mecha_auth.pending_recovery where id = $1 and notified_at is null and cancelled_at is null`, [recoveryId]);
        return { error: jsonError(409, "delayed recovery requires an independent contactable way to cancel") };
      }
      const [activated] = await q(
        `update mecha_auth.pending_recovery
            set notified_at = now(),
                ready_at = now() + make_interval(secs => $2),
                expires_at = now() + make_interval(secs => $3)
          where id = $1 and notified_at is null and cancelled_at is null and completed_at is null and expired_at is null
          returning id, ready_at, expires_at, (ready_at <= now()) as ready`,
        [recoveryId, delaySeconds, delaySeconds + windowSeconds],
      );
      if (!activated) return { error: jsonError(409, "recovery was cancelled") };
      await recordEvent(
        q,
        own.user.id,
        "recovery_requested",
        RISC_RECOVERY_CHANGED,
        own.way,
        { recoveryId, delaySeconds },
        cancelToken,
        pre.recipients,
        true,
        eventId,
      );
      return {
        id: activated.id as string,
        readyAt: new Date(activated.ready_at as string).toISOString(),
        expiresAt: new Date(activated.expires_at as string).toISOString(),
        ready: Boolean(activated.ready),
      };
    });
    if ("error" in outcome && outcome.error) return outcome.error;
    return json(201, outcome);
  }

  /** Cancel an active pending recovery via a bound notification token or any
   * standing session for that account (even a stale one). */
  async function cancelDelayedRecovery(req: Request): Promise<Response> {
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== cfg.origin(req)) return jsonError(403, "another origin");
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const token = typeof body.token === "string" && body.token.length > 0 ? body.token : null;
    const events: SecurityNotification[] = [];
    if (token !== null) {
      const tokenHash = await sha256url(token);
      const cancelled = await db.tx(async (q) => {
        const [found] = await q(
          `select id, user_id from mecha_auth.pending_recovery
             where cancel_token_hash = $1 and cancelled_at is null and completed_at is null
               and expired_at is null and expires_at > now()`,
          [tokenHash],
        );
        if (!found) return null;
        await q("select pg_advisory_xact_lock(hashtext($1))", [`mecha auth: ways ${found.user_id}`]);
        const [updated] = await q(
          `update mecha_auth.pending_recovery
              set cancelled_at = now(), cancelled_by = '{"kind":"token"}'::jsonb
            where id = $1 and cancelled_at is null and completed_at is null and expired_at is null and expires_at > now()
            returning id, user_id`,
          [found.id],
        );
        if (!updated) return null;
        events.push(
          await recordEvent(q, updated.user_id as string, "recovery_cancelled", RISC_RECOVERY_CHANGED, null, {
            recoveryId: updated.id,
            via: "token",
          }),
        );
        return updated.id as string;
      });
      if (!cancelled) return jsonError(404, "no active recovery");
      await dispatchNotifications(events);
      return json(200, { cancelled: true, id: cancelled });
    }
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    const cancelled = await db.tx(async (q) => {
      const authz = await authorize(q, own.user.id, own, false);
      if (!authz.ok) return "revoked";
      const [updated] = await q(
        `update mecha_auth.pending_recovery
            set cancelled_at = now(), cancelled_by = $2::text::jsonb
          where user_id = $1::uuid and cancelled_at is null and completed_at is null
            and expired_at is null and expires_at > now()
          returning id`,
        [own.user.id, JSON.stringify(own.way)],
      );
      if (!updated) return null;
      events.push(
        await recordEvent(q, own.user.id, "recovery_cancelled", RISC_RECOVERY_CHANGED, own.way, {
          recoveryId: updated.id,
          via: "session",
        }),
      );
      return updated.id as string;
    });
    if (cancelled === "revoked") return jsonError(401, "not signed in");
    if (!cancelled) return jsonError(404, "no active recovery");
    await dispatchNotifications(events);
    return json(200, { cancelled: true, id: cancelled });
  }

  /** Not now: asked again after a day, two, four, … up to LATER_MAX_DAYS. */
  async function later(req: Request): Promise<Response> {
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    await db.query(
      `update mecha_auth.account_recovery set declines = declines + 1,
         ask_after = now() + make_interval(days => power(2, least(declines, $2))::int)
         where user_id = $1::uuid`,
      [own.user.id, LATER_MAX_EXP],
    );
    return json(200, { later: true });
  }

  /** A passkey's creation options for the account, its own passkeys
   * excluded so an authenticator holding one makes no second. */
  async function addPasskeyStart(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    const own = await owner(req, true, 403, true);
    if (own instanceof Response) return own;
    const held = await db.query("select id from mecha_auth.webauthn_credential where user_id = $1::uuid", [own.user.id]);
    const rpId = cfg.rpId(req);
    const options = await generateRegistrationOptions({
      rpName: rpId,
      rpID: rpId,
      userName: nameOf(own.user.handle),
      userDisplayName: nameOf(own.user.handle),
      userID: enc.encode(own.user.id),
      excludeCredentials: held.map((r) => ({ id: r.id as string })),
      authenticatorSelection: { residentKey: "required", userVerification: "required" },
    });
    const state = await sign({ purpose: "add-passkey", userId: own.user.id, challenge: options.challenge, exp: now() + STATE_TTL_S });
    return json(200, { ...options, state });
  }

  async function addPasskeyVerify(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    const own = await owner(req, true, 403, true);
    if (own instanceof Response) return own;
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const st = await readState(body, "add-passkey");
    if (!st) return jsonError(401, "invalid state");
    if (st.userId !== own.user.id) return jsonError(409, "this device signed in to another account since");
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        // deno-lint-ignore no-explicit-any
        response: body.response as any,
        expectedChallenge: st.challenge as string,
        expectedOrigin: cfg.ceremonyOrigins(req),
        expectedRPID: cfg.rpId(req),
        requireUserVerification: true,
      });
    } catch {
      return jsonError(401, "registration verification failed");
    }
    if (!verification.verified || !verification.registrationInfo) return jsonError(401, "registration verification failed");
    const { credentialID, credentialPublicKey, counter } = verification.registrationInfo;
    const events: SecurityNotification[] = [];
    const made = await db.tx(async (q) => {
      if (!(await spend(q, st.challenge as string, st.exp as number))) return "replayed";
      const authz = await authorize(q, own.user.id, own, true, true);
      if (!authz.ok) return "revoked";
      await q(
        "insert into mecha_auth.webauthn_credential (id, user_id, public_key, counter) values ($1, $2::uuid, $3::bytea, $4)",
        [credentialID, own.user.id, credentialPublicKey, counter],
      );
      events.push(
        await recordEvent(q, own.user.id, "credential_added", CAEP_CREDENTIAL_CHANGE, own.way, {
          credentialType: "webauthn",
          credentialId: credentialID,
        }),
      );
      await completeRecovery(q, own.user.id, authz.readyRecoveryId, own.way, events);
      return "made";
    });
    if (made === "replayed") return jsonError(401, "registration verification failed");
    if (made === "revoked") return jsonError(401, "not signed in");
    await dispatchNotifications(events);
    return json(200, { added: true, passkey: passkeyOf(req, own.user.id) });
  }

  /** The account a provider's way is added to, and the way that authorizes
   * it (oidc.ts). */
  async function adding(req: Request): Promise<{ owner: string } & Authority | Response> {
    const own = await owner(req, true, 403, true);
    return own instanceof Response ? own : { owner: own.user.id, way: own.way, since: own.since, proof: own.proof, binding: own.binding };
  }

  // --- Refresh tokens: a native host's renewal ----------------------------
  //
  // A browser renews by its HttpOnly cookie, so only a native host, which has
  // none, asks for one (`refresh: true`). A family is the sign-in's: it keeps
  // the way and proof, renews only while the way stands, and a token spent
  // twice revokes it.

  async function issueRefreshToken(userId: string, proof: Proof, way: Way): Promise<string> {
    const raw = randomToken(32);
    await db.query(
      `insert into mecha_auth.auth_refresh_token (token_hash, user_id, family_id, proof, way, expires_at)
         values ($1, $2::uuid, $3::uuid, $4::text::jsonb, $5::text::jsonb, now() + make_interval(secs => $6))`,
      [await sha256url(raw), userId, crypto.randomUUID(), JSON.stringify(proof), JSON.stringify(way), REFRESH_TOKEN_TTL_S],
    );
    return raw;
  }

  /** A session, and for a native host the refresh token that renews it. */
  const sessionFor = async (user: Person, proof: Proof, way: Way, native: boolean) => ({
    token: await issueUserToken(user, proof),
    ...(native ? { refresh_token: await issueRefreshToken(user.id, proof, way) } : {}),
  });
  const nativeSession = (user: Person, proof: Proof, way: Way) =>
    sessionFor(user, proof, way, true) as Promise<{ token: string; refresh_token: string }>;

  async function refresh(req: Request): Promise<Response> {
    const body = await readBody(req);
    if (!body || typeof body.refresh_token !== "string" || body.refresh_token === "") {
      return jsonError(400, "refresh_token required");
    }
    const hash = await sha256url(body.refresh_token);
    const nextRaw = randomToken(32);
    const nextHash = await sha256url(nextRaw);
    const rotated = await db.tx(async (q) => {
      const [found] = await q("select family_id from mecha_auth.auth_refresh_token where token_hash = $1", [hash]);
      if (!found) return null;
      // A family rotates and is revoked one statement at a time, so a replay
      // revokes every token the family has, its newest included.
      await q("select pg_advisory_xact_lock(hashtext($1))", [`mecha auth: refresh ${found.family_id}`]);
      const [row] = await q(
        `select user_id, family_id, proof, way, expires_at <= now() as expired, replaced_by, revoked_at
           from mecha_auth.auth_refresh_token where token_hash = $1`,
        [hash],
      );
      if (row.replaced_by !== null) {
        await q("update mecha_auth.auth_refresh_token set revoked_at = coalesce(revoked_at, now()) where family_id = $1::uuid", [row.family_id]);
        return null;
      }
      if (row.revoked_at !== null || row.expired || row.proof === null || row.way === null) return null;
      await admit(row.user_id as string, row.proof as Proof, q);
      await q("update mecha_auth.auth_refresh_token set replaced_by = $1 where token_hash = $2", [nextHash, hash]);
      await q(
        `insert into mecha_auth.auth_refresh_token (token_hash, user_id, family_id, proof, way, expires_at)
           values ($1, $2::uuid, $3::uuid, $4::text::jsonb, $5::text::jsonb, now() + make_interval(secs => $6))`,
        [nextHash, row.user_id, row.family_id, JSON.stringify(row.proof), JSON.stringify(row.way), REFRESH_TOKEN_TTL_S],
      );
      return { sub: row.user_id as string, proof: row.proof as Proof, way: row.way as Way };
    });
    if (rotated === null) return jsonError(401, "invalid refresh token");
    const who = await still(rotated.way, rotated.sub);
    if (who === null) return jsonError(401, "invalid refresh token");
    const [link] = rotated.way.kind === "provider"
      ? await db.query(
        `select name, email from mecha_auth.identity_link
           where user_id = $1::uuid and issuer = $2 and sub = $3
           order by (provider = $4) desc, created_at asc limit 1`,
        [rotated.sub, rotated.way.issuer, rotated.way.sub, rotated.way.provider],
      )
      : [];
    const user: Person = {
      id: rotated.sub,
      handle: who.handle,
      ...(link?.name ? { name: link.name as string } : {}),
      ...(link?.email ? { email: link.email as string } : {}),
    };
    return json(200, {
      token: await issueUserToken(user, rotated.proof),
      refresh_token: nextRaw,
      user: rotated.proof.acr === GUEST_ACR ? { id: user.id, handle: user.handle, guest: true } : user,
    });
  }

  // --- Passkeys -----------------------------------------------------------

  async function registerStart(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    if (passkeysStepUpOnly) return jsonError(403, PASSKEYS_STEP_UP_ONLY);
    if (cfg.passkeys === "enrolled") return jsonError(403, ENROLLED_ONLY);
    const subject = await subjectOf(req);
    if (subject === "refused") return jsonError(401, "invalid token");
    const claims = subject.claims;
    // Only a guest is promoted, keeping its handle and every row it wrote: a
    // passkey added to an account on the strength of a bearer token would
    // outlive the token and its sign-out. With no session, a new identity —
    // usernameless by doctrine: no identifier is ever collected.
    if (claims !== null && !isGuest(claims)) return jsonError(409, "already an account");
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const name = typeof body.name === "string" ? body.name : null;
    const promote = claims !== null;
    // The account the passkey is made under is fixed here, its id in the
    // passkey, so its handle is free before the ceremony starts: a new account
    // takes another id until it is.
    let userId = claims ? claims.sub as string : crypto.randomUUID();
    let handle = "";
    for (let attempt = 0; attempt < 3 && handle === ""; attempt++) {
      const named = name === null ? (claims ? claims.handle as string : guestHandle(userId)) : nameHandle(name, userId);
      if (named === null) return jsonError(400, NAME_EMPTY);
      const [taken] = await db.query(
        "select exists (select 1 from app_user where handle = $1 and id <> $2::uuid) as taken",
        [named, userId],
      );
      if (!taken.taken) handle = named;
      else if (promote) return jsonError(409, "name taken");
      else userId = crypto.randomUUID();
    }
    if (handle === "") return jsonError(500, "could not allocate identity");
    const rpId = cfg.rpId(req);
    const options = await generateRegistrationOptions({
      rpName: rpId,
      rpID: rpId,
      userName: nameOf(handle),
      userDisplayName: nameOf(handle),
      userID: enc.encode(userId),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    const state = await sign({ purpose: "register", handle, userId, promote, challenge: options.challenge, exp: now() + STATE_TTL_S });
    return json(200, { ...options, state });
  }

  async function registerVerify(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    if (passkeysStepUpOnly) return jsonError(403, PASSKEYS_STEP_UP_ONLY);
    if (cfg.passkeys === "enrolled") return jsonError(403, ENROLLED_ONLY);
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const st = await readState(body, "register");
    if (!st) return jsonError(401, "invalid state");
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        // deno-lint-ignore no-explicit-any
        response: body.response as any,
        expectedChallenge: st.challenge as string,
        expectedOrigin: cfg.ceremonyOrigins(req),
        expectedRPID: cfg.rpId(req),
        requireUserVerification: false,
      });
    } catch {
      return jsonError(401, "registration verification failed");
    }
    if (!verification.verified || !verification.registrationInfo) return jsonError(401, "registration verification failed");
    const { credentialID, credentialPublicKey, counter, userVerified } = verification.registrationInfo;
    const userId = st.userId as string;
    const handle = st.handle as string;
    const proof = passkeyProof(userVerified, now());
    await admit(userId, proof);
    // The challenge is spent with the account it makes, and outlives a
    // deletion of it: one answer makes one account, once.
    let made: "made" | "replayed" | "promoted";
    try {
      made = await db.tx(async (q) => {
        if (!(await spend(q, st.challenge as string, st.exp as number))) return "replayed";
        if (st.promote === true) {
          // A guest token that outlives its promotion is still a guest's, and
          // adds no second way in; racing promotions of one guest serialize on
          // it. The guest takes the name it was given with the passkey.
          if (!(await stillGuest(q, userId))) return "promoted";
          await q("update app_user set handle = $1 where id = $2::uuid", [handle, userId]);
        } else {
          await q("insert into app_user (id, handle) values ($1::uuid, $2)", [userId, handle]);
        }
        await q(
          "insert into mecha_auth.webauthn_credential (id, user_id, public_key, counter) values ($1, $2::uuid, $3::bytea, $4)",
          [credentialID, userId, credentialPublicKey, counter],
        );
        return "made";
      });
    } catch (e) {
      // Free when the ceremony started, taken since.
      if (unique(e)) return jsonError(409, "name taken");
      throw e;
    }
    if (made === "replayed") return jsonError(401, "registration verification failed");
    if (made === "promoted") return jsonError(409, "already an account");
    const user = { id: userId, handle };
    const way: Way = { kind: "passkey", credential: credentialID };
    return json(200, { ...(await sessionFor(user, proof, way, body.refresh === true)), user, passkey: passkeyOf(req, userId) }, await device.signedIn(req, userId, way, proof));
  }

  async function loginStart(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    if (passkeysStepUpOnly) return jsonError(403, PASSKEYS_STEP_UP_ONLY);
    // Usernameless by doctrine: allowCredentials is empty so the authenticator
    // surfaces its discoverable (resident) credentials for this RP.
    const options = await generateAuthenticationOptions({ rpID: cfg.rpId(req), allowCredentials: [] });
    const state = await sign({ purpose: "login", challenge: options.challenge, exp: now() + STATE_TTL_S });
    return json(200, { ...options, state });
  }

  const admin = cfg.admin;
  if (admin && (!Array.isArray(admin.emails) || admin.emails.some((email) => typeof email !== "string" || !/^[^\s@]+@[^\s@]+$/.test(email)) ||
    !admin.membership || Object.values(admin.membership).length !== 3 ||
    ![admin.membership.table, admin.membership.group, admin.membership.user].every((name) => typeof name === "string" && /^[a-z_][a-z0-9_]*$/.test(name)) ||
    admin.membership.group === admin.membership.user ||
    (admin.flags !== undefined && typeof admin.flags !== "boolean") ||
    (admin.conversions !== undefined && typeof admin.conversions !== "boolean"))) throw new Error("invalid Admin policy");

  const adminEmails = JSON.stringify(admin?.emails.map((email) => email.toLowerCase()) ?? []);
  // Whose verified address an operator's link may carry: the email broker's,
  // and whoever signs Google in, Google itself or the identity broker in its
  // place. oidc.ts stores an address only where the issuer marks it verified.
  const adminIssuers = JSON.stringify([...new Set(
    [cfg.providers.email, cfg.providers.google].filter((p) => p !== undefined).map((p) => p.issuer),
  )]);
  /** The operator this session signs in, enrolled on its first visit; a
   * revoked membership stays revoked. A recovery code restores ways in and
   * opens nothing else. */
  async function operator(req: Request): Promise<User | Response> {
    if (!admin) return jsonError(404, "Admin is not configured");
    const own = await owner(req, false, 401);
    if (own instanceof Response) return own;
    if (own.way.kind === "recovery_code") return jsonError(403, "not an app administrator");
    const { table, group, user } = admin.membership;
    const admitted = await db.tx(async (q) => {
      // Serialized with the account's credential changes, which unlink addresses.
      if (!(await authorizedBy(q, own.user.id, own, false))) return false;
      const [facts] = await q(`select
        exists (select 1 from mecha_auth.identity_link where user_id = $1::uuid
          and issuer in (select jsonb_array_elements_text($4::text::jsonb))
          and lower(email) in (select jsonb_array_elements_text($2::text::jsonb))) as eligible,
        exists (select 1 from public."${table}" where "${group}" = $3 and "${user}" = $1::uuid) as member,
        exists (select 1 from mecha_auth.admin_enrollment where user_id = $1::uuid) as enrolled`,
        [own.user.id, adminEmails, ADMIN_GROUP, adminIssuers]);
      if (!facts.eligible) return false;
      if (facts.enrolled) return facts.member === true;
      await q("insert into mecha_auth.admin_enrollment(user_id) values ($1::uuid)", [own.user.id]);
      if (!facts.member) await q(`insert into public."${table}" ("${group}", "${user}") values ($1, $2::uuid)`, [ADMIN_GROUP, own.user.id]);
      return true;
    });
    return admitted ? own.user : jsonError(403, "not an app administrator");
  }
  async function adminAccess(req: Request): Promise<Response> {
    const op = await operator(req);
    if (op instanceof Response) return op;
    return json(200, { user: { id: op.id }, asOf: new Date(now() * 1000).toISOString() });
  }

  /** Per UTC day, conversion name and destination, how many reports stand in
   * each status, a sent one the airlock skipped as `skipped:<reason>`. */
  async function adminConversions(req: Request): Promise<Response> {
    const op = await operator(req);
    if (op instanceof Response) return op;
    const body = await readBody(req);
    const from = utcDay(body?.from), to = utcDay(body?.to);
    if (from === null || to === null || to < from || (to - from) / DAY_MS >= ADMIN_MAX_DAYS) {
      return jsonError(400, `from and to are YYYY-MM-DD days, from first, at most ${ADMIN_MAX_DAYS} days`);
    }
    const window = { from: body!.from as string, to: body!.to as string };
    if (!admin!.conversions) return json(200, { ...window, rows: [] });
    const rows = await db.tx(async (q) => {
      await q("set transaction read only");
      return await q(`select day, name, destination, status, count(*)::int as count from (
          select to_char(c.at at time zone 'UTC', 'YYYY-MM-DD') as day, c.name::text as name, d.destination,
            case when d.status = 'sent' and l.outcome->'data'->>'skipped' is not null
              then 'skipped:' || (l.outcome->'data'->>'skipped') else d.status::text end as status
          from public.conversion c
          cross join lateral (values ('google', c.google_status, 'conversion-google-ads'), ('meta', c.meta_status, 'conversion-meta'))
            as d(destination, status, effect)
          left join airlock.external_effect_ledger l on l.key = d.effect || ':' || c.id::text
          where d.status is not null
            and c.at >= ($1::date)::timestamp at time zone 'UTC' and c.at < ($2::date + 1)::timestamp at time zone 'UTC'
        ) reports
        group by day, name, destination, status
        order by day, name collate "C", destination, status collate "C"`, [window.from, window.to]);
    });
    return json(200, {
      ...window,
      rows: rows.map((r) => ({ day: r.day, name: r.name, destination: r.destination, status: r.status, count: r.count })),
    });
  }

  async function drainFlagEvents() {
    if (!admin?.flags) return;
    const publish = cfg.publishFlagEvent;
    if (!publish) throw new Error("flag audit delivery is missing");
    // Delivery is at least once. Readers deduplicate the committed message id.
    for (const pending of await db.query("select id, event from pronto_flags.pending_events order by id")) {
      await publish(pending.event as Row);
      await db.query("delete from pronto_flags.pending_events where id = $1", [pending.id]);
    }
  }

  async function adminFlags(req: Request): Promise<Response> {
    const op = await operator(req);
    if (op instanceof Response) return op;
    if (!admin?.flags) return json(200, { rows: [] });
    const body = await readBody(req);
    if (!body) return jsonError(400, "expected a JSON object");
    if (Object.keys(body).length > 0) {
      const { key, variant, value } = body;
      const editValue = Object.hasOwn(body, "value");
      if (typeof key !== "string" || Object.keys(body).length !== (editValue ? 3 : 2) ||
          (typeof variant !== "string" && (editValue || variant !== null))) {
        return jsonError(400, editValue
          ? "expected key, a variant name, and its value or null to clear"
          : "expected key and a variant name or null to clear the selection");
      }
      const refusal = await db.tx(async (q) => {
        const [row] = await q(`select deployment_default, override_variant,
          definition->'variants' ? $2::text as valid,
          definition->'variants'->$2::text as declared_value, value_overrides->$2::text as saved_value,
          jsonb_typeof(definition->'variants'->$2::text) = jsonb_typeof($3::text::jsonb) as compatible from pronto_flags.definitions where key = $1 for update`, [key, variant, JSON.stringify(value ?? null)]);
        if (!row) return jsonError(404, "unknown flag");
        if (variant !== null && !row.valid) return jsonError(400, "unknown variant");
        let change;
        if (editValue) {
          if (value !== null && !row.compatible) return jsonError(400, "value must match the declared variant type");
          const updated = await q(`update pronto_flags.definitions set value_overrides =
            case when $3::text::jsonb = 'null' then value_overrides - $2::text
              else value_overrides || jsonb_build_object($2::text, $3::text::jsonb) end,
            changed_at = transaction_timestamp() where key = $1
            and case when $3::text::jsonb = 'null' then value_overrides ? $2::text
              else coalesce(value_overrides->$2::text, definition->'variants'->$2::text) is distinct from $3::text::jsonb end
            returning key`,
            [key, variant, JSON.stringify(value)]);
          if (!updated.length) return;
          change = { variant, from: row.saved_value ?? row.declared_value, to: value ?? row.declared_value, cleared: value === null };
        } else {
          if (row.override_variant === variant) return;
          await q("update pronto_flags.definitions set override_variant = $2, changed_at = transaction_timestamp() where key = $1", [key, variant]);
          change = { from: row.override_variant ?? row.deployment_default, to: variant ?? row.deployment_default, override: variant };
        }
        const event = {
          message_id: crypto.randomUUID(), type: "track", name: "flag_override", anonymous_id: op.id,
          user_id: op.id, at: new Date(now() * 1000).toISOString(),
          properties: { flag: key, ...change, operator: op.id },
        };
        // One large variant must not block audit delivery for every later flip.
        await q(`with fields as (
            select key, value, convert_to(value::text, 'UTF8') as bytes
            from jsonb_each(($2::text::jsonb)->'properties')
          ), compact as (
            select jsonb_object_agg(
              case when octet_length(bytes) > 8192 then key || '_digest' else key end,
              case when octet_length(bytes) > 8192 then jsonb_build_object(
                'sha256', encode(sha256(bytes), 'hex'), 'bytes', octet_length(bytes))
                else value end) as properties from fields
          )
          insert into pronto_flags.pending_events(id, event)
          select $1, jsonb_set($2::text::jsonb, '{properties}', properties) from compact`,
          [event.message_id, JSON.stringify(event)]);
        await cfg.armFlagAudit?.();
      });
      if (refusal) return refusal;
    }
    const rows = await db.query(`select key, definition->>'defaultVariant' as declared, deployment_default, override_variant,
      definition->'variants' as declared_values, value_overrides,
      to_jsonb(array(select jsonb_object_keys(definition->'variants') order by 1)) as variants
      from pronto_flags.definitions order by changed_at desc, key`);
    return json(200, { rows });
  }

  async function stepUpCheck(req: Request): Promise<Response> {
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    const body = await readBody(req);
    if (body && body.maxAge === undefined) body.maxAge = "10m";
    if (!body || !["recent", "strong"].includes(body.level as string) ||
      typeof body.maxAge !== "string" || !/^[1-9][0-9]*(s|m)$/.test(body.maxAge)) return jsonError(400, "invalid step-up policy");
    const age = Number(body.maxAge.slice(0, -1)) * (body.maxAge.endsWith("m") ? 60 : 1);
    if (!Number.isSafeInteger(age)) return jsonError(400, "invalid step-up policy");
    const proof = own.proof;
    if (proof.acr === GUEST_ACR || !proof.amr?.includes("mfa") ||
      (body.level === "strong" && (own.way.kind !== "passkey" || proof.acr !== "phr")) || typeof proof.auth_time !== "number" ||
      proof.auth_time > now() || proof.auth_time < now() - age) {
      return json(401, { error: "insufficient_user_authentication", level: body.level, maxAge: body.maxAge });
    }
    return json(200, { token: await issueUserToken(own.user, proof), user: own.user });
  }

  async function stepUpStart(req: Request): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    const own = await owner(req, false);
    if (own instanceof Response) return own;
    const keys = await db.query("select id from mecha_auth.webauthn_credential where user_id = $1::uuid order by id", [own.user.id]);
    if (keys.length === 0) return jsonError(409, "no passkey enrolled");
    const options = await generateAuthenticationOptions({
      rpID: cfg.rpId(req),
      allowCredentials: keys.map((key) => ({ id: key.id as string })),
      userVerification: "required",
    });
    const state = await sign({ purpose: "step-up", userId: own.user.id, session: own.binding, challenge: options.challenge, exp: now() + STATE_TTL_S });
    return json(200, { ...options, state });
  }

  async function loginVerify(req: Request, stepUp = false): Promise<Response> {
    if (passkeysOff) return jsonError(403, PASSKEYS_OFF);
    if (!stepUp && passkeysStepUpOnly) return jsonError(403, PASSKEYS_STEP_UP_ONLY);
    // A guest signs in with its token, so a passkey that is another account's
    // is OpenID Connect's `login_required` rather than a silent switch.
    const subject = await subjectOf(req);
    if (subject === "refused") return jsonError(401, "invalid token");
    const hinted = subject.claims !== null && isGuest(subject.claims) ? subject.claims.sub as string : null;
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const st = await readState(body, stepUp ? "step-up" : "login");
    if (!st) return jsonError(401, "invalid state");
    const own = stepUp ? await owner(req, false) : null;
    if (own instanceof Response) return own;
    if (own && (st.userId !== own.user.id || st.session !== own.binding)) return jsonError(401, "another session");
    const response = body.response as { id?: string } | undefined;
    if (!response || typeof response.id !== "string") return jsonError(401, "authentication verification failed");
    // The credential identifies the user (resident key).
    const [cred] = await db.query(
      `select c.id, c.public_key, c.counter, c.user_id, u.handle
         from mecha_auth.webauthn_credential c join app_user u on u.id = c.user_id where c.id = $1`,
      [response.id],
    );
    if (!cred || (own && cred.user_id !== own.user.id)) return json(401, { error: "authentication verification failed", unknownCredential: true });
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        // deno-lint-ignore no-explicit-any
        response: body.response as any,
        expectedChallenge: st.challenge as string,
        expectedOrigin: cfg.ceremonyOrigins(req),
        expectedRPID: cfg.rpId(req),
        requireUserVerification: stepUp,
        authenticator: {
          credentialID: cred.id as string,
          credentialPublicKey: new Uint8Array(cred.public_key as Uint8Array),
          counter: Number(cred.counter),
        },
      });
    } catch {
      return jsonError(401, "authentication verification failed");
    }
    if (!verification.verified) return jsonError(401, "authentication verification failed");
    const { newCounter, userVerified } = verification.authenticationInfo;
    // The challenge is spent, and the counter only climbs: an answer replayed,
    // or a cloned authenticator's behind the original, signs nobody in. A
    // synced passkey's counter stays 0, and 0 never follows a count.
    const spent = await db.tx(async (q) => {
      if (own && !(await authorizedBy(q, own.user.id, own, false))) return false;
      if (!(await spend(q, st.challenge as string, st.exp as number))) return false;
      const counted = await q(
        `update mecha_auth.webauthn_credential set counter = $1
           where id = $2 and (counter < $1 or ($1 = 0 and counter = 0)) returning 1`,
        [newCounter, cred.id],
      );
      if (counted.length === 1) return true;
      throw new CounterBehind();
    }).catch((e) => {
      if (e instanceof CounterBehind) return false;
      throw e;
    });
    if (!spent) return jsonError(401, "authentication verification failed");
    const user = { id: cred.user_id as string, handle: cred.handle as string };
    const proof = passkeyProof(userVerified, now());
    await admit(user.id, proof);
    const way: Way = { kind: "passkey", credential: cred.id as string };
    // The account is held with the refusal: the passkey is proven, and
    // switching to it at /auth/session/switch needs no second ceremony.
    if (hinted !== null && hinted !== user.id) {
      const { cookies, offer } = await device.held(req, user.id, way, proof);
      return json(409, { error: "login_required", user: { handle: user.handle }, offer }, cookies);
    }
    return json(200, { ...(await sessionFor(user, proof, way, body.refresh === true)), user, passkey: passkeyOf(req, user.id) }, await device.signedIn(req, user.id, way, proof));
  }

  // --- Guests, names, and the account itself ------------------------------

  async function guest(req: Request): Promise<Response> {
    const proof = guestProof(now());
    if (admittedGuests) return await recognisableGuest(req, proof);
    await admit(null, proof);
    // Any origin may mint a guest for its own token; only the door's own is
    // given this browser's cookie (session.ts), and only when it asks: a page
    // minting ahead of the reader (`cookie: false`) adopts the guest once it
    // keeps it, so a sign-in finished first is not replaced by a mint landing
    // after. A guest's name is drawn from its id, so a name another account
    // holds is a draw of another id.
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = crypto.randomUUID();
      try {
        const [row] = await db.query("insert into app_user (id, handle) values ($1::uuid, $2) returning handle", [id, guestHandle(id)]);
        const user = { id, handle: row.handle as string };
        const way: Way = { kind: "guest" };
        // A guest is told so: it is the one session a passkey or provider can still promote.
        const cookies = body.cookie === false ? [] : await device.signedIn(req, id, way, proof);
        return json(200, { ...(await sessionFor(user, proof, way, body.refresh === true)), user: { ...user, guest: true } }, cookies);
      } catch (e) {
        if (!unique(e)) throw e;
      }
    }
    return jsonError(500, "could not allocate identity");
  }

  /** Under `admissionGuests`, a guest for a client that is no browser (a
   * paired device, a kiosk, a guest an owner invites). A `claim` in the mint's
   * body (a code the owner's app handed out) is shown to `admit_session` with
   * the new account, once, so the app can recognise the guest at its mint;
   * otherwise it is minted unadmitted,
   * with no cookie, its session and refresh token useless until
   * `admit_session` admits its account. Mints are limited per address, and
   * each sweeps the guests never admitted past their time. */
  async function recognisableGuest(req: Request, proof: Proof): Promise<Response> {
    if (!guestMints(clientAddress(req))) return jsonError(429, "too many guests from this address");
    const body = await readBody(req);
    if (!body) return jsonError(400, "invalid json body");
    const claim = body.claim;
    if (claim !== undefined && (typeof claim !== "string" || claim.length === 0 || claim.length > 256)) return jsonError(400, "claim must be a string of at most 256 characters");
    await sweepGuests();
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = crypto.randomUUID();
      try {
        const user = await db.tx(async (q) => {
          const [row] = await q("insert into app_user (id, handle) values ($1::uuid, $2) returning handle", [id, guestHandle(id)]);
          await q("insert into mecha_auth.guest_admission (user_id) values ($1::uuid)", [id]);
          return { id, handle: row.handle as string };
        });
        const way: Way = { kind: "guest" };
        const token = await sign(sessionClaims(STACK_ISSUER, user, proof, now() + USER_TOKEN_TTL_S));
        const refresh = body.refresh === true ? { refresh_token: await issueRefreshToken(user.id, proof, way) } : {};
        return json(200, { token, ...refresh, user: { ...user, guest: true }, admitted: await admitted(user.id, proof, db.query, claim as string | undefined) });
      } catch (e) {
        if (!unique(e)) throw e;
      }
    }
    return jsonError(500, "could not allocate identity");
  }

  /** Deletes guests minted under `admissionGuests` that admission never
   * admitted, `guestTtl` after their mint; a few at a time, each alone, so
   * one an app's rows still hold is skipped rather than failing the mint. */
  async function sweepGuests(limit = 20): Promise<number> {
    const stale = await db.query(
      `select user_id from mecha_auth.guest_admission
         where admitted_at is null and minted_at < now() - make_interval(secs => $1)
         order by minted_at limit $2`,
      [guestTtl, limit],
    );
    let swept = 0;
    for (const { user_id } of stale) {
      try {
        await db.tx(async (q) => {
          if (!(await stillGuest(q, user_id as string))) {
            await q("delete from mecha_auth.guest_admission where user_id = $1::uuid", [user_id]);
            return;
          }
          await q("delete from app_user where id = $1::uuid", [user_id]);
        });
        swept++;
      } catch (e) {
        (cfg.log ?? console.error)(`guest sweep: ${user_id} kept: ${e instanceof Error ? e.message : e}`);
      }
    }
    return swept;
  }

  /** The session's account called by another name: the handle's name part
   * changes, its suffix stays, and the session is issued again as it was
   * signed in and until it was to end, so renaming renews nothing. A guest is
   * renamed as a person is, while it is still a guest: its token outlives a
   * promotion and is no way into the account it became. */
  async function rename(req: Request): Promise<Response> {
    const subject = await subjectOf(req);
    if (subject === "refused" || subject.claims === null) return jsonError(401, "invalid token");
    const claims = subject.claims;
    const body = await readBody(req);
    if (!body || typeof body.name !== "string") return jsonError(400, "name required");
    const id = claims.sub as string;
    const handle = nameHandle(body.name, id);
    if (handle === null) return jsonError(400, NAME_EMPTY);
    let renamed;
    try {
      renamed = await db.tx(async (q) => {
        if (isGuest(claims) && !(await stillGuest(q, id))) return "promoted";
        return (await q("update app_user set handle = $1 where id = $2::uuid returning 1", [handle, id])).length;
      });
    } catch (e) {
      if (unique(e)) return jsonError(409, "name taken");
      throw e;
    }
    if (renamed === "promoted") return jsonError(409, "already an account");
    if (renamed === 0) return jsonError(401, "no such account");
    const user = {
      id,
      handle,
      ...(typeof claims.name === "string" ? { name: claims.name } : {}),
      ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    };
    const token = await issueUserToken(user, proofOf(claims), claims.exp as number);
    return json(200, { token, user: isGuest(claims) ? { ...user, guest: true } : user, passkey: passkeyOf(req, id) });
  }

  // The account and every row it owns, gone; the device signed out of it. A
  // guest's token deletes the guest alone: one that outlived its promotion is
  // no way into the account it became.
  async function deleteAccount(req: Request): Promise<Response> {
    const subject = await subjectOf(req);
    if (subject === "refused" || subject.claims === null) return jsonError(401, "invalid token");
    const claims = subject.claims;
    const id = claims.sub as string;
    const deleted = await db.tx(async (q) => {
      if (isGuest(claims) && !(await stillGuest(q, id))) return false;
      await q("delete from app_user where id = $1::uuid", [id]);
      return true;
    });
    if (!deleted) return jsonError(409, "already an account");
    return json(200, { deleted: true }, device.signedOut(req));
  }

  async function whoami(req: Request): Promise<Response> {
    const subject = await subjectOf(req);
    if (subject === "refused" || subject.claims === null) return jsonError(401, "invalid token");
    const claims = subject.claims;
    // A token outlives its account's deletion; the account does not.
    const [u] = await db.query("select 1 from app_user where id = $1::uuid", [claims.sub]);
    if (!u) return jsonError(401, "no such account");
    return json(200, {
      id: claims.sub,
      handle: claims.handle,
      ...(typeof claims.name === "string" ? { name: claims.name } : {}),
      ...(typeof claims.email === "string" ? { email: claims.email } : {}),
    });
  }

  /** Another service's token exchanged for this device's session
   * (exchange.ts). The app's public.auth_exchange_account(issuer, claims)
   * answers on every exchange, so it may refresh what it binds to the
   * account; a subject is linked to the account on its first. */
  async function exchange(req: Request, ex: Exchange): Promise<Response> {
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== cfg.origin(req)) return jsonError(403, "another origin");
    if (!(req.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return jsonError(415, "a form is expected");
    const form = new URLSearchParams(await req.text());
    const token = form.get("subject_token");
    if (token === null || token === "") return jsonError(400, "subject_token required");
    if (form.get("subject_token_type") !== SUBJECT_TOKEN_TYPE) return jsonError(400, `subject_token_type is ${SUBJECT_TOKEN_TYPE}`);
    const claims = await exchangeClaims(ex, token);
    if (claims === null) return jsonError(401, "token refused");
    let entered: { user: Person; proof: Proof; way: Way } | null;
    try {
      entered = await db.tx(async (q) => {
        const rows = await q("select account, subject from public.auth_exchange_account($1, $2::text::jsonb)", [ex.issuer, JSON.stringify(claims)]);
        if (rows.length === 0) return null;
        if (rows.length > 1) throw new Error(`auth_exchange_account answered ${rows.length} accounts for one token`);
        const { account, subject } = rows[0];
        if (typeof account !== "string" || typeof subject !== "string" || subject === "" || subject.length > 255) {
          throw new Error("auth_exchange_account answered no (account, subject)");
        }
        // The account's links of this issuer, then the subject's, always in
        // this order: two subjects mapped to one account, or one subject to
        // two accounts, are decided one after the other.
        await q("select pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([ex.issuer, "account", account])]);
        await q("select pg_advisory_xact_lock(hashtext($1))", [JSON.stringify([ex.issuer, subject])]);
        const [linked] = await q("select user_id from mecha_auth.identity_link where issuer = $1 and sub = $2 limit 1", [ex.issuer, subject]);
        if (linked && linked.user_id !== account) throw new ExchangeConflict("this subject is another account's");
        if (!linked) {
          const [held] = await q("select 1 from mecha_auth.identity_link where issuer = $1 and user_id = $2::uuid", [ex.issuer, account]);
          if (held) throw new ExchangeConflict("this account holds another subject of the issuer");
          await q("insert into mecha_auth.identity_link (provider, issuer, sub, user_id) values ($1, $2, $3, $4::uuid)", [ex.name, ex.issuer, subject, account]);
        }
        const [user] = await q("select handle from app_user where id = $1::uuid", [account]);
        if (!user) throw new Error("auth_exchange_account answered an account app_user does not hold");
        // A token the page holds is a bearer's, no proof of when or how its
        // person authenticated: its acr, amr and auth_time satisfy no step-up.
        const proof: Proof = cfg.admission ? { signin: { method: "provider", provider: ex.name, issuer: ex.issuer, sub: subject } } : {};
        await admit(account, proof, q);
        return { user: { id: account, handle: user.handle as string }, proof, way: { kind: "provider", provider: ex.name, issuer: ex.issuer, sub: subject } as Way };
      });
    } catch (e) {
      if (e instanceof ExchangeConflict) return jsonError(409, e.message);
      throw e;
    }
    if (entered === null) return jsonError(403, "sign-in refused");
    const { user, proof, way } = entered;
    return json(200, { token: await issueUserToken(user, proof), user }, await device.signedIn(req, user.id, way, proof));
  }

  /** A guest's token taken up as this device's session, while it is still a
   * guest and this browser holds no session: one minted ahead of the reader,
   * and one an earlier release kept in a tab's sessionStorage, from before
   * sessions said how they were signed in (`guest: true`). */
  async function adopt(req: Request): Promise<Response> {
    const origin = req.headers.get("origin");
    if (origin !== null && origin !== cfg.origin(req)) return jsonError(403, "another origin");
    if (await device.hasSession(req)) return jsonError(409, "a session is here");
    const subject = await subjectOf(req);
    if (subject === "refused" || subject.claims === null) return jsonError(401, "invalid token");
    const claims = subject.claims;
    const earlier = claims.guest === true && claims.acr === undefined;
    if (!earlier && !isGuest(claims)) return jsonError(400, "no guest's token");
    const id = claims.sub as string;
    const user = await db.tx(async (q) => {
      if (!(await stillGuest(q, id))) return null;
      const [u] = await q("select handle from app_user where id = $1::uuid", [id]);
      return u ? { id, handle: u.handle as string } : null;
    });
    if (user === null) return jsonError(409, "already an account");
    const proof = earlier ? guestProof(now()) : proofOf(claims);
    const way: Way = { kind: "guest" };
    return json(200, { token: await issueUserToken(user, proof), user: { ...user, guest: true } }, await device.signedIn(req, id, way, proof));
  }

  // --- Native tickets -----------------------------------------------------

  const tickets: Tickets = {
    async issue(t) {
      await db.tx(async (q) => {
        await q("delete from mecha_auth.auth_native_ticket where expires_at <= now()");
        await q(
          `insert into mecha_auth.auth_native_ticket (id, user_id, provider, issuer, sub, code_challenge, proof, held, expires_at)
             values ($1, $2::uuid, $3, $4, $5, $6, $7::text::jsonb, $8, now() + make_interval(secs => $9))`,
          [t.id, t.userId, t.provider, t.issuer, t.sub, t.codeChallenge, JSON.stringify(t.proof), t.held, t.ttlSeconds],
        );
      });
    },
    async consume(id) {
      const [row] = await db.query(
        `delete from mecha_auth.auth_native_ticket where id = $1 and expires_at > now()
           returning user_id, provider, issuer, sub, code_challenge, proof, held`,
        [id],
      );
      if (!row || row.proof === null || row.sub === null) return null;
      return {
        userId: row.user_id as string,
        provider: row.provider as string,
        issuer: row.issuer as string,
        sub: row.sub as string,
        codeChallenge: row.code_challenge as string,
        proof: row.proof as Proof,
        held: row.held as boolean,
      };
    },
  };

  const providerSignIn = oidc({
    secret,
    origin: cfg.origin,
    providers: cfg.providers,
    passkeys: cfg.passkeys ?? "signup",
    links,
    device,
    admit: cfg.admission ? (proof: Proof) => admit(null, proof) : undefined,
    issue: nativeSession,
    tickets,
    nativeSchemes: cfg.nativeSchemes,
    fetcher: cfg.fetcher,
    adding,
    sessionOwner: async (req) => {
      const own = await owner(req, false);
      return own instanceof Response ? own : own.user.id;
    },
  });

  const routes: Record<string, (req: Request) => Promise<Response>> = {
    "POST /auth/register/start": registerStart,
    "POST /auth/register/verify": registerVerify,
    "POST /auth/login/start": loginStart,
    "POST /auth/login/verify": loginVerify,
    "POST /auth/admin": adminAccess,
    "POST /auth/admin/flags": adminFlags,
    "POST /auth/admin/conversions": adminConversions,
    "POST /auth/step-up/start": stepUpStart,
    "POST /auth/step-up/check": stepUpCheck,
    "POST /auth/step-up/verify": (req) => loginVerify(req, true),
    "POST /auth/guest": guest,
    "POST /auth/rename": rename,
    "POST /auth/refresh": refresh,
    "POST /auth/session/adopt": adopt,
    "DELETE /auth/account": deleteAccount,
    "GET /auth/whoami": whoami,
    "POST /auth/ways": ways,
    "POST /auth/ways/remove": removeWay,
    "POST /auth/ways/later": later,
    "POST /auth/ways/passkey": addPasskeyStart,
    "POST /auth/ways/passkey/verify": addPasskeyVerify,
    ...(recoveryCodesEnabled
      ? {
        "POST /auth/ways/recovery-codes": generateRecoveryCodes,
        "POST /auth/ways/recovery-codes/revoke": revokeRecoveryCodes,
        "POST /auth/recovery/code": recoveryCodeSignIn,
      }
      : {}),
    ...(recoveryEnabled
      ? {
        "POST /auth/recovery/request": requestDelayedRecovery,
        "POST /auth/recovery/cancel": cancelDelayedRecovery,
      }
      : {}),
  };

  return {
    links,
    tickets,
    accountsOnly,
    admittedGuests,
    sweepGuests,
    accountStatus,
    account,
    issueUserToken,
    drainFlagEvents,
    hasFlagAudit: !!admin?.flags,
    subjectOf,
    /** An auth route's answer, or null for a path that is none of them. */
    route(req: Request): Promise<Response> | null {
      const signedIn = providerSignIn(req) ?? device.route(req);
      const key = `${req.method} ${new URL(req.url).pathname}`;
      const exchanged = /^POST \/auth\/exchange\/([a-z][a-z0-9]*)$/.exec(key)?.[1];
      const ex = exchanged !== undefined && cfg.exchanges !== undefined && Object.hasOwn(cfg.exchanges, exchanged) ? cfg.exchanges[exchanged] : undefined;
      const result = signedIn ?? (ex !== undefined ? exchange(req, ex) : Object.hasOwn(routes, key) ? routes[key](req) : null);
      return result?.catch(error => {
        if (error instanceof AdmissionDenied) return jsonError(403, "sign-in refused");
        throw error;
      }) ?? null;
    },
  };
}

/** A counter that did not climb: the transaction's challenge is not spent. */
class CounterBehind extends Error {}
