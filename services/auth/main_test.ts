// Requires DATABASE_URL pointing at a throwaway postgres, and the rest of the
// environment main.ts reads as the dev cluster sets it (cluster.cue). app_user is owned elsewhere (see main.ts); tests
// create a minimal stand-in before running the service's own migration
// against it.
import { fileURLToPath } from "node:url";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
// deno-lint-ignore no-import-prefix
} from "jsr:@std/assert@1.0.13";
import { isoBase64URL, isoCBOR, isoUint8Array, toHash } from "@simplewebauthn/server/helpers";
import {
  admittedOrigin,
  admittedOrigins,
  androidOrigins,
  ceremonyOrigin,
  ceremonyOrigins,
  doorOrigin,
  createHandler,
  coreFor,
  type AuthHandlerOptions,
  handler,
  issueUserToken,
  links,
  migrate,
  REFRESH_TOKEN_TTL_S,
  signJwt,
  tickets,
  sql,
  verifyJwt,
} from "./main.ts";
import { encodeBase64Url, randomToken, sha256url, STACK_ISSUER } from "./jwt.ts";
import { PUBLIC_WHERE } from "./where.ts";
import { HELD_COOKIE, HINT_COOKIE, SESSION_COOKIE } from "./session.ts";
import { nameHandle } from "./handles.ts";
import { type Profile, providersFrom, type User } from "./oidc.ts";
import { PUBLIC_WHERE as CLIENT_PUBLIC_WHERE } from "../../packages/client/src/public-where.ts";

/** An account's session, as a passkey would sign it in. */
const accountToken = (id: string, handle: string, profile: { name?: string; email?: string } = {}) =>
  issueUserToken({ id, handle, ...profile }, { acr: "phr", amr: ["swk"], auth_time: Math.floor(Date.now() / 1000) });

await sql`CREATE TABLE IF NOT EXISTS app_user (
  id uuid primary key,
  handle text not null unique,
  created_at timestamptz not null default now()
)`;
// The gatekeeper asks whether a table is floored, so the table it is asked
// about has to exist and carry the column that answers.
await sql`CREATE TABLE IF NOT EXISTS article (
  id uuid primary key default gen_random_uuid(),
  scope_id text generated always as ('public:') stored not null
)`;
await sql`CREATE TABLE IF NOT EXISTS scoped_article (
  id uuid primary key default gen_random_uuid(),
  scope_id text not null default 'public:'
)`;
await sql`CREATE TABLE IF NOT EXISTS mutable_article (
  id uuid primary key default gen_random_uuid(),
  scope_id text not null
)`;
await sql`CREATE TABLE IF NOT EXISTS owned_article (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  scope_id text generated always as ('user:' || owner_id) stored not null
)`;
await sql`CREATE TABLE IF NOT EXISTS private_article (
  id uuid primary key default gen_random_uuid(),
  scope_id text generated always as ('user:private') stored not null
)`;
await sql`CREATE TABLE IF NOT EXISTS virtual_article (
  id uuid primary key default gen_random_uuid(),
  scope_id text generated always as ('public:') virtual not null
)`;
await sql`CREATE TABLE IF NOT EXISTS nullable_article (
  id uuid primary key default gen_random_uuid(),
  scope_id text generated always as ('public:') stored
)`;
await sql`CREATE TABLE IF NOT EXISTS partitioned_article (
  id int,
  owner_id uuid not null,
  scope_id text generated always as ('public:') stored not null
) PARTITION BY RANGE (id)`;
await sql`CREATE TABLE IF NOT EXISTS partitioned_article_child (
  id int,
  owner_id uuid not null,
  scope_id text generated always as ('user:' || owner_id) stored not null
)`;
await sql`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_inherits
    WHERE inhparent = 'partitioned_article'::regclass AND inhrelid = 'partitioned_article_child'::regclass) THEN
    ALTER TABLE partitioned_article ATTACH PARTITION partitioned_article_child FOR VALUES FROM (0) TO (10);
  END IF;
END $$`;
await sql`CREATE TABLE IF NOT EXISTS inherited_article (
  id int,
  owner_id uuid not null,
  scope_id text generated always as ('public:') stored not null
)`;
await sql`CREATE TABLE IF NOT EXISTS inherited_article_child (
  scope_id text generated always as ('user:' || owner_id) stored not null
) INHERITS (inherited_article)`;
// A table that states its reach: gk_doc is readable by its owner, gk_line is
// content of a doc.
await sql`DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN CREATE ROLE app_user NOLOGIN; END IF;
END $$`;
await sql`GRANT USAGE ON SCHEMA public, mecha TO app_user`;
await sql`CREATE TABLE IF NOT EXISTS gk_doc (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null
)`;
await sql`CREATE TABLE IF NOT EXISTS gk_line (
  id uuid primary key default gen_random_uuid(),
  doc_id uuid not null references gk_doc(id),
  scope_id text generated always as ('public:') stored not null
)`;
await sql`ALTER TABLE gk_doc ENABLE ROW LEVEL SECURITY`;
await sql`DROP POLICY IF EXISTS gk_doc_own ON gk_doc`;
await sql`CREATE POLICY gk_doc_own ON gk_doc FOR SELECT TO app_user USING (owner_id = auth_uid())`;
await sql`GRANT SELECT ON gk_doc, gk_line TO app_user`;
await sql.unsafe(await Deno.readTextFile(new URL("../database/rls/reach.sql", import.meta.url)));
await sql`CREATE TABLE IF NOT EXISTS gk_doc_reach (row_id uuid not null references gk_doc(id) on delete cascade, group_id text not null, primary key (row_id, group_id))`;
await sql`INSERT INTO mecha.reach VALUES
  ('public.gk_doc', 'id', 'public.gk_doc_reach', NULL, NULL, NULL),
  ('public.gk_line', 'doc_id', 'public.gk_doc_reach', NULL, NULL, NULL)
  ON CONFLICT DO NOTHING`;
await migrate();
await sql`delete from mecha_auth.webauthn_credential`;
await sql`delete from mecha_auth.identity_link`;
await sql`delete from app_user`;

function post(path: string, body: unknown, token?: string): Request {
  return new Request(`http://auth:9999${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

const opts = { sanitizeResources: false, sanitizeOps: false };

Deno.test({
  name: "concurrent auth starts upgrade an unversioned schema once with pgroll inference disabled",
  ...opts,
  fn: async () => {
    await sql`DROP TABLE mecha_auth.schema_migrations`;
    await sql`CREATE FUNCTION public.require_auth_pgroll_setting() RETURNS event_trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF current_setting('pgroll.no_inferred_migrations', true) IS DISTINCT FROM 'TRUE' THEN
          RAISE EXCEPTION 'pgroll would infer an auth migration for %', tg_tag;
        END IF;
      END $$`;
    await sql`CREATE EVENT TRIGGER require_auth_pgroll_setting ON ddl_command_start
      WHEN TAG IN ('ALTER TABLE') EXECUTE FUNCTION public.require_auth_pgroll_setting()`;
    try {
      await Promise.all([migrate(), migrate()]);
      assertEquals((await sql`SELECT version FROM mecha_auth.schema_migrations`).length, 1);
    } finally {
      await sql`DROP EVENT TRIGGER require_auth_pgroll_setting`;
      await sql`DROP FUNCTION public.require_auth_pgroll_setting()`;
    }
  },
});

async function createAirlockLedger() {
  await sql`CREATE SCHEMA IF NOT EXISTS airlock`;
  await sql`CREATE TABLE IF NOT EXISTS airlock.external_effect_ledger (key text primary key, effect text not null, row jsonb not null, input jsonb not null)`;
}

Deno.test({
  name: "restarting auth on a current schema issues no DDL and serves sign-in",
  ...opts,
  fn: async () => {
    await createAirlockLedger();
    await sql`CREATE OR REPLACE TRIGGER mecha_auth_effect_requested AFTER INSERT ON airlock.external_effect_ledger
      FOR EACH ROW WHEN (false) EXECUTE FUNCTION mecha_auth.effect_requested()`;
    await migrate();
    const [trigger] = await sql`SELECT tgqual IS NULL AS unconditional FROM pg_trigger
      WHERE tgrelid = 'airlock.external_effect_ledger'::regclass AND tgname = 'mecha_auth_effect_requested'`;
    assertEquals(trigger.unconditional, true);
    // pgroll inspects even an ALTER TABLE ... IF NOT EXISTS that changes nothing.
    await sql`CREATE FUNCTION public.reject_auth_boot_ddl() RETURNS event_trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'DDL on warm auth startup: %', tg_tag; END $$`;
    await sql`CREATE EVENT TRIGGER reject_auth_boot_ddl ON ddl_command_start
      EXECUTE FUNCTION public.reject_auth_boot_ddl()`;
    try {
      await Promise.all([migrate(), migrate()]);
      assertEquals((await handler(post("/auth/login/start", {}))).status, 200);
    } finally {
      await sql`DROP EVENT TRIGGER reject_auth_boot_ddl`;
      await sql`DROP FUNCTION public.reject_auth_boot_ddl()`;
    }
  },
});

Deno.test({
  name: "warm auth startup still revokes grants on the private schema and migration ledger",
  ...opts,
  fn: async () => {
    await sql`DELETE FROM mecha.rls_exempt WHERE table_name = 'mecha_auth.schema_migrations'`;
    await sql`GRANT USAGE ON SCHEMA mecha_auth TO app_user`;
    await sql`GRANT INSERT ON mecha_auth.schema_migrations TO app_user`;
    await sql`GRANT EXECUTE ON FUNCTION mecha_auth.effect_requested() TO PUBLIC`;
    await migrate();
    assertEquals((await sql`SELECT table_name FROM mecha.rls_unprotected
      WHERE table_name = 'mecha_auth.schema_migrations'`).length, 0);
    const [access] = await sql`SELECT has_schema_privilege('app_user', 'mecha_auth', 'USAGE') AS usage,
      has_table_privilege('app_user', 'mecha_auth.schema_migrations', 'INSERT') AS writable,
      has_function_privilege('app_user', 'mecha_auth.effect_requested()', 'EXECUTE') AS executable`;
    assertEquals({ ...access }, { usage: false, writable: false, executable: false });
  },
});

Deno.test({
  name: "register/start is usernameless: generated identity, resident key",
  ...opts,
  fn: async () => {
    const res = await handler(post("/auth/register/start", {}));
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(typeof body.challenge, "string");
    assertEquals(body.rp.id, "localhost");
    // The passkey manager names the account by its words, without the suffix others see.
    assert(/^[a-z]+ [a-z]+$/.test(body.user.name) && body.user.displayName === body.user.name, `the generated name, got ${body.user.name}`);
    assertEquals(body.authenticatorSelection.residentKey, "required");
    assert(Array.isArray(body.pubKeyCredParams) && body.pubKeyCredParams.length > 0);
    const st = await verifyJwt(body.state);
    assert(st !== null);
    assertEquals(st.purpose, "register");
    assertEquals(String(st.handle).replace(/-[0-9a-f]{4}$/, "").replaceAll("-", " "), body.user.name);
    assertEquals(st.challenge, body.challenge);
    assertEquals(typeof st.userId, "string");
  },
});

Deno.test({
  name: "login/start is discoverable: no identifier, empty allowCredentials",
  ...opts,
  fn: async () => {
    const res = await handler(post("/auth/login/start", {}));
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(typeof body.challenge, "string");
    assertEquals(body.rpId, "localhost");
    assertEquals(body.allowCredentials.length, 0);
    const st = await verifyJwt(body.state);
    assert(st !== null);
    assertEquals(st.purpose, "login");
    assertEquals(st.challenge, body.challenge);
  },
});

Deno.test({
  name: "register/start from a guest's session keeps the guest's identity",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const res = await handler(post("/auth/register/start", {}, guest.token));
    assertEquals(res.status, 200);
    const st = await verifyJwt((await res.json()).state);
    assertEquals([st?.userId, st?.handle, st?.promote], [guest.user.id, guest.user.handle, true]);
  },
});

Deno.test({
  name: "a guest's token says it is a guest, and an account's does not",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    assertEquals([(await verifyJwt(guest.token))?.acr, guest.user.guest], ["0", true]);
    // Every session says when it was signed in, so a policy can refuse a token
    // that says nothing rather than take it for an account.
    const account = await verifyJwt(await accountToken(guest.user.id, guest.user.handle));
    assertEquals([account?.acr, typeof account?.auth_time, account?.guest], ["phr", "number", undefined]);
  },
});

Deno.test({
  name: "register/start refuses to add a passkey to an account's session",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const account = await accountToken(guest.user.id, guest.user.handle);
    const res = await handler(post("/auth/register/start", {}, account));
    assertEquals(res.status, 409);
    await res.body?.cancel();
  },
});

Deno.test({
  name: "register/start refuses a token that is not a session",
  ...opts,
  async fn() {
    const res = await handler(post("/auth/register/start", {}, "garbage"));
    assertEquals(res.status, 401);
    await res.body?.cancel();
  },
});

Deno.test({
  name: "register/verify rejects garbage state and garbage response",
  ...opts,
  fn: async () => {
    let res = await handler(
      post("/auth/register/verify", { state: "garbage", response: {} }),
    );
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error, "invalid state");

    const start = await handler(post("/auth/register/start", {}));
    const { state } = await start.json();
    res = await handler(
      post("/auth/register/verify", { state, response: { junk: true } }),
    );
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error, "registration verification failed");
  },
});

Deno.test({
  name: "login/verify rejects garbage cleanly",
  ...opts,
  fn: async () => {
    const start = await handler(post("/auth/login/start", { handle: "bob" }));
    const { state } = await start.json();
    const res = await handler(
      post("/auth/login/verify", { state, response: { id: "dGVzdC1jcmVk" } }),
    );
    assertEquals(res.status, 401);
    // The browser signals the credential unknown, so the authenticator stops offering it.
    assertEquals(await res.json(), { error: "authentication verification failed", unknownCredential: true });
  },
});

Deno.test({
  name: "whoami 401s without a token",
  ...opts,
  fn: async () => {
    const res = await handler(new Request("http://auth:9999/auth/whoami"));
    assertEquals(res.status, 401);
    assertEquals((await res.json()).error, "invalid token");
  },
});

Deno.test({
  name: "issued user JWT carries the frozen claims and satisfies whoami",
  ...opts,
  fn: async () => {
    const id = crypto.randomUUID();
    await sql`insert into app_user (id, handle) values (${id}, ${`alice-${id.slice(-4)}`})`;
    const token = await accountToken(id, "alice");
    const claims = await verifyJwt(token);
    assert(claims !== null);
    assertEquals(claims.role, "app_user");
    assertEquals(claims.sub, id);
    assertEquals(claims.handle, "alice");
    const exp = claims.exp as number;
    const sevenDays = Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
    assert(Math.abs(exp - sevenDays) < 60, `exp ${exp} not ~7d out`);
    const res = await handler(
      new Request("http://auth:9999/auth/whoami", {
        headers: { authorization: `Bearer ${token}` },
      }),
    );
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { id, handle: "alice" });
    // A token outlives its account's deletion; whoami does not answer for it.
    await sql`delete from app_user where id = ${id}`;
    assertEquals((await handler(new Request("http://auth:9999/auth/whoami", { headers: { authorization: `Bearer ${token}` } }))).status, 401);
  },
});

Deno.test({
  name: "guest mints a fresh app_user per call with a valid token",
  ...opts,
  fn: async () => {
    const res = await handler(post("/auth/guest", {}));
    assertEquals(res.status, 200);
    const body = await res.json();
    assert(/^[a-z]+-[a-z]+-[0-9a-f]{4}$/.test(body.user.handle), `generated handle, got ${body.user.handle}`);
    const claims = await verifyJwt(body.token);
    assert(claims !== null);
    assertEquals(claims.role, "app_user");
    assertEquals(claims.sub, body.user.id);
    assertEquals(claims.handle, body.user.handle);
    const rows = await sql`select handle from app_user where id = ${body.user.id}`;
    assertEquals(rows.length, 1);
    assertEquals(rows[0].handle, body.user.handle);
    // Each call is a fresh guest — the endpoint never reuses an identity.
    const again = await (await handler(post("/auth/guest", {}))).json();
    assert(again.user.id !== body.user.id, "second guest call reused the identity");
  },
});

// --- the sync path's gatekeeper ---
//
// The refusals are the substance. A mint that works proves the happy path; what
// makes this a boundary is that every parameter deciding reach is compared, and
// that a token for one shape cannot be spent on another.

function shapeReq(token: string, uri: string, method = "GET"): Request {
  return new Request("http://auth:9999/auth/shape/verify", {
    headers: {
      authorization: `Bearer ${token}`,
      "x-forwarded-uri": uri,
      "x-forwarded-method": method,
    },
  });
}

Deno.test({
  name: "broker routes remain hints for existing sessions and linked accounts",
  ...opts,
  async fn() {
    const issuer = "https://broker.test";
    const env: Record<string, string> = { OIDC_GOOGLE_ISSUER: issuer, OIDC_GOOGLE_BROKERED: "true", OIDC_GOOGLE_CLIENT_ID: "app" };
    const serve = createHandler({ admission: true, providers: providersFrom(k => env[k], { providers: ["google"] }) });
    const user = await signInAs({ ...alice, issuer, sub: "broker-session" });
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN CASE WHEN e->>'method' = 'provider' THEN
        e->>'requested_provider' = 'google' AND NOT e ? 'provider' AND NOT e ? 'hd'
      ELSE e->'links'->0->>'requested_provider' = 'google' AND NOT (e->'links'->0) ? 'provider' END`;
    try {
      for (const signin of [{ method: "provider", provider: "google", issuer, sub: "broker-session", hd: "example.test" },
        { method: "passkey" }, { method: "recovery_code" }]) {
        const token = await signJwt({ iss: STACK_ISSUER, role: "app_user", sub: user.id, handle: user.handle, signin,
          exp: Math.floor(Date.now() / 1000) + 60 });
        const res = await serve(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${token}` } }));
        assertEquals(res.status, 204);
      }
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
    }
  },
});

Deno.test({
  name: "a passkey follows its broker link's last verified mailbox, never the requested route",
  ...opts,
  async fn() {
    const issuer = "https://broker.test";
    const env: Record<string, string> = { OIDC_GOOGLE_ISSUER: issuer, OIDC_GOOGLE_BROKERED: "true", OIDC_GOOGLE_CLIENT_ID: "app" };
    const serve = createHandler({ admission: true, providers: providersFrom(k => env[k], { providers: ["google"] }) });
    const profile = { ...alice, issuer, sub: "verified-link" };
    const user = await signInAs(profile);
    const token = await signJwt({ iss: STACK_ISSUER, role: "app_user", sub: user.id, handle: user.handle, signin: { method: "passkey" },
      exp: Math.floor(Date.now() / 1000) + 60 });
    const verify = async () => (await serve(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${token}` } }))).status;
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN e->'links'->0->'email_verification'->>'provider' = 'google'`;
    try {
      assertEquals(await verify(), 403);
      await signInAs({ ...profile, proof: { signin: { method: "provider", issuer, sub: profile.sub, email: profile.email!,
        requested_provider: "google", email_verification: { provider: "google", verified_at: 1700000000 } } } });
      assertEquals(await verify(), 204);
      await signInAs({ ...profile, email: "changed@example.test" });
      assertEquals(await verify(), 403);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
    }
  },
});

Deno.test({
  name: "session admission follows the sign-in method through CRUD and Electric authorization",
  ...opts,
  async fn() {
    const serve = createHandler({ admission: true, providers: providersFrom(k => k === "OIDC_GOOGLE_CLIENT_ID" ? "app" : undefined, { providers: ["google"] }) });
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN e->>'method' = 'provider' AND e->>'issuer' = 'https://accounts.google.com'
        AND e->>'provider' = 'google' AND e->>'hd' = 'example.test'
        AND split_part(e->>'email', '@', 2) = 'example.test'`;
    try {
      const key = await passkey();
      const start = await (await serve(atDoor("/auth/register/start", {}, door))).json();
      const refused = await serve(atDoor("/auth/register/verify", {
        state: start.state, response: key.register(start.challenge, `https://${door}`), refresh: true,
      }, door));
      assertEquals(refused.status, 403);
      assertEquals(refused.headers.getSetCookie(), []);
      assertEquals((await sql`SELECT 1 FROM mecha_auth.webauthn_credential WHERE id = ${key.id}`).length, 0);

      const user = await signInAs({ ...alice, sub: "admission-test" });
      const proof = { method: "provider" as const, issuer: alice.issuer, sub: "admission-test",
        provider: "google", email: "reader@example.test", hd: "example.test" };
      const verifier = randomToken(32);
      const ticket = randomToken(32);
      const provider = { provider: proof.provider, issuer: proof.issuer, sub: proof.sub };
      await tickets.issue({ ...provider, userId: user.id, id: ticket, codeChallenge: await sha256url(verifier),
        proof: { signin: proof }, held: false, ttlSeconds: 60 });
      const redeemed = await serve(post("/auth/oidc/session", { ticket, code_verifier: verifier }));
      assertEquals(redeemed.status, 200);
      const native = await redeemed.json();
      const refresh = (value: string) => serve(post("/auth/refresh", { refresh_token: value }));
      const renewed = await refresh(native.refresh_token);
      assertEquals(renewed.status, 200);
      const { token, refresh_token } = await renewed.json();
      const cookie = await signJwt({ purpose: "device-session", sub: user.id, signin: proof,
        way: { kind: "provider", ...provider }, exp: Math.floor(Date.now() / 1000) + 60 });
      const exchange = () => serve(atDoor("/auth/session", {}, door, undefined, { [SESSION_COOKIE]: cookie }));
      assertEquals((await exchange()).status, 200);
      const account = (token?: string) => serve(new Request("http://auth/auth/account/verify", {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      }));
      await sql`GRANT SELECT ON article TO app_user`;
      const uri = "/v1/shape?table=article&where=" + encodeURIComponent(PUBLIC_WHERE);
      const direct = (token: string) => serve(shapeReq(token, uri));
      const mint = (token: string) => serve(post("/auth/shape", { table: "article" }, token));
      assertEquals((await serve(post("/auth/guest", {}))).status, 403);
      const expired = await signJwt({ ...await verifyJwt(token), exp: 1 });
      for (const invalid of [undefined, "invalid", expired]) assertEquals((await account(invalid)).status, 401);
      assertEquals((await account(token)).status, 204);
      const inAMinute = Math.floor(Date.now() / 1000) + 60;
      const service = await signJwt({ iss: STACK_ISSUER, role: "service", sub: crypto.randomUUID(), exp: inAMinute });
      assertEquals((await account(service)).status, 204);
      const outsider = await signJwt({ iss: "https://broker.test", role: "service", sub: crypto.randomUUID(), exp: inAMinute });
      assertEquals((await account(outsider)).status, 401);
      assertEquals((await direct(token)).status, 200);
      const minted = await mint(token);
      assertEquals(minted.status, 200);
      const shape = await minted.json();
      assertEquals((await account(shape.token)).status, 401);
      const poll = () => serve(shapeReq(shape.token, "/v1/shape?table=article&where=" + encodeURIComponent(shape.where)));
      assertEquals((await poll()).status, 200);
      for (const signin of [undefined, { method: "passkey" as const }, { ...proof, hd: undefined },
        { ...proof, email: undefined }, { ...proof, hd: "elsewhere.test" }, { ...proof, issuer: "https://broker.test" }]) {
        const denied = await issueUserToken(user, { signin });
        assertEquals((await account(denied)).status, 403);
        assertEquals((await direct(denied)).status, 403);
        assertEquals((await mint(denied)).status, 403);
      }
      await sql`CREATE OR REPLACE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql RETURN NULL::boolean`;
      assertEquals((await account(token)).status, 403);
      assertEquals((await account(service)).status, 204);
      assertEquals((await poll()).status, 403);
      assertEquals((await exchange()).status, 401);
      assertEquals((await refresh(refresh_token)).status, 403);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
    }
  },
});

