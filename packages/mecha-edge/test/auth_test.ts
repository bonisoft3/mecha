import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { isoBase64URL, isoCBOR, isoUint8Array, toHash } from '@simplewebauthn/server/helpers'
import { encodeBase64Url, randomToken, signJwt, verifyJwt } from '../../../services/auth/jwt.ts'
import { providersFrom, sha256url, STATE_COOKIE } from '../../../services/auth/oidc.ts'
import { HELD_COOKIE, SESSION_COOKIE } from '../../../services/auth/session.ts'
import { createEdgeCluster } from '../src/cluster.ts'

type Cbor = Parameters<typeof isoCBOR.encode>[0]
type CeremonyStart = { challenge: string; state: string; user: { id: string } }
type AuthSession = {
  token: string
  refresh_token: string
  user: { id: string; handle: string; guest?: boolean; name?: string; email?: string }
  passkey?: { rpId: string; userId: string }
}

async function makePasskey(rpId = 'test.local') {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const id = crypto.getRandomValues(new Uint8Array(16))
  const rpIdHash = await toHash(isoUint8Array.fromUTF8String(rpId))
  const b64 = (bytes: Uint8Array) => isoBase64URL.fromBuffer(bytes)
  const clientData = (type: string, challenge: string, origin: string) =>
    isoUint8Array.fromUTF8String(JSON.stringify({ type, challenge, origin, crossOrigin: false }))

  const der = (sig: Uint8Array) => {
    const int = (n: Uint8Array) => {
      let i = 0
      while (i < n.length - 1 && n[i] === 0) i++
      const v = n[i] & 0x80 ? [0, ...n.slice(i)] : [...n.slice(i)]
      return [0x02, v.length, ...v]
    }
    const body = [...int(sig.slice(0, 32)), ...int(sig.slice(32))]
    return new Uint8Array([0x30, body.length, ...body])
  }

  return {
    register(challenge: string, origin: string, flags = 0x41) {
      const key = isoCBOR.encode(
        new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33)]]),
      )
      const authData = isoUint8Array.concat([
        rpIdHash,
        new Uint8Array([flags, 0, 0, 0, 0]),
        new Uint8Array(16),
        new Uint8Array([0, id.length]),
        id,
        key,
      ])
      const attestation = isoCBOR.encode(
        new Map<string, Cbor>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]),
      )
      return {
        id: b64(id),
        rawId: b64(id),
        type: 'public-key',
        response: { clientDataJSON: b64(clientData('webauthn.create', challenge, origin)), attestationObject: b64(attestation) },
        clientExtensionResults: {},
      }
    },
    // A signature counter above the last one the service saw, or it refuses
    // the sign-in as a cloned authenticator's.
    async login(challenge: string, origin: string, counter = 1, flags = 0x01) {
      const authData = isoUint8Array.concat([rpIdHash, new Uint8Array([flags, 0, 0, 0, counter])])
      const data = clientData('webauthn.get', challenge, origin)
      const signed = isoUint8Array.concat([authData, await toHash(data)])
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new Uint8Array(signed)))
      return {
        id: b64(id),
        rawId: b64(id),
        type: 'public-key',
        response: { clientDataJSON: b64(data), authenticatorData: b64(authData), signature: b64(der(sig)) },
        clientExtensionResults: {},
      }
    },
  }
}

