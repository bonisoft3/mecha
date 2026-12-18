import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createEdgeCluster } from '../src/cluster.ts'
import { edgeWorker, accountResources } from '../src/worker.ts'
import type { EdgeEnv } from '../src/object.ts'
import { signJwt, STACK_ISSUER } from '../../../services/auth/jwt.ts'
import { PUBLIC_WHERE } from '../../../services/auth/where.ts'

async function openCluster(opts: { accountsOnly?: boolean } = {}) {
  const secret = 'live-batch-secret'
  const db = await PGlite.create()
  await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
  await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
  const cluster = await createEdgeCluster({
    db,
    tables: ['board', 'note'],
    secret,
    accountsOnly: opts.accountsOnly,
    log: (line) => { throw new Error(line) },
    fail: (error) => { throw error },
  })
  return { db, cluster, secret }
}

function makeEnv(secret: string, clusterHandle: (req: Request) => Promise<Response>): {
  env: EdgeEnv
  ctx: ExecutionContext
  restore: () => void
} {
  const cacheStore = new Map<string, Response>()
  const savedCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    value: {
      default: {
        async match(req: Request) { return cacheStore.get(req.url)?.clone() ?? null },
        async put(req: Request, res: Response) { cacheStore.set(req.url, res.clone()) },
        async delete(req: Request) { return cacheStore.delete(req.url) },
      },
    },
  })
  const env: EdgeEnv = {
    JWT_SECRET: secret,
    IMPORT_TOKEN: 'import-secret',
    CF_VERSION_METADATA: { id: 'v1' },
    CLUSTER: {
      idFromName: () => ({ toString: () => 'cluster' } as any),
      get: () => ({ fetch: clusterHandle }) as any,
    } as any,
  }
  const ctx = { waitUntil() {} } as unknown as ExecutionContext
  const restore = () => {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches)
    else delete (globalThis as Record<string, unknown>).caches
  }
  return { env, ctx, restore }
}