// An app whose accounts come from a provider still lets a person protect one
// with a passkey: none makes an account, and the one enrolled signs in by the
// provider identity linked to its account, which admission is written for.
Deno.test({
  name: "an enrolled passkey signs into the account its linked provider identity admits, and none makes an account",
  ...opts,
  async fn() {
    const serve = createHandler({ admission: true, passkeys: "enrolled", providers: providersFrom(k => k === "OIDC_GOOGLE_CLIENT_ID" ? "app" : undefined, { providers: ["google"] }) });
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN (e->>'method' = 'provider' AND e->>'issuer' = 'https://accounts.google.com' AND e->>'sub' = 'g-enrolled')
        OR (e->>'method' = 'passkey' AND e->'links' @> '[{"issuer": "https://accounts.google.com", "sub": "g-enrolled"}]')`;
    try {
      // The terminal draws its sign-in by the deployment's mode, as the service says.
      assertEquals((await (await serve(new Request("http://auth/auth/oidc"))).json()).passkeys, "enrolled");
      assertEquals((await (await handler(new Request("http://auth/auth/oidc"))).json()).passkeys, "signup");
      const fresh = await passkey();
      const start = await serve(atDoor("/auth/register/start", {}, door));
      assertEquals(start.status, 403);
      assertEquals((await start.json()).error, "a passkey here is enrolled from an account's ways in");
      const guest = await (await handler(post("/auth/guest", {}))).json();
      assertEquals((await serve(atDoor("/auth/register/start", {}, door, guest.token))).status, 403);
      const made = await (await handler(atDoor("/auth/register/start", {}, door))).json();
      assertEquals((await serve(atDoor("/auth/register/verify", { state: made.state, response: fresh.register(made.challenge, `https://${door}`) }, door))).status, 403);

      // The passkeys, as an account's ways in enrol them; the owner's account
      // linked to the admitted identity, a stranger's to none.
      const owner = await account();
      const stranger = await enroll(await passkey());
      await sql`INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
        VALUES ('google', 'https://accounts.google.com', 'g-enrolled', ${owner.user.id}::uuid, 'owner@example.test')`;
      const login = async (key: Awaited<ReturnType<typeof passkey>>) => {
        const begun = await (await serve(atDoor("/auth/login/start", {}, door))).json();
        return serve(atDoor("/auth/login/verify", { state: begun.state, response: await key.login(begun.challenge, `https://${door}`, { counter: 7 }) }, door));
      };
      const signedIn = await login(owner.key);
      assertEquals(signedIn.status, 200, await signedIn.clone().text());
      assertEquals((await signedIn.json()).user.id, owner.user.id);
      assertEquals((await login(stranger.key)).status, 403);
      const verify = (token: string) => serve(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${token}` } }));
      const user = { id: owner.user.id, handle: owner.user.handle };
      assertEquals((await verify(await issueUserToken(user, { signin: { method: "passkey" } }))).status, 204);
      // The link admits the passkey that would remain: removing it from the
      // account's ways would leave the owner no way back in.
      const unlink = await serve(atDoor("/auth/ways/remove", { kind: "provider", provider: "google", issuer: "https://accounts.google.com", sub: "g-enrolled" }, door, undefined, owner.jar, `https://${door}`));
      assertEquals([unlink.status, await unlink.json()], [409, { error: "the link that admits this account's passkeys" }]);
      assertEquals((await sql`SELECT 1 FROM mecha_auth.identity_link WHERE sub = 'g-enrolled'`).length, 1);
      await sql`DELETE FROM mecha_auth.identity_link WHERE sub = 'g-enrolled'`;
      assertEquals((await verify(await issueUserToken(user, { signin: { method: "passkey" } }))).status, 403);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
    }
  },
});

Deno.test({
  name: "passkeys off refuses every passkey ceremony, ends passkey sessions, and ignores stored passkeys in ways and unlink guards",
  ...opts,
  async fn() {
    const providers = providersFrom((k) => k === "OIDC_GOOGLE_CLIENT_ID" ? "app" : undefined, { providers: ["google"] });
    const serve = createHandler({ passkeys: "off", providers });
    assertEquals((await (await serve(new Request("http://auth/auth/oidc"))).json()).passkeys, "off");

    const owner = await account();
    const googleLink = { provider: "google", issuer: "https://accounts.google.com", sub: "g-off" };
    await sql`INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
      VALUES (${googleLink.provider}, ${googleLink.issuer}, ${googleLink.sub}, ${owner.user.id}::uuid, 'off@example.test')`;
    const providerCookie = await (await import("./session.ts")).deviceSession({
      secret: Deno.env.get("JWT_SECRET")!,
      origin: () => `https://${door}`,
      still: async () => ({ id: owner.user.id, handle: owner.user.handle }),
      issue: async () => "t",
    }).signedIn(
      new Request(`https://${door}/auth/session`, { headers: { origin: `https://${door}` } }),
      owner.user.id,
      { kind: "provider", ...googleLink },
      { acr: "loa1", amr: ["fed"], auth_time: Math.floor(Date.now() / 1000) },
    );
    const providerPair = providerCookie.find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(";")[0];
    const eq = providerPair.indexOf("=");
    const providerJar: Record<string, string> = { [providerPair.slice(0, eq)]: providerPair.slice(eq + 1) };

    for (const path of [
      "/auth/register/start",
      "/auth/register/verify",
      "/auth/login/start",
      "/auth/login/verify",
      "/auth/ways/passkey",
      "/auth/ways/passkey/verify",
      "/auth/step-up/start",
      "/auth/step-up/verify",
    ]) {
      const res = await serve(atDoor(path, {}, door, undefined, providerJar, `https://${door}`));
      assertEquals(res.status, 403, `${path} should return 403`);
      assertEquals((await res.json()).error, "passkeys are turned off here", `${path} error`);
    }

    // Existing passkey session ends on next exchange.
    assertEquals((await serve(atDoor("/auth/session", {}, door, undefined, owner.jar, `https://${door}`))).status, 401);

    // Provider session sees stored passkey as removable, gets recent: true, cannot remove last provider link, and can remove stale passkey.
    const waysRes = await serve(atDoor("/auth/ways", {}, door, undefined, providerJar, `https://${door}`));
    assertEquals(waysRes.status, 200);
    const ways = await waysRes.json();
    assertEquals(ways.recent, true);
    assertEquals(ways.ways.some((w: { kind: string }) => w.kind === "passkey"), true);

    const removeProvider = await serve(atDoor("/auth/ways/remove", { kind: "provider", ...googleLink }, door, undefined, providerJar, `https://${door}`));
    assertEquals(removeProvider.status, 409);
    const passkeyWay = ways.ways.find((w: { kind: string }) => w.kind === "passkey");
    const removePasskey = await serve(atDoor("/auth/ways/remove", { kind: "passkey", id: passkeyWay.id }, door, undefined, providerJar, `https://${door}`));
    assertEquals(removePasskey.status, 200);
  },
});

Deno.test({
  name: "passkeys step-up refuses standalone passkey signup and login while allowing enrollment, step-up, and keeping the last provider link",
  ...opts,
  async fn() {
    const providers = providersFrom((k) => k === "OIDC_GOOGLE_CLIENT_ID" ? "app" : undefined, { providers: ["google"] });
    const serve = createHandler({ passkeys: "step-up", providers });
    assertEquals((await (await serve(new Request("http://auth/auth/oidc"))).json()).passkeys, "step-up");

    const owner = await account();
    const googleLink = { provider: "google", issuer: "https://accounts.google.com", sub: "g-step-up" };
    await sql`INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
      VALUES (${googleLink.provider}, ${googleLink.issuer}, ${googleLink.sub}, ${owner.user.id}::uuid, 'stepup@example.test')`;

    for (const path of ["/auth/register/start", "/auth/register/verify", "/auth/login/start", "/auth/login/verify"]) {
      const res = await serve(atDoor(path, {}, door));
      assertEquals(res.status, 403, `${path} should return 403`);
      assertEquals((await res.json()).error, "passkeys here are for step-up only", `${path} error`);
    }

    // Enrolled passkey can step up and its session stays valid.
    const stepUpStart = await serve(atDoor("/auth/step-up/start", {}, door, undefined, owner.jar, `https://${door}`));
    assertEquals(stepUpStart.status, 200);
    const begun = await stepUpStart.json();
    const stepUpVerify = await serve(atDoor("/auth/step-up/verify", {
      state: begun.state,
      response: await owner.key.login(begun.challenge, `https://${door}`, { counter: 1, flags: 0x05 }),
    }, door, undefined, owner.jar, `https://${door}`));
    assertEquals(stepUpVerify.status, 200);
    const upgradedPair = stepUpVerify.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(";")[0];
    const eq = upgradedPair.indexOf("=");
    const upgradedJar: Record<string, string> = { [upgradedPair.slice(0, eq)]: upgradedPair.slice(eq + 1) };
    assertEquals((await serve(atDoor("/auth/step-up/check", { level: "strong" }, door, undefined, upgradedJar, `https://${door}`))).status, 200);

    // Last provider link cannot be removed even though a passkey is enrolled.
    const removeLastProvider = await serve(atDoor("/auth/ways/remove", { kind: "provider", ...googleLink }, door, undefined, upgradedJar, `https://${door}`));
    assertEquals(removeLastProvider.status, 409);
    assertEquals((await removeLastProvider.json()).error, "the last way in");
  },
});

async function mint(table: string) {
  const user = await sql`INSERT INTO app_user (id, handle)
    VALUES (gen_random_uuid(), ${"gk-" + crypto.randomUUID().slice(0, 8)}) RETURNING id, handle`;
  const userToken = await accountToken(user[0].id, user[0].handle);
  const res = await handler(
    new Request("http://auth:9999/auth/shape", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ table }),
    }),
  );
  return { res, userToken, uid: user[0].id as string };
}

// Regression: a company's administrator read its 68k rows through the per-row
// reach on every query. A whole is the app's own rule admitting a key, asked
// at the mint and again at every poll, so revoking it ends the stream.
Deno.test({
  name: "a whole is served while the app's rule admits its key, and refused at the poll after it stops",
  ...opts,
  async fn() {
    const company = crypto.randomUUID();
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS whole_admin (company_id uuid NOT NULL, user_id uuid NOT NULL);
      CREATE TABLE IF NOT EXISTS whole_row (id uuid PRIMARY KEY, company_id uuid NOT NULL);
      CREATE OR REPLACE FUNCTION whole_row_whole_company_id() RETURNS SETOF whole_row.company_id%TYPE
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $whole$
        SELECT DISTINCT whole_admin.company_id FROM whole_admin, (SELECT public.auth_uid() AS id) AS pronto_actor
        WHERE whole_admin.user_id = pronto_actor.id
      $whole$;
      COMMENT ON FUNCTION whole_row_whole_company_id() IS 'public.whole_row.company_id';`);
    const user = await sql`INSERT INTO app_user (id, handle)
      VALUES (gen_random_uuid(), ${"wh-" + crypto.randomUUID().slice(0, 8)}) RETURNING id, handle`;
    const userToken = await accountToken(user[0].id, user[0].handle);
    const ask = (body: unknown) => handler(new Request("http://auth:9999/auth/shape", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
      body: JSON.stringify(body),
    }));
    const whole = { column: "company_id", value: company };
    assertEquals((await ask({ table: "whole_row", whole })).status, 403);
    assertEquals((await ask({ table: "whole_row", whole: { column: "company_id" } })).status, 400);
    assertEquals((await ask({ table: "article", whole })).status, 403);

    await sql`INSERT INTO whole_admin VALUES (${company}, ${user[0].id})`;
    const res = await ask({ table: "whole_row", whole });
    assertEquals(res.status, 200);
    const body = await res.json();
    assertEquals(body.where, `"company_id" = '${company}'`);
    const poll = (where: string) => handler(shapeReq(body.token, `/v1/shape?table=whole_row&where=${encodeURIComponent(where)}`));
    assertEquals((await poll(body.where)).status, 200);
    assertEquals((await poll(`"company_id" = '${crypto.randomUUID()}'`)).status, 403);

    await sql`DELETE FROM whole_admin WHERE user_id = ${user[0].id}`;
    assertEquals((await poll(body.where)).status, 403);
  },
});

// Regression: a whole's function name was its only binding, and the name is
// shared by every split of it at a `_whole_`: wsplit_whole_x's rule admitted
// a shape over wsplit by its x_whole_company_id.
Deno.test({
  name: "a whole is admitted only for the table and column its rule was declared for",
  ...opts,
  async fn() {
    const company = crypto.randomUUID();
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS wsplit_admin (company_id uuid NOT NULL, user_id uuid NOT NULL);
      CREATE TABLE IF NOT EXISTS wsplit_whole_x (id uuid PRIMARY KEY, company_id uuid NOT NULL);
      CREATE TABLE IF NOT EXISTS wsplit (id uuid PRIMARY KEY, x_whole_company_id uuid NOT NULL);
      CREATE OR REPLACE FUNCTION wsplit_whole_x_whole_company_id() RETURNS SETOF wsplit_whole_x.company_id%TYPE
      LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $whole$
        SELECT DISTINCT wsplit_admin.company_id FROM wsplit_admin, (SELECT public.auth_uid() AS id) AS pronto_actor
        WHERE wsplit_admin.user_id = pronto_actor.id
      $whole$;
      COMMENT ON FUNCTION wsplit_whole_x_whole_company_id() IS 'public.wsplit_whole_x.company_id';`);
    const user = await sql`INSERT INTO app_user (id, handle)
      VALUES (gen_random_uuid(), ${"ws-" + crypto.randomUUID().slice(0, 8)}) RETURNING id, handle`;
    await sql`INSERT INTO wsplit_admin VALUES (${company}, ${user[0].id})`;
    const userToken = await accountToken(user[0].id, user[0].handle);
    const ask = (table: string, column: string) => handler(new Request("http://auth:9999/auth/shape", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
      body: JSON.stringify({ table, whole: { column, value: company } }),
    }));
    assertEquals((await ask("wsplit_whole_x", "company_id")).status, 200);
    assertEquals((await ask("wsplit", "x_whole_company_id")).status, 403);
  },
});

Deno.test({
  name: "the shape token carries the subject's scopes, not the client's request",
  ...opts,
  async fn() {
    const { res, uid } = await mint("scoped_article");
    assertEquals(res.status, 200);
    const body = await res.json();
    // The same derivation the CRUD path reads, so the two cannot disagree.
    assertEquals(body.where, `scope_id IN ('public:','user:${uid}')`);
    const claims = await verifyJwt(body.token);
    assertEquals(claims!.table, "scoped_article");
    assertEquals(claims!.where, body.where);
  },
});

Deno.test({
  name: "public stored-generated leaf scopes share one predicate while keeping distinct subjects",
  ...opts,
  async fn() {
    const first = await mint("article");
    const second = await mint("article");
    assert(first.uid !== second.uid);
    for (const minted of [first, second]) {
      assertEquals(minted.res.status, 200);
      const body = await minted.res.json();
      assertEquals(body.where, "scope_id IN ('public:')");
      const claims = await verifyJwt(body.token);
      assertEquals(claims!.sub, minted.uid);
      assertEquals(claims!.table, "article");
      assertEquals(claims!.where, body.where);
      const uri = `/v1/shape?table=article&where=${encodeURIComponent(body.where)}`;
      assertEquals((await handler(shapeReq(body.token, uri))).status, 200);
      const wider = `scope_id IN ('public:','user:${minted.uid}')`;
      assertEquals((await handler(shapeReq(body.token, `/v1/shape?table=article&where=${encodeURIComponent(wider)}`))).status, 403);
    }
  },
});

Deno.test({
  name: "defaults, mutable scopes, private generated scopes and virtual scopes retain full subject reach",
  ...opts,
  async fn() {
    for (const table of ["scoped_article", "mutable_article", "owned_article", "private_article", "virtual_article"]) {
      const minted = await mint(table);
      assertEquals(minted.res.status, 200, table);
      const body = await minted.res.json();
      assertEquals(body.where, `scope_id IN ('public:','user:${minted.uid}')`, table);
      assertEquals((await verifyJwt(body.token))!.where, body.where);
    }
    assertEquals((await mint("nullable_article")).res.status, 409);
  },
});

Deno.test({
  name: "public parent expressions cannot remove reachable private scopes stored by descendants",
  ...opts,
  async fn() {
    for (const [table, insertInto] of [
      ["partitioned_article", "partitioned_article"],
      ["inherited_article", "inherited_article_child"],
    ]) {
      const { res, uid } = await mint(table);
      assertEquals(res.status, 200);
      await sql`INSERT INTO ${sql(insertInto)} (id, owner_id) VALUES (1, ${uid}::uuid)`;
      const rows = await sql`SELECT scope_id FROM ${sql(table)} WHERE owner_id = ${uid}::uuid`;
      assertEquals(rows.map((row) => row.scope_id), [`user:${uid}`]);
      assertEquals((await res.json()).where, `scope_id IN ('public:','user:${uid}')`, table);
    }
  },
});

Deno.test({
  name: "a shape request matching its token is allowed",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const uri = `/v1/shape?table=article&where=${encodeURIComponent(where)}`;
    assertEquals((await handler(shapeReq(token, uri))).status, 200);
  },
});

Deno.test({
  name: "a token for one table cannot be spent on another",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const uri = `/v1/shape?table=app_user&where=${encodeURIComponent(where)}`;
    assertEquals((await handler(shapeReq(token, uri))).status, 403);
  },
});

Deno.test({
  name: "a widened predicate is refused, and so is a dropped one",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token } = await res.json();
    const wide = encodeURIComponent("scope_id IS NOT NULL");
    assertEquals((await handler(shapeReq(token, `/v1/shape?table=article&where=${wide}`))).status, 403);
    // Absent is not equal. A `??` in the comparison would read this as allowed.
    assertEquals((await handler(shapeReq(token, `/v1/shape?table=article`))).status, 403);
  },
});