Deno.test({
  name: 'mecha-edge passkey registration, promotion and authentication',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-auth-secret'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')

      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        log: (line) => { console.error('CLUSTER LOG:', line) },
        fail: (e) => { throw e },
      })

      // 1. Fresh passkey registration (without prior guest)
      const freshPasskey = await makePasskey(rpId)
      const regStartRes = await cluster.handle(new Request(`${origin}/auth/register/start`, { method: 'POST' }))
      assert.equal(regStartRes.status, 200)
      const regStart = (await regStartRes.json()) as CeremonyStart
      assert.ok(regStart.challenge)
      assert.ok(regStart.state)

      const regVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: regStart.state,
            response: freshPasskey.register(regStart.challenge, origin),
          }),
        }),
      )
      assert.equal(regVerifyRes.status, 200)
      const regVerified = (await regVerifyRes.json()) as AuthSession
      assert.ok(regVerified.token)
      // A browser renews by its cookie: no refresh token unless a native host asks.
      assert.equal(regVerified.refresh_token, undefined)
      assert.equal((await verifyJwt(secret, regVerified.token))?.acr, 'phr')
      assert.ok(regVerified.user?.id)
      assert.ok(regVerified.user?.handle)

      // 2. Authentication with the registered passkey
      const loginStartRes = await cluster.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))
      assert.equal(loginStartRes.status, 200)
      const loginStart = (await loginStartRes.json()) as CeremonyStart
      assert.ok(loginStart.challenge)
      assert.ok(loginStart.state)

      const loginVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: loginStart.state,
            response: await freshPasskey.login(loginStart.challenge, origin),
          }),
        }),
      )
      assert.equal(loginVerifyRes.status, 200)
      const loggedIn = (await loginVerifyRes.json()) as AuthSession
      assert.equal(loggedIn.user.id, regVerified.user.id)
      assert.equal(loggedIn.refresh_token, undefined)
      assert.equal((await verifyJwt(secret, loggedIn.token))?.acr, 'phr')
      assert.equal(loggedIn.user.handle, regVerified.user.handle)
      // The Signal API's user handle is the bytes register/start sent as user.id.
      assert.deepEqual(regVerified.passkey, { rpId, userId: regStart.user.id })
      assert.deepEqual(loggedIn.passkey, regVerified.passkey)

      // A synced passkey's counter stays 0, so only the spent challenge keeps
      // its answer from signing in twice; one verified by its person is mfa.
      const post = (path: string, body: unknown, token?: string) => cluster.handle(new Request(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      }))
      const synced = await makePasskey(rpId)
      const syncedStart = (await (await post('/auth/register/start', {})).json()) as any
      assert.equal((await post('/auth/register/verify', { state: syncedStart.state, response: synced.register(syncedStart.challenge, origin) })).status, 200)
      const syncedLogin = (await (await post('/auth/login/start', {})).json()) as any
      const answer = { state: syncedLogin.state, response: await synced.login(syncedLogin.challenge, origin, 0, 0x05) }
      const once = await post('/auth/login/verify', answer)
      assert.equal(once.status, 200)
      assert.deepEqual((await verifyJwt(secret, ((await once.json()) as any).token))?.amr, ['pop', 'mfa'])
      const replayed = await post('/auth/login/verify', answer)
      assert.equal(replayed.status, 401)
      await replayed.body?.cancel()

      // An unknown credential is said so, for the authenticator to stop offering it.
      const strangerStart = (await (await cluster.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))).json()) as any
      const strangerRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: strangerStart.state, response: await (await makePasskey(rpId)).login(strangerStart.challenge, origin) }),
        }),
      )
      assert.equal(strangerRes.status, 401)
      assert.deepEqual(await strangerRes.json(), { error: 'authentication verification failed', unknownCredential: true })

      // 3. Guest minting and promotion to passkey
      const guestRes = await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))
      assert.equal(guestRes.status, 200)
      const guest = (await guestRes.json()) as AuthSession
      assert.ok(guest.token)
      assert.equal(guest.refresh_token, undefined)
      assert.ok(guest.user.guest)

      const promoPasskey = await makePasskey(rpId)
      const promoStartRes = await cluster.handle(
        new Request(`${origin}/auth/register/start`, {
          method: 'POST',
          headers: { authorization: `Bearer ${guest.token}` },
        }),
      )
      assert.equal(promoStartRes.status, 200)
      const promoStart = (await promoStartRes.json()) as CeremonyStart

      const promoVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: promoStart.state,
            response: promoPasskey.register(promoStart.challenge, origin),
          }),
        }),
      )
      assert.equal(promoVerifyRes.status, 200)
      const promoted = (await promoVerifyRes.json()) as AuthSession
      assert.equal((await verifyJwt(secret, promoted.token))?.acr, 'phr')
      // Retains guest ID and handle
      assert.equal(promoted.user.id, guest.user.id)
      assert.equal(promoted.user.handle, guest.user.handle)
      assert.deepEqual(promoted.passkey, { rpId, userId: promoStart.user.id })

      // 4. Login with promoted passkey succeeds
      const promoLoginStartRes = await cluster.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))
      const promoLoginStart = (await promoLoginStartRes.json()) as CeremonyStart
      const promoLoginVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: promoLoginStart.state,
            response: await promoPasskey.login(promoLoginStart.challenge, origin),
          }),
        }),
      )
      assert.equal(promoLoginVerifyRes.status, 200)
      const promoLoggedIn = (await promoLoginVerifyRes.json()) as AuthSession
      assert.equal(promoLoggedIn.user.id, guest.user.id)

      // A guest that signs in with another account's passkey is told so, the
      // account held for it to take.
      const otherGuest = (await (await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))).json()) as any
      const takenStart = (await (await cluster.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))).json()) as any
      const takenRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${otherGuest.token}` },
          body: JSON.stringify({ state: takenStart.state, response: await promoPasskey.login(takenStart.challenge, origin, 2) }),
        }),
      )
      assert.equal(takenRes.status, 409)
      const taken = (await takenRes.json()) as any
      assert.deepEqual([taken.error, taken.user, typeof taken.offer], ['login_required', { handle: promoted.user.handle }, 'string'])
      const takenHeld = takenRes.headers.getSetCookie().find((c) => c.startsWith(`${HELD_COOKIE}=`))!.split(';')[0]
      const switched = await cluster.handle(new Request(`${origin}/auth/session/switch`, { method: 'POST', headers: { cookie: takenHeld }, body: JSON.stringify({ offer: taken.offer }) }))
      assert.equal(switched.status, 200)
      assert.equal((await verifyJwt(secret, ((await switched.json()) as any).token))?.sub, guest.user.id)
      // The device's session from now on, until its passkey is gone.
      const switchedCookie = switched.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
      const takenUp = await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: switchedCookie } }))
      assert.equal(takenUp.status, 200)
      await takenUp.body?.cancel()

      // 5. Already promoted / non-guest account cannot re-register
      const blockedStartRes = await cluster.handle(
        new Request(`${origin}/auth/register/start`, {
          method: 'POST',
          headers: { authorization: `Bearer ${promoted.token}` },
        }),
      )
      assert.equal(blockedStartRes.status, 409)
      // Nor renames it, and a rename renews no session.
      const staleRename = await cluster.handle(new Request(`${origin}/auth/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${guest.token}` },
        body: JSON.stringify({ name: 'Mallory' }),
      }))
      assert.equal(staleRename.status, 409)
      await staleRename.body?.cancel()
      const renameRes = await cluster.handle(new Request(`${origin}/auth/rename`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${promoted.token}` },
        body: JSON.stringify({ name: 'Ada' }),
      }))
      assert.equal(renameRes.status, 200)
      const renamedToken = ((await renameRes.json()) as any).token
      assert.equal((await verifyJwt(secret, renamedToken))?.exp, (await verifyJwt(secret, promoted.token))?.exp)

      // 6. Expired or malformed bearer on register/start returns 401
      const expiredToken = await signJwt(secret, {
        role: 'app_user',
        sub: crypto.randomUUID(),
        handle: 'expired',
        guest: true,
        exp: Math.floor(Date.now() / 1000) - 3600,
      })
      const expiredStartRes = await cluster.handle(
        new Request(`${origin}/auth/register/start`, {
          method: 'POST',
          headers: { authorization: `Bearer ${expiredToken}` },
        }),
      )
      assert.equal(expiredStartRes.status, 401)

      const garbageStartRes = await cluster.handle(
        new Request(`${origin}/auth/register/start`, {
          method: 'POST',
          headers: { authorization: 'Bearer totally-garbage-token' },
        }),
      )
      assert.equal(garbageStartRes.status, 401)

      // 7. Purpose mismatch on state token is rejected
      const mismatchRegRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: promoLoginStart.state,
            response: promoPasskey.register(promoLoginStart.challenge, origin),
          }),
        }),
      )
      assert.equal(mismatchRegRes.status, 401)

      const mismatchLoginRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: promoStart.state,
            response: await promoPasskey.login(promoStart.challenge, origin),
          }),
        }),
      )
      assert.equal(mismatchLoginRes.status, 401)

      // 8. Re-promoting already promoted guest account returns 409
      const rePromoPasskey = await makePasskey(rpId)
      const fakePromoState = await signJwt(secret, {
        purpose: 'register',
        handle: guest.user.handle,
        userId: guest.user.id,
        promote: true,
        challenge: 'dummy-challenge',
        exp: Math.floor(Date.now() / 1000) + 300,
      })
      const rePromoVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            state: fakePromoState,
            response: rePromoPasskey.register('dummy-challenge', origin),
          }),
        }),
      )
      assert.equal(rePromoVerifyRes.status, 409)

      // 9. webauthn_credential is not accessible via PostgREST /crud
      const credReadRes = await cluster.handle(
        new Request(`${origin}/crud/webauthn_credential`, {
          headers: { authorization: `Bearer ${promoted.token}` },
        }),
      )
      assert.notEqual(credReadRes.status, 200)
      assert.ok(credReadRes.status >= 400)

      const credWriteRes = await cluster.handle(
        new Request(`${origin}/crud/webauthn_credential`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${promoted.token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            id: 'attacker-id',
            user_id: guest.user.id,
            public_key: 'AAAA',
          }),
        }),
      )
      assert.notEqual(credWriteRes.status, 200)
      assert.notEqual(credWriteRes.status, 201)
      assert.ok(credWriteRes.status >= 400)
      // The passkeys live in mecha_auth, which no app role may use; public
      // keeps only a security_invoker view of the old name.
      const placed = await db.query<{ nspname: string; relkind: string; reloptions: string[] | null }>(
        `SELECT n.nspname, c.relkind, c.reloptions FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE c.relname = 'webauthn_credential' ORDER BY 1`,
      )
      assert.deepEqual(placed.rows, [
        { nspname: 'mecha_auth', relkind: 'r', reloptions: null },
        { nspname: 'public', relkind: 'v', reloptions: ['security_invoker=true'] },
      ])
      const reach = await db.query<{ usable: boolean }>(`SELECT has_schema_privilege('app_user', 'mecha_auth', 'USAGE') AS usable`)
      assert.equal(reach.rows[0].usable, false)
      const exempt = await db.query(`SELECT 1 FROM mecha.rls_exempt WHERE table_name = 'mecha_auth.webauthn_credential'`)
      assert.equal(exempt.rows.length, 1)

      // 10. Invalid verification responses fail with 401
      const badVerifyRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: 'garbage', response: {} }),
        }),
      )
      assert.equal(badVerifyRes.status, 401)
    } finally {
      await db.close()
    }
  },
})

