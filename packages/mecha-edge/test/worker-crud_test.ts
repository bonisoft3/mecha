import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createOtlpMemorySink, createTelemetry } from '../../mecha-browser/telemetry.ts'
import { createEdgeCluster } from '../src/cluster.ts'
import { edgeWorker } from '../src/worker.ts'
import type { EdgeEnv } from '../src/object.ts'
import { PUBLIC_WHERE } from '../../../services/auth/where.ts'

Deno.test('worker /crud/ cache: guests share public-only reads, isolate private reads even after write markers expire, and invalidate on writes', async () => {
  const secret = 'test-secret'
  const db = await PGlite.create()
  await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
  await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
  await db.exec(`
    CREATE VIEW board_view WITH (security_invoker = true) AS SELECT id, title FROM board;
    GRANT SELECT ON board_view TO app_user;
  `)
  const cluster = await createEdgeCluster({
    db,
    tables: ['note', 'board'],
    secret,
    log: () => {},
    fail: (e) => { throw e },
  })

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

  let fetches = 0
  let refreshGate: Promise<void> | undefined
  const env: EdgeEnv = {
    JWT_SECRET: secret,
    IMPORT_TOKEN: 'import-secret',
    CF_VERSION_METADATA: { id: 'v1' },
    CLUSTER: {
      idFromName: () => ({ toString: () => 'cluster' } as any),
      get: () => ({
        async fetch(req: Request) {
          fetches++
          if (refreshGate) await refreshGate
          return cluster.handle(req)
        },
      }) as any,
    } as any,
  }
  const background: Promise<unknown>[] = []
  const ctx = {
    waitUntil(promise: Promise<unknown>) { background.push(promise) },
  } as ExecutionContext
  const flush = async () => { await Promise.all(background.splice(0)) }

  try {
    const mintGuest = async () => {
      const res = await edgeWorker.fetch(new Request('https://app.example/auth/guest', { method: 'POST' }), env, ctx)
      return (await res.json()) as { token: string; user: { id: string } }
    }
    const alice = await mintGuest()
    const bob = await mintGuest()
    fetches = 0

    // Public base table and view over it are shared across guests.
    for (const path of ['/crud/board?select=title', '/crud/board_view?select=title']) {
      const a = await edgeWorker.fetch(new Request(`https://app.example${path}`, { headers: { authorization: `Bearer ${alice.token}` } }), env, ctx)
      await flush()
      assert.equal(a.headers.get('x-edge-cache'), 'miss')
      assert.equal(a.headers.get('x-mecha-scope'), null)
      assert.deepEqual(await a.json(), [{ title: 'Brasileirão 2026' }])

      const b = await edgeWorker.fetch(new Request(`https://app.example${path}`, { headers: { authorization: `Bearer ${bob.token}` } }), env, ctx)
      assert.equal(b.headers.get('x-edge-cache'), 'hit')
      assert.deepEqual(await b.json(), [{ title: 'Brasileirão 2026' }])
    }
    assert.equal(fetches, 2)

    // Alice writes a private note; a write makes what was stored before it stale.
    await new Promise(resolve => setTimeout(resolve, 2))
    const write = await edgeWorker.fetch(new Request('https://app.example/crud/note', {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json', prefer: 'return=representation' },
      body: JSON.stringify({ body: 'segredo da Alice' }),
    }), env, ctx)
    assert.equal(write.status, 201)
    assert.equal(fetches, 3)

    const bobBoardAfterWrite = await edgeWorker.fetch(new Request('https://app.example/crud/board?select=title', { headers: { authorization: `Bearer ${bob.token}` } }), env, ctx)
    // Anyone's write discarded every entry, so the next reader of each paid the whole trip to the
    // object: an answer now, and the refresh behind it.
    assert.equal(bobBoardAfterWrite.headers.get('x-edge-cache'), 'stale')
    await flush()
    assert.equal(fetches, 4)
    const bobBoardRefreshed = await edgeWorker.fetch(new Request('https://app.example/crud/board?select=title', { headers: { authorization: `Bearer ${bob.token}` } }), env, ctx)
    assert.equal(bobBoardRefreshed.headers.get('x-edge-cache'), 'hit')
    assert.equal(fetches, 4)
    // A write of one table says nothing of another's, and a new guest's first act is a write, which
    // kept every guest from every entry.
    const aliceViewAfterWrite = await edgeWorker.fetch(new Request('https://app.example/crud/board_view?select=title', { headers: { authorization: `Bearer ${alice.token}` } }), env, ctx)
    await flush()
    assert.equal(aliceViewAfterWrite.headers.get('x-edge-cache'), 'stale')
    assert.equal(fetches, 5)
    // Its writer reads what they wrote, from the object, even an entry anyone else would be answered from.
    await new Promise(resolve => setTimeout(resolve, 2))
    await edgeWorker.fetch(new Request('https://app.example/crud/board', {
      method: 'POST',
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/json', prefer: 'return=representation' },
      body: JSON.stringify({ title: 'nova' }),
    }), env, ctx)
    const fetchesAfterWrite = fetches
    const aliceBoardAfterWrite = await edgeWorker.fetch(new Request('https://app.example/crud/board?select=title', { headers: { authorization: `Bearer ${alice.token}` } }), env, ctx)
    await flush()
    assert.equal(aliceBoardAfterWrite.headers.get('x-edge-cache'), 'miss')
    assert.equal(fetches, fetchesAfterWrite + 1)

    // Evict the cache (simulating TTL expiry of writesKey or colo change):
    // Alice's read of a user-scoped table must never populate a public key that leaks to Bob.
    cacheStore.clear()
    const aliceNotes = await edgeWorker.fetch(new Request('https://app.example/crud/note?select=body', { headers: { authorization: `Bearer ${alice.token}` } }), env, ctx)
    await flush()
    assert.equal(aliceNotes.headers.get('x-edge-cache'), 'miss')
    assert.deepEqual(await aliceNotes.json(), [{ body: 'segredo da Alice' }])

    const bobNotes = await edgeWorker.fetch(new Request('https://app.example/crud/note?select=body', { headers: { authorization: `Bearer ${bob.token}` } }), env, ctx)
    await flush()
    assert.equal(bobNotes.headers.get('x-edge-cache'), 'miss')
    assert.deepEqual(await bobNotes.json(), [])

    const aliceNotesCached = await edgeWorker.fetch(new Request('https://app.example/crud/note?select=body', { headers: { authorization: `Bearer ${alice.token}` } }), env, ctx)
    assert.equal(aliceNotesCached.headers.get('x-edge-cache'), 'hit')
    assert.deepEqual(await aliceNotesCached.json(), [{ body: 'segredo da Alice' }])

    // A public read past its freshness is still answered at once, and its slow
    // read paid once by the colo: a five-second expiry made every guest visit
    // to a heavy public directory wait out the object's whole query.
    const swrPath = '/crud/board?select=title,id'
    const swr = (g: { token: string }) => edgeWorker.fetch(new Request(`https://app.example${swrPath}`, { headers: { authorization: `Bearer ${g.token}` } }), env, ctx)
    assert.equal((await swr(alice)).headers.get('x-edge-cache'), 'miss')
    await flush()
    const [publicKey, entry] = [...cacheStore].find(([k]) => k.includes(encodeURIComponent(swrPath)))!
    const aged = new Response(entry.body, entry)
    aged.headers.set('x-edge-stored-at', String(Date.now() - 61_000))
    cacheStore.set(publicKey, aged)
    const before = fetches
    let releaseRefresh!: () => void
    refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
    const stale = await Promise.all([alice, bob].map(swr))
    releaseRefresh()
    refreshGate = undefined
    for (const r of stale) {
      assert.equal(r.headers.get('x-edge-cache'), 'stale')
      assert.equal(r.headers.get('x-edge-stored-at'), null)
      assert.equal((await r.json() as unknown[]).length, 1)
    }
    await flush()
    assert.equal(fetches, before + 1, 'two stale hits refresh once')
    assert.equal((await swr(bob)).headers.get('x-edge-cache'), 'hit')
    assert.equal(fetches, before + 1)

    // Regression: cached /electric/v1/shape responses froze electric-cursor and
    // carried browser max-age, so a reopened ShapeStream within 60 s matched
    // replayCursor and suppressed up-to-date.
    const shapeUrl = `https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent("scope_id IN ('public:')")}&offset=-1`
    const shapeReq = (g: { token: string }) => edgeWorker.fetch(new Request(shapeUrl, { headers: { authorization: `Bearer ${g.token}` } }), env, ctx)
    const shapeBypass = await shapeReq(alice)
    await flush()
    assert.equal(shapeBypass.headers.get('x-edge-cache'), 'bypass')
    assert.equal(shapeBypass.headers.get('cache-control'), 'no-store')
    const shapeMiss = await shapeReq(alice)
    await flush()
    assert.equal(shapeMiss.headers.get('x-edge-cache'), 'miss')
    assert.equal(shapeMiss.headers.get('cache-control'), 'no-store')
    const shapeHit = await shapeReq(bob)
    assert.equal(shapeHit.headers.get('x-edge-cache'), 'hit')
    assert.equal(shapeHit.headers.get('cache-control'), 'no-store')
    assert.notEqual(shapeHit.headers.get('electric-cursor'), shapeMiss.headers.get('electric-cursor'))
    assert.notEqual(shapeMiss.headers.get('electric-cursor'), shapeBypass.headers.get('electric-cursor'))

    // Subjectless public reads use an isolated 'anon' namespace so authenticated
    // readers on an auth-required table never poison an unauthenticated cache hit.
    await db.exec(`
      CREATE TABLE members_only (id int PRIMARY KEY, title text NOT NULL, scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL);
      CALL rls_protect('members_only');
      CREATE POLICY members_only_app_user ON members_only FOR SELECT TO app_user USING (true);
      GRANT SELECT ON members_only TO anon, app_user;
      INSERT INTO members_only VALUES (1, 'gated');
    `)
    const gatedCluster = await createEdgeCluster({ db, tables: ['board', 'members_only'], secret, log: () => {}, fail: (e) => { throw e } })
    const gatedEnv: EdgeEnv = { ...env, CLUSTER: { idFromName: () => ({ toString: () => 'c' } as any), get: () => ({ fetch: (req: Request) => gatedCluster.handle(req) }) as any } as any }
    const authCrud = await edgeWorker.fetch(new Request('https://app.example/crud/members_only?select=title', { headers: { authorization: `Bearer ${alice.token}` } }), gatedEnv, ctx)
    await flush()
    assert.equal(authCrud.status, 200)
    const anonCrud = await edgeWorker.fetch(new Request('https://app.example/crud/members_only?select=title'), gatedEnv, ctx)
    assert.equal(anonCrud.status, 401)

    const membersShapeUrl = `https://app.example/electric/v1/shape?table=members_only&where=${encodeURIComponent("scope_id IN ('public:')")}&offset=-1`
    assert.equal((await edgeWorker.fetch(new Request(membersShapeUrl, { headers: { authorization: `Bearer ${alice.token}` } }), gatedEnv, ctx)).status, 200)
    await flush()
    assert.equal((await edgeWorker.fetch(new Request(membersShapeUrl), gatedEnv, ctx)).status, 401)
  } finally {
    await db.close()
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches)
    else Reflect.deleteProperty(globalThis, 'caches')
  }
})

