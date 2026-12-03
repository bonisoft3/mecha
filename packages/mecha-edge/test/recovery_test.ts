import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { isoBase64URL, isoCBOR, isoUint8Array, toHash } from '@simplewebauthn/server/helpers'
import { signJwt, sha256url, STACK_ISSUER, verifyJwt } from '../../../services/auth/jwt.ts'
import { recoveryCodeProof } from '../../../services/auth/claims.ts'
import { CAEP_CREDENTIAL_CHANGE, RISC_RECOVERY_CHANGED, type SecurityNotification } from '../../../services/auth/notify.ts'
import { createEdgeCluster } from '../src/cluster.ts'

type Cbor = Parameters<typeof isoCBOR.encode>[0]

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
    id: b64(id),
    register(challenge: string, origin: string) {
      const key = isoCBOR.encode(
        new Map<number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, raw.slice(1, 33)], [-3, raw.slice(33)]]),
      )
      const authData = isoUint8Array.concat([
        rpIdHash,
        new Uint8Array([0x45, 0, 0, 0, 0]),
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
    async login(challenge: string, origin: string, counter = 1, flags = 0x05) {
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

function cookieJar() {
  const map = new Map<string, string>()
  return {
    absorb(res: Response) {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attrs] = line.split(';')
        const eq = pair.indexOf('=')
        if (eq < 0) continue
        const name = pair.slice(0, eq).trim()
        const value = pair.slice(eq + 1)
        const maxAgeZero = attrs.some((a) => a.trim().toLowerCase() === 'max-age=0')
        if (maxAgeZero || value === '') map.delete(name)
        else map.set(name, value)
      }
    },
    header() {
      return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    },
  }
}

Deno.test({
  name: 'mecha-edge recovery codes: generate, redeem once, rotate, revoke ends sessions, held offer on conflict',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-recovery-codes-secret'
    const events: SecurityNotification[] = []
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')
      // Pre-existing app table sharing a new auth table name in public must remain untouched on boot
      await db.exec(`CREATE TABLE public.security_event (id int primary key, app_note text not null); INSERT INTO public.security_event (id, app_note) VALUES (1, 'app-owned');`)

      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        recovery: { delaySeconds: 3600, onSecurityEvent: (e) => { events.push(e) } },
        log: (line) => console.error('CLUSTER LOG:', line),
        fail: (e) => { throw e },
      })

      // deno-lint-ignore no-explicit-any
      const call = async (jar: ReturnType<typeof cookieJar> | null, path: string, body?: unknown, token?: string): Promise<{ status: number; body: any }> => {
        const res = await cluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            ...(jar && jar.header() ? { cookie: jar.header() } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify(body ?? {}),
        }))
        jar?.absorb(res)
        return { status: res.status, body: await res.json() }
      }

      const ownerJar = cookieJar()
      const passkey = await makePasskey(rpId)
      const { body: regStart } = await call(ownerJar, '/auth/register/start', {})
      const regRes = await call(ownerJar, '/auth/register/verify', {
        state: regStart.state,
        response: passkey.register(regStart.challenge, origin),
      })
      assert.equal(regRes.status, 200)
      const ownerSession = regRes.body

      // Login with UV (mfa) so passkey session can generate recovery codes
      const { body: loginStart } = await call(ownerJar, '/auth/login/start', {})
      const loginRes = await call(ownerJar, '/auth/login/verify', {
        state: loginStart.state,
        response: await passkey.login(loginStart.challenge, origin, 1, 0x05),
      })
      assert.equal(loginRes.status, 200)

      // Link an email provider row directly to verify independent notification recipients
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'alice-sub', $1::uuid, 'alice@example.test')`,
        [ownerSession.user.id],
      )

      const genRes = await call(ownerJar, '/auth/ways/recovery-codes', {})
      assert.equal(genRes.status, 200)
      const gen = genRes.body as { codes: string[]; total: number; remaining: number }
      assert.equal(gen.codes.length, 10)
      assert.equal(gen.total, 10)
      assert.equal(gen.remaining, 10)
      assert.match(gen.codes[0], /^[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}$/)
      assert.equal(events.at(-1)?.eventType, 'recovery_codes_generated')
      assert.equal(events.at(-1)?.ssfType, RISC_RECOVERY_CHANGED)
      assert.equal(events.at(-1)?.recipients[0]?.email, 'alice@example.test')
      assert.equal(events.at(-1)?.recipients[0]?.independent, true)

      const { body: waysBefore } = await call(ownerJar, '/auth/ways', {})
      assert.deepEqual(waysBefore.recoveryCodes.remaining, 10)
      assert.equal(waysBefore.canRequestRecovery, false)

      // New device signs in with lowercase/whitespace-stripped first recovery code
      const recoveryJar = cookieJar()
      const compactCode = gen.codes[0].toLowerCase().replaceAll('-', ' ')
      const signInRes = await call(recoveryJar, '/auth/recovery/code', { code: compactCode })
      assert.equal(signInRes.status, 200)
      const recovered = signInRes.body
      assert.equal(recovered.user.id, ownerSession.user.id)
      assert.equal(recovered.remaining, 9)
      const claims = await verifyJwt(secret, recovered.token)
      assert.equal(claims?.acr, '1')
      assert.deepEqual(claims?.amr, ['otp'])
      assert.equal(events.at(-1)?.eventType, 'recovery_code_used')

      // Recovery code proof cannot pass strong or recent step-up
      assert.equal((await call(recoveryJar, '/auth/step-up/check', { level: 'strong', maxAge: '10m' })).status, 401)
      assert.equal((await call(recoveryJar, '/auth/step-up/check', { level: 'recent', maxAge: '10m' })).status, 401)

      // Replay of the spent code is refused
      assert.equal((await call(cookieJar(), '/auth/recovery/code', { code: gen.codes[0] })).status, 401)

      // Crockford input aliasing (I/L -> 1, O -> 0) redeems code equivalently
      const codeWithAlias = gen.codes[2].replaceAll('1', 'I').replaceAll('0', 'o')
      assert.equal((await call(cookieJar(), '/auth/recovery/code', { code: codeWithAlias })).status, 200)

      // Guest conflict offers login_required instead of silent switch
      const { body: guestSession } = await call(null, '/auth/guest', { cookie: false })
      const conflictJar = cookieJar()
      const conflictRes = await call(conflictJar, '/auth/recovery/code', { code: gen.codes[1] }, guestSession.token)
      assert.equal(conflictRes.status, 409)
      assert.equal(conflictRes.body.error, 'login_required')
      assert.equal((await call(conflictJar, '/auth/session/switch', { offer: conflictRes.body.offer })).status, 200)

      // Regenerating codes invalidates unused old batch codes, while preserving active recovery_code session if initiated from one
      const rotatedRes = await call(ownerJar, '/auth/ways/recovery-codes', {})
      assert.equal(rotatedRes.status, 200)
      const rotated = rotatedRes.body as { codes: string[] }
      assert.equal((await call(cookieJar(), '/auth/recovery/code', { code: gen.codes[3] })).status, 401)
      assert.equal((await call(recoveryJar, '/auth/ways', {})).status, 401)

      // Rotating codes from a standing recovery_code session keeps that session alive and reports total=10
      const { body: noPasskeyReg } = await call(null, '/auth/register/start', {})
      const noPasskey = await makePasskey(rpId)
      const noPasskeyJar = cookieJar()
      assert.equal(
        (await call(noPasskeyJar, '/auth/register/verify', {
          state: noPasskeyReg.state,
          response: noPasskey.register(noPasskeyReg.challenge, origin),
        })).status,
        200,
      )
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'selfrot-sub', (SELECT user_id FROM mecha_auth.webauthn_credential WHERE id = $1), 'self@example.test')`,
        [noPasskey.id],
      )
      const selfGenRes = await call(noPasskeyJar, '/auth/ways/recovery-codes', {})
      assert.equal(selfGenRes.status, 200)
      await db.query(`DELETE FROM mecha_auth.webauthn_credential WHERE id = $1`, [noPasskey.id])
      const selfRotateJar = cookieJar()
      assert.equal((await call(selfRotateJar, '/auth/recovery/code', { code: selfGenRes.body.codes[0] })).status, 200)
      const noPasskeyRotated = await call(selfRotateJar, '/auth/ways/recovery-codes', {})
      assert.equal(noPasskeyRotated.status, 200)
      const { body: selfRotateWays } = await call(selfRotateJar, '/auth/ways', {})
      assert.equal(selfRotateWays.recoveryCodes.total, 10)
      assert.equal(selfRotateWays.recoveryCodes.remaining, 10)

      // Revoking active batch invalidates all remaining codes and active code sessions
      const secondRecoveryJar = cookieJar()
      assert.equal((await call(secondRecoveryJar, '/auth/recovery/code', { code: rotated.codes[0] })).status, 200)
      assert.equal((await call(secondRecoveryJar, '/auth/ways', {})).status, 200)
      assert.equal((await call(ownerJar, '/auth/ways/recovery-codes/revoke', {})).status, 200)
      assert.equal(events.at(-1)?.eventType, 'recovery_codes_revoked')
      assert.equal((await call(secondRecoveryJar, '/auth/ways', {})).status, 401)
      assert.equal((await call(cookieJar(), '/auth/recovery/code', { code: rotated.codes[1] })).status, 401)
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge delayed recovery: waiting period enforcement, cancel by token or session, and passkey replacement on readiness',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-delayed-recovery-secret'
    const events: SecurityNotification[] = []
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')
      // Pre-existing app table sharing a new auth table name in public must remain untouched on boot
      await db.exec(`CREATE TABLE public.security_event (id int primary key, app_note text not null); INSERT INTO public.security_event (id, app_note) VALUES (1, 'app-owned');`)

      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        recovery: { delaySeconds: 3600, onSecurityEvent: (e) => { events.push(e) } },
        log: (line) => console.error('CLUSTER LOG:', line),
        fail: (e) => { throw e },
      })

      // deno-lint-ignore no-explicit-any
      const call = async (jar: ReturnType<typeof cookieJar> | null, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
        const res = await cluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            ...(jar && jar.header() ? { cookie: jar.header() } : {}),
          },
          body: JSON.stringify(body ?? {}),
        }))
        jar?.absorb(res)
        return { status: res.status, body: await res.json() }
      }

      // 1. Register user with passkey + fresh UV login -> generate recovery codes + link email
      const ownerJar = cookieJar()
      const lostPasskey = await makePasskey(rpId)
      const { body: regStart } = await call(ownerJar, '/auth/register/start', {})
      const regRes = await call(ownerJar, '/auth/register/verify', {
        state: regStart.state,
        response: lostPasskey.register(regStart.challenge, origin),
      })
      assert.equal(regRes.status, 200)
      const userId = regRes.body.user.id as string

      const { body: loginStart } = await call(ownerJar, '/auth/login/start', {})
      assert.equal(
        (await call(ownerJar, '/auth/login/verify', {
          state: loginStart.state,
          response: await lostPasskey.login(loginStart.challenge, origin, 1, 0x05),
        })).status,
        200,
      )
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'bob-sub', $1::uuid, 'bob@example.test')`,
        [userId],
      )
      const { body: genBody } = await call(ownerJar, '/auth/ways/recovery-codes', {})
      const codes = genBody.codes as string[]

      // 2. Recovering device signs in via recovery code -> blocked from adding passkey while waiting
      const recoveryJar = cookieJar()
      assert.equal((await call(recoveryJar, '/auth/recovery/code', { code: codes[0] })).status, 200)
      assert.equal((await call(recoveryJar, '/auth/ways/passkey', {})).status, 401)

      // 3. Request delayed recovery -> creates pending recovery and dispatches cancelToken
      const reqRes = await call(recoveryJar, '/auth/recovery/request', {})
      assert.equal(reqRes.status, 201)
      assert.equal(reqRes.body.ready, false)
      const requestedEvent = events.findLast((e) => e.eventType === 'recovery_requested')
      assert.ok(requestedEvent?.cancelToken)
      assert.equal(requestedEvent.ssfType, RISC_RECOVERY_CHANGED)

      // Duplicate request refused
      assert.equal((await call(recoveryJar, '/auth/recovery/request', {})).status, 409)

      // Cancelling by single-use notification cancelToken works without session and prevents replay
      const cancelRes = await call(null, '/auth/recovery/cancel', { token: requestedEvent.cancelToken })
      assert.equal(cancelRes.status, 200)
      assert.equal(cancelRes.body.cancelled, true)
      assert.equal(events.at(-1)?.eventType, 'recovery_cancelled')
      assert.equal((await call(null, '/auth/recovery/cancel', { token: requestedEvent.cancelToken })).status, 404)

      // 4. Request again, cancel via existing passkey owner session
      assert.equal((await call(recoveryJar, '/auth/recovery/request', {})).status, 201)
      const sessionCancelRes = await call(ownerJar, '/auth/recovery/cancel', {})
      assert.equal(sessionCancelRes.status, 200)
      assert.equal(events.at(-1)?.eventType, 'recovery_cancelled')

      // 5. Request again and advance ready_at into the past -> recovery becomes ready and enrolls replacement passkey
      const thirdReq = await call(recoveryJar, '/auth/recovery/request', {})
      assert.equal(thirdReq.status, 201)
      const pendingId = thirdReq.body.id as string
      assert.equal((await call(recoveryJar, '/auth/ways/passkey', {})).status, 401)

      await db.query(
        `UPDATE mecha_auth.pending_recovery SET ready_at = now() - interval '1 minute' WHERE id = $1`,
        [pendingId],
      )

      const { body: waysReady } = await call(recoveryJar, '/auth/ways', {})
      assert.equal(waysReady.recent, true)
      assert.equal(waysReady.pendingRecovery?.ready, true)

      const { body: addStart } = await call(recoveryJar, '/auth/ways/passkey', {})
      const replacement = await makePasskey(rpId)
      const addVerify = await call(recoveryJar, '/auth/ways/passkey/verify', {
        state: addStart.state,
        response: replacement.register(addStart.challenge, origin),
      })
      assert.equal(addVerify.status, 200)
      assert.ok(events.some((e) => e.eventType === 'credential_added' && e.ssfType === CAEP_CREDENTIAL_CHANGE))
      assert.ok(events.some((e) => e.eventType === 'recovery_completed' && e.ssfType === RISC_RECOVERY_CHANGED))

      // Once replacement passkey completes pending recovery, removing the old passkey requires step-up with replacement
      const { body: waysAfter } = await call(recoveryJar, '/auth/ways', {})
      assert.equal(waysAfter.pendingRecovery, null)
      assert.equal(waysAfter.recent, false)
      assert.equal(
        (await call(recoveryJar, '/auth/ways/remove', { kind: 'passkey', id: lostPasskey.id })).status,
        401,
      )
    } finally {
      await db.close()
    }
  },
})

Deno.test({
  name: 'mecha-edge recovery policy: opt-in gating, synchronous notification gate, independent channel, stale initiating session, and admin exclusion',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const origin = 'https://test.local'
    const rpId = 'test.local'
    const secret = 'edge-recovery-policy-secret'
    const db = await PGlite.create()
    try {
      await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
      await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
      await db.exec('ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user;')
      // Pre-existing app table sharing a new auth table name in public must remain untouched on boot
      await db.exec(`CREATE TABLE public.security_event (id int primary key, app_note text not null); INSERT INTO public.security_event (id, app_note) VALUES (1, 'app-owned');`)

      // 1. Recovery omitted -> recovery & code routes return 404
      const disabledCluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        log: () => {},
        fail: (e) => { throw e },
      })
      for (const path of ['/auth/ways/recovery-codes', '/auth/ways/recovery-codes/revoke', '/auth/recovery/code', '/auth/recovery/request', '/auth/recovery/cancel']) {
        const res = await disabledCluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: '{}',
        }))
        assert.equal(res.status, 404, `expected 404 for disabled recovery route ${path}`)
      }

      // 2. Recovery opted in with codes: false -> code routes 404, request refused without notifier or independent channel
      const noNotifierCluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        providers: {
          email: {
            issuer: 'https://id.test',
            internal: 'https://id.test',
            issuers: ['https://id.test'],
            client: 'c1',
            secret: null,
            scope: 'openid email',
            params: {},
            credential: false,
            atproto: null,
          },
        },
        recovery: { delaySeconds: 60, codes: false },
        log: () => {},
        fail: (e) => { throw e },
      })
      assert.equal(
        (await noNotifierCluster.handle(new Request(`${origin}/auth/ways/recovery-codes`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin },
          body: '{}',
        }))).status,
        404,
      )

      // 3. Full cluster with failing -> succeeding notifier outbox, admin policy, and independent recipient checks
      await db.exec(`CREATE TABLE IF NOT EXISTS public.group_member (grp text not null, member uuid not null);`)
      let failWebhook = true
      const delivered: SecurityNotification[] = []
      let onNotifyHook: ((e: SecurityNotification) => Promise<void> | void) | null = null
      const cluster = await createEdgeCluster({
        db,
        tables: ['note', 'board'],
        secret,
        origin,
        rpId,
        providers: {
          email: {
            issuer: 'https://id.test',
            internal: 'https://id.test',
            issuers: ['https://id.test'],
            client: 'c1',
            secret: null,
            scope: 'openid email',
            params: {},
            credential: false,
            atproto: null,
          },
          google: {
            issuer: 'https://accounts.google.test',
            internal: 'https://accounts.google.test',
            issuers: ['https://accounts.google.test'],
            client: 'c2',
            secret: null,
            scope: 'openid email',
            params: {},
            credential: false,
            atproto: null,
          },
          bluesky: {
            issuer: 'https://bsky.test',
            internal: 'https://bsky.test',
            issuers: ['https://bsky.test'],
            client: 'c3',
            secret: null,
            scope: 'atproto',
            params: {},
            credential: false,
            atproto: null,
          },
        },
        admin: {
          emails: ['admin@example.test'],
          membership: { table: 'group_member', group: 'grp', user: 'member' },
        },
        recovery: {
          delaySeconds: 60,
          codes: true,
          onSecurityEvent: async (e) => {
            if (onNotifyHook) await onNotifyHook(e)
            if (failWebhook) throw new Error('webhook unavailable')
            delivered.push(e)
          },
        },
        log: () => {},
        fail: (e) => { throw e },
      })

      // deno-lint-ignore no-explicit-any
      const callWithCookie = async (cookieHeader: string | null, path: string, body?: unknown): Promise<{ status: number; body: any; jar: ReturnType<typeof cookieJar> }> => {
        const jar = cookieJar()
        const res = await cluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            ...(cookieHeader ? { cookie: cookieHeader } : {}),
          },
          body: JSON.stringify(body ?? {}),
        }))
        jar.absorb(res)
        return { status: res.status, body: await res.json(), jar }
      }

      const ownerJar = cookieJar()
      // deno-lint-ignore no-explicit-any
      const post = async (jar: ReturnType<typeof cookieJar> | null, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
        const res = await cluster.handle(new Request(`${origin}${path}`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin,
            ...(jar && jar.header() ? { cookie: jar.header() } : {}),
          },
          body: JSON.stringify(body ?? {}),
        }))
        jar?.absorb(res)
        return { status: res.status, body: await res.json() }
      }

      // Register + UV login
      const passkey = await makePasskey(rpId)
      const { body: regStart } = await post(ownerJar, '/auth/register/start', {})
      const regRes = await post(ownerJar, '/auth/register/verify', { state: regStart.state, response: passkey.register(regStart.challenge, origin) })
      assert.equal(regRes.status, 200)
      const userId = regRes.body.user.id as string
      const { body: loginStart } = await post(ownerJar, '/auth/login/start', {})
      assert.equal((await post(ownerJar, '/auth/login/verify', { state: loginStart.state, response: await passkey.login(loginStart.challenge, origin, 1, 0x05) })).status, 200)

      // Generate recovery codes WHILE webhook is failing: succeeds (not burned!) and leaves notified_at null
      const genRes = await post(ownerJar, '/auth/ways/recovery-codes', {})
      assert.equal(genRes.status, 200)
      assert.equal(genRes.body.codes.length, 10)
      const { rows: [genEvt] } = await db.query<{ notified_at: unknown }>(
        `SELECT notified_at FROM mecha_auth.security_event
          WHERE user_id = $1::uuid AND event_type = 'recovery_codes_generated' ORDER BY created_at DESC LIMIT 1`,
        [userId],
      )
      assert.equal(genEvt.notified_at, null)

      // Passkey-only account with backup codes still lacks an independent contact for lost-passkey replacement
      const { body: waysSinglePasskey } = await post(ownerJar, '/auth/ways', {})
      assert.equal(waysSinglePasskey.recoverable, false)
      assert.equal(waysSinglePasskey.recoveryPrerequisite, 'contact')

      // App-owned public.security_event remained intact while mecha_auth tables initialized
      const { rows: [appEvt] } = await db.query<{ app_note: string }>(`SELECT app_note FROM public.security_event WHERE id = 1`)
      assert.equal(appEvt.app_note, 'app-owned')

      // Redeem code WHILE webhook is failing: succeeds (code not burned!), and requesting delayed recovery WITHOUT independent email link returns 409
      const recoveryJar = cookieJar()
      const codeRes = await post(recoveryJar, '/auth/recovery/code', { code: genRes.body.codes[0] })
      assert.equal(codeRes.status, 200)
      assert.equal((await post(recoveryJar, '/auth/recovery/request', {})).status, 409)

      // No notifier configured cluster also refuses delayed recovery request even when independent email link exists
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'adm-sub', $1::uuid, 'admin@example.test')`,
        [userId],
      )
      const { body: waysRecoverableNow } = await post(ownerJar, '/auth/ways', {})
      assert.equal(waysRecoverableNow.recoverable, true)
      assert.equal(waysRecoverableNow.recoveryPrerequisite, null)
      const nowEpoch = Math.floor(Date.now() / 1000)
      const recentProviderJwt = await signJwt(secret, {
        purpose: 'device-session',
        sub: userId,
        way: { kind: 'provider', provider: 'email', issuer: 'https://id.test', sub: 'adm-sub' },
        sid: 'prov-recent',
        since: nowEpoch,
        acr: '1',
        amr: ['email'],
        auth_time: nowEpoch,
        exp: nowEpoch + 3600,
      })
      assert.equal(
        (await noNotifierCluster.handle(new Request(`${origin}/auth/recovery/request`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin, cookie: `__Host-mecha_session=${recentProviderJwt}` },
          body: '{}',
        }))).status,
        409,
      )

      // Request delayed recovery from provider link sharing the SAME inbox as the only other link -> refused (409)
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('google', 'https://accounts.google.com', 'g-same', $1::uuid, ' Admin@Example.Test ')`,
        [userId],
      )
      assert.equal(
        (await callWithCookie(`__Host-mecha_session=${recentProviderJwt}`, '/auth/recovery/request', {})).status,
        409,
      )
      await db.query(`DELETE FROM mecha_auth.identity_link WHERE issuer = 'https://accounts.google.com' AND sub = 'g-same'`)

      // Request delayed recovery WHILE webhook is failing -> returns 503 and creates NO pending_recovery row so user can retry cleanly
      const reqFailRes = await post(recoveryJar, '/auth/recovery/request', {})
      assert.equal(reqFailRes.status, 503)
      const { rows: pendingAfterFail } = await db.query(
        `SELECT id FROM mecha_auth.pending_recovery WHERE user_id = $1::uuid`,
        [userId],
      )
      assert.equal(pendingAfterFail.length, 0)

      // Once webhook recovers, user retries delayed recovery -> 201 with notified_at set and persisted deadlines matching response
      failWebhook = false
      const reqOkRes = await post(recoveryJar, '/auth/recovery/request', {})
      assert.equal(reqOkRes.status, 201)
      assert.equal(reqOkRes.body.ready, false)
      const pendingId = reqOkRes.body.id as string
      const { rows: [persistedPending] } = await db.query<{ ready_at: string; expires_at: string }>(
        `SELECT ready_at, expires_at FROM mecha_auth.pending_recovery WHERE id = $1`,
        [pendingId],
      )
      assert.equal(new Date(persistedPending.ready_at).toISOString(), reqOkRes.body.readyAt)
      assert.equal(new Date(persistedPending.expires_at).toISOString(), reqOkRes.body.expiresAt)
      const { rows: [evtDelivered] } = await db.query<{ notified_at: unknown }>(
        `SELECT notified_at FROM mecha_auth.security_event
          WHERE user_id = $1::uuid AND event_type = 'recovery_requested' ORDER BY created_at DESC LIMIT 1`,
        [userId],
      )
      assert(evtDelivered.notified_at !== null)
      assert.equal(delivered.at(-1)?.eventType, 'recovery_requested')
      assert(delivered.at(-1)?.recipients.some((rec) => rec.independent))

      // Cancellation still succeeds even if the webhook fails again during cancel
      failWebhook = true
      const tempCancelRes = await post(recoveryJar, '/auth/recovery/cancel', {})
      assert.equal(tempCancelRes.status, 200)
      const { rows: [cancelEvt] } = await db.query<{ notified_at: unknown }>(
        `SELECT notified_at FROM mecha_auth.security_event
          WHERE user_id = $1::uuid AND event_type = 'recovery_cancelled' ORDER BY created_at DESC LIMIT 1`,
        [userId],
      )
      assert.equal(cancelEvt.notified_at, null)

      // Request recovery again with working webhook to test initiating-session completion after readiness
      failWebhook = false
      const reqSecondRes = await post(recoveryJar, '/auth/recovery/request', {})
      assert.equal(reqSecondRes.status, 201)
      const activePendingId = reqSecondRes.body.id as string

      // Fast-forward ready_at after notification succeeded -> initiating standing session even past 24h (stale since) completes recovery, while an unrelated stale session is refused!
      await db.query(`UPDATE mecha_auth.pending_recovery SET ready_at = now() - interval '1 minute' WHERE id = $1`, [activePendingId])
      const { rows: [codeRow] } = await db.query<{ id: string }>(
        `SELECT id FROM mecha_auth.recovery_code WHERE user_id = $1::uuid AND used_at IS NOT NULL AND revoked_at IS NULL LIMIT 1`,
        [userId],
      )
      const staleTime = Math.floor(Date.now() / 1000) - 86400
      const expTime = Math.floor(Date.now() / 1000) + 3600
      const initiatingStaleJwt = await signJwt(secret, {
        purpose: 'device-session',
        sub: userId,
        way: { kind: 'recovery_code', codeId: codeRow.id },
        sid: 'init-stale',
        since: staleTime,
        ...recoveryCodeProof(staleTime),
        exp: expTime,
      })
      const otherStaleJwt = await signJwt(secret, {
        purpose: 'device-session',
        sub: userId,
        way: { kind: 'provider', provider: 'email', issuer: 'https://id.test', sub: 'adm-sub' },
        sid: 'other-stale',
        since: staleTime,
        acr: '1',
        amr: ['email'],
        auth_time: staleTime,
        exp: expTime,
      })
      const initiatingBinding = await sha256url(initiatingStaleJwt)
      await db.query(`UPDATE mecha_auth.pending_recovery SET session_binding = $2 WHERE id = $1`, [activePendingId, initiatingBinding])

      const staleInitiatingCookie = `__Host-mecha_session=${initiatingStaleJwt}`
      const staleOtherCookie = `__Host-mecha_session=${otherStaleJwt}`

      // Unrelated stale session is rejected (401)
      assert.equal((await callWithCookie(staleOtherCookie, '/auth/ways/passkey', {})).status, 401)

      // A recovery code restores ways in, never Admin, even for an allowlisted verified address
      // and with the delayed recovery it initiated ready.
      assert.equal((await callWithCookie(staleInitiatingCookie, '/auth/admin', {})).status, 403)

      // Initiating standing session past 24h succeeds on ways + replacement passkey enrollment!
      const staleWays = await callWithCookie(staleInitiatingCookie, '/auth/ways', {})
      assert.equal(staleWays.status, 200)
      assert.equal(staleWays.body.recent, true)
      const addStartStale = await callWithCookie(staleInitiatingCookie, '/auth/ways/passkey', {})
      assert.equal(addStartStale.status, 200)
      const replacement = await makePasskey(rpId)
      const addVerifyStale = await callWithCookie(staleInitiatingCookie, '/auth/ways/passkey/verify', {
        state: addStartStale.body.state,
        response: replacement.register(addStartStale.body.challenge, origin),
      })
      assert.equal(addVerifyStale.status, 200)

      // Allowlisted Admin user without a passkey signed in via recovery_code cannot bootstrap Admin:
      // a code is single-factor and proves no address, and enrollment would outlive it.
      const noPasskeyAdminId = crypto.randomUUID()
      const freshTime = Math.floor(Date.now() / 1000)
      await db.query(`INSERT INTO app_user (id, handle) VALUES ($1::uuid, $2)`, [noPasskeyAdminId, `adm2-${noPasskeyAdminId.slice(0, 8)}`])
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'adm2-sub', $1::uuid, 'admin@example.test')`,
        [noPasskeyAdminId],
      )
      const adm2ProviderJwt = await signJwt(secret, {
        purpose: 'device-session',
        sub: noPasskeyAdminId,
        way: { kind: 'provider', provider: 'email', issuer: 'https://id.test', sub: 'adm2-sub' },
        sid: 'adm2-prov',
        since: freshTime,
        acr: '1',
        amr: ['email'],
        auth_time: freshTime,
        exp: freshTime + 3600,
      })
      const adm2Gen = await callWithCookie(`__Host-mecha_session=${adm2ProviderJwt}`, '/auth/ways/recovery-codes', {})
      assert.equal(adm2Gen.status, 200)
      const adm2CodeJar = cookieJar()
      assert.equal((await post(adm2CodeJar, '/auth/recovery/code', { code: adm2Gen.body.codes[0] })).status, 200)
      assert.equal((await post(adm2CodeJar, '/auth/admin', {})).status, 403)
      assert.equal((await post(adm2CodeJar, '/auth/admin/conversions', { from: '2026-11-01', to: '2026-11-02' })).status, 403)
      const { rows: adm2Enrolled } = await db.query(
        `SELECT 1 FROM mecha_auth.admin_enrollment WHERE user_id = $1::uuid`,
        [noPasskeyAdminId],
      )
      assert.equal(adm2Enrolled.length, 0)
      assert.equal((await callWithCookie(`__Host-mecha_session=${adm2ProviderJwt}`, '/auth/admin', {})).status, 200)

      // /auth/ways recoverability uses selectRecipients: Bluesky (no email) + Email link (0 codes) IS recoverable,
      // whereas Google + Email sharing the same normalized address (0 codes) is NOT recoverable.
      const waysCheckPasskey = await makePasskey(rpId)
      const bskyJar = cookieJar()
      const bskyReg = await post(bskyJar, '/auth/register/start', {})
      const bskyVer = await post(bskyJar, '/auth/register/verify', { state: bskyReg.body.state, response: waysCheckPasskey.register(bskyReg.body.challenge, origin) })
      assert.equal(bskyVer.status, 200)
      const bskyUserId = bskyVer.body.user.id as string
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('bluesky', 'https://bsky.test', 'bsky-u', $1::uuid, NULL),
                ('email', 'https://id.test', 'em-bsky-u', $1::uuid, 'bsky-user@example.test')`,
        [bskyUserId],
      )
      const bskyWays = await post(bskyJar, '/auth/ways', {})
      assert.equal(bskyWays.status, 200)
      assert.equal(bskyWays.body.recoverable, true)
      assert.equal(bskyWays.body.recoveryPrerequisite, null)

      const sameEmailPasskey = await makePasskey(rpId)
      const dupJar = cookieJar()
      const dupReg = await post(dupJar, '/auth/register/start', {})
      const dupVer = await post(dupJar, '/auth/register/verify', { state: dupReg.body.state, response: sameEmailPasskey.register(dupReg.body.challenge, origin) })
      assert.equal(dupVer.status, 200)
      const dupUserId = dupVer.body.user.id as string
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('google', 'https://accounts.google.test', 'g-dup', $1::uuid, 'Same@Example.Test'),
                ('email', 'https://id.test', 'e-dup', $1::uuid, 'same@example.test')`,
        [dupUserId],
      )
      const dupWays = await post(dupJar, '/auth/ways', {})
      assert.equal(dupWays.status, 200)
      assert.equal(dupWays.body.recoverable, false)
      assert.equal(dupWays.body.recoveryPrerequisite, 'contact')

      // In-flight cancel: using cancelToken while recovery_requested webhook is still executing cancels the reservation (409 on request)
      const cancelRacePasskey = await makePasskey(rpId)
      const raceJar = cookieJar()
      const raceReg = await post(raceJar, '/auth/register/start', {})
      const raceVer = await post(raceJar, '/auth/register/verify', { state: raceReg.body.state, response: cancelRacePasskey.register(raceReg.body.challenge, origin) })
      assert.equal(raceVer.status, 200)
      const raceUserId = raceVer.body.user.id as string
      const { body: raceLoginStart } = await post(raceJar, '/auth/login/start', {})
      assert.equal((await post(raceJar, '/auth/login/verify', { state: raceLoginStart.state, response: await cancelRacePasskey.login(raceLoginStart.challenge, origin, 1, 0x05) })).status, 200)
      await db.query(
        `INSERT INTO mecha_auth.identity_link (provider, issuer, sub, user_id, email)
         VALUES ('email', 'https://id.test', 'em-race', $1::uuid, 'race@example.test'),
                ('disabled_idp', 'https://removed.test', 'dis-race', $1::uuid, 'disabled@example.test')`,
        [raceUserId],
      )
      const raceCodesRes = await post(raceJar, '/auth/ways/recovery-codes', {})
      assert.equal(raceCodesRes.status, 200)
      const raceCodeJar = cookieJar()
      assert.equal((await post(raceCodeJar, '/auth/recovery/code', { code: raceCodesRes.body.codes[0] })).status, 200)

      // Removing the passkey leaves only a disabled provider link (no usable sign-in method) -> refused with 409 once recovery is ready
      failWebhook = false
      let cancelInFlightStatus = 0
      onNotifyHook = async (evt) => {
        if (evt.eventType === 'recovery_requested' && evt.cancelToken) {
          onNotifyHook = null
          const cancelRes = await post(null, '/auth/recovery/cancel', { token: evt.cancelToken })
          cancelInFlightStatus = cancelRes.status
        }
      }
      const cancelledInFlightRes = await post(raceCodeJar, '/auth/recovery/request', {})
      assert.equal(cancelInFlightStatus, 200)
      assert.equal(cancelledInFlightRes.status, 409)
      const { rows: racePendingRows } = await db.query<{ cancelled_at: string | null }>(
        `SELECT cancelled_at FROM mecha_auth.pending_recovery WHERE user_id = $1::uuid`,
        [raceUserId],
      )
      assert.equal(racePendingRows.length, 1)
      assert(racePendingRows[0].cancelled_at !== null)

      // Request again cleanly -> fast-forward ready_at -> passkey removal still refused (409) when only non-passkey link is a disabled provider
      const cleanRaceReq = await post(raceCodeJar, '/auth/recovery/request', {})
      assert.equal(cleanRaceReq.status, 201)
      await db.query(`UPDATE mecha_auth.pending_recovery SET ready_at = now() - interval '1 minute' WHERE id = $1`, [cleanRaceReq.body.id])
      await db.query(`DELETE FROM mecha_auth.identity_link WHERE user_id = $1::uuid AND issuer = 'https://id.test'`, [raceUserId])
      assert.equal((await post(raceCodeJar, '/auth/ways/remove', { kind: 'passkey', id: raceVer.body.user ? raceLoginStart ? (await post(raceCodeJar, '/auth/ways', {})).body.ways.find((w: { kind: string }) => w.kind === 'passkey').id : '' : '' })).status, 409)
    } finally {
      await db.close()
    }
  },
})