Deno.test({
  name: "columns, params and the secret stay server-owned",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    for (const extra of ["columns=id,body", "params[1]=x", "secret=guessed"]) {
      const uri = `/v1/shape?table=article&where=${w}&${extra}`;
      assertEquals((await handler(shapeReq(token, uri))).status, 403);
    }
  },
});

Deno.test({
  name: "a repeated parameter is refused, whichever copy matches",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    // Electric keeps the last copy of a repeated parameter; a gate that read
    // the first would pass `table=article&table=app_user` and hand Electric
    // the second. Neither order may pass, and nor may a benign duplicate.
    for (
      const uri of [
        `/v1/shape?table=article&table=app_user&where=${w}&where=true`,
        `/v1/shape?table=app_user&table=article&where=true&where=${w}`,
        `/v1/shape?table=article&where=${w}&where=${w}`,
        `/v1/shape?table=article&table=article&where=${w}`,
      ]
    ) {
      assertEquals((await handler(shapeReq(token, uri))).status, 403, uri);
    }
  },
});

Deno.test({
  name: "a fragment does not hide a parameter",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    // A request line has no fragment: the proxy and Electric read `#` as query
    // text, and a WHATWG parse would stop there and pass a request that
    // carries a second table behind it.
    for (const uri of [
      `/v1/shape?table=article&where=${w}#&table=app_user&where=true`,
      `/v1/shape?table=article&where=${w}%23&table=app_user&where=true`,
      `/v1/shape?table=article&where=${w}#`,
    ]) {
      assertEquals((await handler(shapeReq(token, uri))).status, 403, uri);
    }
  },
});

Deno.test({
  name: "a parameter the gate does not know is refused",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    // Electric's paging and streaming parameters pass; anything else is a
    // parameter added after this gate was written, and its reach is unknown.
    const paging = `/v1/shape?table=article&where=${w}&offset=-1&live=true&handle=abc&cursor=1&experimental_live_sse=true`;
    assertEquals((await handler(shapeReq(token, paging))).status, 200);
    for (const extra of ["table[]=app_user", "schema=other", "columns=secret", "params=x"]) {
      const uri = `/v1/shape?table=article&where=${w}&${extra}`;
      assertEquals((await handler(shapeReq(token, uri))).status, 403, extra);
    }
  },
});

// An on-demand collection asks for its rows as subset snapshots of the one
// shape its token names, from `offset=now` with only changes logged, and
// replica=full so an update of a row it never loaded is a whole row. The
// premises that make a subset only narrow the token are tests/entrypoint.sh's,
// against Electric itself; this holds the vocabulary and the grammar.
Deno.test({
  name: "a subset snapshot passes, and only in the form the client sends it",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    const subset = `/v1/shape?table=article&where=${w}&offset=now&log=changes_only&replica=full` +
      `&subset__where=${encodeURIComponent('"x" = $1')}&subset__params=${encodeURIComponent('{"1":"a"}')}` +
      `&subset__limit=1&subset__order_by=${encodeURIComponent('"x" DESC')}`;
    assertEquals((await handler(shapeReq(token, subset))).status, 200);
    for (const extra of ["replica=default", "replica=", "replica=full&replica=default"]) {
      const uri = `/v1/shape?table=article&where=${w}&${extra}`;
      assertEquals((await handler(shapeReq(token, uri))).status, 403, extra);
    }
    // A subset outside the grammar is refused as Electric refuses one, which
    // the store reads as the program's error and asks no further.
    for (const [extra, param] of [
      ["subset__offset=1", "offset"],
      // Regression: a repeated subset parameter was a 403, which the store
      // takes for a token to re-mint and asks again seven times.
      ["subset__where=true&subset__where=false", "where"],
      [`subset__params=${encodeURIComponent("{}")}&subset__params=${encodeURIComponent("{}")}`, "params"],
      ["subset__offset=1&subset__offset=2", "offset"],
      [`subset__where_expr=${encodeURIComponent("{}")}`, "where_expr"],
      [`subset__order_by_expr=${encodeURIComponent("[]")}`, "order_by_expr"],
      // Regression: the gate admitted any subset__where Electric parses, and
      // Electric parses a cast. Postgres ran it on rows outside the token's
      // where and answered `invalid input syntax for type integer:
      // "secret_1"`, a value of a row the token does not reach.
      [`subset__where=${encodeURIComponent('"x"::int4 > 0')}`, "where"],
      [`subset__where=${encodeURIComponent('"x" + 1 > 0')}`, "where"],
      [`subset__where=${encodeURIComponent('"pg_sleep"(1) IS NULL')}`, "where"],
      [`subset__where=${encodeURIComponent('true) OR (true')}`, "where"],
      [`subset__order_by=${encodeURIComponent('"x"::int4')}`, "order_by"],
      ["subset__limit=1e3", "limit"],
    ]) {
      const res = await handler(shapeReq(token, `/v1/shape?table=article&where=${w}&${extra}`));
      assertEquals(res.status, 400, extra);
      assertEquals(Object.keys((await res.json()).errors.subset), [param], extra);
    }
    assertEquals((await handler(shapeReq(token, subset, "POST"))).status, 403);
  },
});

// Regression: the grammar admitted `"handle" LIKE $1` whatever $1 held, and
// Postgres raises "LIKE pattern must not end with escape character" only once
// a row's value has matched the pattern up to that escape. Against Electric,
// `{"1":"Fla\\"}` on the team table answered 500 and `{"1":"Zzz\\"}` 200: a
// bit per request about rows the token does not reach. No view the store
// maintains filters by a pattern, so a pattern is refused whatever it binds.
Deno.test({
  name: "a subset states no pattern, and binds its params by position",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const uri = (subsetWhere: string, params?: string) =>
      `/v1/shape?table=article&where=${encodeURIComponent(where)}&offset=now&log=changes_only&replica=full` +
      `&subset__where=${encodeURIComponent(subsetWhere)}` +
      (params === undefined ? "" : `&subset__params=${encodeURIComponent(params)}`);
    const status = async (subsetWhere: string, params?: string) => (await handler(shapeReq(token, uri(subsetWhere, params)))).status;
    for (const [w, p] of [
      ['"x" = $1', '{"1":"a"}'],
      ['"x" = ANY($1)', '{"1":"{a,b}"}'],
      // A null the client compiled is left out of the params, so $2 is unbound.
      ['"x" = $1 OR "x" = $2 OR "y" = $3', '{"1":"a","3":"b"}'],
    ]) assertEquals(await status(w, p), 200, `${w} ${p}`);
    for (const [w, p] of [
      ['"x" LIKE $1', '{"1":"adm%"}'],
      ['"x" ILIKE $1', '{"1":"adm%"}'],
      ['"x" LIKE $1', String.raw`{"1":"adm\\"}`],
      [String.raw`"x" LIKE 'adm\'`, undefined],
      ['LOWER("x") = $1', '{"1":"a"}'],
      ['"x" = $1', '{"1":1}'],
      ['"x" = $1', '["a"]'],
      ['"x" = $1', '{"01":"a"}'],
      ['"x" = $1', "not json"],
    ] as const) assertEquals(await status(w, p), 400, `${w} ${p}`);
  },
});

// Regression: the grammar admitted a column compared with a column, and
// Postgres casts one of two numeric types to the other on every row:
// `"amount" = "ratio"` (numeric, float8) raised `value out of range` on a row
// holding 1e400, a bit per request about rows the token does not reach. A
// typed literal picks the column's cast the same way, as two adjacent
// operands: `"amount" = "float8" '1'` raises on that row where
// `"amount" = 1.5` reads none. A comparison is a column against a $n or a
// literal, whose type Postgres infers from the column.
Deno.test({
  name: "a subset compares a column with a value only",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const answer = async (subsetWhere: string) => {
      const res = await handler(shapeReq(token,
        `/v1/shape?table=article&where=${encodeURIComponent(where)}&offset=now&log=changes_only&replica=full` +
          `&subset__where=${encodeURIComponent(subsetWhere)}&subset__params=${encodeURIComponent('{"1":"a","2":"b","3":"c"}')}`));
      return res.status === 400 ? Object.keys((await res.json()).errors.subset) : res.status;
    };
    // What electric-db-collection 0.4.0's compiler emits.
    for (const w of [
      "true = true", "true", "false", '"x" = $1', '$1 = "x"', '"x" >= $1', '"x" <> $1', '"x" = ANY($1)',
      '"x" IS NULL', '"x" IS NOT NULL', 'NOT ("x" = $1)', '("x" = $1) AND ("y" > $2) AND ("z" < $3)',
      '"x" > $1 OR ("x" = $1 AND "id" > $2)', `"x" = 8 AND "y" = 'f' AND "z" = 1.5`,
    ]) assertEquals(await answer(w), 200, w);
    for (const w of [
      '"amount" = "ratio"', `"amount" = "float8" '1'`, '"x" < "y"', '"x" = ANY("y")', '$1 = ANY("x")', `"x" = "int4" '1'`, `"x" = "numeric" $1`,
      '"x" = $1 $2', '"x" = NULL', '$1 IS NULL', '"x"', 'NOT "x"', '"x" = $1 AND', '("x" = $1', '"x" = ($1)', '"x" = $1 "y" = $2',
    ]) assertEquals(await answer(w), ["where"], w);
  },
});

// Regression: URLSearchParams read `where=title%20%3D%20'a;b'` as the
// token's predicate and passed it, and Caddy's re-encoding through Go's
// ParseQuery dropped the pair, so Electric served the whole table.
Deno.test({
  name: "a query Caddy would read differently from the gate is refused",
  ...opts,
  async fn() {
    const where = `"title" = 'a;b%'`;
    const token = await signJwt({ typ: "shape", table: "article", where, exp: Math.floor(Date.now() / 1000) + 60 });
    const encoded = encodeURIComponent(where);
    assertEquals((await handler(shapeReq(token, `/v1/shape?table=article&where=${encoded}`))).status, 200);
    for (const raw of [encoded.replace("%3B", ";"), encoded.replace("%25", "%"), `${encoded}&offset=-1%zz`, `${encoded}&offset=%FF`]) {
      assertEquals((await handler(shapeReq(token, `/v1/shape?table=article&where=${raw}`))).status, 403, raw);
    }
  },
});

Deno.test({
  name: "only GET reaches a shape",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const uri = `/v1/shape?table=article&where=${encodeURIComponent(where)}`;
    for (const method of ["POST", "DELETE", "PUT"]) {
      assertEquals((await handler(shapeReq(token, uri, method))).status, 403, method);
    }
    // Absent is not GET: a proxy that forwards no method has not said.
    const unsaid = new Request("http://auth:9999/auth/shape/verify", {
      headers: { authorization: `Bearer ${token}`, "x-forwarded-uri": uri },
    });
    assertEquals((await handler(unsaid)).status, 403);
  },
});

Deno.test({
  name: "only the shape route passes, whatever the token says",
  ...opts,
  async fn() {
    const { res } = await mint("article");
    const { token, where } = await res.json();
    const w = encodeURIComponent(where);
    assertEquals((await handler(shapeReq(token, `/v1/shape?table=article&where=${w}`))).status, 200);
    for (const uri of [`/v1/health?table=article&where=${w}`, `/v1/shapes?table=article&where=${w}`, `/v1/shape/x?table=article&where=${w}`]) {
      assertEquals((await handler(shapeReq(token, uri))).status, 403, uri);
    }
  },
});

Deno.test({
  name: "a shape needs a session: the floor is all a shape carries",
  ...opts,
  async fn() {
    // The CRUD path keeps anon out of a table by its permissive policies, which
    // sit above the floor; a shape carries the floor alone, so a subject
    // holding only public: would read on the sync path what CRUD refuses.
    const post = (headers: Record<string, string>) =>
      handler(new Request("http://auth:9999/auth/shape", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ table: "article" }),
      }));
    assertEquals((await post({})).status, 401);
    assertEquals((await post({ authorization: "Bearer nope" })).status, 401);
  },
});

Deno.test({
  name: "a session opens a table's public rows and nothing wider; a shape token is no session",
  ...opts,
  async fn() {
    const { res, userToken, uid } = await mint("article");
    const { token } = await res.json();
    const shape = (table: string, where: string) =>
      handler(shapeReq(userToken, `/v1/shape?table=${table}&where=${encodeURIComponent(where)}`));
    // Every subject's scopes open with public:, so the session reaches no row
    // a minted token would not, and a screen mounts without a mint per table.
    assertEquals(PUBLIC_WHERE, CLIENT_PUBLIC_WHERE);
    assertEquals((await shape("article", PUBLIC_WHERE)).status, 200);
    assertEquals((await shape("scoped_article", PUBLIC_WHERE)).status, 200);
    // Its own rows still need the mint, which reads the subject's scopes.
    assertEquals((await shape("scoped_article", `scope_id IN ('public:','user:${uid}')`)).status, 403);
    assertEquals((await shape("article", "true")).status, 403);
    assertEquals((await shape("article; drop table article", PUBLIC_WHERE)).status, 403);
    // And the shape token cannot stand in for a session.
    const mintWithShape = await handler(
      new Request("http://auth:9999/auth/shape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ table: "article" }),
      }),
    );
    assertEquals(mintWithShape.status, 401);
  },
});

Deno.test({
  name: "shape verify admits subjectless PUBLIC_WHERE only for anon-selectable public tables",
  ...opts,
  async fn() {
    await sql`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    END $$`;
    await sql`CREATE TABLE IF NOT EXISTS anon_public_article (
      id uuid primary key default gen_random_uuid(),
      scope_id text generated always as ('public:') stored not null
    )`;
    await sql`ALTER TABLE anon_public_article ENABLE ROW LEVEL SECURITY`;
    await sql`DROP POLICY IF EXISTS anon_public_read ON anon_public_article`;
    await sql`CREATE POLICY anon_public_read ON anon_public_article FOR SELECT TO anon USING (true)`;
    await sql`GRANT SELECT ON anon_public_article TO anon`;

    await sql`CREATE TABLE IF NOT EXISTS gated_public_article (
      id uuid primary key default gen_random_uuid(),
      scope_id text generated always as ('public:') stored not null
    )`;
    await sql`ALTER TABLE gated_public_article ENABLE ROW LEVEL SECURITY`;
    await sql`DROP POLICY IF EXISTS gated_user_read ON gated_public_article`;
    await sql`CREATE POLICY gated_user_read ON gated_public_article FOR SELECT TO app_user USING (true)`;
    await sql`GRANT SELECT ON gated_public_article TO anon`;

    const verifyNoAuth = (uri: string) =>
      handler(new Request("http://auth:9999/auth/shape/verify", {
        headers: { "x-forwarded-uri": uri, "x-forwarded-method": "GET" },
      }));

    assertEquals((await verifyNoAuth(`/v1/shape?table=anon_public_article&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`)).status, 200);
    assertEquals((await verifyNoAuth(`/v1/shape?table=gated_public_article&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`)).status, 401);
    assertEquals((await verifyNoAuth(`/v1/shape?table=owned_article&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`)).status, 401);
    assertEquals((await verifyNoAuth(`/v1/shape?table=anon_public_article&where=true`)).status, 401);
    assertEquals((await handler(shapeReq("nope", `/v1/shape?table=anon_public_article&where=${encodeURIComponent(PUBLIC_WHERE)}`))).status, 401);
  },
});

Deno.test({
  name: "a table name that could carry a predicate is refused",
  ...opts,
  async fn() {
    for (const t of ["article; drop table article", "article WHERE 1=1", "Article", ""]) {
      const { res } = await mint(t);
      assertEquals(res.status, 400, `accepted ${JSON.stringify(t)}`);
    }
  },
});

// --- a table that states its reach ---
//
// A row the floor does not deliver is reached through the edges its table
// declares (mecha.reach), and the gate mints the one predicate over them.

Deno.test({
  name: "a table that states its reach is minted the one question of its edges, for the subject and their groups",
  ...opts,
  async fn() {
    const { userToken, uid } = await mint("article");
    const own = await handler(
      new Request("http://auth:9999/auth/shape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ table: "gk_doc" }),
      }),
    );
    assertEquals(own.status, 200);
    const body = await own.json();
    assertEquals(body.where, `id IN (SELECT row_id FROM gk_doc_reach WHERE group_id = 'user:${uid}')`);
    const claims = await verifyJwt(body.token);
    assertEquals([claims!.table, claims!.where], ["gk_doc", body.where]);
    assertEquals((await handler(shapeReq(body.token, `/v1/shape?table=gk_doc&where=${encodeURIComponent(body.where)}`))).status, 200);

    const lines = await handler(
      new Request("http://auth:9999/auth/shape", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${userToken}` },
        body: JSON.stringify({ table: "gk_line" }),
      }),
    );
    assertEquals((await lines.json()).where, `doc_id IN (SELECT row_id FROM gk_doc_reach WHERE group_id = 'user:${uid}')`);
  },
});

Deno.test({
  name: "a table the floor does not reach cannot be shaped",
  ...opts,
  async fn() {
    // No scope_id: a predicate naming one would be answered 400 by Electric and
    // read as a sync fault, so the gate refuses where the reason is known.
    await sql`CREATE TABLE IF NOT EXISTS gk_unfloored (id int primary key)`;
    const { res } = await mint("gk_unfloored");
    assertEquals(res.status, 409);
    assert((await res.text()).includes("scope_id"));
    await sql`DROP TABLE gk_unfloored`;
    // A table that does not exist is not floored either; a regclass cast would
    // throw and turn the answer into a 500.
    assertEquals((await mint("gk_absent")).res.status, 409);
  },
});

// A passkey as a browser makes one: an EC2 P-256 key under a "none"
// attestation, and client data naming the page's origin.
type Cbor = Parameters<typeof isoCBOR.encode>[0];
async function passkey(rpId = "localhost") {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const id = crypto.getRandomValues(new Uint8Array(16));
  const rpIdHash = await toHash(isoUint8Array.fromUTF8String(rpId));
  const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(bytes);
  const clientData = (type: string, challenge: string, origin: string) =>
    isoUint8Array.fromUTF8String(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  // WebCrypto signs r||s; WebAuthn carries ECDSA signatures as DER.
  const der = (sig: Uint8Array) => {
    const int = (n: Uint8Array) => {
      let i = 0;
      while (i < n.length - 1 && n[i] === 0) i++;
      const v = n[i] & 0x80 ? [0, ...n.slice(i)] : [...n.slice(i)];
      return [0x02, v.length, ...v];
    };
    const body = [...int(sig.slice(0, 32)), ...int(sig.slice(32))];
    return new Uint8Array([0x30, body.length, ...body]);
  };
  return {
    id: b64(id),
    register(challenge: string, origin: string, verified = false) {
      const key = isoCBOR.encode(
        new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33)]]),
      );
      const authData = isoUint8Array.concat([
        rpIdHash,
        new Uint8Array([verified ? 0x45 : 0x41, 0, 0, 0, 0]),
        new Uint8Array(16),
        new Uint8Array([0, id.length]),
        id,
        key,
      ]);
      const attestation = isoCBOR.encode(
        new Map<string, Cbor>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]),
      );
      return {
        id: b64(id),
        rawId: b64(id),
        type: "public-key",
        response: { clientDataJSON: b64(clientData("webauthn.create", challenge, origin)), attestationObject: b64(attestation) },
        clientExtensionResults: {},
      };
    },
    /** An assertion: user present (0x01), and verified too (0x05) where
     * `flags` says; a synced passkey's counter stays 0. */
    async login(challenge: string, origin: string, { flags = 0x01, counter = 1 } = {}) {
      const authData = isoUint8Array.concat([rpIdHash, new Uint8Array([flags, 0, 0, 0, counter])]);
      const data = clientData("webauthn.get", challenge, origin);
      const signed = isoUint8Array.concat([authData, await toHash(data)]);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new Uint8Array(signed)));
      return {
        id: b64(id),
        rawId: b64(id),
        type: "public-key",
        response: { clientDataJSON: b64(data), authenticatorData: b64(authData), signature: b64(der(sig)) },
        clientExtensionResults: {},
      };
    },
  };
}

function atDoor(path: string, body: unknown, host: string, token?: string, jar?: Record<string, string>, origin?: string): Request {
  return new Request(`http://auth:9999${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(jar ? { cookie: Object.entries(jar).filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`).join("; ") } : {}),
      ...(origin ? { origin } : {}),
    },
    body: JSON.stringify(body),
  });
}
/** The cookies a response sets, by name. */
const cookies = (res: Response) =>
  Object.fromEntries(res.headers.getSetCookie().map((c) => c.split(";")[0].split("=")).map(([k, ...v]) => [k, v.join("=")]));

const door = "localhost:54321";
/** A passkey registered at the door, under `token`'s session and with `name`
 * when given. */