Deno.test('the edge door keeps auth cookies on auth routes and removes them before asset and database dispatch', async () => {
  const savedCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { default: {} } })
  const echo = { fetch: async (req: Request) => Response.json({ cookie: req.headers.get('cookie') }) }
  const env = {
    JWT_SECRET: 'test-secret', IMPORT_TOKEN: 'import-secret', CF_VERSION_METADATA: { id: 'v1' },
    CLUSTER: { idFromName: () => 'cluster', get: () => echo }, ASSETS: echo,
  } as unknown as EdgeEnv
  const cookie = 'theme=dark; __Host-mecha_session=s; __Host-mecha_session_held=h; __Host-mecha_oidc_state_google=g; basket=42; mecha_session_hint=1'
  try {
    for (const path of ['/auth/session', '/crud/note', '/asset.js']) {
      const res = await edgeWorker.fetch(new Request(`https://app.example${path}`, { headers: { cookie } }), env, { waitUntil() {} } as unknown as ExecutionContext)
      assert.equal(res.status, 200)
      const result = await res.json() as { cookie: string }
      const expected = path.startsWith('/auth/') ? cookie.split(';').map(part => part.trim()) : ['theme=dark', 'basket=42', 'mecha_session_hint=1']
      assert.deepEqual(result.cookie.split(';').map(part => part.trim()).filter(Boolean), expected)
    }
  } finally {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches)
    else Reflect.deleteProperty(globalThis, 'caches')
  }
})

