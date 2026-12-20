import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { SignJWT } from 'jose'
import { exchangesFrom, SUBJECT_TOKEN_TYPE } from '../../../services/auth/exchange.ts'
import { isPersonSession, verifyJwt } from '../../../services/auth/jwt.ts'
import { SESSION_COOKIE } from '../../../services/auth/session.ts'
import { createEdgeCluster } from '../src/cluster.ts'

const origin = 'https://test.local'
const secret = 'edge-exchange-secret'

// An app's mapping as Onfly's reads its token: a user token only, its account
// derived from (company, user) and kept, its subject the pair; every call is
// counted, as the app binds its session there on each one.
const MAPPING = `
  CREATE TABLE inactive (company text, member text);
  CREATE TABLE exchange_call (subject text);
  CREATE FUNCTION public.auth_exchange_account(issuer text, claims jsonb) RETURNS TABLE (account uuid, subject text)
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  DECLARE
    co text := claims->'scopes'->'Organization'->>'id';
    mem text := coalesce(claims->>'user_id', claims->'scopes'->'User'->>'id');
    uid uuid;
  BEGIN
    IF claims->>'type' IS DISTINCT FROM 'UserToken' OR co IS NULL OR mem IS NULL THEN RETURN; END IF;
    IF EXISTS (SELECT FROM inactive i WHERE i.company = co AND i.member = mem) THEN RETURN; END IF;
    uid := md5(co || ':' || mem)::uuid;
    INSERT INTO app_user VALUES (uid, 'onfly-' || co || '-' || mem) ON CONFLICT DO NOTHING;
    INSERT INTO exchange_call VALUES (co || ':' || mem);
    RETURN QUERY SELECT uid, co || ':' || mem;
  END $$;
  REVOKE EXECUTE ON FUNCTION public.auth_exchange_account(text, jsonb) FROM PUBLIC;
`