async function enroll(key: Awaited<ReturnType<typeof passkey>>, token?: string, name?: string) {
  const start = await (await handler(atDoor("/auth/register/start", name === undefined ? {} : { name }, door, token))).json();
  const res = await handler(
    atDoor("/auth/register/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`) }, door),
  );
  assertEquals(res.status, 200, await res.clone().text());
  return { start, made: await res.json(), key };
}
async function signIn(key: Awaited<ReturnType<typeof passkey>>) {
  const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
  const res = await handler(
    atDoor("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, `https://${door}`) }, door),
  );
  assertEquals(res.status, 200, await res.clone().text());
  return await res.json();
}
// The user handle a credential was made under, as the Signal API takes it.
const userHandle = (id: string) => isoBase64URL.fromBuffer(new TextEncoder().encode(id));

Deno.test({
  name: "a guest is promoted once: its token adds no second passkey after",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const promoted = await enroll(await passkey(), guest.token);
    assertEquals(promoted.made.user, { id: guest.user.id, handle: guest.user.handle });
    // The Signal API's user handle is the one the authenticator stored, the
    // bytes register/start sent as user.id.
    assertEquals(promoted.made.passkey, { rpId: "localhost", userId: promoted.start.user.id });
    assertEquals(promoted.start.user.id, userHandle(guest.user.id));
    assertEquals((await signIn(promoted.key)).passkey, promoted.made.passkey);
    const start = await (await handler(atDoor("/auth/register/start", {}, door, guest.token))).json();
    const res = await handler(
      atDoor("/auth/register/verify", { state: start.state, response: (await passkey()).register(start.challenge, `https://${door}`) }, door),
    );
    assertEquals(res.status, 409);
    assertEquals(await res.json(), { error: "already an account" });
  },
});

Deno.test({
  name: "tokens say how they were signed in: a guest at acr 0, a passkey at phr, its binding as the authenticator reports it",
  ...opts,
  async fn() {
    const guest = await (await handler(atDoor("/auth/guest", {}, door))).json();
    const g = await verifyJwt(guest.token);
    assertEquals([g?.iss, g?.acr, g?.guest, g?.amr], ["mecha:stack", "0", undefined, undefined]);
    assert(typeof g?.auth_time === "number");
    // The test's authenticator sets no backup-eligible flag: a single-device passkey.
    const a = await verifyJwt((await enroll(await passkey(), guest.token)).made.token);
    assertEquals([a?.iss, a?.sub, a?.acr, a?.amr, a?.guest], ["mecha:stack", guest.user.id, "phr", ["pop"], undefined]);
  },
});

Deno.test({
  name: "a passkey unlocked by its person is two factors: amr says mfa only when the authenticator verified the user",
  ...opts,
  async fn() {
    const { key } = await enroll(await passkey());
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const res = await handler(
      atDoor("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, `https://${door}`, { flags: 0x05 }) }, door),
    );
    assertEquals(res.status, 200);
    assertEquals((await verifyJwt((await res.json()).token))?.amr, ["pop", "mfa"]);
  },
});

Deno.test({
  name: "a passkey's answer signs in once: replayed within its challenge's life it is refused, though a synced passkey's counter never climbs",
  ...opts,
  async fn() {
    const { key } = await enroll(await passkey());
    const answer = async () => {
      const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
      return { state: login.state, response: await key.login(login.challenge, `https://${door}`, { counter: 0 }) };
    };
    const first = await answer();
    const signed = await handler(atDoor("/auth/login/verify", first, door));
    assertEquals(signed.status, 200);
    await signed.body?.cancel();
    const replayed = await handler(atDoor("/auth/login/verify", first, door));
    assertEquals([replayed.status, await replayed.json()], [401, { error: "authentication verification failed" }]);
    // A new challenge answered at the same counter is the synced passkey's next sign-in.
    const again = await handler(atDoor("/auth/login/verify", await answer(), door));
    assertEquals(again.status, 200);
    await again.body?.cancel();
  },
});

Deno.test({
  name: "a guest's passkey sign-in into another account is login_required, holding that account for the reader to take or leave",
  ...opts,
  async fn() {
    const owner = await enroll(await passkey());
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const res = await handler(
      atDoor("/auth/login/verify", { state: login.state, response: await owner.key.login(login.challenge, `https://${door}`) }, door, guest.token),
    );
    assertEquals(res.status, 409);
    // No token: the guest stays the device's until the reader takes the account.
    const refused = await res.json();
    assertEquals([refused.error, refused.user, typeof refused.offer], ["login_required", { handle: owner.made.user.handle }, "string"]);
    const held = cookies(res);
    assertEquals(held[SESSION_COOKIE], undefined);
    const asked = await handler(atDoor("/auth/session", {}, door, undefined, held));
    assertEquals([asked.status, (await asked.json()).error], [409, "login_required"]);
    // Taking names the offer: another tab's older one answers the current offer.
    const stale = await handler(atDoor("/auth/session/switch", { offer: "another" }, door, undefined, held));
    assertEquals([stale.status, (await stale.json()).offer], [409, refused.offer]);
    const taken = await handler(atDoor("/auth/session/switch", { offer: refused.offer }, door, undefined, held));
    assertEquals(taken.status, 200);
    const session = await taken.json();
    assertEquals([session.user, (await verifyJwt(session.token))?.amr], [owner.made.user, ["pop"]]);
    const after = cookies(taken);
    assertEquals(after[HELD_COOKIE], "");
    assertEquals((await (await handler(atDoor("/auth/session", {}, door, undefined, after))).json()).user, owner.made.user);
  },
});

Deno.test({
  name: "a passkey's sign-in is the device's session: the cookie takes it up again until the passkey is gone",
  ...opts,
  async fn() {
    const { key, made } = await enroll(await passkey());
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const res = await handler(
      atDoor("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, `https://${door}`) }, door),
    );
    assertEquals(res.status, 200);
    await res.body?.cancel();
    const jar = cookies(res);
    assert(res.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`) && c.includes("HttpOnly") && c.includes("Path=/;")));
    assertEquals(jar[HINT_COOKIE], "1");
    const again = await handler(atDoor("/auth/session", {}, door, undefined, jar));
    assertEquals(again.status, 200);
    const session = await again.json();
    assertEquals(session.user, made.user);
    const claims = await verifyJwt(session.token);
    assertEquals([claims?.sub, claims?.acr], [made.user.id, "phr"]);
    // From another origin the cookie is nobody's.
    const foreign = await handler(atDoor("/auth/session", {}, door, undefined, jar, "https://evil.test"));
    assertEquals(foreign.status, 403);
    await foreign.body?.cancel();
    // The passkey removed, the session is over.
    await sql`delete from mecha_auth.webauthn_credential where user_id = ${made.user.id}`;
    const gone = await handler(atDoor("/auth/session", {}, door, undefined, jar));
    assertEquals(gone.status, 401);
    await gone.body?.cancel();
    // Signing out clears the cookies.
    const out = await handler(atDoor("/auth/signout", {}, door, undefined, jar));
    assertEquals([out.status, cookies(out)], [204, { [SESSION_COOKIE]: "", [HELD_COOKIE]: "", [HINT_COOKIE]: "" }]);
  },
});

Deno.test({
  name: "a guest's mint is the device's session while it is a guest; promoted, its cookie takes up nothing",
  ...opts,
  async fn() {
    const minted = await handler(atDoor("/auth/guest", {}, door));
    const guest = await minted.json();
    const jar = cookies(minted);
    const again = await handler(atDoor("/auth/session", {}, door, undefined, jar));
    const session = await again.json();
    assertEquals(session.user, { id: guest.user.id, handle: guest.user.handle, guest: true });
    assertEquals((await verifyJwt(session.token))?.acr, "0");
    await enroll(await passkey(), guest.token);
    const promoted = await handler(atDoor("/auth/session", {}, door, undefined, jar));
    assertEquals(promoted.status, 401);
    await promoted.body?.cancel();
  },
});

Deno.test({
  name: "a guest takes a provider's subject no account holds, once; one another account holds is taken",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const promoted = await signInAs({ ...alice, sub: "g-promote" }, guest.user.id);
    // It keeps its id and suffix and takes the provider's name.
    assertEquals(promoted, { id: guest.user.id, handle: `Alice-${guest.user.handle.slice(-4)}`, name: "Alice", email: "alice@example.test" });
    // Promoted, the guest's token adds no passkey.
    const start = await (await handler(atDoor("/auth/register/start", {}, door, guest.token))).json();
    const res = await handler(
      atDoor("/auth/register/verify", { state: start.state, response: (await passkey()).register(start.challenge, `https://${door}`) }, door),
    );
    assertEquals(res.status, 409);
    await res.body?.cancel();

    const other = await (await handler(post("/auth/guest", {}))).json();
    assertEquals(await links.userFor({ ...alice, sub: "g-promote" }, other.user.id), { taken: promoted });
    assertEquals((await sql`select count(*)::int as n from mecha_auth.identity_link where user_id = ${other.user.id}`)[0].n, 0);
  },
});

Deno.test({
  name: "a name given with the passkey is the handle's, ending in the account's own suffix",
  ...opts,
  async fn() {
    const made = await enroll(await passkey(), undefined, "  Ana  Maria ");
    assertEquals(made.made.user.handle, `Ana-Maria-${made.made.user.id.replaceAll("-", "").slice(-4)}`);
    // A guest named so keeps its id and suffix and takes the name.
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const promoted = await enroll(await passkey(), guest.token, "Davi");
    assertEquals(promoted.made.user, { id: guest.user.id, handle: `Davi-${guest.user.handle.slice(-4)}` });
    // The passkey is made under the name alone: the authenticator shows it.
    assertEquals([promoted.start.user.name, promoted.start.user.displayName], ["Davi", "Davi"]);
    // Nothing of a name left is no name.
    const empty = await handler(atDoor("/auth/register/start", { name: "🎉 !!" }, door));
    assertEquals([empty.status, await empty.json()], [400, { error: "a name needs a letter or a digit" }]);
  },
});

Deno.test({
  name: "a rename keeps the suffix and how the session was signed in; a name another account holds is refused",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const before = await verifyJwt(guest.token);
    const res = await handler(post("/auth/rename", { name: "Mango Lover" }, guest.token));
    assertEquals(res.status, 200);
    const renamed = await res.json();
    const suffix = guest.user.handle.slice(-4);
    assertEquals(renamed.user, { id: guest.user.id, handle: `Mango-Lover-${suffix}`, guest: true });
    const after = await verifyJwt(renamed.token);
    // Renaming renews nothing: the session ends when it was going to.
    assertEquals([after?.handle, after?.acr, after?.auth_time, after?.exp], [`Mango-Lover-${suffix}`, before?.acr, before?.auth_time, before?.exp]);
    assertEquals((await sql`select handle from app_user where id = ${guest.user.id}`)[0].handle, `Mango-Lover-${suffix}`);
    // Only an account with the same suffix can collide, and then it is said.
    await sql`insert into app_user (id, handle) values (gen_random_uuid(), ${`Taken-${suffix}`})`;
    const taken = await handler(post("/auth/rename", { name: "Taken" }, renamed.token));
    assertEquals([taken.status, await taken.json()], [409, { error: "name taken" }]);
    const blank = await handler(post("/auth/rename", { name: "  " }, renamed.token));
    assertEquals(blank.status, 400);
    await blank.body?.cancel();
    const nobody = await handler(post("/auth/rename", { name: "X" }));
    assertEquals(nobody.status, 401);
    await nobody.body?.cancel();
  },
});

Deno.test({
  name: "a guest's token outlives its promotion and renames nothing: it is no way into the account it became",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const promoted = await enroll(await passkey(), guest.token, "Davi");
    const res = await handler(post("/auth/rename", { name: "Mallory" }, guest.token));
    assertEquals([res.status, await res.json()], [409, { error: "already an account" }]);
    assertEquals((await sql`select handle from app_user where id = ${guest.user.id}`)[0].handle, promoted.made.user.handle);
  },
});

Deno.test({
  name: "a provider's first name names a new account, and the guest it promotes",
  ...opts,
  async fn() {
    const made = await signInAs({ ...alice, sub: "g-named", given: "Alice", name: "Alice Liddell" });
    assertEquals(made.handle, `Alice-${made.id.replaceAll("-", "").slice(-4)}`);
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const promoted = await signInAs({ ...alice, sub: "g-named-guest", given: null, name: "Bea Lima" }, guest.user.id);
    assertEquals(promoted.handle, `Bea-Lima-${guest.user.handle.slice(-4)}`);
    // Signing in again leaves the name the person chose since.
    await handler(post("/auth/rename", { name: "Bia" }, await accountToken(promoted.id, promoted.handle)));
    assertEquals((await signInAs({ ...alice, sub: "g-named-guest", given: null, name: "Bea Lima" })).handle, `Bia-${guest.user.handle.slice(-4)}`);
    // An account a provider made under a drawn name takes the provider's on
    // its next session, and keeps one it was renamed to.
    const drawn = (await (await handler(post("/auth/guest", {}))).json()).user;
    await sql`insert into mecha_auth.identity_link (provider, issuer, sub, user_id, name) values ('google', ${alice.issuer}, 'g-drawn', ${drawn.id}, 'Caio Prado')`;
    assertEquals((await links.handleOf("google", alice.issuer, "g-drawn", drawn.id))?.handle, `Caio-Prado-${drawn.handle.slice(-4)}`);
  },
});

// Regression: two promotions racing on one guest token both found it without
// a passkey, and the guest ended with two ways in.
Deno.test({
  name: "a guest's racing promotions make one passkey",
  ...opts,
  async fn() {
    const guest = await (await handler(post("/auth/guest", {}))).json();
    const starts = await Promise.all([0, 1].map(async () => await (await handler(atDoor("/auth/register/start", {}, door, guest.token))).json()));
    const keys = await Promise.all(starts.map(() => passkey()));
    const results = await Promise.all(starts.map((start, i) =>
      handler(atDoor("/auth/register/verify", { state: start.state, response: keys[i].register(start.challenge, `https://${door}`) }, door))
    ));
    assertEquals(results.map((r) => r.status).sort(), [200, 409]);
    assertEquals(await sql`select count(*)::int as n from mecha_auth.webauthn_credential where user_id = ${guest.user.id}`.then((r) => r[0].n), 1);
  },
});

Deno.test({
  name: "a passkey made at the dev door registers and signs in, whatever port the host gave the door",
  ...opts,
  async fn() {
    // The door publishes on an ephemeral port while the expected origin named
    // 8443, so every ceremony on a cluster launched without the port pinned
    // failed its origin check.
    const key = await passkey();
    const reg = await (await handler(atDoor("/auth/register/start", {}, door))).json();
    const made = await handler(
      atDoor("/auth/register/verify", { state: reg.state, response: key.register(reg.challenge, `https://${door}`) }, door),
    );
    assertEquals(made.status, 200, await made.clone().text());
    const user = (await made.json()).user;
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const signed = await handler(
      atDoor("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, `https://${door}`) }, door),
    );
    assertEquals(signed.status, 200, await signed.clone().text());
    assertEquals((await signed.json()).user, user);
  },
});

Deno.test({
  name: "a ceremony made anywhere but the door it reached is refused",
  ...opts,
  async fn() {
    const key = await passkey();
    for (const [origin, door] of [["https://evil.example", "localhost:54321"], ["https://localhost:54321", "localhost:1"]]) {
      const reg = await (await handler(atDoor("/auth/register/start", {}, door))).json();
      const res = await handler(
        atDoor("/auth/register/verify", { state: reg.state, response: key.register(reg.challenge, origin) }, door),
      );
      assertEquals(res.status, 401, `${origin} at ${door}`);
    }
  },
});

Deno.test("the dev door admits only the localhost relying party, at startup", async () => {
  // The compose default fills a forgotten WEBAUTHN_ORIGIN with the dev door;
  // a deployment naming its own relying party then booted and refused every
  // ceremony with a bare 401.
  assertEquals(admittedOrigin("localhost", "https://localhost:*"), "https://localhost:*");
  assertEquals(admittedOrigin("app.example", "https://app.example"), "https://app.example");
  assertThrows(() => admittedOrigin("app.example", "https://localhost:*"), Error, "WEBAUTHN_ORIGIN");
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
    env: { WEBAUTHN_RP_ID: "app.example", WEBAUTHN_ORIGIN: "https://localhost:*" },
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(!success);
  assertStringIncludes(new TextDecoder().decode(stderr), "serves only WEBAUTHN_RP_ID=localhost");
});

Deno.test("an origin off the relying party's domain is refused at startup", async () => {
  // Checked only from the dev door's side, an origin the compose default RP id
  // (localhost) cannot cover booted and refused every ceremony with a 401.
  assertEquals(admittedOrigin("example.com", "https://app.example.com"), "https://app.example.com");
  assertEquals(admittedOrigin("localhost", "https://localhost:8443"), "https://localhost:8443");
  assertThrows(() => admittedOrigin("localhost", "https://app.example"), Error, "is not on WEBAUTHN_RP_ID");
  assertThrows(() => admittedOrigin("example.com", "https://badexample.com"), Error, "is not on WEBAUTHN_RP_ID");
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
    env: { WEBAUTHN_RP_ID: "localhost", WEBAUTHN_ORIGIN: "https://app.example" },
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(!success);
  assertStringIncludes(new TextDecoder().decode(stderr), "is not on WEBAUTHN_RP_ID");
});

Deno.test("an origin no ceremony can have is refused at startup", async () => {
  // Compared exactly with the ceremony's bare https origin, an origin with a
  // trailing slash or a path, or http on a real host, booted and refused
  // every ceremony with a 401.
  assertEquals(admittedOrigin("localhost", "http://localhost:8080"), "http://localhost:8080");
  for (const origin of ["https://app.example/", "https://app.example/auth", "https://APP.example"]) {
    assertThrows(() => admittedOrigin("app.example", origin), Error, "is not an origin", origin);
  }
  assertThrows(() => admittedOrigin("app.example", "http://app.example"), Error, "is not https");
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
    env: { WEBAUTHN_RP_ID: "app.example", WEBAUTHN_ORIGIN: "https://app.example/" },
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(!success);
  assertStringIncludes(new TextDecoder().decode(stderr), "set it to https://app.example");
});

Deno.test("a configured origin is exact, and only localhost stands for the dev door", () => {
  assertEquals(ceremonyOrigin("https://app.example", "localhost:54321"), "https://app.example");
  assertEquals(ceremonyOrigin("https://localhost:*", "localhost:54321"), "https://localhost:54321");
  assert(ceremonyOrigin("https://localhost:*", "evil.example:54321") !== "https://evil.example:54321");
  assert(ceremonyOrigin("https://localhost:*", null).endsWith("*"));
});

// A stack's own browser reaches the dev door as https://caddy:8443; with the
// ceremony's localhost-only origin standing in for the door's, every guest's
// adoption there answered 403 "another origin" and acceptance never settled.
Deno.test("the dev door's origin is the forwarded Host's, a container's name included, never a dotted one", () => {
  assertEquals(doorOrigin("https://app.example", "caddy:8443"), "https://app.example");
  assertEquals(doorOrigin("https://localhost:*", "localhost:54321"), "https://localhost:54321");
  assertEquals(doorOrigin("https://localhost:*", "caddy:8443"), "https://caddy:8443");
  assert(doorOrigin("https://localhost:*", "evil.example:8443") !== "https://evil.example:8443");
  assert(doorOrigin("https://localhost:*", null).endsWith("*"));
  assert(ceremonyOrigin("https://localhost:*", "caddy:8443") !== "https://caddy:8443");
});

// One app with two fronts behind one door, each on its own host: with the one
// configured origin standing for both, a guest minted on the second host had
// its adoption answered 403 "another origin".
Deno.test("a door serving several sites by Host has each one's origin, and nothing beyond them", () => {
  const others = admittedOrigins("app.example", "https://app.example", "https://ops.app.example, https://app.example,https://ops.app.example");
  assertEquals(new Set(others.values()), new Set(["https://ops.app.example", "https://app.example"]));
  assertEquals(doorOrigin("https://app.example", "ops.app.example", others), "https://ops.app.example");
  assertEquals(doorOrigin("https://app.example", "OPS.app.example:443", others), "https://ops.app.example");
  assertEquals(doorOrigin("https://app.example", "app.example", others), "https://app.example");
  // Any other Host leaves the configured origin, as before.
  assertEquals(doorOrigin("https://app.example", "evil.example", others), "https://app.example");
  assertEquals(doorOrigin("https://app.example", "caddy:8443", others), "https://app.example");
  assertEquals(doorOrigin("https://app.example", "ops.app.example:8443", others), "https://app.example");
  assertEquals(doorOrigin("https://app.example", null, others), "https://app.example");
  assertEquals(doorOrigin("https://app.example", "ops.app.example"), "https://app.example");
  // A ceremony follows the same site, beside an Android app's origins.
  assertEquals(ceremonyOrigin("https://app.example", "ops.app.example", others), "https://ops.app.example");
  assertEquals(ceremonyOrigins("https://app.example", "ops.app.example", ["android:x"], others), ["https://ops.app.example", "android:x"]);
  assertEquals(ceremonyOrigins("https://app.example", "evil.example", [], others), ["https://app.example"]);
  // Behind the dev door a listed site is exact too, and the rest is the dev door's.
  const local = admittedOrigins("localhost", "https://localhost:*", "https://localhost:8443");
  assertEquals(doorOrigin("https://localhost:*", "localhost:8443", local), "https://localhost:8443");
  assertEquals(doorOrigin("https://localhost:*", "caddy:8443", local), "https://caddy:8443");
  // An empty list leaves only the primary origin.
  assertEquals(new Set(admittedOrigins("app.example", "https://app.example").values()), new Set(["https://app.example"]));
  assertEquals(new Set(admittedOrigins("app.example", "https://app.example", " , ").values()), new Set(["https://app.example"]));
});

Deno.test("a further origin is held to what WEBAUTHN_ORIGIN is, and is never a wildcard", async () => {
  assertThrows(() => admittedOrigins("app.example", "https://app.example", "https://other.example"), Error, "is not on WEBAUTHN_RP_ID");
  assertThrows(() => admittedOrigins("app.example", "https://app.example", "https://badapp.example"), Error, "is not on WEBAUTHN_RP_ID");
  assertThrows(() => admittedOrigins("app.example", "https://app.example", "http://ops.app.example"), Error, "is not https");
  assertThrows(() => admittedOrigins("app.example", "https://app.example", "https://ops.app.example/"), Error, "is not an origin");
  assertThrows(() => admittedOrigins("localhost", "https://localhost:*", "https://localhost:*"), Error, "only WEBAUTHN_ORIGIN may name");
  assertThrows(() => admittedOrigins("localhost", "https://localhost", "http://localhost"), Error, "Host localhost matches both");
  assertThrows(() => admittedOrigins("localhost", "https://localhost", "http://localhost:443"), Error, "Host localhost:443 matches both");
  assertThrows(() => admittedOrigins("localhost", "https://localhost:*", "http://localhost:8443"), Error, "conflicts with");
  assertThrows(() => admittedOrigins("localhost", "https://app.localhost", "http://localhost,https://localhost"), Error, "matches both");
  assertThrows(() => admittedOrigins("localhost", "https://localhost", "ftp://localhost"), Error, "is not https");
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
    env: { WEBAUTHN_RP_ID: "app.example", WEBAUTHN_ORIGIN: "https://app.example", WEBAUTHN_ORIGINS: "https://other.example", PRONTO_CONFIG: "" },
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(!success);
  assertStringIncludes(new TextDecoder().decode(stderr), "WEBAUTHN_ORIGINS entry https://other.example is not on WEBAUTHN_RP_ID");
});

Deno.test("a handler validates inherited sites against its own relying party", async () => {
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["eval", "--frozen", `import { coreFor } from ${JSON.stringify(new URL("./main.ts", import.meta.url).href)};
      coreFor({ rpId: "other.example", origin: "https://other.example" });`],
    env: { WEBAUTHN_RP_ID: "app.example", WEBAUTHN_ORIGIN: "https://app.example", WEBAUTHN_ORIGINS: "https://ops.app.example" },
    stderr: "piped",
  }).output();
  assert(!success);
  assertStringIncludes(new TextDecoder().decode(stderr), "https://ops.app.example is not on WEBAUTHN_RP_ID other.example");
});