Deno.test('edge cluster removes persistent WAL triggers when reopened without telemetry/WAL', async () => {
  const db = await PGlite.create()
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    const otlp = createOtlpMemorySink()
    const telemetry = createTelemetry(otlp)

    const c1 = await createEdgeCluster({
      db,
      tables: ['board', 'note'],
      secret: 'secret',
      telemetry,
      log: () => {},
      fail: (e) => { throw e },
    })
    const guest = await (await c1.handle(new Request('http://edge.local/auth/guest', { method: 'POST' }))).json() as { token: string }
    assert.equal((await c1.handle(new Request('http://edge.local/crud/note', {
      method: 'POST',
      headers: { authorization: `Bearer ${guest.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'while-enabled' }),
    }))).status, 201)
    await c1.stop()

    // Reopen the same persistent DB without telemetry or WAL sink -> lingering triggers must be dropped.
    const c2 = await createEdgeCluster({
      db,
      tables: ['board', 'note'],
      secret: 'secret',
      log: () => {},
      fail: (e) => { throw e },
    })
    assert.equal((await c2.handle(new Request('http://edge.local/crud/note', {
      method: 'POST',
      headers: { authorization: `Bearer ${guest.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ body: 'while-disabled' }),
    }))).status, 201)
    const staged = await db.query<{ c: number }>('SELECT count(*)::int AS c FROM mecha.wal_staging')
    assert.equal(staged.rows[0].c, 0, 'disabled cluster left persistent !wal_capture triggers populating mecha.wal_staging')
    await c2.stop()
  } finally {
    await db.close()
  }
})