async function setup(admission = false) {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const exchanges = await exchangesFrom({ onfly: { keys: [{ alg: 'EdDSA', key: btoa(String.fromCharCode(...raw)) }] } }, 'production')
  const db = await PGlite.create()
  await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
  await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
  await db.exec(MAPPING)
  // Admission that admits Onfly's people by the exchange that verified them.
  if (admission) {
    await db.exec(`CREATE SCHEMA IF NOT EXISTS mecha_auth;
      CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
        RETURN e->>'method' = 'provider' AND e->>'provider' = 'onfly' AND e->>'issuer' = 'urn:pronto:exchange:onfly';`)
  }
  const cluster = await createEdgeCluster({
    db, tables: ['note', 'board'], secret, origin, rpId: 'test.local', exchanges, admission,
    log: (line) => console.error('CLUSTER LOG:', line), fail: (e) => { throw e },
  })
  const token = (claims: Record<string, unknown>) =>
    new SignJWT({ type: 'UserToken', user_id: 7, scopes: { Organization: { id: 42 } }, exp: Date.now() / 1000 + 3600, ...claims })
      .setProtectedHeader({ alg: 'EdDSA' }).sign(pair.privateKey)
  const exchange = (subject: string, init: { cookie?: string; origin?: string; type?: string; name?: string } = {}) =>
    cluster.handle(new Request(`${origin}/auth/exchange/${init.name ?? 'onfly'}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: init.origin ?? origin, ...(init.cookie ? { cookie: init.cookie } : {}) },
      body: new URLSearchParams({ subject_token: subject, subject_token_type: init.type ?? SUBJECT_TOKEN_TYPE }),
    }))
  const calls = async () => (await db.query<{ n: number }>('SELECT count(*)::int AS n FROM exchange_call')).rows[0].n
  return { db, cluster, token, exchange, calls }
}

const sessionCookie = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0]

Deno.test({
  name: 'another service\'s token signs its person in to the account the app maps it to, linked under its subject',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { db, cluster, token, exchange, calls } = await setup()
    try {
      // Its claims of assurance are the token's, not a proof the service saw.
      const subject = await token({ acr: 'phr', amr: ['mfa'], auth_time: Math.floor(Date.now() / 1000) })
      const first = await exchange(subject)
      assert.equal(first.status, 200, await first.clone().text())
      const body = await first.json() as { token: string; user: { id: string; handle: string } }
      assert.equal(body.user.handle, 'onfly-42-7')
      const claims = await verifyJwt(secret, body.token)
      assert.ok(isPersonSession(claims), JSON.stringify(claims))
      assert.equal(claims!.sub, body.user.id)
      assert.equal(claims!.acr, undefined)
      assert.equal(claims!.amr, undefined)
      const cookie = sessionCookie(first)
      assert.ok(cookie, 'the device holds a session')

      // The same token again, from another tab: the same account, the app
      // asked again, one link.
      const again = await exchange(subject)
      assert.equal(again.status, 200)
      assert.equal(((await again.json()) as { user: { id: string } }).user.id, body.user.id)
      assert.equal(await calls(), 2)
      const links = await db.query<{ provider: string; issuer: string; sub: string }>('SELECT provider, issuer, sub FROM mecha_auth.identity_link')
      assert.deepEqual(links.rows, [{ provider: 'onfly', issuer: 'urn:pronto:exchange:onfly', sub: '42:7' }])

      // The device's session stands on the link, as a provider's does.
      const renewed = await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: cookie!, origin } }))
      assert.equal(renewed.status, 200, await renewed.clone().text())
      assert.equal(((await renewed.json()) as { user: { id: string } }).user.id, body.user.id)

      // Another person signing in on this browser takes the device over.
      const other = await exchange(await token({ user_id: 8 }), { cookie: cookie! })
      assert.equal(other.status, 200)
      assert.notEqual(sessionCookie(other), cookie)
      assert.equal(((await other.json()) as { user: { handle: string } }).user.handle, 'onfly-42-8')
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'an exchange refuses what the app maps to no account, and what no key signed',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { db, token, exchange, calls } = await setup()
    try {
      await db.exec(`INSERT INTO inactive VALUES ('42', '7')`)
      const inactive = await exchange(await token({}))
      assert.equal(inactive.status, 403)
      assert.equal(sessionCookie(inactive), undefined)
      assert.equal((await exchange(await token({ type: 'RefreshToken', user_id: 9 }))).status, 403)

      const stranger = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']) as CryptoKeyPair
      const forged = await new SignJWT({ type: 'UserToken', user_id: 9, scopes: { Organization: { id: 42 } }, exp: Date.now() / 1000 + 3600 })
        .setProtectedHeader({ alg: 'EdDSA' }).sign(stranger.privateKey)
      assert.equal((await exchange(forged)).status, 401)
      assert.equal((await exchange(await token({ user_id: 9 }), { type: 'urn:ietf:params:oauth:token-type:access_token' })).status, 400)
      assert.equal((await exchange(await token({ user_id: 9 }), { origin: 'https://elsewhere.example' })).status, 403)
      assert.equal((await exchange(await token({ user_id: 9 }), { name: 'nobody' })).status, 404)
      // Regression: a name the Object prototype holds reached a verifier with
      // no keys, a 500 where no exchange of that name is configured.
      assert.equal((await exchange(await token({ user_id: 9 }), { name: 'constructor' })).status, 404)
      assert.equal(await calls(), 0)
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'an exchange never moves a subject to another account, and undoes what the app wrote for it',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { db, token, exchange, calls } = await setup()
    try {
      // A refused token's call makes the auth tables, as any sign-in does.
      assert.equal((await exchange(await token({ type: 'RefreshToken' }))).status, 403)
      const elsewhere = crypto.randomUUID()
      await db.exec(`INSERT INTO app_user (id, handle) VALUES ('${elsewhere}', 'someone-else')`)
      await db.exec(`INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id) VALUES ('onfly', 'urn:pronto:exchange:onfly', '42:7', '${elsewhere}')`)
      const taken = await exchange(await token({}))
      assert.equal(taken.status, 409)
      assert.equal(sessionCookie(taken), undefined)
      assert.equal(await calls(), 0, 'the app\'s writes for a refused exchange are rolled back')
    } finally {
      await db.close()
    }
  },
})

// Regression: admission saw an exchange's person as only requested of it
// (requested_provider), as it sees a brokered provider's, though the exchange
// verified its own service's token; a policy admitting Onfly's people refused
// every one of them.
Deno.test({
  name: 'admission sees an exchange sign-in as its own service\'s person',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const { db, cluster, token, exchange } = await setup(true)
    try {
      const signedIn = await exchange(await token({}))
      assert.equal(signedIn.status, 200, await signedIn.clone().text())
      const renewed = await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: sessionCookie(signedIn)!, origin } }))
      assert.equal(renewed.status, 200, await renewed.clone().text())
    } finally {
      await db.close()
    }
  },
})