/** A provider's sign-in, hinted at a guest or not. */
const signInAs = (p: Profile, guest: string | null = null) => links.userFor(p, guest) as Promise<User>;

const alice: Profile = {
  proof: { auth_time: Math.floor(Date.now() / 1000) },
  given: null,
  provider: "google",
  issuer: "https://accounts.google.com",
  sub: "g-alice",
  name: "Alice",
  picture: null,
  email: "alice@example.test",
};

Deno.test({
  name: "a provider's subject is one person, however many sign-ins race to make it",
  ...opts,
  fn: async () => {
    // Connections opened first: a sign-in on the one already open commits
    // before the others have connected, and nothing races.
    await Promise.all(Array.from({ length: 8 }, () => sql`select pg_sleep(0.05)`));
    for (const sub of ["g-race-1", "g-race-2", "g-race-3"]) {
      const racers = await Promise.all(Array.from({ length: 8 }, () => signInAs({ ...alice, sub })));
      assertEquals(new Set(racers.map((u) => u.id)).size, 1, sub);
    }
    const users = [await signInAs(alice)];
    const [link] = await sql`select user_id, email from mecha_auth.identity_link where provider = 'google' and sub = 'g-alice'`;
    assertEquals(link.user_id, users[0].id);
    assertEquals(link.email, "alice@example.test");
    await signInAs({ ...alice, name: "Alice B.", email: "alice.b@example.test" });
    assertEquals((await sql`select name, email from mecha_auth.identity_link where sub = 'g-alice'`)[0], {
      name: "Alice B.",
      email: "alice.b@example.test",
    });
    assertEquals(await links.handleOf("google", alice.issuer, alice.sub, users[0].id), {
      handle: users[0].handle,
      name: "Alice B.",
      email: "alice.b@example.test",
    });
    const token = await accountToken(users[0].id, users[0].handle, { name: "Alice B.", email: "alice.b@example.test" });
    const who = await handler(new Request("http://auth:9999/auth/whoami", { headers: { authorization: `Bearer ${token}` } }));
    assertEquals(who.status, 200);
    assertEquals(await who.json(), { id: users[0].id, handle: users[0].handle, name: "Alice B.", email: "alice.b@example.test" });
  },
});

Deno.test({
  name: "a session is only a provider's while its link is there",
  ...opts,
  fn: async () => {
    const guest = (await (await handler(post("/auth/guest", {}))).json()).user;
    assertEquals(await links.handleOf("google", alice.issuer, alice.sub, guest.id), null);
    const u = await signInAs({ ...alice, sub: "g-revoked" });
    assertEquals((await links.handleOf("google", alice.issuer, "g-revoked", u.id))?.handle, u.handle);
    // Regression: a way named only its provider, so a link of the provider
    // put in a removed one's place took the removed subject's sessions back.
    await sql`delete from mecha_auth.identity_link where sub = 'g-revoked'`;
    await sql`insert into mecha_auth.identity_link (provider, issuer, sub, user_id) values ('google', ${alice.issuer}, 'g-replacement', ${u.id})`;
    assertEquals(await links.handleOf("google", alice.issuer, "g-revoked", u.id), null);
  },
});

Deno.test({
  name: "legacy links require their original issuer before migration can admit sign-in",
  ...opts,
  fn: async () => {
    await sql`DROP TABLE mecha_auth.schema_migrations`;
    // The shape its auth service made, in public, with a row signed in through the broker.
    await sql`drop view public.identity_link`;
    await sql`drop table mecha_auth.identity_link`;
    await sql`create table identity_link (
      provider text not null, sub text not null,
      user_id uuid not null unique references app_user(id) on delete cascade,
      created_at timestamptz not null default now(), primary key (provider, sub))`;
    const guest = (await (await handler(post("/auth/guest", {}))).json()).user;
    await sql`insert into identity_link (provider, sub, user_id) values ('google', 'pairwise-1', ${guest.id})`;
    await assertRejects(() => migrate(), Error, "identity_link has unassigned issuers");
    assertEquals((await sql`SELECT to_regclass('mecha_auth.schema_migrations') AS ledger`)[0].ledger, null);
    await sql`alter table identity_link add column issuer text`;
    await sql`update identity_link set issuer = ${alice.issuer}`;
    await migrate();
    assertEquals((await signInAs({ ...alice, sub: "pairwise-1", name: null, picture: null, email: null })).id, guest.id);
    const replacement = await signInAs({ ...alice, issuer: "https://broker.test", sub: "pairwise-1" });
    assert(replacement.id !== guest.id);
    assertEquals(await links.handleOf("google", "https://broker.test", "pairwise-1", guest.id), null);
    assertEquals(await links.handleOf("google", alice.issuer, "pairwise-1", guest.id), { handle: guest.handle, name: null, email: null });
  },
});

// An app grants every table in public, BYPASSRLS roles included, and the CRUD
// API serves public: the links and passkeys decide who signs in as whom, so
// no app grant reaches them.
Deno.test({
  name: "no app grant reaches the links or the passkeys",
  ...opts,
  fn: async () => {
    const owner = await signInAs({ ...alice, sub: "g-closed" });
    const rollback = new Error("rolled back");
    const tried = await sql.begin(async (tx) => {
      await tx`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_probe') THEN CREATE ROLE service_probe NOLOGIN BYPASSRLS; END IF;
      END $$`;
      await tx`GRANT USAGE ON SCHEMA public TO app_user, service_probe`;
      await tx`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_user, service_probe`;
      await tx`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user, service_probe`;
      const seen: Record<string, string> = {};
      for (const role of ["app_user", "service_probe"]) {
        for (const query of ["select * from mecha_auth.identity_link", "select * from mecha_auth.webauthn_credential",
          `insert into mecha_auth.webauthn_credential (id, user_id, public_key) values ('stolen', '${owner.id}', '\\x00')`,
          "select * from identity_link", "select * from webauthn_credential"]) {
          await tx`SAVEPOINT probe`;
          await tx.unsafe(`SET LOCAL ROLE ${role}`);
          seen[`${role}: ${query}`] = await tx.unsafe(query).then(() => "answered", (e: Error) => e.message);
          await tx`ROLLBACK TO SAVEPOINT probe`;
        }
      }
      throw Object.assign(rollback, { seen });
    }).catch((e) => e === rollback ? (e as Error & { seen: Record<string, string> }).seen : Promise.reject(e));
    for (const [probe, outcome] of Object.entries(tried)) {
      if (probe.includes("mecha_auth.")) assertEquals(outcome, "permission denied for schema mecha_auth", probe);
      else assert(outcome.startsWith("permission denied for "), `${probe}: ${outcome}`);
    }
    const left = await sql`select c.relname, c.relkind, to_jsonb(c.reloptions) as reloptions from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('identity_link', 'webauthn_credential') order by 1`;
    assertEquals(left.map((r) => [r.relname, r.relkind, r.reloptions]), [
      ["identity_link", "v", ["security_invoker=true"]],
      ["webauthn_credential", "v", ["security_invoker=true"]],
    ]);
    assertEquals((await signInAs({ ...alice, sub: "g-closed", name: "Still Alice" })).id, owner.id);
  },
});

// A release before mecha_auth made both tables in public, where an app's
// grants reached them; they move with their rows and without those grants,
// and an earlier release still running reads and writes through the views
// left behind, while one starting again fails rather than making empty tables.
Deno.test({
  name: "tables an earlier release made in public move with their rows and none of public's grants",
  ...opts,
  fn: async () => {
    await sql`DROP TABLE mecha_auth.schema_migrations`;
    const owner = await signInAs({ ...alice, sub: "g-moved" });
    await sql`insert into mecha_auth.webauthn_credential (id, user_id, public_key) values ('moved', ${owner.id}, '\\x01')`;
    for (const table of ["webauthn_credential", "identity_link"]) {
      await sql.unsafe(`drop view public.${table}`);
      await sql.unsafe(`alter table mecha_auth.${table} set schema public`);
      await sql.unsafe(`grant select, insert, update, delete on public.${table} to app_user`);
    }
    await sql`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'column_probe') THEN CREATE ROLE column_probe NOLOGIN; END IF;
    END $$`;
    await sql`grant select (user_id) on public.webauthn_credential to column_probe`;
    await sql`grant usage on schema mecha_auth to app_user`;
    await migrate();
    const [schema] = await sql`select has_schema_privilege('app_user', 'mecha_auth', 'USAGE') as usable`;
    assertEquals(schema.usable, false);
    const [column] = await sql`select has_column_privilege('column_probe', 'mecha_auth.webauthn_credential', 'user_id', 'select') as granted`;
    assertEquals(column.granted, false);
    for (const table of ["webauthn_credential", "identity_link"]) {
      const [acl] = await sql`select has_table_privilege('app_user', ${"mecha_auth." + table}, 'select, insert, update, delete') as granted`;
      assertEquals(acl.granted, false, table);

    }
    assertEquals((await sql`select user_id from mecha_auth.webauthn_credential where id = 'moved'`)[0].user_id, owner.id);
    assertEquals((await signInAs({ ...alice, sub: "g-moved" })).id, owner.id);
    await sql`insert into webauthn_credential (id, user_id, public_key) values ('through-view', ${owner.id}, '\\x02')`;
    assertEquals((await sql`select count(*)::int as n from mecha_auth.webauthn_credential where id = 'through-view'`)[0].n, 1);
    await assertRejects(() => sql`ALTER TABLE identity_link ADD COLUMN IF NOT EXISTS issuer text`, Error, "cannot be performed on relation");
  },
});

const startup = async (env: Record<string, string>) => {
  const { success, stderr } = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
    env,
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(!success);
  return new TextDecoder().decode(stderr);
};

Deno.test("a provider its deployment names without its client is refused at startup", async () => {
  const config = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.writeTextFile(config, JSON.stringify({ deployments: { dev: { identity: { providers: ["google"] } } } }));
  assertStringIncludes(await startup({ PRONTO_CONFIG: config, PRONTO_DEPLOYMENT: "dev" }), "OIDC_GOOGLE_CLIENT_ID is required");
});

// Outside pronto the service read OIDC_PROVIDERS where it was told no
// config.json: two sources of providers, one of them silent when unset.
Deno.test("an auth service told no config.json, or no deployment of it, is refused at startup", async () => {
  assertStringIncludes(await startup({ PRONTO_CONFIG: "", PRONTO_DEPLOYMENT: "dev" }), "PRONTO_CONFIG is not set");
  const config = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.writeTextFile(config, JSON.stringify({ deployments: { dev: {} } }));
  assertStringIncludes(await startup({ PRONTO_CONFIG: config, PRONTO_DEPLOYMENT: "" }), "PRONTO_DEPLOYMENT is not set");
});

Deno.test({
  name: "ANDROID_APK_KEY_HASHES normalizes bare and prefixed hashes, verifies Android ceremonies, and refuses bad hashes",
  ...opts,
  async fn() {
    const hashA = await sha256url("release-signing-cert-a");
    const hashB = await sha256url("debug-signing-cert-b");
    const hashUnlisted = await sha256url("attacker-signing-cert");
    assertEquals(
      androidOrigins(`${hashA}, android:apk-key-hash:${hashB}, ${hashA}=`),
      [`android:apk-key-hash:${hashA}`, `android:apk-key-hash:${hashB}`],
    );
    assertEquals(
      ceremonyOrigins("https://snapcards.fun", null, androidOrigins(hashA)),
      ["https://snapcards.fun", `android:apk-key-hash:${hashA}`],
    );
    for (const bad of ["not-a-sha256", "ab+cd/ef".padEnd(43, "a"), "a".repeat(42)]) {
      assertThrows(() => androidOrigins(bad), Error, "not a base64url SHA-256 hash", bad);
    }
    const { success, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--frozen", fileURLToPath(new URL("./main.ts", import.meta.url))],
      env: { WEBAUTHN_RP_ID: "localhost", WEBAUTHN_ORIGIN: "https://localhost:*", ANDROID_APK_KEY_HASHES: "bad-hash" },
      stdout: "null",
      stderr: "piped",
    }).output();
    assert(!success);
    assertStringIncludes(new TextDecoder().decode(stderr), "ANDROID_APK_KEY_HASHES");

    const androidServe = createHandler({
      rpId: "localhost",
      origin: "https://localhost:54321",
      androidApkKeyHashes: `${hashA},android:apk-key-hash:${hashB}`,
    });
    const apkOrigin = `android:apk-key-hash:${hashA}`;
    const key = await passkey();

    const reg = await (await androidServe(post("/auth/register/start", {}))).json();
    // Unlisted APK signing key is refused.
    const badReg = await androidServe(
      post("/auth/register/verify", { state: reg.state, response: key.register(reg.challenge, `android:apk-key-hash:${hashUnlisted}`) }),
    );
    assertEquals(badReg.status, 401);

    const made = await androidServe(
      post("/auth/register/verify", { state: reg.state, response: key.register(reg.challenge, apkOrigin), refresh: true }),
    );
    assertEquals(made.status, 200, await made.clone().text());
    const registered = await made.json();
    assertEquals(typeof registered.refresh_token, "string");

    const login = await (await androidServe(post("/auth/login/start", {}))).json();
    const badLogin = await androidServe(
      post("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, `android:apk-key-hash:${hashUnlisted}`) }),
    );
    assertEquals(badLogin.status, 401);

    const signed = await androidServe(
      post("/auth/login/verify", { state: login.state, response: await key.login(login.challenge, apkOrigin), refresh: true }),
    );
    assertEquals(signed.status, 200, await signed.clone().text());
    const loggedIn = await signed.json();
    assertEquals(loggedIn.user, registered.user);
    assertEquals(typeof loggedIn.refresh_token, "string");
  },
});

Deno.test({
  name: "POST /auth/refresh rotates refresh tokens across guest and account sessions and revokes the family on replay",
  ...opts,
  async fn() {
    assertEquals((await handler(post("/auth/refresh", {}))).status, 400);
    assertEquals((await handler(post("/auth/refresh", { refresh_token: "unknown-token" }))).status, 401);

    // Guest session mints an opaque refresh_token stored hashed in mecha_auth.auth_refresh_token.
    // A browser renews by its cookie and is given no refresh token; a native host asks.
    assertEquals((await (await handler(post("/auth/guest", {}))).json()).refresh_token, undefined);
    const guest1 = await (await handler(post("/auth/guest", { refresh: true }))).json();
    assertEquals(typeof guest1.refresh_token, "string");
    const hash1 = await sha256url(guest1.refresh_token);
    const [stored1] = await sql`select family_id, expires_at, replaced_by, revoked_at
      from mecha_auth.auth_refresh_token where token_hash = ${hash1}`;
    assert(stored1 !== undefined);
    assertEquals(stored1.replaced_by, null);
    assertEquals(stored1.revoked_at, null);
    const ttlSeconds = Math.round((new Date(stored1.expires_at as Date).getTime() - Date.now()) / 1000);
    assert(Math.abs(ttlSeconds - REFRESH_TOKEN_TTL_S) < 120, `expected ~90d TTL, got ${ttlSeconds}s`);

    // Rotating a guest refresh token keeps the user and how it signed in: a
    // renewal is no new sign-in.
    const rot1Res = await handler(post("/auth/refresh", { refresh_token: guest1.refresh_token }));
    assertEquals(rot1Res.status, 200);
    const rot1 = await rot1Res.json();
    assertEquals(rot1.user, guest1.user);
    const [first, renewed] = [await verifyJwt(guest1.token), await verifyJwt(rot1.token)];
    assertEquals(renewed?.acr, "0");
    assertEquals(renewed?.auth_time, first?.auth_time);
    assert(rot1.refresh_token !== guest1.refresh_token);

    // Rotating a second time advances the chain inside the same family.
    const rot2Res = await handler(post("/auth/refresh", { refresh_token: rot1.refresh_token }));
    assertEquals(rot2Res.status, 200);
    const rot2 = await rot2Res.json();
    assertEquals(rot2.user, guest1.user);

    // Replaying the already-rotated first token revokes the entire family, including rot2.refresh_token.
    const replay = await handler(post("/auth/refresh", { refresh_token: guest1.refresh_token }));
    assertEquals(replay.status, 401);
    const descendant = await handler(post("/auth/refresh", { refresh_token: rot2.refresh_token }));
    assertEquals(descendant.status, 401);
    const family = await sql`select count(*)::int as total, count(revoked_at)::int as revoked
      from mecha_auth.auth_refresh_token where family_id = ${stored1.family_id}`;
    assertEquals(family[0].total, 3);
    assertEquals(family[0].revoked, 3);

    // Expired refresh token is refused.
    const guest2 = await (await handler(post("/auth/guest", { refresh: true }))).json();
    await sql`update mecha_auth.auth_refresh_token set expires_at = now() - interval '1 second'
      where token_hash = ${await sha256url(guest2.refresh_token)}`;
    assertEquals((await handler(post("/auth/refresh", { refresh_token: guest2.refresh_token }))).status, 401);
  },
});