Deno.test('edgeWorker and createEdgeCluster serve /electric/v1/live with bypass cache, 405, 413, and batched auth', async () => {
  const { db, cluster, secret } = await openCluster()
  const { env, ctx, restore } = makeEnv(secret, (req) => cluster.handle(req))
  try {
    // GET is rejected with 405
    const getRes = await edgeWorker.fetch(new Request('https://app.example/electric/v1/live'), env, ctx)
    assert.equal(getRes.status, 405)

    // Oversized body (> 4 MiB) is rejected with 413
    const tooBig = await edgeWorker.fetch(new Request('https://app.example/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: new Uint8Array(4 * 1024 * 1024 + 1),
    }), env, ctx)
    assert.equal(tooBig.status, 413)
    assert.equal(tooBig.headers.get('x-edge-cache'), 'bypass')
    assert.equal(tooBig.headers.get('cache-control'), 'no-store')

    const mintGuest = async () => {
      const res = await edgeWorker.fetch(new Request('https://app.example/auth/guest', { method: 'POST' }), env, ctx)
      return (await res.json()) as { token: string; user: { id: string } }
    }
    const alice = await mintGuest()
    const bob = await mintGuest()
    const aliceNoteToken = await (await edgeWorker.fetch(new Request('https://app.example/auth/shape', {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}` },
      body: JSON.stringify({ table: 'note' }),
    }), env, ctx)).json() as { token: string; where: string }

    // Initial snapshots to get handles & offsets
    const noteSnap = await edgeWorker.fetch(new Request(
      `https://app.example/electric/v1/shape?table=note&where=${encodeURIComponent(aliceNoteToken.where)}&offset=now`,
      { headers: { authorization: `Bearer ${aliceNoteToken.token}` } },
    ), env, ctx)
    const boardSnap = await edgeWorker.fetch(new Request(
      `https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=now`,
    ), env, ctx)
    const notePos = `offset=${noteSnap.headers.get('electric-offset')}&handle=${noteSnap.headers.get('electric-handle')}`
    const boardPos = `offset=${boardSnap.headers.get('electric-offset')}&handle=${boardSnap.headers.get('electric-handle')}`

    // Batched auth refusal: 401 carries refused:true for liveMux fallback; 403 does not.
    const mixedAuth = await edgeWorker.fetch(new Request('https://app.example/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'bad-tok', query: `table=note&live=true&${notePos}&where=${encodeURIComponent(aliceNoteToken.where)}`, authorization: 'Bearer invalid' },
          { id: 'anon-private', query: `table=note&live=true&${notePos}&where=${encodeURIComponent(PUBLIC_WHERE)}`, authorization: '' },
          { id: 'forbidden-where', query: `table=note&live=true&${notePos}&where=true`, authorization: `Bearer ${bob.token}` },
          { id: 'ok-note', query: `table=note&live=true&${notePos}&where=${encodeURIComponent(aliceNoteToken.where)}`, authorization: `Bearer ${aliceNoteToken.token}` },
        ],
      }),
    }), env, ctx)
    assert.equal(mixedAuth.status, 200)
    assert.equal(mixedAuth.headers.get('x-edge-cache'), 'bypass')
    assert.equal(mixedAuth.headers.get('cache-control'), 'no-store')
    const mixedBody = (await mixedAuth.json()) as { answers: Array<{ id: string; status: number; refused?: boolean }> }
    assert.deepEqual(
      mixedBody.answers.map((a) => ({ id: a.id, status: a.status, refused: a.refused })),
      [
        { id: 'bad-tok', status: 401, refused: true },
        { id: 'anon-private', status: 401, refused: true },
        { id: 'forbidden-where', status: 403, refused: undefined },
      ],
    )

    // Live batch wakes when Alice writes a note, delivering the row only to Alice's poll
    const liveReq = edgeWorker.fetch(new Request('https://app.example/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'alice-note', query: `table=note&live=true&${notePos}&where=${encodeURIComponent(aliceNoteToken.where)}`, authorization: `Bearer ${aliceNoteToken.token}` },
          { id: 'anon-board', query: `table=board&live=true&${boardPos}&where=${encodeURIComponent(PUBLIC_WHERE)}`, authorization: '' },
        ],
      }),
    }), env, ctx)
    await new Promise((r) => setTimeout(r, 25))
    const write = await edgeWorker.fetch(new Request('https://app.example/crud/note', {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json', prefer: 'return=representation' },
      body: JSON.stringify({ body: 'batched live hello' }),
    }), env, ctx)
    assert.equal(write.status, 201)

    const liveRes = await liveReq
    assert.equal(liveRes.status, 200)
    assert.equal(liveRes.headers.get('x-edge-cache'), 'bypass')
    const liveBody = (await liveRes.json()) as { answers: Array<{ id: string; status: number; body: string }> }
    assert.deepEqual(liveBody.answers.map((a) => a.id), ['alice-note'])
    const msgs = JSON.parse(liveBody.answers[0].body) as Array<{ value?: { body: string } }>
    assert.deepEqual(msgs.filter((m) => m.value).map((m) => m.value!.body), ['batched live hello'])
  } finally {
    restore()
    await db.close()
  }
})