Deno.test('worker cache strips request traceparent from stored entries so cache hits do not replay another request trace', async () => {
  const db = await PGlite.create()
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
  const secret = 'trace-cache-secret'
  const telemetry = createTelemetry(createOtlpMemorySink())
  try {
    await db.exec(await Deno.readTextFile(new URL('../../../services/database/rls/rls.sql', import.meta.url)))
    await db.exec(await Deno.readTextFile(new URL('fixture.sql', import.meta.url)))
    const cluster = await createEdgeCluster({
      db,
      tables: ['board', 'note'],
      secret,
      telemetry,
      log: () => {},
      fail: (e) => { throw e },
    })
    const bg: Promise<unknown>[] = []
    const ctx = { waitUntil(p: Promise<unknown>) { bg.push(p) } } as ExecutionContext
    const env: EdgeEnv = {
      JWT_SECRET: secret,
      IMPORT_TOKEN: 'import-secret',
      CF_VERSION_METADATA: { id: 'v1' },
      CLUSTER: {
        idFromName: () => ({ toString: () => 'cluster' } as any),
        get: () => ({ fetch: (req: Request) => cluster.handle(req) }) as any,
      } as any,
    }

    const mintGuest = async () => (await (await edgeWorker.fetch(new Request('https://app.example/auth/guest', { method: 'POST' }), env, ctx)).json()) as { token: string }
    const alice = await mintGuest()
    const bob = await mintGuest()

    // Public CRUD read: miss preserves Alice's traceparent, Bob's cache hit must not replay it.
    const missCrud = await edgeWorker.fetch(new Request('https://app.example/crud/board?select=title', {
      headers: { authorization: `Bearer ${alice.token}` },
    }), env, ctx)
    await Promise.all(bg.splice(0))
    assert.equal(missCrud.headers.get('x-edge-cache'), 'miss')
    assert.match(missCrud.headers.get('traceparent') ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)

    const hitCrud = await edgeWorker.fetch(new Request('https://app.example/crud/board?select=title', {
      headers: { authorization: `Bearer ${bob.token}` },
    }), env, ctx)
    assert.equal(hitCrud.headers.get('x-edge-cache'), 'hit')
    assert.equal(hitCrud.headers.get('traceparent'), null)

    // Shape cache path (`cached()`): warm epoch, fetch miss, then assert cache hit has no traceparent.
    const snap = await edgeWorker.fetch(new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=-1`), env, ctx)
    const handle = snap.headers.get('electric-handle')!
    const missShape = await edgeWorker.fetch(new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=0_0&handle=${encodeURIComponent(handle)}`), env, ctx)
    await Promise.all(bg.splice(0))
    assert.equal(missShape.headers.get('x-edge-cache'), 'miss')
    assert.match(missShape.headers.get('traceparent') ?? '', /^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/)

    const hitShape = await edgeWorker.fetch(new Request(`https://app.example/electric/v1/shape?table=board&where=${encodeURIComponent(PUBLIC_WHERE)}&offset=0_0&handle=${encodeURIComponent(handle)}`), env, ctx)
    assert.equal(hitShape.headers.get('x-edge-cache'), 'hit')
    assert.equal(hitShape.headers.get('traceparent'), null)

    await cluster.stop()
  } finally {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches)
    else Reflect.deleteProperty(globalThis, 'caches')
    await db.close()
  }
})