Deno.test({
  name: "native OIDC PKCE ticket flow, guest-to-OIDC promotion, a second guest held and never merged, and DELETE /auth/account",
  ...opts,
  async fn() {
    await sql`CREATE TABLE IF NOT EXISTS owned_deck (
      id uuid primary key default gen_random_uuid(),
      owner uuid not null references app_user(id) on delete cascade,
      title text not null,
      scope_id text generated always as ('public:') stored not null
    )`;
    await sql`CREATE TABLE IF NOT EXISTS owned_fav (
      id uuid primary key default gen_random_uuid(),
      user_id uuid not null references app_user(id) on delete cascade,
      slug text not null,
      scope_id text generated always as ('user:' || user_id) stored not null,
      unique (user_id, slug)
    )`;
    await sql`CALL rls_protect('owned_deck')`;
    await sql`CALL rls_protect('owned_fav')`;

    const issuer = "https://accounts.google.com";
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "k1" };
    const codes = new Map<string, { client: string; redirect: string; challenge: string; nonce: string }>();
    let currentSub = "oidc-native-1";
    let currentName = "Native Alice";
    let currentEmail = "native.alice@example.test";

    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        });
      }
      if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] });
      if (url === `${issuer}/token`) {
        const form = new URLSearchParams(String(init?.body));
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        if (!grant || (await sha256url(form.get("code_verifier") ?? "")) !== grant.challenge) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s));
        const head = b64(JSON.stringify({ alg: "ES256", kid: "k1", typ: "JWT" }));
        const payload = b64(JSON.stringify({
          iss: issuer,
          aud: grant.client,
          sub: currentSub,
          name: currentName,
          email: currentEmail,
          email_verified: true,
          nonce: grant.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }));
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, new TextEncoder().encode(`${head}.${payload}`)),
        );
        return Response.json({ id_token: `${head}.${payload}.${encodeBase64Url(sig)}` });
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    const providers = providersFrom((k) => ({ OIDC_GOOGLE_CLIENT_ID: "origin" }[k]), { providers: ["google"] });
    const serve = createHandler({
      rpId: "localhost",
      origin: "https://localhost:54321",
      nativeSchemes: "snapcards",
      providers,
      fetcher,
    });

    const nativeSignIn = async (queryExtra = "", headers: Record<string, string> = {}) => {
      const verifier = randomToken(32);
      const challenge = await sha256url(verifier);
      const startRes = await serve(
        new Request(`https://localhost:54321/auth/oidc/google/start?return=native&code_challenge=${challenge}${queryExtra}`, { headers }),
      );
      assertEquals(startRes.status, 303);
      assertEquals(startRes.headers.getSetCookie(), []);
      const authUrl = new URL(startRes.headers.get("location")!);
      const code = crypto.randomUUID();
      codes.set(code, {
        client: authUrl.searchParams.get("client_id")!,
        redirect: authUrl.searchParams.get("redirect_uri")!,
        challenge: authUrl.searchParams.get("code_challenge")!,
        nonce: authUrl.searchParams.get("nonce")!,
      });
      const cbRes = await serve(
        new Request(`https://localhost:54321/auth/oidc/google/callback?code=${code}&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`),
      );
      assertEquals(cbRes.status, 303);
      assertEquals(cbRes.headers.getSetCookie(), []);
      const loc = new URL(cbRes.headers.get("location")!);
      assertEquals(`${loc.protocol}//${loc.host}${loc.pathname}`, "snapcards://auth/callback");
      return { ticket: loc.searchParams.get("ticket")!, verifier };
    };

    // 1. Guest promotes onto an unlinked OIDC identity: keeps guest UUID and all owned rows, and takes
    //    the provider's name, as a browser's guest does.
    const guestA = await (await serve(post("/auth/guest", {}))).json();
    await sql`insert into owned_deck (owner, title) values (${guestA.user.id}, 'Birds of Brazil')`;
    await sql`insert into owned_fav (user_id, slug) values (${guestA.user.id}, 'deck-shared'), (${guestA.user.id}, 'deck-a')`;

    const flow1 = await nativeSignIn(`&promote_token=${encodeURIComponent(guestA.token)}`);
    const redeemed1 = await serve(
      new Request("https://localhost:54321/auth/oidc/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: flow1.ticket, code_verifier: flow1.verifier }),
      }),
    );
    assertEquals(redeemed1.status, 200);
    const sessionA = await redeemed1.json();
    assertEquals(sessionA.user, {
      id: guestA.user.id,
      handle: nameHandle("Native Alice", guestA.user.id),
      name: "Native Alice",
      email: "native.alice@example.test",
    });
    assert((await verifyJwt(sessionA.token))?.acr !== "0", "a promoted guest's session is no guest's");
    assertEquals(typeof sessionA.refresh_token, "string");
    // Ticket row was atomically deleted on consumption; replay fails.
    assertEquals((await sql`select count(*)::int as n from mecha_auth.auth_native_ticket where id = ${flow1.ticket}`)[0].n, 0);
    const replayRes = await serve(
      new Request("https://localhost:54321/auth/oidc/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: flow1.ticket, code_verifier: flow1.verifier }),
      }),
    );
    assertEquals(replayRes.status, 401);

    // Refreshing an OIDC-promoted account preserves non-guest claims and profile fields.
    const refreshedA = await (await serve(post("/auth/refresh", { refresh_token: sessionA.refresh_token }))).json();
    assertEquals(refreshedA.user, sessionA.user);
    assert((await verifyJwt(refreshedA.token))?.acr !== "0", "its renewal neither");
    assertEquals((await verifyJwt(refreshedA.token))?.email, "native.alice@example.test");

    // guestA's token outlived its promotion: it is no way into the account it became, so it
    // deletes nothing.
    const staleDelete = await serve(new Request("https://localhost:54321/auth/account", {
      method: "DELETE",
      headers: { authorization: `Bearer ${guestA.token}` },
    }));
    assertEquals(staleDelete.status, 409);
    assertEquals((await sql`select count(*)::int as n from app_user where id = ${guestA.user.id}`)[0].n, 1);

    // 2. A second guest signing in to the subject guestA's account holds is login_required, as in a browser:
    //    nothing moves between them, and switching is the ticket the refusal hands back.
    const guestB = await (await serve(post("/auth/guest", {}))).json();
    await sql`insert into owned_deck (owner, title) values (${guestB.user.id}, 'Offline Trees')`;
    await sql`insert into owned_fav (user_id, slug) values (${guestB.user.id}, 'deck-shared'), (${guestB.user.id}, 'deck-b')`;

    const flow2 = await nativeSignIn("", { authorization: `Bearer ${guestB.token}` });
    const redeem = (ticket: string, verifier: string) =>
      serve(new Request("https://localhost:54321/auth/oidc/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket, code_verifier: verifier }),
      }));
    const heldRes = await redeem(flow2.ticket, flow2.verifier);
    assertEquals(heldRes.status, 409);
    const held = await heldRes.json();
    assertEquals(held.error, "login_required");
    assertEquals(held.user.handle, sessionA.user.handle);
    const titles = async (owner: string) => (await sql`select title from owned_deck where owner = ${owner} order by 1`).map((d) => d.title);
    assertEquals(await titles(guestA.user.id), ["Birds of Brazil"]);
    assertEquals(await titles(guestB.user.id), ["Offline Trees"]);
    const favs = await sql`select slug from owned_fav where user_id = ${guestA.user.id} order by 1`;
    assertEquals(favs.map((f) => f.slug), ["deck-a", "deck-shared"]);
    const switched = await (await redeem(held.ticket, flow2.verifier)).json();
    assertEquals(switched.user.id, guestA.user.id);
    assertEquals((await sql`select count(*)::int as n from app_user where id = ${guestB.user.id}`)[0].n, 1);

    // 3. Wrong code_verifier and expired ticket in Postgres are both refused with 401.
    currentSub = "oidc-native-2";
    currentName = "Bob";
    currentEmail = "bob@example.test";
    const flowWrong = await nativeSignIn();
    const wrongRes = await serve(
      new Request("https://localhost:54321/auth/oidc/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: flowWrong.ticket, code_verifier: randomToken(32) }),
      }),
    );
    assertEquals(wrongRes.status, 401);
    assertEquals((await sql`select count(*)::int as n from mecha_auth.auth_native_ticket where id = ${flowWrong.ticket}`)[0].n, 0);

    const flowExpired = await nativeSignIn();
    await sql`update mecha_auth.auth_native_ticket set expires_at = now() - interval '1 second' where id = ${flowExpired.ticket}`;
    const expiredRes = await serve(
      new Request("https://localhost:54321/auth/oidc/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ticket: flowExpired.ticket, code_verifier: flowExpired.verifier }),
      }),
    );
    assertEquals(expiredRes.status, 401);

    // 4. DELETE /auth/account requires an app_user bearer token and cascades credentials, links, refresh tokens, and owned rows.
    assertEquals((await serve(new Request("https://localhost:54321/auth/account", { method: "DELETE" }))).status, 401);
    const shapeOnly = await signJwt({ typ: "shape", table: "article", where: PUBLIC_WHERE, sub: guestA.user.id, exp: Math.floor(Date.now() / 1000) + 60 });
    assertEquals(
      (await serve(new Request("https://localhost:54321/auth/account", {
        method: "DELETE",
        headers: { authorization: `Bearer ${shapeOnly}` },
      }))).status,
      401,
    );

    const delRes = await serve(
      new Request("https://localhost:54321/auth/account", {
        method: "DELETE",
        headers: { authorization: `Bearer ${refreshedA.token}` },
      }),
    );
    assertEquals(delRes.status, 200);
    assertEquals(await delRes.json(), { deleted: true });
    assertEquals((await sql`select count(*)::int as n from app_user where id = ${guestA.user.id}`)[0].n, 0);
    assertEquals((await sql`select count(*)::int as n from mecha_auth.identity_link where user_id = ${guestA.user.id}`)[0].n, 0);
    assertEquals((await sql`select count(*)::int as n from mecha_auth.auth_refresh_token where user_id = ${guestA.user.id}`)[0].n, 0);
    assertEquals((await sql`select count(*)::int as n from owned_deck where owner = ${guestA.user.id}`)[0].n, 0);
    assertEquals((await sql`select count(*)::int as n from owned_fav where user_id = ${guestA.user.id}`)[0].n, 0);
    assertEquals((await serve(post("/auth/refresh", { refresh_token: refreshedA.refresh_token }))).status, 401);

    // New auth tables are sealed in mecha_auth and exempt in rls_exempt; nothing merges a guest.
    for (const rel of ["mecha_auth.auth_native_ticket", "mecha_auth.auth_refresh_token"]) {
      const [acl] = await sql`select has_table_privilege('app_user', ${rel}, 'select, insert, update, delete') as granted,
        exists (select 1 from mecha.rls_exempt where table_name = ${rel}) as exempt`;
      assertEquals(acl.granted, false, rel);
      assertEquals(acl.exempt, true, rel);
    }
    const [merge] = await sql`select to_regprocedure('mecha_auth.adopt_guest(uuid, uuid)') is null as gone`;
    assertEquals(merge.gone, true);

    await sql`DROP TABLE owned_fav, owned_deck`;
  },
});

Deno.test({
  name: "guest adoption ignores legacy and invalid cookies but preserves a valid device session",
  ...opts,
  async fn() {
    const origin = `https://${door}`;
    const minted = await handler(atDoor("/auth/guest", { cookie: false }, door, undefined, undefined, origin));
    const { token } = await minted.json();
    const own = cookies(await handler(atDoor("/auth/guest", {}, door, undefined, undefined, origin)));
    for (const planted of [{ mecha_session: own[SESSION_COOKIE] }, { [SESSION_COOKIE]: "invalid" }] as Record<string, string>[]) {
      const adopted = await handler(atDoor("/auth/session/adopt", {}, door, token, planted, origin));
      assertEquals(adopted.status, 200);
      assert(cookies(adopted)[SESSION_COOKIE]);
      await adopted.body?.cancel();
    }
    const refused = await handler(atDoor("/auth/session/adopt", {}, door, token, own, origin));
    assertEquals(refused.status, 409);
    await refused.body?.cancel();
  },
});

Deno.test({
  name: "a passkey registered on the primary site signs in on a listed site",
  ...opts,
  async fn() {
    const primary = "app.example";
    const secondary = "ops.app.example";
    const serve = createHandler({ rpId: primary, origin: `https://${primary}`, origins: [`https://${secondary}`] });
    const key = await passkey(primary);
    const registration = await (await serve(atDoor("/auth/register/start", {}, primary))).json();
    const made = await serve(atDoor("/auth/register/verify", {
      state: registration.state,
      response: key.register(registration.challenge, `https://${primary}`),
    }, primary));
    assertEquals(made.status, 200);
    const account = await made.json();
    const login = await (await serve(atDoor("/auth/login/start", {}, secondary))).json();
    const signed = await serve(atDoor("/auth/login/verify", {
      state: login.state,
      response: await key.login(login.challenge, `https://${secondary}`),
    }, secondary));
    assertEquals(signed.status, 200);
    assertEquals((await signed.json()).user.id, account.user.id);
  },
});

Deno.test({
  name: "a guest minted on a second site of the door is adopted there; from elsewhere it is still refused",
  ...opts,
  async fn() {
    const site = "ops.app.example";
    const mint = async (serve: (req: Request) => Promise<Response>) =>
      (await (await serve(atDoor("/auth/guest", { cookie: false }, site, undefined, undefined, `https://${site}`))).json()).token;
    // One origin configured: the second site is another origin, as before.
    const single = createHandler({ rpId: "app.example", origin: "https://app.example", origins: [] });
    const lone = await single(atDoor("/auth/session/adopt", {}, site, await mint(single), undefined, `https://${site}`));
    assertEquals(lone.status, 403);
    await lone.body?.cancel();
    // Listed, the site's own page adopts it, and the cookie is that host's own.
    const serve = createHandler({ rpId: "app.example", origin: "https://app.example", origins: `https://${site}` });
    const token = await mint(serve);
    const adopted = await serve(atDoor("/auth/session/adopt", {}, site, token, undefined, `https://${site}`));
    assertEquals([adopted.status, Boolean(cookies(adopted)[SESSION_COOKIE])], [200, true]);
    assert(adopted.headers.getSetCookie().every((c) => !/;\s*domain=/i.test(c)), "no cookie is shared with a sibling host");
    // Another listed site's page, or a foreign one, is still another origin.
    for (const origin of ["https://app.example", "https://evil.test"]) {
      const refused = await serve(atDoor("/auth/session/adopt", {}, site, await mint(serve), undefined, origin));
      assertEquals(refused.status, 403, origin);
      await refused.body?.cancel();
    }
    // A Host outside the set is the configured origin's, as before.
    const elsewhere = await serve(atDoor("/auth/session/adopt", {}, "evil.test", await mint(serve), undefined, "https://evil.test"));
    assertEquals(elsewhere.status, 403);
    await elsewhere.body?.cancel();
  },
});

// Last, and it has to be: Deno runs tests in source order, and this closes the
// pool every test above it queries through.
Deno.test({
  name: "a page elsewhere may mint a guest for its own token, never this browser's session",
  ...opts,
  async fn() {
    const foreign = await handler(atDoor("/auth/guest", {}, door, undefined, undefined, "https://evil.test"));
    assertEquals(foreign.status, 200);
    assertEquals(typeof (await foreign.json()).token, "string");
    assertEquals(foreign.headers.getSetCookie(), []);
    const own = await handler(atDoor("/auth/guest", {}, door, undefined, undefined, `https://${door}`));
    assert(cookies(own)[SESSION_COOKIE], "the door's own page is given the device's session");
    // Minted ahead of the reader, it waits to be adopted: a sign-in finished meanwhile keeps the device.
    const ahead = await handler(atDoor("/auth/guest", { cookie: false }, door, undefined, undefined, `https://${door}`));
    assertEquals(ahead.headers.getSetCookie(), []);
    const kept = await ahead.json();
    const adopted = await handler(atDoor("/auth/session/adopt", {}, door, kept.token, undefined, `https://${door}`));
    assertEquals([adopted.status, Boolean(cookies(adopted)[SESSION_COOKIE])], [200, true]);
    assertEquals((await handler(atDoor("/auth/session/adopt", {}, door, kept.token, cookies(adopted), `https://${door}`))).status, 409);
    const inStack = await (await handler(atDoor("/auth/guest", { cookie: false }, "caddy:8443", undefined, undefined, "https://caddy:8443"))).json();
    const there = await handler(atDoor("/auth/session/adopt", {}, "caddy:8443", inStack.token, undefined, "https://caddy:8443"));
    assertEquals([there.status, Boolean(cookies(there)[SESSION_COOKIE])], [200, true]);
    assertEquals((await handler(atDoor("/auth/session/adopt", {}, "caddy:8443", inStack.token, undefined, "https://evil.test"))).status, 403);
  },
});

Deno.test({
  name: "a registration's answer makes one account, once, even after that account is deleted",
  ...opts,
  async fn() {
    const key = await passkey();
    const start = await (await handler(atDoor("/auth/register/start", {}, door))).json();
    const answer = { state: start.state, response: key.register(start.challenge, `https://${door}`) };
    const made = await (await handler(atDoor("/auth/register/verify", answer, door))).json();
    const gone = await handler(new Request("http://auth:9999/auth/account", { method: "DELETE", headers: { authorization: `Bearer ${made.token}` } }));
    assertEquals(gone.status, 200);
    assertEquals((await handler(atDoor("/auth/register/verify", answer, door))).status, 401);
    assertEquals((await sql`select count(*)::int as n from app_user where id = ${made.user.id}`)[0].n, 0);
  },
});