// A release before mecha_auth made the table in public, where an app's grants
// reached it: the next start moves it with its passkeys and none of those
// grants, and a passkey registered then still signs in.
Deno.test({
  name: 'mecha-edge moves an earlier release\'s passkey table out of public with its rows',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-auth-secret'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      const config = { db, tables: ['note', 'board'], secret, origin, rpId, log: () => {}, fail: (e: unknown) => { throw e } }
      const first = await createEdgeCluster(config)
      const passkey = await makePasskey(rpId)
      const start = (await (await first.handle(new Request(`${origin}/auth/register/start`, { method: 'POST' }))).json()) as CeremonyStart
      const registered = await first.handle(new Request(`${origin}/auth/register/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: start.state, response: passkey.register(start.challenge, origin) }),
      }))
      assert.equal(registered.status, 200)
      const user = ((await registered.json()) as AuthSession).user
      // The layout an earlier release left: the table in public, granted to app_user.
      await db.exec(`
        DROP VIEW public.webauthn_credential;
        ALTER TABLE mecha_auth.webauthn_credential SET SCHEMA public;
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.webauthn_credential TO app_user;
      `)

      const next = await createEdgeCluster(config)
      const login = (await (await next.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))).json()) as CeremonyStart
      const signedIn = await next.handle(new Request(`${origin}/auth/login/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: login.state, response: await passkey.login(login.challenge, origin) }),
      }))
      assert.equal(signedIn.status, 200)
      assert.equal(((await signedIn.json()) as AuthSession).user.id, user.id)
      const after = await db.query<{ table: string | null; view: string; granted: boolean; rows: number }>(
        `SELECT to_regclass('mecha_auth.webauthn_credential')::text AS table,
                (SELECT relkind::text FROM pg_class WHERE oid = to_regclass('public.webauthn_credential')) AS view,
                has_table_privilege('app_user', 'mecha_auth.webauthn_credential', 'SELECT, INSERT, UPDATE, DELETE') AS granted,
                (SELECT count(*)::int FROM mecha_auth.webauthn_credential WHERE user_id = $1) AS rows`,
        [user.id],
      )
      assert.deepEqual(after.rows[0], { table: 'mecha_auth.webauthn_credential', view: 'v', granted: false, rows: 1 })
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge OIDC provider sign-in, session exchange, sign-out and sealed identity_link',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const issuer = 'https://accounts.google.com'
    const secret = 'edge-auth-secret'
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
    const codes = new Map<string, { client: string; redirect: string; challenge: string; nonce: string }>()
    let profileName = 'Alice'
    let profileSub = 'google-sub-1'
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        })
      }
      if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] })
      if (url === `${issuer}/token`) {
        const form = new URLSearchParams(String(init?.body))
        const grant = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '')
        if (!grant || (await sha256url(form.get('code_verifier') ?? '')) !== grant.challenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
        const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
        const body = b64(JSON.stringify({
          iss: issuer,
          aud: grant.client,
          sub: profileSub,
          name: profileName,
          picture: 'https://pics.test/alice.png',
          email: 'alice@example.test',
          email_verified: true,
          nonce: grant.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }))
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`)),
        )
        return Response.json({ id_token: `${head}.${body}.${encodeBase64Url(sig)}` })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }

    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')

      const providers = providersFrom((k) => ({
        OIDC_GOOGLE_CLIENT_ID: 'origin',
      }[k]), { providers: ['google'] })
      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        providers,
        fetcher,
        log: (line) => { console.error('CLUSTER LOG:', line) },
        fail: (e) => { throw e },
      })

      const startRes = await cluster.handle(new Request(`${origin}/auth/oidc/google/start?return=%2Fexplore`))
      assert.equal(startRes.status, 303)
      const authorizeUrl = new URL(startRes.headers.get('location')!)
      assert.equal(authorizeUrl.origin + authorizeUrl.pathname, `${issuer}/authorize`)
      assert.equal(authorizeUrl.searchParams.get('client_id'), origin)
      const stateCookie = startRes.headers.get('set-cookie')!.split(';')[0]
      assert.ok(stateCookie.startsWith(`${STATE_COOKIE}_google=`))
      const code = crypto.randomUUID()
      codes.set(code, {
        client: authorizeUrl.searchParams.get('client_id')!,
        redirect: authorizeUrl.searchParams.get('redirect_uri')!,
        challenge: authorizeUrl.searchParams.get('code_challenge')!,
        nonce: authorizeUrl.searchParams.get('nonce')!,
      })

      const cbRes = await cluster.handle(
        new Request(`${origin}/auth/oidc/google/callback?code=${code}&state=${encodeURIComponent(authorizeUrl.searchParams.get('state')!)}`, {
          headers: { cookie: stateCookie },
        }),
      )
      assert.equal(cbRes.status, 303)
      assert.equal(cbRes.headers.get('location'), '/explore')
      const sessionCookie = cbRes.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]

      const sessionRes = await cluster.handle(
        new Request(`${origin}/auth/session`, {
          method: 'POST',
          headers: { cookie: sessionCookie },
        }),
      )
      assert.equal(sessionRes.status, 200)
      const session = (await sessionRes.json()) as { token: string; user: { id: string; handle: string } }
      assert.ok(session.token)
      assert.ok(session.user.id)

      // Repeat sign-in updates profile and preserves user_id
      profileName = 'Alice Updated'
      const start2 = await cluster.handle(new Request(`${origin}/auth/oidc/google/start`))
      const authUrl2 = new URL(start2.headers.get('location')!)
      const stateCookie2 = start2.headers.get('set-cookie')!.split(';')[0]
      const code2 = crypto.randomUUID()
      codes.set(code2, {
        client: authUrl2.searchParams.get('client_id')!,
        redirect: authUrl2.searchParams.get('redirect_uri')!,
        challenge: authUrl2.searchParams.get('code_challenge')!,
        nonce: authUrl2.searchParams.get('nonce')!,
      })
      const cb2 = await cluster.handle(
        new Request(`${origin}/auth/oidc/google/callback?code=${code2}&state=${encodeURIComponent(authUrl2.searchParams.get('state')!)}`, {
          headers: { cookie: stateCookie2 },
        }),
      )
      const sessionCookie2 = cb2.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
      const session2 = (await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: sessionCookie2 } }))).json()) as { user: { id: string } }
      assert.equal(session2.user.id, session.user.id)
      const stored = await db.query<{ name: string; email: string }>('SELECT name, email FROM mecha_auth.identity_link WHERE user_id = $1', [session.user.id])
      assert.equal(stored.rows[0].name, 'Alice Updated')
      assert.equal(stored.rows[0].email, 'alice@example.test')
      // The session the terminal adopts carries both, for the chrome and the checkout.
      assert.equal((session2.user as { name?: string }).name, 'Alice Updated')
      assert.equal((session2.user as { email?: string }).email, 'alice@example.test')

      // mecha_auth.identity_link is sealed from app_user in DB privileges and exempt from RLS audit
      const privs = await db.query<{ schema_ok: boolean; table_ok: boolean; exempt: boolean }>(
        `SELECT has_schema_privilege('app_user', 'mecha_auth', 'USAGE') AS schema_ok,
                has_table_privilege('app_user', 'mecha_auth.identity_link', 'SELECT') AS table_ok,
                EXISTS (SELECT 1 FROM mecha.rls_exempt WHERE table_name = 'mecha_auth.identity_link') AS exempt`,
      )
      assert.equal(privs.rows[0].schema_ok, false)
      assert.equal(privs.rows[0].table_ok, false)
      assert.equal(privs.rows[0].exempt, true)

      // A guest signs in with its token: a subject no account holds becomes
      // the guest's, and one another account holds is held, not switched.
      const hinted = async (guestToken: string) => {
        const start = await cluster.handle(new Request(`${origin}/auth/oidc/google/start`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
          body: new URLSearchParams({ id_token_hint: guestToken, return: '/explore' }),
        }))
        assert.equal(start.status, 303)
        const to = new URL(start.headers.get('location')!)
        const c = crypto.randomUUID()
        codes.set(c, { client: to.searchParams.get('client_id')!, redirect: to.searchParams.get('redirect_uri')!, challenge: to.searchParams.get('code_challenge')!, nonce: to.searchParams.get('nonce')! })
        return await cluster.handle(new Request(`${origin}/auth/oidc/google/callback?code=${c}&state=${encodeURIComponent(to.searchParams.get('state')!)}`, {
          headers: { cookie: start.headers.get('set-cookie')!.split(';')[0] },
        }))
      }
      const guestOf = async () => (await (await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))).json()) as { token: string; user: { id: string; handle: string } }
      const heldGuest = await guestOf()
      const held = await hinted(heldGuest.token)
      assert.equal(held.status, 303)
      assert.equal(held.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)), false)
      const heldCookie = held.headers.getSetCookie().find((c) => c.startsWith(`${HELD_COOKIE}=`))!.split(';')[0]
      const asked = await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: heldCookie } }))
      assert.equal(asked.status, 409)
      assert.equal(((await asked.json()) as { error: string }).error, 'login_required')
      profileSub = 'google-sub-2'
      const promotedGuest = await guestOf()
      const promoted = await hinted(promotedGuest.token)
      const promotedCookie = promoted.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
      const promotedSession = (await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: promotedCookie } }))).json()) as { token: string; user: { id: string; handle: string } }
      // The guest becomes the provider's name, keeping its suffix.
      assert.deepEqual([promotedSession.user.id, promotedSession.user.handle], [promotedGuest.user.id, `Alice-Updated-${promotedGuest.user.handle.slice(-4)}`])
      const claims = await verifyJwt(secret, promotedSession.token)
      // The provider said nothing of when its person signed in, so neither does the session.
      assert.deepEqual([claims?.iss, claims?.acr, claims?.auth_time], ['mecha:stack', undefined, undefined])

      const signoutRes = await cluster.handle(new Request(`${origin}/auth/signout`, { method: 'POST' }))
      assert.equal(signoutRes.status, 204)
      const cleared = signoutRes.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=;`))
      assert.ok(cleared?.includes('Max-Age=0'))
      const clearedCookie = cleared!.split(';')[0]
      const afterSignout = await cluster.handle(
        new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: clearedCookie } }),
      )
      assert.equal(afterSignout.status, 401)
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge Android APK WebAuthn origins, native OIDC PKCE + guest adoption, rotating refresh, and account deletion',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const issuer = 'https://accounts.google.com'
    const secret = 'edge-auth-secret'
    const apkHash = await sha256url('snapcards-android-signing-cert')
    const unlistedHash = await sha256url('other-android-signing-cert')
    const apkOrigin = `android:apk-key-hash:${apkHash}`

    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
    const codes = new Map<string, { client: string; redirect: string; challenge: string; nonce: string }>()
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === `${issuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
        })
      }
      if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] })
      if (url === `${issuer}/token`) {
        const form = new URLSearchParams(String(init?.body))
        const grant = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '')
        if (!grant || (await sha256url(form.get('code_verifier') ?? '')) !== grant.challenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
        const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
        const body = b64(JSON.stringify({
          iss: issuer,
          aud: grant.client,
          sub: 'edge-native-sub-1',
          name: 'Edge Alice',
          email: 'edge.alice@example.test',
          email_verified: true,
          nonce: grant.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }))
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`)),
        )
        return Response.json({ id_token: `${head}.${body}.${encodeBase64Url(sig)}` })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }

    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec(`
        CREATE TABLE deck (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          owner uuid NOT NULL DEFAULT auth_uid() REFERENCES app_user(id) ON DELETE CASCADE,
          title text NOT NULL,
          scope_id text GENERATED ALWAYS AS ('user:' || owner) STORED NOT NULL
        );
        CALL rls_protect('deck');
        CREATE POLICY own_deck ON deck FOR ALL USING (owner = auth_uid()) WITH CHECK (owner = auth_uid());
        GRANT SELECT, INSERT, UPDATE, DELETE ON deck TO app_user;
      `)

      const providers = providersFrom((k) => ({ OIDC_GOOGLE_CLIENT_ID: 'origin' }[k]), { providers: ['google'] })
      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board', 'deck'],
        secret,
        origin,
        rpId,
        androidApkKeyHashes: apkHash,
        nativeSchemes: 'snapcards',
        providers,
        fetcher,
        log: (line) => { console.error('CLUSTER LOG:', line) },
        fail: (e) => { throw e },
      })

      // 1. Android APK key hash WebAuthn registration + login
      const androidPasskey = await makePasskey(rpId)
      const regStart = (await (await cluster.handle(new Request(`${origin}/auth/register/start`, { method: 'POST' }))).json()) as CeremonyStart
      const unlistedReg = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: regStart.state, response: androidPasskey.register(regStart.challenge, `android:apk-key-hash:${unlistedHash}`) }),
        }),
      )
      assert.equal(unlistedReg.status, 401)

      const androidRegRes = await cluster.handle(
        new Request(`${origin}/auth/register/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: regStart.state, response: androidPasskey.register(regStart.challenge, apkOrigin) }),
        }),
      )
      assert.equal(androidRegRes.status, 200)
      const androidReg = (await androidRegRes.json()) as AuthSession

      const loginStart = (await (await cluster.handle(new Request(`${origin}/auth/login/start`, { method: 'POST' }))).json()) as CeremonyStart
      const androidLoginRes = await cluster.handle(
        new Request(`${origin}/auth/login/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ state: loginStart.state, response: await androidPasskey.login(loginStart.challenge, apkOrigin) }),
        }),
      )
      assert.equal(androidLoginRes.status, 200)
      assert.equal(((await androidLoginRes.json()) as AuthSession).user.id, androidReg.user.id)

      // 2. Native OIDC PKCE ticket flow + guest promotion + a second guest held, never merged
      const runNativeOidc = async (extraQuery = '') => {
        const verifier = randomToken(32)
        const challenge = await sha256url(verifier)
        const startRes = await cluster.handle(
          new Request(`${origin}/auth/oidc/google/start?return=native&code_challenge=${challenge}${extraQuery}`),
        )
        assert.equal(startRes.status, 303)
        assert.deepEqual(startRes.headers.getSetCookie(), [])
        const authUrl = new URL(startRes.headers.get('location')!)
        const code = crypto.randomUUID()
        codes.set(code, {
          client: authUrl.searchParams.get('client_id')!,
          redirect: authUrl.searchParams.get('redirect_uri')!,
          challenge: authUrl.searchParams.get('code_challenge')!,
          nonce: authUrl.searchParams.get('nonce')!,
        })
        const cbRes = await cluster.handle(
          new Request(`${origin}/auth/oidc/google/callback?code=${code}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`),
        )
        assert.equal(cbRes.status, 303)
        const loc = new URL(cbRes.headers.get('location')!)
        assert.equal(`${loc.protocol}//${loc.host}${loc.pathname}`, 'snapcards://auth/callback')
        return { ticket: loc.searchParams.get('ticket')!, verifier }
      }

      const guest1 = (await (await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))).json()) as AuthSession
      await cluster.handle(new Request(`${origin}/crud/deck`, {
        method: 'POST',
        headers: { authorization: `Bearer ${guest1.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'First Guest Deck' }),
      }))

      const native1 = await runNativeOidc(`&promote_token=${encodeURIComponent(guest1.token)}`)
      const session1Res = await cluster.handle(new Request(`${origin}/auth/oidc/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket: native1.ticket, code_verifier: native1.verifier }),
      }))
      assert.equal(session1Res.status, 200)
      const session1 = (await session1Res.json()) as AuthSession
      assert.equal(session1.user.id, guest1.user.id)
      assert.equal(session1.user.name, 'Edge Alice')

      // A second guest writes a note (DEFAULT auth_uid()) and a deck, then signs in to the account guest1 became:
      // login_required, as in a browser, nothing moving between them, and the refusal's ticket switches.
      const guest2 = (await (await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))).json()) as AuthSession
      await cluster.handle(new Request(`${origin}/crud/note`, {
        method: 'POST',
        headers: { authorization: `Bearer ${guest2.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'offline guest note' }),
      }))
      await cluster.handle(new Request(`${origin}/crud/deck`, {
        method: 'POST',
        headers: { authorization: `Bearer ${guest2.token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Second Guest Deck' }),
      }))
      const native2 = await runNativeOidc(`&promote_token=${encodeURIComponent(guest2.token)}`)
      const redeem = (ticket: string) => cluster.handle(new Request(`${origin}/auth/oidc/session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ticket, code_verifier: native2.verifier }),
      }))
      const heldRes = await redeem(native2.ticket)
      assert.equal(heldRes.status, 409)
      const held = (await heldRes.json()) as { error: string; user: { handle: string }; ticket: string }
      assert.equal(held.error, 'login_required')
      assert.equal(held.user.handle, session1.user.handle)
      const session2 = (await (await redeem(held.ticket)).json()) as AuthSession
      assert.equal(session2.user.id, guest1.user.id)

      const read = async <T>(path: string, token: string) =>
        (await (await cluster.handle(new Request(`${origin}/crud/${path}`, { headers: { authorization: `Bearer ${token}` } }))).json()) as T[]
      assert.deepEqual((await read<{ title: string }>('deck?select=title&order=title.asc', session2.token)).map((d) => d.title), ['First Guest Deck'])
      assert.deepEqual(await read<{ body: string }>('note?select=body', session2.token), [])
      assert.deepEqual((await read<{ title: string }>('deck?select=title', guest2.token)).map((d) => d.title), ['Second Guest Deck'])

      // 3. Rotating POST /auth/refresh + replay family revocation
      const rot1Res = await cluster.handle(new Request(`${origin}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: session2.refresh_token }),
      }))
      assert.equal(rot1Res.status, 200)
      const rot1 = (await rot1Res.json()) as AuthSession
      assert.equal(rot1.user.id, guest1.user.id)
      assert.notEqual(rot1.refresh_token, session2.refresh_token)

      // Replaying session2.refresh_token revokes the family so rot1.refresh_token is also dead.
      const replayRes = await cluster.handle(new Request(`${origin}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: session2.refresh_token }),
      }))
      assert.equal(replayRes.status, 401)
      const revokedChild = await cluster.handle(new Request(`${origin}/auth/refresh`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: rot1.refresh_token }),
      }))
      assert.equal(revokedChild.status, 401)

      // 4. DELETE /auth/account cascades credentials, links, refresh tokens, and ON DELETE CASCADE rows
      const delRes = await cluster.handle(new Request(`${origin}/auth/account`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${rot1.token}` },
      }))
      assert.equal(delRes.status, 200)
      assert.deepEqual(await delRes.json(), { deleted: true })
      const remainingDecks = await db.query('SELECT 1 FROM deck WHERE owner = $1', [guest1.user.id])
      assert.equal(remainingDecks.rows.length, 0)
      const remainingLinks = await db.query('SELECT 1 FROM mecha_auth.identity_link WHERE user_id = $1', [guest1.user.id])
      assert.equal(remainingLinks.rows.length, 0)

      // Auth tables and compatibility views pass rls_unprotected with zero flags
      const unprotected = await db.query(
        `SELECT * FROM mecha.rls_unprotected
         WHERE table_name LIKE 'mecha_auth.%' OR table_name IN ('public.webauthn_credential', 'public.identity_link')`,
      )
      assert.deepEqual(unprotected.rows, [])
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'providers sharing the same broker issuer and subject resolve to one app_user without duplicating identity_link',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const brokerIssuer = 'https://id.example'
    const secret = 'edge-auth-secret'
    const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
    const codes = new Map<string, { client: string; challenge: string; nonce: string }>()
    const fetcher: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url === `${brokerIssuer}/.well-known/openid-configuration`) {
        return Response.json({
          issuer: brokerIssuer,
          authorization_endpoint: `${brokerIssuer}/oauth2/auth`,
          token_endpoint: `${brokerIssuer}/oauth2/token`,
          jwks_uri: `${brokerIssuer}/jwks`,
        })
      }
      if (url === `${brokerIssuer}/jwks`) return Response.json({ keys: [jwk] })
      if (url === `${brokerIssuer}/oauth2/token`) {
        const form = new URLSearchParams(String(init?.body))
        const grant = codes.get(form.get('code') ?? '')
        codes.delete(form.get('code') ?? '')
        if (!grant || (await sha256url(form.get('code_verifier') ?? '')) !== grant.challenge) {
          return Response.json({ error: 'invalid_grant' }, { status: 400 })
        }
        const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
        const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
        const body = b64(JSON.stringify({
          iss: brokerIssuer,
          aud: grant.client,
          sub: 'pairwise-shared-sub',
          name: 'Ada',
          email: 'ada@example.test',
          email_verified: true,
          nonce: grant.nonce,
          exp: Math.floor(Date.now() / 1000) + 300,
        }))
        const sig = new Uint8Array(
          await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`)),
        )
        return Response.json({ id_token: `${head}.${body}.${encodeBase64Url(sig)}` })
      }
      throw new Error(`unexpected fetch: ${url}`)
    }

    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')

      const providers = providersFrom((k) => ({
        OIDC_GOOGLE_ISSUER: brokerIssuer,
        OIDC_GOOGLE_CLIENT_ID: 'client-google',
        OIDC_EMAIL_ISSUER: brokerIssuer,
        OIDC_EMAIL_CLIENT_ID: 'client-email',
      }[k]), { providers: ['google', 'email'] })
      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        providers,
        fetcher,
        log: () => {},
        fail: (e) => { throw e },
      })

      const signInVia = async (provider: 'google' | 'email') => {
        const start = await cluster.handle(new Request(`${origin}/auth/oidc/${provider}/start?return=%2F`))
        const authUrl = new URL(start.headers.get('location')!)
        const stateCookie = start.headers.get('set-cookie')!.split(';')[0]
        const code = crypto.randomUUID()
        codes.set(code, {
          client: authUrl.searchParams.get('client_id')!,
          challenge: authUrl.searchParams.get('code_challenge')!,
          nonce: authUrl.searchParams.get('nonce')!,
        })
        const cb = await cluster.handle(
          new Request(`${origin}/auth/oidc/${provider}/callback?code=${code}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`, {
            headers: { cookie: stateCookie },
          }),
        )
        const sessionCookie = cb.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
        return (await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: sessionCookie } }))).json()) as { user: { id: string } }
      }

      const viaGoogle = await signInVia('google')
      const viaEmail = await signInVia('email')
      assert.equal(viaEmail.user.id, viaGoogle.user.id)
      const count = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM mecha_auth.identity_link WHERE user_id = $1', [viaGoogle.user.id])
      assert.equal(count.rows[0].n, 1)

      // Legacy duplicate rows under two provider labels still satisfy authorizedBy (limit 1).
      await db.query(
        "INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, name, email) VALUES ('email', $1, $2, $3::uuid, 'Ada', 'ada@example.test')",
        [brokerIssuer, 'pairwise-shared-sub', viaGoogle.user.id],
      )
      const dupStart = await cluster.handle(new Request(`${origin}/auth/oidc/google/start?return=%2F`))
      const dupAuth = new URL(dupStart.headers.get('location')!)
      const dupCookie = dupStart.headers.get('set-cookie')!.split(';')[0]
      const dupCode = crypto.randomUUID()
      codes.set(dupCode, {
        client: dupAuth.searchParams.get('client_id')!,
        challenge: dupAuth.searchParams.get('code_challenge')!,
        nonce: dupAuth.searchParams.get('nonce')!,
      })
      const dupCb = await cluster.handle(
        new Request(`${origin}/auth/oidc/google/callback?code=${dupCode}&state=${encodeURIComponent(dupAuth.searchParams.get('state')!)}`, {
          headers: { cookie: dupCookie },
        }),
      )
      const freshDeviceCookie = dupCb.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
      const addPasskeyStart = await cluster.handle(new Request(`${origin}/auth/ways/passkey`, {
        method: 'POST',
        headers: { cookie: freshDeviceCookie, origin },
      }))
      assert.equal(addPasskeyStart.status, 200)
    } finally {
      await db.close()
    }
  },
})

Deno.test('Admin enrolls on the first visit and checks membership and verified email in the edge database on every request', async () => {
  const db = await PGlite.create()
  const origin = 'https://test.local'
  const secret = 'edge-admin-secret'
  const messages: string[] = []
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    await db.exec('CREATE TABLE admin_member (group_id text, user_id uuid);')
    const cluster = await createEdgeCluster({ db, tables: [], secret, origin, rpId: 'test.local',
      providers: providersFrom(k => ({ OIDC_EMAIL_CLIENT_ID: 'origin', OIDC_EMAIL_ISSUER: 'https://id.example.test' }[k]), { providers: ['email'] }),
      admin: { emails: ['operator@example.test'], membership: { table: 'admin_member', group: 'group_id', user: 'user_id' } },
      log: (line) => messages.push(line), fail: (error) => { throw error },
    })
    const guest = await (await cluster.handle(new Request(`${origin}/auth/guest`, { method: 'POST' }))).json() as AuthSession
    const id = guest.user.id
    await db.query("INSERT INTO mecha_auth.webauthn_credential (id,user_id,public_key) VALUES ('credential',$1,'\\x01')", [id])
    await db.query("INSERT INTO mecha_auth.identity_link (provider,issuer,sub,user_id,email) VALUES ('email','https://id.example.test','operator',$1,'operator@example.test')", [id])
    // A standing session from yesterday, never stepped up: Admin asks for no passkey proof.
    const now = Math.floor(Date.now() / 1000)
    const cookie = await signJwt(secret, { purpose: 'device-session', sub: id, way: { kind: 'passkey', credential: 'credential' }, since: now - 86400, exp: now + 3600 })
    const at = () => cluster.handle(new Request(`${origin}/auth/admin`, { method: 'POST', headers: { cookie: `${SESSION_COOKIE}=${cookie}`, origin } }))
    assert.equal((await at()).status, 200)
    assert.deepEqual((await db.query('SELECT group_id FROM admin_member WHERE user_id = $1', [id])).rows, [{ group_id: 'pronto/app/admin' }])
    await db.query('DELETE FROM admin_member WHERE user_id = $1', [id])
    assert.equal((await at()).status, 403)
    assert.equal((await db.query('SELECT 1 FROM admin_member')).rows.length, 0)
    await db.query("INSERT INTO admin_member VALUES ('pronto/app/admin',$1)", [id])
    await db.query('UPDATE mecha_auth.identity_link SET email = null WHERE user_id = $1', [id])
    assert.equal((await at()).status, 403)
    await db.exec('DROP TABLE admin_member')
    assert.equal((await at()).status, 500)
    assert.ok(messages.some((message) => message.includes('admin_member')))
  } finally {
    await db.close()
  }
})

Deno.test('brokered ways expose manageUrl and sync updated email with CAEP notification and fresh recent proof', async () => {
  const db = await PGlite.create()
  const origin = 'https://test.local'
  const secret = 'edge-broker-methods-secret'
  const brokerIssuer = 'https://broker.test'
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const jwk = { ...(await crypto.subtle.exportKey('jwk', pair.publicKey)), kid: 'k1' }
  const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
  const signIdToken = async (claims: Record<string, unknown>) => {
    const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
    const body = b64(JSON.stringify(claims))
    const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(`${head}.${body}`)))
    return `${head}.${body}.${encodeBase64Url(sig)}`
  }
  const codes = new Map<string, { client: string; challenge: string; nonce: string }>()
  let idpClaims: Record<string, unknown> = { email: 'ada@example.test', name: 'Ada', email_verified: true }
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url === `${brokerIssuer}/.well-known/openid-configuration`) {
      return Response.json({
        issuer: brokerIssuer,
        authorization_endpoint: `${brokerIssuer}/authorize`,
        token_endpoint: `${brokerIssuer}/token`,
        jwks_uri: `${brokerIssuer}/jwks`,
      })
    }
    if (url === `${brokerIssuer}/jwks`) return Response.json({ keys: [jwk] })
    if (url === `${brokerIssuer}/token`) {
      const form = new URLSearchParams(String(init?.body))
      const grant = codes.get(form.get('code')!)!
      codes.delete(form.get('code')!)
      const now = Math.floor(Date.now() / 1000)
      return Response.json({
        id_token: await signIdToken({
          iss: brokerIssuer,
          aud: grant.client,
          sub: 'broker-sub-1',
          nonce: grant.nonce,
          exp: now + 300,
          ...idpClaims,
        }),
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }
  const notifications: Array<{ eventType: string; ssfType: string; detail: Record<string, unknown> }> = []
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    const providers = providersFrom((k) => ({ OIDC_APPLE_CLIENT_ID: 'direct-client' }[k]), {
      providers: ['email', 'google', 'apple'],
      broker: brokerIssuer,
    })
    const cluster = await createEdgeCluster({
      db,
      tables: [],
      secret,
      origin,
      providers,
      fetcher,
      recovery: {
        delaySeconds: 86400,
        codes: true,
        onSecurityEvent: (ev) => {
          notifications.push({ eventType: ev.eventType, ssfType: ev.ssfType, detail: ev.detail })
        },
      },
      log: () => {},
      fail: (e) => { throw e },
    })

    // Sign in via brokered email
    const start = await cluster.handle(new Request(`${origin}/auth/oidc/email/start?return=%2F`))
    const authUrl = new URL(start.headers.get('location')!)
    const startCookie = start.headers.get('set-cookie')!.split(';')[0]
    const code1 = crypto.randomUUID()
    codes.set(code1, { client: authUrl.searchParams.get('client_id')!, challenge: authUrl.searchParams.get('code_challenge')!, nonce: authUrl.searchParams.get('nonce')! })
    const cb1 = await cluster.handle(new Request(`${origin}/auth/oidc/email/callback?code=${code1}&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`, {
      headers: { cookie: startCookie },
    }))
    const userSessionCookie = cb1.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
    const sessionData = await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: userSessionCookie } }))).json() as AuthSession
    await db.query("INSERT INTO mecha_auth.identity_link (provider,issuer,sub,user_id,email) VALUES ('apple','https://appleid.apple.com','a1',$1,'ada@apple.test')", [sessionData.user.id])

    // Make session stale so recent is false
    const oldTime = Math.floor(Date.now() / 1000) - 900
    const staleCookie = `${SESSION_COOKIE}=${await signJwt(secret, { purpose: 'device-session', sub: sessionData.user.id, way: { kind: 'provider', provider: 'email', issuer: brokerIssuer, sub: 'broker-sub-1' }, since: oldTime, exp: oldTime + 3600 })}`
    const waysRes = await cluster.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { cookie: staleCookie, origin } }))
    assert.equal(waysRes.status, 200)
    const waysJson = await waysRes.json() as { ways: Array<{ provider?: string; manageUrl?: string }>; recent: boolean }
    assert.equal(waysJson.recent, false)
    assert.equal(waysJson.ways.find((w) => w.provider === 'email')?.manageUrl, '/auth/oidc/email/manage')
    assert.equal(waysJson.ways.find((w) => w.provider === 'apple')?.manageUrl, undefined)

    // /manage verifies the broker identity via prompt=none, then redirects to /settings with client_id, expected_email, and return_to
    const manageRes = await cluster.handle(new Request(`${origin}/auth/oidc/email/manage?return=%2Fsettings`, { headers: { cookie: staleCookie } }))
    assert.equal(manageRes.status, 303)
    const manageTo = new URL(manageRes.headers.get('location')!)
    assert.equal(manageTo.searchParams.get('prompt'), 'none')
    const manageCookie = manageRes.headers.get('set-cookie')!.split(';')[0]
    const manageCode = crypto.randomUUID()
    codes.set(manageCode, { client: manageTo.searchParams.get('client_id')!, challenge: manageTo.searchParams.get('code_challenge')!, nonce: manageTo.searchParams.get('nonce')! })
    const manageCb = await cluster.handle(new Request(`${origin}/auth/oidc/email/callback?code=${manageCode}&state=${encodeURIComponent(manageTo.searchParams.get('state')!)}`, {
      headers: { cookie: `${staleCookie}; ${manageCookie}` },
    }))
    assert.equal(manageCb.status, 303)
    const settingsRedirect = new URL(manageCb.headers.get('location')!)
    assert.equal(`${settingsRedirect.origin}${settingsRedirect.pathname}`, `${brokerIssuer}/settings`)
    assert.equal(settingsRedirect.searchParams.get('client_id'), origin)
    assert.equal(settingsRedirect.searchParams.get('expected_email'), 'ada@example.test')
    assert.equal(settingsRedirect.searchParams.get('return_to'), `${origin}/auth/oidc/email/start?sync=1&return=%2Fsettings`)

    // Passive ?sync=1 updates claims served by /auth/session and /auth/ways while preserving stale recent: false
    idpClaims = { email: 'ada.synced@example.test', name: 'Ada Synced', email_verified: true }
    const syncStart = await cluster.handle(new Request(`${origin}/auth/oidc/email/start?sync=1&return=%2Fsettings`, {
      headers: { cookie: staleCookie },
    }))
    assert.equal(syncStart.status, 303)
    const syncTo = new URL(syncStart.headers.get('location')!)
    const syncCookie = syncStart.headers.get('set-cookie')!.split(';')[0]
    const syncCode = crypto.randomUUID()
    codes.set(syncCode, { client: syncTo.searchParams.get('client_id')!, challenge: syncTo.searchParams.get('code_challenge')!, nonce: syncTo.searchParams.get('nonce')! })
    const syncCb = await cluster.handle(new Request(`${origin}/auth/oidc/email/callback?code=${syncCode}&state=${encodeURIComponent(syncTo.searchParams.get('state')!)}`, {
      headers: { cookie: `${staleCookie}; ${syncCookie}` },
    }))
    assert.equal(syncCb.status, 303)
    assert.equal(syncCb.headers.get('location'), '/settings#ways=synced')
    assert.equal(syncCb.headers.getSetCookie().some((c) => c.startsWith(`${SESSION_COOKIE}=`)), false)
    const syncedSession = await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: staleCookie } }))).json() as AuthSession
    assert.equal(syncedSession.user.email, 'ada.synced@example.test')
    const waysStillStale = await (await cluster.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { cookie: staleCookie, origin } }))).json() as { recent: boolean }
    assert.equal(waysStillStale.recent, false)

    // Email changed at broker -> POST reauth syncs new email, logs email_changed CAEP event, and makes session recent
    const freshNow = Math.floor(Date.now() / 1000)
    idpClaims = { email: 'ada.new@example.test', name: 'Ada New', email_verified: true, auth_time: freshNow }
    const reauthStart = await cluster.handle(new Request(`${origin}/auth/oidc/email/start`, {
      method: 'POST',
      headers: { cookie: staleCookie, origin, accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ reauth: '', return: '/' }),
    }))
    assert.equal(reauthStart.status, 200)
    const reauthTo = new URL(((await reauthStart.json()) as { to: string }).to)
    assert.equal(reauthTo.searchParams.get('prompt'), 'login')
    assert.equal(reauthTo.searchParams.get('max_age'), '0')
    const reauthCookie = reauthStart.headers.get('set-cookie')!.split(';')[0]
    const code2 = crypto.randomUUID()
    codes.set(code2, { client: reauthTo.searchParams.get('client_id')!, challenge: reauthTo.searchParams.get('code_challenge')!, nonce: reauthTo.searchParams.get('nonce')! })
    const cb2 = await cluster.handle(new Request(`${origin}/auth/oidc/email/callback?code=${code2}&state=${encodeURIComponent(reauthTo.searchParams.get('state')!)}`, {
      headers: { cookie: `${staleCookie}; ${reauthCookie}` },
    }))
    assert.equal(cb2.status, 303)
    assert.equal(cb2.headers.get('location'), '/#ways=synced')
    const freshCookie = cb2.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
    const refreshed = await (await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { cookie: freshCookie } }))).json() as AuthSession
    assert.equal(refreshed.user.email, 'ada.new@example.test')
    const waysAfter = await (await cluster.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { cookie: freshCookie, origin } }))).json() as { recent: boolean }
    assert.equal(waysAfter.recent, true)
    assert.equal(notifications.some((n) => n.eventType === 'email_changed' && n.detail.previousEmail === 'ada@example.test' && n.detail.email === 'ada.synced@example.test'), true)
    assert.equal(notifications.some((n) => n.eventType === 'email_changed' && n.detail.previousEmail === 'ada.synced@example.test' && n.detail.email === 'ada.new@example.test'), true)
  } finally {
    await db.close()
  }
})

// Guests under admission on the edge, in parity with the auth service: a
// client that is no browser mints a guest (no cookie), which reads nothing
// until admit_session recognises its account, and is refused again the
// request after it no longer does; mints are limited per address.
Deno.test({
  name: 'edge: under admission a recognised guest is an account, an unrecognised one gets nothing, and mints are limited',
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const origin = 'https://test.local'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec(`CREATE TABLE recognised_guest (account uuid PRIMARY KEY);
        CREATE SCHEMA IF NOT EXISTS mecha_auth;
        CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean LANGUAGE sql STABLE
          RETURN e->>'method' = 'guest' AND e->>'handle' IS NOT NULL
            AND EXISTS (SELECT 1 FROM public.recognised_guest r WHERE r.account = (e->>'account')::uuid);`)
      const plain = await createEdgeCluster({ db, tables: ['note', 'board'], secret: 'edge-auth-secret', origin, rpId: 'test.local', admission: true, log: () => {}, fail: (e) => { throw e } })
      const refused = await plain.handle(new Request(`${origin}/auth/guest`, { method: 'POST', body: '{}' }))
      assert.equal(refused.status, 403)
      await refused.body?.cancel()

      const cluster = await createEdgeCluster({ db, tables: ['note', 'board'], secret: 'edge-auth-secret', origin, rpId: 'test.local', admission: true, admissionGuests: true, log: () => {}, fail: (e) => { throw e } })
      const mint = (address: string) => cluster.handle(new Request(`${origin}/auth/guest`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': address }, body: JSON.stringify({ cookie: false, refresh: true }),
      }))
      const minted = await mint('198.51.100.1')
      assert.equal(minted.status, 200)
      assert.deepEqual(minted.headers.getSetCookie(), [])
      const guest = (await minted.json()) as AuthSession & { admitted: boolean }
      assert.equal(guest.admitted, false)
      const read = (token: string) => cluster.handle(new Request(`${origin}/crud/board?select=id`, { headers: { authorization: `Bearer ${token}` } }))
      const before = await read(guest.token)
      assert.equal(before.status, 403)
      await before.body?.cancel()
      await db.query('INSERT INTO recognised_guest VALUES ($1)', [guest.user.id])
      const after = await read(guest.token)
      assert.equal(after.status, 200)
      await after.body?.cancel()
      const renewed = await cluster.handle(new Request(`${origin}/auth/refresh`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ refresh_token: guest.refresh_token }) }))
      assert.equal(renewed.status, 200)
      await renewed.body?.cancel()
      await db.query('DELETE FROM recognised_guest WHERE account = $1', [guest.user.id])
      const gone = await read(guest.token)
      assert.equal(gone.status, 403)
      await gone.body?.cancel()

      const statuses: number[] = []
      for (let i = 0; i < 10; i++) {
        const r = await mint('198.51.100.2')
        statuses.push(r.status)
        await r.body?.cancel()
      }
      const over = await mint('198.51.100.2')
      assert.deepEqual([...statuses, over.status], [...Array(10).fill(200), 429])
      await over.body?.cancel()
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge passkeys off refuses ceremonies, ends passkey sessions, and ignores stored passkeys in ways',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-auth-secret'
    const issuer = 'https://accounts.google.com'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      const providers = providersFrom((k) => ({ OIDC_GOOGLE_CLIENT_ID: 'app' }[k]), { providers: ['google'] })
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
      const codes = new Map<string, { client: string; challenge: string; nonce: string }>()
      const fetcher: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          })
        }
        if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] })
        if (url === `${issuer}/token`) {
          const form = new URLSearchParams(String(init?.body))
          const grant = codes.get(form.get('code') ?? '')
          codes.delete(form.get('code') ?? '')
          if (!grant || (await sha256url(form.get('code_verifier') ?? '')) !== grant.challenge) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
          const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
          const body = b64(JSON.stringify({
            iss: issuer,
            aud: grant.client,
            sub: 'g-off',
            name: 'Ada',
            email: 'ada@example.test',
            email_verified: true,
            nonce: grant.nonce,
            exp: Math.floor(Date.now() / 1000) + 300,
          }))
          const sig = new Uint8Array(
            await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`)),
          )
          return Response.json({ id_token: `${head}.${body}.${encodeBase64Url(sig)}` })
        }
        throw new Error(`unexpected fetch ${url}`)
      }
      const baseCfg = { db, tables: ['note', 'board'], secret, origin, rpId, providers, fetcher, log: () => {}, fail: (e: unknown) => { throw e } }

      // Seed an account with both a passkey and a Google link while passkeys are enabled.
      const signup = await createEdgeCluster({ ...baseCfg, passkeys: 'signup' })
      const key = await makePasskey(rpId)
      const regStart = (await (await signup.handle(new Request(`${origin}/auth/register/start`, { method: 'POST', headers: { origin } }))).json()) as CeremonyStart
      const regRes = await signup.handle(new Request(`${origin}/auth/register/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({ state: regStart.state, response: key.register(regStart.challenge, origin) }),
      }))
      assert.equal(regRes.status, 200)
      const passkeyCookie = regRes.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]
      const regBody = (await regRes.json()) as AuthSession
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('google', $1, 'g-off', $2::uuid, 'ada@example.test')`,
        [issuer, regBody.user.id],
      )

      // Flip deployment to passkeys: "off".
      const off = await createEdgeCluster({ ...baseCfg, passkeys: 'off' })
      const oidcRes = await (await off.handle(new Request(`${origin}/auth/oidc`))).json() as { passkeys: string }
      assert.equal(oidcRes.passkeys, 'off')

      // Sign in with Google to get a live provider session.
      const oidcStart = await off.handle(new Request(`${origin}/auth/oidc/google/start`, { method: 'GET', headers: { origin } }))
      const authUrl = new URL(oidcStart.headers.get('location')!)
      const stateCookie = oidcStart.headers.getSetCookie().find((c) => c.startsWith(`${STATE_COOKIE}_google=`))!.split(';')[0]
      codes.set('c-off', { client: authUrl.searchParams.get('client_id')!, challenge: authUrl.searchParams.get('code_challenge')!, nonce: authUrl.searchParams.get('nonce')! })
      const cb = await off.handle(new Request(`${origin}/auth/oidc/google/callback?code=c-off&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`, {
        headers: { cookie: stateCookie },
      }))
      assert.equal(cb.status, 303)
      const providerCookie = cb.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]

      for (const path of [
        '/auth/register/start',
        '/auth/register/verify',
        '/auth/login/start',
        '/auth/login/verify',
        '/auth/ways/passkey',
        '/auth/ways/passkey/verify',
        '/auth/step-up/start',
        '/auth/step-up/verify',
      ]) {
        const res = await off.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
          body: '{}',
        }))
        assert.equal(res.status, 403, `${path} should return 403`)
        assert.deepEqual(await res.json(), { error: 'passkeys are turned off here' })
      }

      // Existing passkey session ends on next exchange.
      const stale = await off.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { origin, cookie: passkeyCookie } }))
      assert.equal(stale.status, 401)

      // Provider session sees recent: true, cannot remove its only usable way (Google), and can remove the stale passkey.
      const waysRes = await off.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { origin, cookie: providerCookie } }))
      assert.equal(waysRes.status, 200)
      const ways = await waysRes.json() as { recent: boolean; ways: Array<{ kind: string; id?: string; removable: boolean }> }
      assert.equal(ways.recent, true)
      const passkeyWay = ways.ways.find((w) => w.kind === 'passkey')
      assert.ok(passkeyWay?.id)
      assert.equal(passkeyWay.removable, true)
      assert.equal(ways.ways.find((w) => w.kind === 'provider')?.removable, false)

      // Also verify removing a non-current provider link fails with "last" when only a disabled passkey would remain.
      const googleAlt = await off.handle(new Request(`${origin}/auth/ways/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: JSON.stringify({ kind: 'provider', provider: 'google', issuer, sub: 'g-off' }),
      }))
      assert.equal(googleAlt.status, 409)
      assert.deepEqual(await googleAlt.json(), { error: 'the way this device signed in by' })

      // A ready delayed recovery started before switching off must not leak
      // into pendingRecovery or grant recent: true to a stale provider session.
      const staleSince = Math.floor(Date.now() / 1000) - 3600
      const staleJwt = await signJwt(secret, {
        purpose: 'device-session',
        sub: regBody.user.id,
        way: { kind: 'provider', provider: 'google', issuer, sub: 'g-off' },
        sid: randomToken(16),
        since: staleSince,
        acr: 'loa1',
        amr: ['fed'],
        auth_time: staleSince,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })
      const cookieName = providerCookie.slice(0, providerCookie.indexOf('='))
      const staleProviderCookie = `${cookieName}=${staleJwt}`
      await db.query(
        `INSERT INTO mecha_auth.pending_recovery
           (id, user_id, requested_by, session_binding, cancel_token_hash, notified_at, ready_at, expires_at)
         VALUES ('rec-off', $1::uuid, $2::text::jsonb, $3, 'hash-off', now() - interval '1 hour', now() - interval '1 minute', now() + interval '1 hour')`,
        [regBody.user.id, JSON.stringify({ kind: 'provider', provider: 'google', issuer, sub: 'g-off' }), await sha256url(staleJwt)],
      )
      const offRecovery = await createEdgeCluster({ ...baseCfg, passkeys: 'off', recovery: { delaySeconds: 0, codes: true } })
      const staleWaysRes = await offRecovery.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { origin, cookie: staleProviderCookie } }))
      assert.equal(staleWaysRes.status, 200)
      const staleWays = await staleWaysRes.json() as { recent: boolean; pendingRecovery: unknown }
      assert.equal(staleWays.recent, false)
      assert.equal(staleWays.pendingRecovery, null)

      const removePasskey = await off.handle(new Request(`${origin}/auth/ways/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: JSON.stringify({ kind: 'passkey', id: passkeyWay.id }),
      }))
      assert.equal(removePasskey.status, 200)
      assert.deepEqual(await removePasskey.json(), { removed: true })
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge passkeys step-up blocks standalone passkey signup/login, allows enrollment and step-up, and keeps the last provider link',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-auth-secret'
    const issuer = 'https://accounts.google.com'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      const providers = providersFrom((k) => ({ OIDC_GOOGLE_CLIENT_ID: 'app' }[k]), { providers: ['google'] })
      const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      const jwk = { ...(await crypto.subtle.exportKey('jwk', keys.publicKey)), kid: 'k1' }
      const codes = new Map<string, { client: string; challenge: string; nonce: string }>()
      const fetcher: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url === `${issuer}/.well-known/openid-configuration`) {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          })
        }
        if (url === `${issuer}/jwks`) return Response.json({ keys: [jwk] })
        if (url === `${issuer}/token`) {
          const form = new URLSearchParams(String(init?.body))
          const grant = codes.get(form.get('code') ?? '')
          codes.delete(form.get('code') ?? '')
          if (!grant || (await sha256url(form.get('code_verifier') ?? '')) !== grant.challenge) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 })
          }
          const b64 = (s: string) => encodeBase64Url(new TextEncoder().encode(s))
          const head = b64(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))
          const body = b64(JSON.stringify({
            iss: issuer,
            aud: grant.client,
            sub: 'g-step-up',
            name: 'Grace',
            email: 'grace@example.test',
            email_verified: true,
            nonce: grant.nonce,
            exp: Math.floor(Date.now() / 1000) + 300,
          }))
          const sig = new Uint8Array(
            await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(`${head}.${body}`)),
          )
          return Response.json({ id_token: `${head}.${body}.${encodeBase64Url(sig)}` })
        }
        throw new Error(`unexpected fetch ${url}`)
      }
      const cluster = await createEdgeCluster({ db, tables: ['note', 'board'], secret, origin, rpId, providers, fetcher, passkeys: 'step-up', recovery: { delaySeconds: 0, codes: true }, log: () => {}, fail: (e: unknown) => { throw e } })
      const oidcRes = await (await cluster.handle(new Request(`${origin}/auth/oidc`))).json() as { passkeys: string }
      assert.equal(oidcRes.passkeys, 'step-up')

      for (const path of ['/auth/register/start', '/auth/register/verify', '/auth/login/start', '/auth/login/verify']) {
        const res = await cluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: '{}',
        }))
        assert.equal(res.status, 403, `${path} should return 403`)
        assert.deepEqual(await res.json(), { error: 'passkeys here are for step-up only' })
      }

      // Sign in with Google, enroll a passkey, and step up with it.
      const oidcStart = await cluster.handle(new Request(`${origin}/auth/oidc/google/start`, { method: 'GET', headers: { origin } }))
      const authUrl = new URL(oidcStart.headers.get('location')!)
      const stateCookie = oidcStart.headers.getSetCookie().find((c) => c.startsWith(`${STATE_COOKIE}_google=`))!.split(';')[0]
      codes.set('c-step', { client: authUrl.searchParams.get('client_id')!, challenge: authUrl.searchParams.get('code_challenge')!, nonce: authUrl.searchParams.get('nonce')! })
      const cb = await cluster.handle(new Request(`${origin}/auth/oidc/google/callback?code=c-step&state=${encodeURIComponent(authUrl.searchParams.get('state')!)}`, {
        headers: { cookie: stateCookie },
      }))
      assert.equal(cb.status, 303)
      const providerCookie = cb.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]

      const key = await makePasskey(rpId)
      const enrollStart = await cluster.handle(new Request(`${origin}/auth/ways/passkey`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: '{}',
      }))
      assert.equal(enrollStart.status, 200)
      const enrollOpts = await enrollStart.json() as CeremonyStart
      const enrollVerify = await cluster.handle(new Request(`${origin}/auth/ways/passkey/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: JSON.stringify({ state: enrollOpts.state, response: key.register(enrollOpts.challenge, origin, 0x45) }),
      }))
      assert.equal(enrollVerify.status, 200)

      const stepUpStart = await cluster.handle(new Request(`${origin}/auth/step-up/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: '{}',
      }))
      assert.equal(stepUpStart.status, 200)
      const stepUpOpts = await stepUpStart.json() as CeremonyStart
      const stepUpVerify = await cluster.handle(new Request(`${origin}/auth/step-up/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: providerCookie },
        body: JSON.stringify({ state: stepUpOpts.state, response: await key.login(stepUpOpts.challenge, origin, 1, 0x05) }),
      }))
      assert.equal(stepUpVerify.status, 200)
      const passkeyCookie = stepUpVerify.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`))!.split(';')[0]

      assert.equal((await cluster.handle(new Request(`${origin}/auth/session`, { method: 'POST', headers: { origin, cookie: passkeyCookie } }))).status, 200)
      assert.equal((await cluster.handle(new Request(`${origin}/auth/step-up/check`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: passkeyCookie },
        body: JSON.stringify({ level: 'strong' }),
      }))).status, 200)

      // Two step-up-only passkeys with one provider and no recovery codes are
      // still not recoverable: neither passkey can sign in if the provider is lost.
      await db.query(
        `INSERT INTO mecha_auth.webauthn_credential (id, user_id, public_key, counter)
         SELECT 'second-step-up-key', user_id, public_key, 0 FROM mecha_auth.webauthn_credential LIMIT 1`,
      )
      const waysRes = await cluster.handle(new Request(`${origin}/auth/ways`, { method: 'POST', headers: { origin, cookie: passkeyCookie } }))
      assert.equal(waysRes.status, 200)
      const waysBody = await waysRes.json() as { recoverable: boolean; ways: Array<{ kind: string; current: boolean; removable: boolean }> }
      assert.equal(waysBody.recoverable, false)
      assert.equal(waysBody.ways.find((w) => w.kind === 'provider')?.removable, false)
      assert.equal(waysBody.ways.find((w) => w.kind === 'passkey' && !w.current)?.removable, true)

      // Removing the account's sole provider link is refused even with a passkey enrolled.
      const removeProvider = await cluster.handle(new Request(`${origin}/auth/ways/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin, cookie: passkeyCookie },
        body: JSON.stringify({ kind: 'provider', provider: 'google', issuer, sub: 'g-step-up' }),
      }))
      assert.equal(removeProvider.status, 409)
      assert.deepEqual(await removeProvider.json(), { error: 'the last way in' })
    } finally {
      await db.close()
    }
  },
})