Deno.test('accountsOnly gating applies to /electric/v1/live and sets refused:true on 401', async () => {
  const { db, cluster, secret } = await openCluster({ accountsOnly: true })
  const { env, restore } = makeEnv(secret, (req) => cluster.handle(req))
  try {
    const id = crypto.randomUUID()
    const unlinkedId = crypto.randomUUID()
    await db.query('INSERT INTO app_user VALUES ($1, $2), ($3, $4)', [id, 'linked', unlinkedId, 'unlinked'])
    await db.exec(`
      CREATE SCHEMA IF NOT EXISTS mecha_auth;
      CREATE TABLE IF NOT EXISTS mecha_auth.identity_link (provider text, issuer text, sub text, user_id uuid);
    `)
    await db.query("INSERT INTO mecha_auth.identity_link VALUES ('example', 'https://provider', $1, $2)", [id, id])

    const linkedSession = await signJwt(secret, { iss: STACK_ISSUER, role: 'app_user', sub: id, exp: Math.floor(Date.now() / 1000) + 300 })
    const unlinkedSession = await signJwt(secret, { iss: STACK_ISSUER, role: 'app_user', sub: unlinkedId, exp: Math.floor(Date.now() / 1000) + 300 })

    const snap = await cluster.handle(new Request(
      `https://test/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=now`,
      { headers: { authorization: `Bearer ${linkedSession}` } },
    ))
    assert.equal(snap.status, 200)
    const pos = `offset=${snap.headers.get('electric-offset')}&handle=${snap.headers.get('electric-handle')}`

    // accountResources forwards /electric/v1/live with private, no-store
    const res = await accountResources(new Request('https://test/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'no-auth', query: `table=board&live=true&${pos}&where=${encodeURIComponent(PUBLIC_WHERE)}`, authorization: '' },
          { id: 'unlinked', query: `table=board&live=true&${pos}&where=${encodeURIComponent(PUBLIC_WHERE)}`, authorization: `Bearer ${unlinkedSession}` },
        ],
      }),
    }), env)
    assert.ok(res !== null)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'private, no-store')
    const body = (await res.json()) as { answers: Array<{ id: string; status: number; refused?: boolean }> }
    assert.deepEqual(
      body.answers.map((a) => ({ id: a.id, status: a.status, refused: a.refused })),
      [
        { id: 'no-auth', status: 401, refused: true },
        { id: 'unlinked', status: 403, refused: undefined },
      ],
    )

    // Linked session succeeds and wakes on AUTHORIZATION reset with 409
    const livePromise = cluster.handle(new Request('https://test/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'linked', query: `table=board&live=true&${pos}&where=${encodeURIComponent(PUBLIC_WHERE)}`, authorization: `Bearer ${linkedSession}` },
        ],
      }),
    }))
    await new Promise((r) => setTimeout(r, 25))
    await cluster.serialize(async () => {
      await db.exec(`SELECT pg_notify('shape', '{"op":"AUTHORIZATION"}')`)
    })
    const resetRes = await livePromise
    assert.equal(resetRes.status, 200)
    const resetBody = (await resetRes.json()) as { answers: Array<{ id: string; status: number }> }
    assert.deepEqual(resetBody.answers.map((a) => ({ id: a.id, status: a.status })), [{ id: 'linked', status: 409 }])
  } finally {
    restore()
    await db.close()
  }
})

Deno.test('POST /electric/v1/live learns a new cache epoch from batched 409 refetch headers', async () => {
  const first = await openCluster()
  const { db: db1, cluster: c1, secret } = first
  const { db: db2, cluster: c2 } = await openCluster()
  let active = c1
  let calls = 0
  const { env, ctx, restore } = makeEnv(secret, async (req) => {
    calls++
    return await active.handle(req)
  })
  try {
    const snap1 = await edgeWorker.fetch(
      new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`),
      env, ctx,
    )
    assert.equal(snap1.status, 200)
    const oldHandle = snap1.headers.get('electric-handle')!
    const oldOffset = snap1.headers.get('electric-offset')!

    // Warm edge cache under epoch 1 for offset=0_0.
    const warmup = await edgeWorker.fetch(
      new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=0_0&handle=${encodeURIComponent(oldHandle)}`),
      env, ctx,
    )
    assert.equal(warmup.status, 200)
    const callsBefore = calls
    const cachedHit = await edgeWorker.fetch(
      new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=0_0&handle=${encodeURIComponent(oldHandle)}`),
      env, ctx,
    )
    assert.equal(cachedHit.headers.get('x-edge-cache'), 'hit')
    assert.equal(calls, callsBefore)

    // Restart object with new handle epoch; batched live returns 409 with the new epoch.
    active = c2
    const liveRes = await edgeWorker.fetch(new Request('https://app.example/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [{ id: 'b1', query: `table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&live=true&offset=${oldOffset}&handle=${encodeURIComponent(oldHandle)}`, authorization: '' }],
      }),
    }), env, ctx)
    assert.equal(liveRes.status, 200)
    const liveBody = (await liveRes.json()) as { answers: Array<{ status: number; headers: Record<string, string> }> }
    assert.equal(liveBody.answers[0].status, 409)
    const newHandle = liveBody.answers[0].headers['electric-handle']
    assert.notEqual(newHandle, oldHandle)

    // Subsequent snapshot fetch must miss the old epoch cache and hit c2.
    const callsAfterLive = calls
    const fresh = await edgeWorker.fetch(
      new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`),
      env, ctx,
    )
    assert.equal(fresh.status, 200)
    assert.equal(fresh.headers.get('electric-handle'), newHandle)
    assert.equal(fresh.headers.get('x-edge-cache'), 'miss')
    assert.equal(calls, callsAfterLive + 1)
  } finally {
    restore()
    await db1.close()
    await db2.close()
  }
})