Deno.test({
  name: "a native host's refresh family renews only while the passkey it signed in with is the account's",
  ...opts,
  async fn() {
    const key = await passkey();
    const start = await (await handler(atDoor("/auth/register/start", {}, door))).json();
    const made = await (await handler(
      atDoor("/auth/register/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`), refresh: true }, door),
    )).json();
    const renewed = await (await handler(post("/auth/refresh", { refresh_token: made.refresh_token }))).json();
    assertEquals(renewed.user.id, made.user.id);
    await sql`delete from mecha_auth.webauthn_credential where user_id = ${made.user.id}`;
    assertEquals((await handler(post("/auth/refresh", { refresh_token: renewed.refresh_token }))).status, 401);
  },
});

Deno.test({
  name: "a counter that climbed is not reset by a zero: 0 follows only 0",
  ...opts,
  async fn() {
    const owner = await enroll(await passkey());
    const answer = async (counter: number) => {
      const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
      return await handler(atDoor("/auth/login/verify", { state: login.state, response: await owner.key.login(login.challenge, `https://${door}`, { counter }) }, door));
    };
    assertEquals((await answer(5)).status, 200);
    assertEquals((await answer(0)).status, 401);
    assertEquals((await answer(6)).status, 200);
  },
});

Deno.test({
  name: "a guest a tab kept from before sessions said how they were signed in becomes this device's session, once",
  ...opts,
  async fn() {
    const id = crypto.randomUUID();
    await sql`insert into app_user (id, handle) values (${id}, ${`fig-ibis-${id.slice(-4)}`})`;
    const legacy = await signJwt({ iss: "mecha:stack", role: "app_user", sub: id, handle: `fig-ibis-${id.slice(-4)}`, guest: true, exp: Math.floor(Date.now() / 1000) + 600 });
    const up = await handler(atDoor("/auth/session/adopt", {}, door, legacy));
    assertEquals(up.status, 200, await up.clone().text());
    const body = await up.json();
    assertEquals([body.user.id, body.user.guest, (await verifyJwt(body.token))?.acr], [id, true, "0"]);
    const jar = cookies(up);
    assert(jar[SESSION_COOKIE]);
    // Once: a browser holding a session takes up no earlier guest over it.
    assertEquals((await handler(atDoor("/auth/session/adopt", {}, door, legacy, jar))).status, 409);
    // And only a guest's: an account's session is no such token.
    const key = await passkey();
    const person = (await enroll(key)).made;
    assertEquals((await handler(atDoor("/auth/session/adopt", {}, door, person.token))).status, 400);
  },
});


Deno.test({
  name: "a connection runs no query of its own, so a statement timeout can only fail a request, not end the process",
  ...opts,
  fn: () => {
    // Regression: the array-type fetch postgres.js runs on connect timed out
    // under load, its rejection unhandled, and the auth service exited.
    assertEquals(sql.options.fetch_types, false);
  },
});

/** A new account at the door, signed in by a passkey, with the cookies the
 * browser keeps. */
async function account() {
  const key = await passkey();
  const start = await (await handler(atDoor("/auth/register/start", {}, door))).json();
  const res = await handler(atDoor("/auth/register/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`, true) }, door));
  assertEquals(res.status, 200, await res.clone().text());
  return { user: (await res.json()).user as { id: string; handle: string }, jar: cookies(res), key };
}
const ways = async (jar: Record<string, string>) => await (await handler(atDoor("/auth/ways", {}, door, undefined, jar, `https://${door}`))).json();
const atWays = (path: string, body: unknown, jar: Record<string, string>) => handler(atDoor(`/auth/ways${path}`, body, door, undefined, jar, `https://${door}`));
/** Another passkey added to the account this jar is signed in to. */
async function addPasskey(jar: Record<string, string>) {
  const key = await passkey();
  const start = await (await atWays("/passkey", {}, jar)).json();
  const res = await atWays("/passkey/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`, true) }, jar);
  return { key, start, res };
}

Deno.test({
  name: "an account's ways in: one added on a recent sign-in, and one removed while another stays, never the way this device came in by",
  ...opts,
  async fn() {
    const a = await account();
    const first = await ways(a.jar);
    assertEquals(first.ways.map((w: { kind: string; id: string; current: boolean }) => [w.kind, w.id, w.current]), [["passkey", a.key.id, true]]);
    assertEquals([first.recent, first.recovery], [true, false]);
    const second = await addPasskey(a.jar);
    assertEquals(second.res.status, 200, await second.res.clone().text());
    // An authenticator already holding one of the account's passkeys makes no second.
    assertEquals(second.start.excludeCredentials.map((c: { id: string }) => c.id), [a.key.id]);
    assertEquals((await signIn(second.key)).user.id, a.user.id);
    assertEquals((await ways(a.jar)).ways.length, 2);
    const current = await atWays("/remove", { kind: "passkey", id: a.key.id }, a.jar);
    assertEquals([current.status, await current.json()], [409, { error: "the way this device signed in by" }]);
    const removed = await atWays("/remove", { kind: "passkey", id: second.key.id }, a.jar);
    assertEquals(removed.status, 200);
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const gone = await handler(atDoor("/auth/login/verify", { state: login.state, response: await second.key.login(login.challenge, `https://${door}`, { counter: 2, flags: 0x05 }) }, door));
    assertEquals([gone.status, (await gone.json()).unknownCredential], [401, true]);
    // Another account's way is none of this one's.
    const b = await account();
    assertEquals((await atWays("/remove", { kind: "passkey", id: b.key.id }, a.jar)).status, 404);
  },
});

Deno.test({
  name: "the ways change only on this device's own session, signed in within ten minutes: never a guest's, a bearer's, or another origin's",
  ...opts,
  async fn() {
    const a = await account();
    const now = Math.floor(Date.now() / 1000);
    const session = (since: number | undefined) =>
      signJwt({ purpose: "device-session", sub: a.user.id, way: { kind: "passkey", credential: a.key.id }, ...(since === undefined ? {} : { since }), exp: now + 3600 });
    for (const stale of [await session(now - 601), await session(undefined)]) {
      const jar = { [SESSION_COOKIE]: stale };
      assertEquals((await ways(jar)).recent, false);
      const refused = await atWays("/passkey", {}, jar);
      assertEquals([refused.status, await refused.json()], [401, { error: "insufficient_user_authentication", max_age: 600 }]);
      assertEquals((await atWays("/remove", { kind: "passkey", id: a.key.id }, jar)).status, 401);
    }
    const token = (await signIn(a.key)).token;
    assertEquals((await handler(atDoor("/auth/ways/passkey", {}, door, token))).status, 401);
    assertEquals((await handler(atDoor("/auth/ways/passkey", {}, door, undefined, a.jar, "https://elsewhere.test"))).status, 403);
    const guest = await handler(atDoor("/auth/guest", {}, door));
    assertEquals((await atWays("", {}, cookies(guest))).status, 403);
  },
});

Deno.test({
  name: "a provider's subject added to an account signs in to it, and one another account holds stays that account's",
  ...opts,
  async fn() {
    const a = await account();
    const b = await account();
    const carol: Profile = { ...alice, sub: `g-carol-${crypto.randomUUID()}`, name: "Carol", email: "carol@example.test" };
    const byA = { proof: { acr: "phr", amr: ["pop", "mfa"], auth_time: Math.floor(Date.now() / 1000) }, way: { kind: "passkey" as const, credential: a.key.id }, since: Math.floor(Date.now() / 1000) };
    assertEquals(await links.addTo(carol, a.user.id, byA), "added");
    assertEquals(await links.addTo(carol, a.user.id, byA), "added");
    assertEquals(await links.addTo(carol, b.user.id, { way: { kind: "passkey", credential: b.key.id }, since: Math.floor(Date.now() / 1000), proof: byA.proof }), "taken");
    // Regression: a session's way names its provider, not the subject, so a
    // second subject of one provider would outlive the first's removal.
    assertEquals(await links.addTo({ ...carol, sub: `g-dave-${crypto.randomUUID()}` }, a.user.id, byA), "held");
    assertEquals((await signInAs(carol)).id, a.user.id);
    const listed = (await ways(a.jar)).ways;
    assertEquals(listed.map((w: { kind: string; current: boolean }) => [w.kind, w.current]), [["passkey", true], ["provider", false]]);
    assertEquals([listed[1].provider, listed[1].email], ["google", "carol@example.test"]);
    const removed = await atWays("/remove", { kind: "provider", provider: "google", issuer: carol.issuer, sub: carol.sub }, a.jar);
    assertEquals(removed.status, 200);
    assert((await signInAs(carol)).id !== a.user.id, "a link removed is no way into the account");
  },
});

Deno.test({
  name: "set up recovery is asked of an account with one way in that had an external effect before this sign-in, until Not now or a second way",
  ...opts,
  async fn() {
    // The airlock's ledger as airlock.sql makes it, which the service stamps
    // when it finds it at start.
    await createAirlockLedger();
    await migrate();
    const effect = (claims: Record<string, unknown>) =>
      sql.begin(async (tx) => {
        await tx`select set_config('request.jwt.claims', ${JSON.stringify(claims)}, true)`;
        await tx`insert into airlock.external_effect_ledger values (${crypto.randomUUID()}, 'charge', '{}', '{}')`;
      });
    const a = await account();
    await effect({ role: "app_user", sub: a.user.id });
    // An upsert that changes nothing still locks its row until commit, which
    // made one person's writes wait for each other.
    const mine = JSON.stringify({ role: "app_user", sub: a.user.id });
    await sql.begin(async (held) => {
      await held`select set_config('request.jwt.claims', ${mine}, true)`;
      await held`insert into airlock.external_effect_ledger values (${crypto.randomUUID()}, 'charge', '{}', '{}')`;
      await sql.begin(async (tx) => {
        await tx`set local lock_timeout = '1s'`;
        await tx`select set_config('request.jwt.claims', ${mine}, true)`;
        await tx`insert into airlock.external_effect_ledger values (${crypto.randomUUID()}, 'charge', '{}', '{}')`;
      });
    });
    // The service's own moves stamp no one.
    await effect({ role: "service", sub: a.user.id });
    assertEquals((await ways(a.jar)).recovery, false, "the effect is this sign-in's");
    await new Promise((r) => setTimeout(r, 1100));
    const again = await handler(atDoor("/auth/login/start", {}, door));
    const login = await again.json();
    const res = await handler(atDoor("/auth/login/verify", { state: login.state, response: await a.key.login(login.challenge, `https://${door}`, { counter: 2, flags: 0x05 }) }, door));
    const jar = cookies(res);
    assertEquals((await ways(jar)).recovery, true);
    const b = await account();
    await effect({ role: "service", sub: b.user.id });
    await new Promise((r) => setTimeout(r, 1100));
    assertEquals((await ways(b.jar)).recovery, false);
    assertEquals((await atWays("/later", {}, jar)).status, 200);
    assertEquals((await ways(jar)).recovery, false);
    const [later] = await sql`select declines, ask_after - now() > interval '23 hours' as day from mecha_auth.account_recovery where user_id = ${a.user.id}`;
    assertEquals([later.declines, later.day], [1, true]);
    await sql`update mecha_auth.account_recovery set ask_after = now() where user_id = ${a.user.id}`;
    assertEquals((await ways(jar)).recovery, true);
    assertEquals((await addPasskey(jar)).res.status, 200);
    assertEquals((await ways(jar)).recovery, false);
  },
});

Deno.test({
  name: "a change to the ways is made only while the way that authorized it stands",
  ...opts,
  async fn() {
    const a = await account();
    const second = await addPasskey(a.jar);
    assertEquals(second.res.status, 200);
    // Signed in by the second passkey, which the first then removes.
    const login = await (await handler(atDoor("/auth/login/start", {}, door))).json();
    const bySecond = cookies(await handler(atDoor("/auth/login/verify", { state: login.state, response: await second.key.login(login.challenge, `https://${door}`, { counter: 2, flags: 0x05 }) }, door)));
    const start = await (await atWays("/passkey", {}, bySecond)).json();
    assertEquals((await atWays("/remove", { kind: "passkey", id: second.key.id }, a.jar)).status, 200);
    const third = await passkey();
    const late = await atWays("/passkey/verify", { state: start.state, response: third.register(start.challenge, `https://${door}`) }, bySecond);
    assertEquals(late.status, 401);
    assertEquals(await links.addTo({ ...alice, sub: `g-late-${crypto.randomUUID()}` }, a.user.id, { way: { kind: "passkey", credential: second.key.id }, since: Math.floor(Date.now() / 1000) }), "revoked");
    assertEquals((await ways(a.jar)).ways.length, 1);
    // A change that waited past its sign-in's ten minutes is made by no one.
    assertEquals(await links.addTo({ ...alice, sub: `g-stale-${crypto.randomUUID()}` }, a.user.id, { way: { kind: "passkey", credential: a.key.id }, since: Math.floor(Date.now() / 1000) - 601 }), "revoked");
  },
});

Deno.test({
  name: "an effect whose subject names no account stamps none and is still claimed, and Not now's wait stops growing",
  ...opts,
  async fn() {
    await sql.begin(async (tx) => {
      await tx`select set_config('request.jwt.claims', ${JSON.stringify({ role: "app_user", sub: "not-a-uuid" })}, true)`;
      await tx`insert into airlock.external_effect_ledger values (${crypto.randomUUID()}, 'charge', '{}', '{}')`;
    });
    const a = await account();
    await sql`insert into mecha_auth.account_recovery (user_id, effected_at, declines) values (${a.user.id}, now(), 40)`;
    assertEquals((await atWays("/later", {}, a.jar)).status, 200);
    const [r] = await sql`select ask_after - now() < interval '65 days' as capped from mecha_auth.account_recovery where user_id = ${a.user.id}`;
    assertEquals(r.capped, true);
  },
});

Deno.test({
  name: "step-up binds a fresh user-verified proof to this device's account and resumes a stale credential change",
  ...opts,
  async fn() {
    const a = await account();
    const time = Math.floor(Date.now() / 1000);
    const jar = { [SESSION_COOKIE]: await signJwt({ purpose: "device-session", sub: a.user.id, way: { kind: "passkey", credential: a.key.id }, since: time - 601, exp: time + 3600 }) };
    const at = (path: string, body: unknown, session: Record<string, string> = jar) => handler(atDoor(`/auth/step-up/${path}`, body, door, undefined, session, `https://${door}`));
    assertEquals((await atWays("/passkey", {}, jar)).status, 401);
    const begun = await at("start", {});
    assertEquals(begun.status, 200);
    const start = await begun.json();
    assertEquals(start.userVerification, "required");
    assertEquals(start.allowCredentials.map((c: { id: string }) => c.id), [a.key.id]);
    const foreign = await account();
    const wrong = { state: start.state, response: await foreign.key.login(start.challenge, `https://${door}`, { flags: 0x05 }) };
    assertEquals((await at("verify", wrong)).status, 401);
    assertEquals((await at("verify", { state: start.state, response: await a.key.login(start.challenge, `https://${door}`) })).status, 401);
    const body = { state: start.state, response: await a.key.login(start.challenge, `https://${door}`, { flags: 0x05 }) };
    assertEquals((await at("verify", body, foreign.jar)).status, 401);
    assertEquals((await at("verify", body, a.jar)).status, 401);
    const verified = await at("verify", body);
    assertEquals(verified.status, 200, await verified.clone().text());
    const session = await verified.json();
    assertEquals(session.user.id, a.user.id);
    const proof = await verifyJwt(session.token);
    assertEquals(proof?.acr, "phr");
    assertEquals(proof?.amr, ["pop", "mfa"]);
    assert(Number(proof?.auth_time) >= time);
    assertEquals((await atWays("/passkey", {}, cookies(verified))).status, 200);
    const checked = await at("check", { level: "strong", maxAge: "5m" }, cookies(verified));
    assertEquals(checked.status, 200);
    assertEquals((await at("check", { level: "recent" }, cookies(verified))).status, 200);
    assertEquals((await verifyJwt((await checked.json()).token))?.auth_time, proof?.auth_time);
    assertEquals((await at("check", { level: "strong", maxAge: "5m" })).status, 401);
    assertEquals((await at("check", { level: "transaction", maxAge: "5m" }, cookies(verified))).status, 400);
    assertEquals((await at("check", { level: "strong", maxAge: "0m" }, cookies(verified))).status, 400);
    assertEquals((await at("verify", body)).status, 401);
    const renewed = await handler(atDoor("/auth/session", {}, door, undefined, cookies(verified)));
    const renewedProof = await verifyJwt((await renewed.json()).token);
    assertEquals(renewedProof?.auth_time, proof?.auth_time);
    assertEquals((await handler(atDoor("/auth/step-up/start", {}, door))).status, 401);
    assertEquals((await handler(atDoor("/auth/step-up/start", {}, door, undefined, jar, "https://elsewhere.test"))).status, 403);
    const guest = cookies(await handler(atDoor("/auth/guest", {}, door)));
    assertEquals((await at("start", {}, guest)).status, 403);
  },
});

Deno.test({
  name: "first passkey enrollment requires verification and cannot be repeated through a weaker provider session",
  ...opts,
  async fn() {
    const profile = { ...alice, sub: `first-passkey-${crypto.randomUUID()}` };
    const user = await links.userFor(profile, null);
    assert(!("taken" in user));
    const time = Math.floor(Date.now() / 1000);
    const jar = { [SESSION_COOKIE]: await signJwt({ purpose: "device-session", sub: user.id,
      way: { kind: "provider", provider: "google", issuer: profile.issuer, sub: profile.sub },
      since: time, exp: time + 3600 }) };
    const serve = createHandler({ rpId: "localhost", origin: `https://${door}`,
      providers: providersFrom((k) => ({ OIDC_GOOGLE_CLIENT_ID: "origin" }[k]), { providers: ["google"] }) });
    const at = (path: string, body: unknown) => serve(atDoor(`/auth/${path}`, body, door, undefined, jar, `https://${door}`));
    const first = await at("ways/passkey", {});
    assertEquals(first.status, 200);
    const start = await first.json();
    const concurrent = await (await at("ways/passkey", {})).json();
    const key = await passkey();
    assertEquals((await at("ways/passkey/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`) })).status, 401);
    assertEquals((await at("ways/passkey/verify", { state: start.state, response: key.register(start.challenge, `https://${door}`, true) })).status, 200);
    const other = await passkey();
    assertEquals((await at("ways/passkey/verify", { state: concurrent.state, response: other.register(concurrent.challenge, `https://${door}`, true) })).status, 401);
    assertEquals((await at("ways/passkey", {})).status, 401);
    assertEquals((await at("ways/remove", { kind: "passkey", id: key.id })).status, 401);
    const challenge = await (await at("step-up/start", {})).json();
    const stepped = await at("step-up/verify", { state: challenge.state, response: await key.login(challenge.challenge, `https://${door}`, { flags: 0x05 }) });
    assertEquals(stepped.status, 200);
    assertEquals((await serve(atDoor("/auth/ways/passkey", {}, door, undefined, cookies(stepped), `https://${door}`))).status, 200);
  },
});

const adminProviders = providersFrom(k => ({ OIDC_EMAIL_CLIENT_ID: "origin", OIDC_EMAIL_ISSUER: "https://id.example.test" }[k]), { providers: ["email"] });
const googleProviders = providersFrom(k => ({ OIDC_GOOGLE_CLIENT_ID: "origin", OIDC_OTHER_CLIENT_ID: "origin", OIDC_OTHER_ISSUER: "https://other.example.test" }[k]), { providers: ["google", "other"] });
const memberColumns = { group: "group_id", user: "user_id" };
/** A passkey account's standing session, signed in a day ago with no step-up
 * since, carrying a display email no provider verified. */
async function standing(a: { user: { id: string }; key: { id: string } }) {
  const time = Math.floor(Date.now() / 1000);
  return { [SESSION_COOKIE]: await signJwt({ purpose: "device-session", sub: a.user.id, way: { kind: "passkey", credential: a.key.id },
    since: time - 86400, exp: time + 3600, email: "operator@example.test" }) };
}
const atAdmin = (serve: (req: Request) => Promise<Response>, route: string, body: unknown, session: Record<string, string>) =>
  serve(atDoor(`/auth/admin${route}`, body, door, undefined, session, `https://${door}`));

Deno.test({
  name: "Admin enrolls an allowlisted broker-verified address on its first visit, with no step-up, and never restores a revoked membership",
  ...opts,
  async fn() {
    await sql`create table admin_test_member (group_id text, user_id uuid, primary key (group_id,user_id))`;
    const a = await account();
    const jar = await standing(a);
    const admin = { emails: ["OPERATOR@example.test"], membership: { table: "admin_test_member", ...memberColumns } };
    const serve = createHandler({ providers: adminProviders, admin });
    const at = (session: Record<string, string> = jar) => atAdmin(serve, "", {}, session);
    const members = async () => (await sql`select 1 from admin_test_member where user_id = ${a.user.id}`).length;
    const enrolled = async () => (await sql`select 1 from mecha_auth.admin_enrollment where user_id = ${a.user.id}`).length;
    try {
      assertEquals((await at({})).status, 401);
      const guest = cookies(await handler(atDoor("/auth/guest", {}, door)));
      assertEquals((await at(guest)).status, 401);
      // The session's display email is no verified link.
      assertEquals((await at()).status, 403);
      // Google's links qualify only where the program signs in with Google.
      await sql`insert into mecha_auth.identity_link (provider,issuer,sub,user_id,email)
        values ('google','https://accounts.google.com',${crypto.randomUUID()},${a.user.id},'operator@example.test')`;
      assertEquals((await at()).status, 403);
      await sql`update mecha_auth.identity_link set provider='email', issuer='https://retired.example.test' where user_id=${a.user.id}`;
      assertEquals((await at()).status, 403);
      // oidc.ts stores no address the provider did not verify.
      await sql`update mecha_auth.identity_link set issuer='https://id.example.test', email=null where user_id=${a.user.id}`;
      assertEquals((await at()).status, 403);
      assertEquals([await members(), await enrolled()], [0, 0]);
      // Sibling broker methods share (issuer, sub) and keep the first provider label.
      await sql`update mecha_auth.identity_link set provider='google', email='operator@example.test' where user_id=${a.user.id}`;
      assertEquals((await atAdmin(createHandler({ providers: {}, admin }), "", {}, jar)).status, 403);
      const first = await Promise.all([at(), at()]);
      assertEquals(first.map((r) => r.status), [200, 200]);
      const body = await first[0].json();
      assertEquals(body.user, { id: a.user.id });
      assert(Number.isFinite(Date.parse(body.asOf)));
      assertEquals(first[0].headers.get("cache-control"), "no-store");
      assertEquals([await members(), await enrolled()], [1, 1]);
      assertEquals((await at()).status, 200);
      assertEquals(await members(), 1);
      await sql`update admin_test_member set group_id = 'company:admins' where user_id = ${a.user.id}`;
      assertEquals((await at()).status, 403);
      await sql`update admin_test_member set group_id = 'pronto/app/admin' where user_id = ${a.user.id}`;
      assertEquals((await atAdmin(createHandler({ providers: adminProviders, admin: { ...admin, emails: [] } }), "", {}, jar)).status, 403);
      await sql`update mecha_auth.identity_link set email = null where user_id = ${a.user.id}`;
      assertEquals((await at()).status, 403);
      await sql`update mecha_auth.identity_link set email = 'operator@example.test' where user_id = ${a.user.id}`;
      await sql`delete from admin_test_member where user_id = ${a.user.id}`;
      assertEquals((await at()).status, 403);
      assertEquals(await members(), 0);
      assertThrows(() => createHandler({ providers: adminProviders, admin: { ...admin, membership: { ...admin.membership, table: 'member";--' } } }), Error, "invalid Admin policy");
      assertThrows(() => createHandler({ providers: adminProviders, admin: { ...admin, conversions: "yes" as unknown as boolean } }), Error, "invalid Admin policy");
    } finally {
      await sql`drop table admin_test_member`;
    }
  },
});

Deno.test({
  name: "a Google-verified address qualifies an operator where the program signs in with Google, and another issuer's does not",
  ...opts,
  async fn() {
    await sql`create table admin_google_member (group_id text, user_id uuid, primary key (group_id,user_id))`;
    const admin = { emails: ["operator@example.test"], membership: { table: "admin_google_member", ...memberColumns } };
    const serve = createHandler({ providers: googleProviders, admin });
    const time = Math.floor(Date.now() / 1000);
    const signedIn = async (provider: string, issuer: string, email: string | null) => {
      const profile = { ...alice, provider, issuer, sub: `admin-${provider}-${crypto.randomUUID()}`, email };
      const user = await links.userFor(profile, null);
      assert(!("taken" in user));
      return { [SESSION_COOKIE]: await signJwt({ purpose: "device-session", sub: user.id,
        way: { kind: "provider", provider, issuer, sub: profile.sub }, since: time - 86400, exp: time + 3600, email: "operator@example.test" }) };
    };
    try {
      const google = await signedIn("google", "https://accounts.google.com", "operator@example.test");
      assertEquals((await atAdmin(serve, "", {}, google)).status, 200);
      assertEquals((await sql`select 1 from admin_google_member`).length, 1);
      assertEquals((await atAdmin(serve, "", {}, await signedIn("google", "https://accounts.google.com", null))).status, 403);
      assertEquals((await atAdmin(serve, "", {}, await signedIn("other", "https://other.example.test", "operator@example.test"))).status, 403);
      assertEquals((await sql`select 1 from admin_google_member`).length, 1);
    } finally {
      await sql`drop table admin_google_member`;
    }
  },
});

Deno.test({
  name: "a Google-only program signing in through the identity broker enrolls an operator the broker verified, and no address Google's own issuer names",
  ...opts,
  async fn() {
    // identity.#Signin puts the broker in Google's place, so its links carry
    // the broker's issuer; with no email provider, Google's own issuer alone
    // left every operator refused.
    await sql`create table admin_brokered_member (group_id text, user_id uuid, primary key (group_id,user_id))`;
    const admin = { emails: ["operator@example.test"], membership: { table: "admin_brokered_member", ...memberColumns } };
    const brokered = providersFrom(() => undefined, { providers: ["google"], broker: "https://broker.example.test" });
    const serve = createHandler({ providers: brokered, admin });
    const time = Math.floor(Date.now() / 1000);
    const signedIn = async (email: string | null) => {
      const profile = { ...alice, provider: "google", issuer: "https://broker.example.test", sub: `admin-brokered-${crypto.randomUUID()}`, email };
      const user = await links.userFor(profile, null);
      assert(!("taken" in user));
      return { id: user.id, jar: { [SESSION_COOKIE]: await signJwt({ purpose: "device-session", sub: user.id,
        way: { kind: "provider", provider: "google", issuer: profile.issuer, sub: profile.sub }, since: time - 86400, exp: time + 3600, email: "operator@example.test" }) } };
    };
    try {
      const unverified = await signedIn(null);
      assertEquals((await atAdmin(serve, "", {}, unverified.jar)).status, 403);
      // Google's own issuer is not the one this program signs Google in through.
      await sql`insert into mecha_auth.identity_link (provider,issuer,sub,user_id,email)
        values ('google','https://accounts.google.com',${crypto.randomUUID()},${unverified.id},'operator@example.test')`;
      assertEquals((await atAdmin(serve, "", {}, unverified.jar)).status, 403);
      assertEquals((await sql`select 1 from admin_brokered_member`).length, 0);
      assertEquals((await atAdmin(serve, "", {}, (await signedIn("operator@example.test")).jar)).status, 200);
      assertEquals((await sql`select 1 from admin_brokered_member`).length, 1);
    } finally {
      await sql`drop table admin_brokered_member`;
    }
  },
});

Deno.test({
  name: "Admin conversions count each destination's outcome per day and name, and nothing of a person",
  ...opts,
  async fn() {
    await sql`create table admin_conv_member (group_id text, user_id uuid, primary key (group_id,user_id))`;
    await sql`create table conversion (id uuid primary key, name text not null, key text not null, person text not null,
      email_google text, email_meta text, amount bigint not null, currency text not null, minor bool not null,
      at timestamptz not null, google_status text, meta_status text)`;
    // The ledger's columns as airlock.sql declares those this reads.
    await sql`create schema if not exists airlock`;
    await sql`create table if not exists airlock.external_effect_ledger (key text primary key, effect text not null, row jsonb not null, input jsonb not null)`;
    await sql`alter table airlock.external_effect_ledger add column if not exists outcome jsonb`;
    const a = await account();
    await sql`insert into mecha_auth.identity_link (provider,issuer,sub,user_id,email)
      values ('email','https://id.example.test',${crypto.randomUUID()},${a.user.id},'operator@example.test')`;
    const jar = await standing(a);
    const admin = { emails: ["operator@example.test"], membership: { table: "admin_conv_member", ...memberColumns }, conversions: true };
    const serve = createHandler({ providers: adminProviders, admin });
    const conversions = (body: unknown, session: Record<string, string> = jar) => atAdmin(serve, "/conversions", body, session);
    const convert = async (name: string, at: string, google: string | null, meta: string | null, skipped: { google?: string; meta?: string } = {}) => {
      const id = crypto.randomUUID();
      await sql`insert into conversion values (${id}, ${name}, ${`order-${id}`}, ${`person-${id}`}, 'email-google-hash', 'email-meta-hash',
        1990, 'BRL', true, ${at}, ${google}, ${meta})`;
      for (const [destination, effect] of [["google", "conversion-google-ads"], ["meta", "conversion-meta"]] as const) {
        const status = destination === "google" ? google : meta;
        if (status !== "sent" && status !== "failed") continue;
        const data = skipped[destination] ? { skipped: skipped[destination] } : { sent: true };
        await sql`insert into airlock.external_effect_ledger (key, effect, row, input, outcome)
          values (${`${effect}:${id}`}, ${effect}, ${sql.json({ id })}, ${sql.json({ person: `person-${id}` })},
            ${sql.json({ target: "settled", kind: "done", data, reconciled: false })})`;
      }
    };
    try {
      await convert("purchase", "2026-11-01T00:00:00Z", "sent", "sent", { meta: "consent" });
      await convert("purchase", "2026-11-01T10:00:00Z", "sent", "sent", { meta: "no website context" });
      await convert("purchase", "2026-11-01T23:59:59Z", "sent", "sent", { google: "consent", meta: "consent" });
      await convert("purchase", "2026-11-02T00:00:00Z", "failed", "sending");
      await convert("signup", "2026-11-02T12:00:00Z", "sent", null, { google: "no match key" });
      await convert("signup", "2026-11-02T13:00:00Z", "sent", null, { google: "quota" });
      await convert("purchase", "2026-10-31T23:59:59Z", "sent", "sent");
      await convert("purchase", "2026-11-03T00:00:00Z", "sent", "sent");
      // The ledger is read by its primary key, `<effect>:<id>` as pronto's
      // #ledgerKeySql claims it for the one-field key: a row that names the
      // conversion under another key is not its outcome.
      const [{ id: first }] = await sql`select id::text from conversion where at = '2026-11-01T00:00:00Z'`;
      await sql`insert into airlock.external_effect_ledger (key, effect, row, input, outcome)
        values (${`conversion-google-ads:${JSON.stringify([first])}`}, 'conversion-google-ads', ${sql.json({ id: first })}, '{}',
          ${sql.json({ target: "settled", kind: "done", data: { skipped: "another key" }, reconciled: false })})`;

      assertEquals((await conversions({ from: "2026-11-01", to: "2026-11-02" }, {})).status, 401);
      assertEquals((await conversions({ from: "2026-11-01", to: "2026-11-02" }, cookies(await handler(atDoor("/auth/guest", {}, door))))).status, 401);
      assertEquals((await conversions({ from: "2026-11-01", to: "2026-11-02" }, await standing(await account()))).status, 403);

      const res = await conversions({ from: "2026-11-01", to: "2026-11-02" });
      assertEquals(res.status, 200);
      assertEquals(res.headers.get("cache-control"), "no-store");
      const text = await res.text();
      assertEquals(JSON.parse(text), {
        from: "2026-11-01",
        to: "2026-11-02",
        rows: [
          { day: "2026-11-01", name: "purchase", destination: "google", status: "sent", count: 2 },
          { day: "2026-11-01", name: "purchase", destination: "google", status: "skipped:consent", count: 1 },
          { day: "2026-11-01", name: "purchase", destination: "meta", status: "skipped:consent", count: 2 },
          { day: "2026-11-01", name: "purchase", destination: "meta", status: "skipped:no website context", count: 1 },
          { day: "2026-11-02", name: "purchase", destination: "google", status: "failed", count: 1 },
          { day: "2026-11-02", name: "purchase", destination: "meta", status: "sending", count: 1 },
          { day: "2026-11-02", name: "signup", destination: "google", status: "skipped:no match key", count: 1 },
          { day: "2026-11-02", name: "signup", destination: "google", status: "skipped:quota", count: 1 },
        ],
      });
      for (const personal of ["person-", "order-", "email-google-hash", "email-meta-hash", "1990", "BRL"]) assert(!text.includes(personal), personal);

      assertEquals((await conversions({ from: "2026-11-03", to: "2026-11-03" })).status, 200);
      for (const bad of [{}, { from: "2026-11-02", to: "2026-11-01" }, { from: "2026-02-30", to: "2026-03-01" }, { from: "2026-11-01T00:00:00Z", to: "2026-11-02" },
        { from: 20261101, to: "2026-11-02" }, { from: "2026-01-01", to: "2026-04-01" }]) {
        assertEquals((await conversions(bad)).status, 400, JSON.stringify(bad));
      }
      assertEquals((await conversions({ from: "2026-01-01", to: "2026-03-31" })).status, 200);
      // An app declaring no conversions has no conversion table to read.
      const without = createHandler({ providers: adminProviders, admin: { ...admin, conversions: false } });
      const none = await atAdmin(without, "/conversions", { from: "2026-11-01", to: "2026-11-02" }, jar);
      assertEquals(await none.json(), { from: "2026-11-01", to: "2026-11-02", rows: [] });
    } finally {
      await sql`drop table admin_conv_member`;
      await sql`delete from airlock.external_effect_ledger where effect like 'conversion-%'`;
      await sql`drop table conversion`;
    }
  },
});

Deno.test({
  name: "an operator's flag change survives a lost audit delivery and clearing uses the deployment default",
  ...opts,
  async fn() {
    await sql`create table admin_flag_member (group_id text, user_id uuid, primary key (group_id,user_id))`;
    await sql`create schema pronto_flags`;
    try {
      await sql`create table pronto_flags.definitions (key text primary key, definition jsonb, deployment_default text, override_variant text, value_overrides jsonb not null default '{}', changed_at timestamptz)`;
      await sql`create table pronto_flags.pending_events (id uuid primary key, event jsonb)`;
      await sql`insert into pronto_flags.definitions values ('banner', '{"defaultVariant":"a","variants":{"a":true,"b":false}}','b',null,'{}',now())`;
      const a = await account();
      await sql`insert into mecha_auth.identity_link (provider,issuer,sub,user_id,email)
        values ('email','https://id.example.test',${crypto.randomUUID()},${a.user.id},'operator@example.test')`;
      const jar = await standing(a);
      const events: Record<string, unknown>[] = [];
      let available = false;
      const options: AuthHandlerOptions = {
        admin: { emails: ["operator@example.test"], membership: { table: "admin_flag_member", ...memberColumns }, flags: true },
        providers: adminProviders,
        eventsUrl: "http://lake.internal:8700",
        fetcher: async (url, init) => {
          assertEquals(String(url), "http://lake.internal:8700/audit");
          // A slow audit sink leaves pending receipts available to other transactions.
          await sql`select id from pronto_flags.pending_events for update nowait`;
          if (!available) return new Response(null, { status: 503 });
          events.push(JSON.parse(String(init?.body)));
          return new Response(null, { status: 200 });
        },
      };
      const serve = createHandler(options);
      const flip = (variant: string | null) => atAdmin(serve, "/flags", { key: "banner", variant }, jar);
      assertEquals((await atAdmin(serve, "/flags", { key: "banner", variant: "a" }, {})).status, 401);
      assertEquals((await flip("missing")).status, 400);
      const saved = await flip("a");
      assertEquals(saved.status, 200);
      assertEquals((await saved.json()).rows, [{
        key: "banner", declared: "a", deployment_default: "b", override_variant: "a", declared_values: { a: true, b: false }, value_overrides: {}, variants: ["a", "b"],
      }]);
      const worker = coreFor(options);
      await assertRejects(() => worker.drainFlagEvents(), Error, "flag audit delivery returned 503");
      assertEquals((await flip("a")).status, 200);
      available = true;
      await worker.drainFlagEvents();
      assertEquals(events.length, 1);
      const cleared = await flip(null);
      assertEquals((await cleared.json()).rows[0].override_variant, null);
      await worker.drainFlagEvents();
      assertEquals(events.map(e => e.properties), [
        { flag: "banner", from: "b", to: "a", override: "a", operator: a.user.id },
        { flag: "banner", from: "a", to: "b", override: null, operator: a.user.id },
      ]);
      const edit = (value: unknown) => atAdmin(serve, "/flags", { key: "banner", variant: "a", value }, jar);
      assertEquals((await edit("invalid")).status, 400);
      // Saving an untouched form must let the next release change this value.
      assertEquals((await (await edit(true)).json()).rows[0].value_overrides, {});
      const edited = (await (await edit(false)).json()).rows[0];
      assertEquals(edited.value_overrides, { a: false });
      assertEquals(edited.override_variant, null);
      assertEquals((await edit(false)).status, 200);
      await worker.drainFlagEvents();
      assertEquals((await (await edit(null)).json()).rows[0].value_overrides, {});
      await worker.drainFlagEvents();
      assertEquals(events.slice(2).map(e => e.properties), [
        { flag: "banner", variant: "a", from: true, to: false, cleared: false, operator: a.user.id },
        { flag: "banner", variant: "a", from: false, to: true, cleared: true, operator: a.user.id },
      ]);
      const large = "é".repeat(3_000_000);
      const largeJson = JSON.stringify(large);
      const bytes = new TextEncoder().encode(largeJson);
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      const digest = { sha256: Array.from(hash, b => b.toString(16).padStart(2, "0")).join(""), bytes: bytes.length };
      await sql`update pronto_flags.definitions set definition = jsonb_set(definition, '{variants}', '{"a":"release","b":"other"}')`;
      assertEquals((await edit(large)).status, 200);
      await worker.drainFlagEvents();
      assertEquals(events.at(-1)!.properties, { flag: "banner", variant: "a", from: "release", to_digest: digest, cleared: false, operator: a.user.id });
      assertEquals((await edit(null)).status, 200);
      await worker.drainFlagEvents();
      assertEquals(events.at(-1)!.properties, { flag: "banner", variant: "a", from_digest: digest, to: "release", cleared: true, operator: a.user.id });
    } finally {
      await sql`drop schema pronto_flags cascade`;
      await sql`drop table admin_flag_member`;
    }
  },
});

// Guests under admission (`admissionGuests`): a client that is no browser
// mints a guest, which is an account only while admit_session recognises it
// by its account; renewal and every CRUD or Electric check ask again.
Deno.test({
  name: "under admission a guest is refused unless the app opts in, and then is an account only while admit_session recognises it",
  ...opts,
  async fn() {
    await sql`CREATE TABLE IF NOT EXISTS recognised_guest (account uuid primary key, handle text not null)`;
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN e->>'method' = 'guest' AND EXISTS (
        SELECT 1 FROM public.recognised_guest r WHERE r.account = (e->>'account')::uuid AND r.handle = e->>'handle')`;
    try {
      // The default holds: admission refuses a guest at its mint, and makes none.
      const before = (await sql`SELECT count(*)::int AS n FROM app_user`)[0].n;
      const plain = createHandler({ admission: true });
      assertEquals((await plain(post("/auth/guest", { cookie: false, refresh: true }))).status, 403);
      assertEquals((await sql`SELECT count(*)::int AS n FROM app_user`)[0].n, before);

      const serve = createHandler({ admission: true, admissionGuests: true });
      const minted = await serve(post("/auth/guest", { cookie: false, refresh: true }));
      assertEquals(minted.status, 200);
      assertEquals(minted.headers.getSetCookie(), []);
      const guest = await minted.json();
      assertEquals(guest.user.guest, true);
      assertEquals(guest.admitted, false);
      const account = (token: string) => serve(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${token}` } }));
      const refresh = (value: string) => serve(post("/auth/refresh", { refresh_token: value }));

      // Unrecognised: nothing beyond anon, and its renewal is refused without
      // spending the refresh token.
      assertEquals((await account(guest.token)).status, 403);
      assertEquals((await refresh(guest.refresh_token)).status, 403);

      // Recognised by its account and handle: an account, and it renews.
      await sql`INSERT INTO recognised_guest VALUES (${guest.user.id}, ${guest.user.handle})`;
      assertEquals((await account(guest.token)).status, 204);
      const renewed = await refresh(guest.refresh_token);
      assertEquals(renewed.status, 200);
      const next = await renewed.json();
      assertEquals(next.user.guest, true);
      assertEquals((await account(next.token)).status, 204);

      // No longer recognised: the next request and the next renewal are refused.
      await sql`DELETE FROM recognised_guest WHERE account = ${guest.user.id}`;
      assertEquals((await account(next.token)).status, 403);
      assertEquals((await refresh(next.refresh_token)).status, 403);

      // Another guest's handle does not stand in for its own.
      const other = await (await serve(post("/auth/guest", { cookie: false }))).json();
      await sql`INSERT INTO recognised_guest VALUES (${other.user.id}, ${guest.user.handle})`;
      assertEquals((await account(other.token)).status, 403);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
      await sql`DELETE FROM recognised_guest`;
    }
  },
});

Deno.test({
  name: "guests under admission are minted at most a few a minute from one address, and those never admitted are swept",
  ...opts,
  async fn() {
    await sql`CREATE TABLE IF NOT EXISTS recognised_guest (account uuid primary key, handle text not null)`;
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
      RETURN e->>'method' = 'guest' AND EXISTS (SELECT 1 FROM public.recognised_guest r WHERE r.account = (e->>'account')::uuid)`;
    try {
      const from = (address: string) => new Request("http://auth:9999/auth/guest", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": address },
        body: JSON.stringify({ cookie: false }),
      });
      const limited = createHandler({ admission: true, admissionGuests: true, guestMintsPerMinute: 2 });
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        const r = await limited(from("192.0.2.1"));
        statuses.push(r.status);
        await r.body?.cancel();
      }
      assertEquals(statuses, [200, 200, 429]);
      const elsewhere = await limited(from("192.0.2.2"));
      assertEquals(elsewhere.status, 200);
      await elsewhere.body?.cancel();

      // A guest past its time is swept by the next mint unless admission
      // admitted it once.
      const sweeping = createHandler({ admission: true, admissionGuests: true, guestTtlSeconds: 0 });
      const stray = await (await sweeping(post("/auth/guest", { cookie: false }))).json();
      const kept = await (await sweeping(post("/auth/guest", { cookie: false }))).json();
      await sql`INSERT INTO recognised_guest VALUES (${kept.user.id}, ${kept.user.handle})`;
      const verify = await sweeping(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${kept.token}` } }));
      assertEquals(verify.status, 204);
      await new Promise((r) => setTimeout(r, 20));
      const third = await sweeping(post("/auth/guest", { cookie: false }));
      assertEquals(third.status, 200);
      await third.body?.cancel();
      const ids = (await sql`SELECT id::text FROM app_user WHERE id IN (${stray.user.id}, ${kept.user.id})`).map((r) => r.id);
      assertEquals(ids, [kept.user.id]);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
      await sql`DELETE FROM recognised_guest`;
    }
  },
});

// A claim the owner's app handed out, presented at the mint, lets admission
// recognise the guest at once; the app spends it, so it admits once.
Deno.test({
  name: "a guest minted with a claim is shown to admission with it, once, and the app may recognise it then",
  ...opts,
  async fn() {
    await sql`CREATE TABLE IF NOT EXISTS guest_invite (claim text primary key, account uuid)`;
    await sql`CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE plpgsql VOLATILE AS $$
      BEGIN
        IF e->>'method' <> 'guest' THEN RETURN false; END IF;
        IF e ? 'claim' THEN
          UPDATE public.guest_invite SET account = (e->>'account')::uuid WHERE claim = e->>'claim' AND account IS NULL;
        END IF;
        RETURN EXISTS (SELECT 1 FROM public.guest_invite WHERE account = (e->>'account')::uuid);
      END $$`;
    try {
      await sql`INSERT INTO guest_invite (claim) VALUES ('invite-1')`;
      const serve = createHandler({ admission: true, admissionGuests: true });
      const mint = (claim?: unknown) => serve(post("/auth/guest", { cookie: false, refresh: true, ...(claim !== undefined ? { claim } : {}) }));
      const first = await (await mint("invite-1")).json();
      assertEquals(first.admitted, true);
      const verify = await serve(new Request("http://auth/auth/account/verify", { headers: { authorization: `Bearer ${first.token}` } }));
      assertEquals(verify.status, 204);
      const again = await (await mint("invite-1")).json();
      assertEquals(again.admitted, false);
      const none = await (await mint()).json();
      assertEquals(none.admitted, false);
      assertEquals((await mint(42)).status, 400);
      assertEquals((await mint("x".repeat(257))).status, 400);
    } finally {
      await sql`DROP FUNCTION mecha_auth.admit_session(jsonb)`;
      await sql`DROP TABLE guest_invite`;
    }
  },
});

Deno.test({
  name: "teardown",
  ...opts,
  fn: async () => {
    await sql.end();
  },
});
