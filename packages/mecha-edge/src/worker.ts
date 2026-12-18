// The Worker in front of the cluster's one object: /auth, /crud, /electric,
// /import and /poke go to the object, the rest to the static assets (the
// document for a navigation to any other path), and reads the object answered
// once are answered again from the colo's Cache API. The Cron Trigger is the
// ticker's clock outside the object (object.ts, clock.ts): `scheduled` pokes
// it, and /poke under the import's token is the same poke from a publish.
//
// - A shape response that is not live is a prefix of the log under its
//   handle: replayed later it is still true, and the client reads on from the
//   offset it ends at. Its key is the request (table, the token's where,
//   handle, offset, subset), the Worker's version and the object's epoch, the
//   part of every handle a new object changes. The epoch is learned from the
//   handles responses carry, a 409 must-refetch's included, so once an object
//   restarted no chunk of the old one is served in this colo again. A shape
//   is cached only behind a token the Worker verified for that table and
//   where; a public-only table's where names `public:` alone, so its chunks
//   are every guest's.
// - A guest's GET /crud is keyed by its URL: a public-only read (marked
//   `x-mecha-scope: public` by the cluster) is shared across guests, while a
//   subject-scoped read is also keyed by the guest's `sub` and last write. A
//   subject-scoped read is kept seconds. A public one is fresh as long, and
//   after that served stale while one refresh per colo replaces it, for a day:
//   a read the object takes long to answer is paid by the refresh, not a guest.
//   A write through this colo makes every entry stored before it stale, and for
//   a writer of the table no answer at all, who reads what they wrote. One made
//   elsewhere (another colo, the object itself) is seen as before, once the
//   entry is past its seconds, after one stale answer.
// - Nothing live, no write, no 4xx or 5xx, and no session but a guest's.
// - Every cluster response reaches the browser `no-store`, and each shape
//   response the Worker serves gets a fresh `electric-cursor`: `shapes.ts`
//   answers `offset=-1` with `up-to-date` in one round-trip, and Electric's
//   client holds back `up-to-date` for 60 s from any response whose cursor
//   matches the previous session's.
import { isSession, verifyJwt } from '../../../services/auth/jwt.ts'
import { PUBLIC_WHERE } from '../../../services/auth/where.ts'
import { authorizeStoredDocument } from '../../../services/auth/blob-read.ts'
import { isGuest } from '../../../services/auth/claims.ts'
import type { EdgeEnv } from './object.ts'
import { blobKeyOf, SIGNAL_MAX_BYTES, withoutAuthCookies } from './door.ts'
import { pokeCluster } from './clock.ts'
import { isOperator, requireOperatorMode } from './operator.ts'

const SHAPE_TTL_S = 300
const CRUD_TTL_S = 5
const PUBLIC_CRUD_FRESH_MS = CRUD_TTL_S * 1000
const PUBLIC_CRUD_KEEP_S = 86_400
const STORED_AT = 'x-edge-stored-at'
// Long enough for a public entry older than a reader's write to have been refreshed behind someone.
const OWN_WRITE_KEEP_S = 300
// One refresh per stale key per isolate, as edge-ssr.ts's renders.
const refreshing = new Map<string, Promise<void>>()
let cursor = Date.now()
const CLUSTER_ROUTES = /^\/(auth|crud|electric)(\/|$)/
const BLOB_MAX_BYTES = 16 * 1024 * 1024
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
// Cache API keys are URLs; none of these is ever fetched.
const keyOf = (...parts: string[]) => new Request(`https://edge-cache.invalid/${parts.map(encodeURIComponent).join('/')}`)

function withTraceparent(res: Response, tp: string | null): Response {
  if (tp) res.headers.set('traceparent', tp)
  return res
}

function stripTraceHeaders(res: Response): void {
  res.headers.delete('traceparent')
  res.headers.delete('tracestate')
}

async function cached(key: Request, miss: () => Promise<Response>, ttl: number, ctx: ExecutionContext): Promise<Response> {
  const cache = (caches as unknown as { default: Cache }).default
  const hit = await cache.match(key)
  if (hit) return marked(hit, 'hit')
  const res = await miss()
  if (res.status !== 200) return marked(res, 'miss')
  const tp = res.headers.get('traceparent')
  const stored = new Response(res.body, res)
  stripTraceHeaders(stored)
  stored.headers.set('cache-control', `max-age=${ttl}`)
  ctx.waitUntil(cache.put(key, stored.clone()))
  return withTraceparent(marked(stored, 'miss'), tp)
}

function marked(res: Response, state: string): Response {
  const out = new Response(res.body, res)
  out.headers.set('cache-control', 'no-store')
  out.headers.set('x-edge-cache', state)
  out.headers.delete(STORED_AT)
  if (out.headers.has('electric-cursor')) out.headers.set('electric-cursor', String((cursor = Math.max(cursor + 1, Date.now()))))
  return out
}

/** A public read as the colo keeps it: a day, stamped with when it was read. */
function storedPublic(res: Response): Response {
  const stored = new Response(res.body, res)
  stored.headers.delete('x-mecha-scope')
  stripTraceHeaders(stored)
  stored.headers.set('cache-control', `max-age=${PUBLIC_CRUD_KEEP_S}`)
  stored.headers.set(STORED_AT, String(Date.now()))
  return stored
}

const tableOf = (path: string) => path.split('/')[2]
const entityPath = /^\/crud\/(?!rpc$)[a-zA-Z_][a-zA-Z0-9_]*$/

const navigation = (req: Request) =>
  (req.method === 'GET' || req.method === 'HEAD') && (req.headers.get('sec-fetch-mode') === 'navigate' || (req.headers.get('accept') ?? '').includes('text/html'))

const epochOf = (handle: string | null) => handle?.slice(handle.lastIndexOf('-') + 1) ?? null

async function retryDelay(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  await new Promise<void>((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) abort()
  })
}

async function forwardRead(object: () => DurableObjectStub, req: Request): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    req.signal.throwIfAborted()
    try { return await object().fetch(req) }
    catch (error) {
      if (attempt === 2 || !error || typeof error !== 'object' || ('overloaded' in error && error.overloaded === true)) throw error
      const reset = 'durableObjectReset' in error && error.durableObjectReset === true
      if (!reset && (!('retryable' in error) || error.retryable !== true)) throw error
      await retryDelay(250 * 2 ** attempt, req.signal)
    }
  }
}

async function privateDocument(req: Request, env: EdgeEnv, path: string): Promise<Response> {
  const headers = { 'cache-control': 'private, no-store', 'content-type': 'application/pdf',
    'content-disposition': 'attachment; filename="documento.pdf"', 'x-content-type-options': 'nosniff', 'content-security-policy': 'sandbox' }
  const cluster = () => env.CLUSTER.get(env.CLUSTER.idFromName('cluster'))
  const status = await authorizeStoredDocument(req, path, request => cluster().fetch(request), async (authorization, object_path) => {
    const result = await cluster().fetch(new Request(new URL('/crud/rpc/blob_read_allowed', req.url), {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ object_path }),
    }))
    if (!result.ok) {
      await result.body?.cancel()
      if ([401, 403, 404].includes(result.status)) return false
      throw new Error(`document authorization returned HTTP ${result.status}`)
    }
    return await result.json() === true
  })
  if (status !== 200) return new Response(null, { status, headers })
  if (!env.BLOB_OBJECTS) return new Response(null, { status: 404, headers })
  const key = path.slice('/blobs/mecha-objects/'.length)
  if (req.method === 'HEAD') return new Response(null, { status: await env.BLOB_OBJECTS.head(key) ? 200 : 404, headers })
  const bytes = await env.BLOB_OBJECTS.get(key)
  return new Response(bytes ? await bytes.arrayBuffer() : null, { status: bytes ? 200 : 404, headers })
}

/** Grants can change between requests, including a cache revalidation. */
export function accountResources(req: Request, env: EdgeEnv): Promise<Response> | Response | null {
  const path = new URL(req.url).pathname
  if (path.startsWith('/blob-claim/')) return json({ error: 'upload claims unavailable' }, 403)
  if (path.startsWith('/blobs/') || path.startsWith('/img/')) return privateDocument(req, env, path)
  if (path.startsWith('/crud/') || path === '/electric/v1/shape' || path === '/electric/v1/live') {
    const object = () => env.CLUSTER.get(env.CLUSTER.idFromName('cluster'))
    const response = req.method === 'GET' && (path === '/electric/v1/shape' || entityPath.test(path)) ? forwardRead(object, req) : object().fetch(req)
    return response.then(res => {
      const result = new Response(res.body, res)
      result.headers.set('cache-control', 'private, no-store')
      return result
    })
  }
  return null
}

export const edgeWorker = {
  async fetch(req: Request, env: EdgeEnv, ctx: ExecutionContext): Promise<Response> {
    req = withoutAuthCookies(req)
    if (!env.JWT_SECRET) throw new Error('JWT_SECRET is not set')
    requireOperatorMode(env)
    const url = new URL(req.url)
    const path = url.pathname
    const object = () => env.CLUSTER.get(env.CLUSTER.idFromName('cluster'))
    const cache = (caches as unknown as { default: Cache }).default
    if (path.startsWith('/import/')) {
      if (!await isOperator(req, env)) return json({ error: 'unauthorized' }, 401)
      // A release's seed objects: a name is its content, so one held is never sent again.
      if (path.startsWith('/import/blob/')) {
        if (!env.BLOB_OBJECTS) return json({ error: 'this release binds no blob storage' }, 404)
        const key = decodeURIComponent(path.slice('/import/blob/'.length))
        if (await env.BLOB_OBJECTS.head(key)) return json({ stored: false })
        if (req.method === 'HEAD') return new Response(null, { status: 404 })
        if (req.method !== 'PUT') return json({ error: 'a blob is sent with PUT' }, 405)
        await env.BLOB_OBJECTS.put(key, new Uint8Array(await req.arrayBuffer()), { httpMetadata: { contentType: req.headers.get('content-type') ?? 'application/octet-stream' } })
        return json({ stored: true })
      }
      const reqHeaders = new Headers(req.headers)
      if (env.CF_VERSION_METADATA?.id) reqHeaders.set('x-expected-version', env.CF_VERSION_METADATA.id)
      // A migration, or a reset, moved every key a read of the old data was kept under, and the next
      // object boots on the new schema. The restart's own request dies with the object, as it asked;
      // any other failure leaves the old one running, and says so.
      const restart = () => object().fetch(new Request(`${url.origin}/import/restart`, { method: 'POST', headers: reqHeaders }))
        .catch((e) => { if (!String(e).includes('asked by the Worker')) throw e })
      const moveOn = async () => {
        await cache.put(keyOf(env.CF_VERSION_METADATA.id, 'reset'), new Response(String(Date.now()), { headers: { 'cache-control': 'max-age=86400' } }))
        await cache.delete(keyOf(env.CF_VERSION_METADATA.id, 'epoch'))
        await restart()
      }
      // Publish asks for it itself where a migration landed and its answer did not.
      if (path === '/import/restart') {
        await moveOn()
        return json({ restarted: true })
      }
      const res = await object().fetch(new Request(req, { headers: reqHeaders }))
      const moved = res.ok && (path === '/import/reset' || (path === '/import/migrate' && ((await res.clone().json()) as { applied: string[] }).applied.length > 0))
      if (moved) {
        const answer = new Response(await res.arrayBuffer(), res)
        await moveOn()
        return answer
      }
      const outdated = res.status === 503 && res.headers.get('content-type')?.includes('json') && ((await res.clone().json()) as { outdated?: boolean }).outdated === true
      if (outdated) await restart()
      return res
    }
    if (path === '/poke') {
      if (req.method !== 'POST') return json({ error: 'poke is a POST' }, 405)
      if (!await isOperator(req, env)) return json({ error: 'unauthorized' }, 401)
      return object().fetch(req)
    }
    // A provider's signal: public, and all it can do is ask for a row's re-check.
    if (path.startsWith('/signal/')) {
      if (req.method !== 'POST') return json({ error: 'a signal is a POST' }, 405)
      // Public: an unbounded body would be buffered into the one object before its 413.
      const length = Number(req.headers.get('content-length'))
      if (!length) return json({ error: 'a signal states its length' }, 411)
      if (length > SIGNAL_MAX_BYTES) return json({ error: 'a signal is small' }, 413)
      return object().fetch(req)
    }
    if (path.startsWith('/blob-claim/')) {
      if (req.method !== 'POST') return json({ error: 'a claim is a POST' }, 405)
      return object().fetch(req)
    }
    if (req.method === 'PUT' && /^\/blobs\/mecha-objects\/[^/]+$/.test(path)) {
      if (!env.BLOB_OBJECTS) return json({ error: 'this release binds no blob storage' }, 404)
      const key = blobKeyOf(path.slice('/blobs/mecha-objects/'.length))
      if (key === null) return json({ error: 'a key is percent-encoded' }, 400)
      const length = Number(req.headers.get('content-length'))
      if (!length) return json({ error: 'a blob states its length' }, 411)
      if (length > BLOB_MAX_BYTES) return json({ error: 'a blob is too large' }, 413)
      const allowed = await object().fetch(new Request(`${url.origin}/blob-write/${encodeURIComponent(key)}`, { method: 'POST', headers: { authorization: req.headers.get('authorization') ?? '' } }))
      if (!allowed.ok) return allowed
      await env.BLOB_OBJECTS.put(key, req.body!, {
        httpMetadata: { contentType: req.headers.get('content-type') ?? 'application/octet-stream' },
      })
      return new Response(null, { status: 200 })
    }
    if (!CLUSTER_ROUTES.test(path)) {
      if (!env.ASSETS) return json({ error: `no route for ${path}` }, 404)
      const res = await env.ASSETS.fetch(req)
      if (res.status === 200) {
        if (path.startsWith('/_immutable-') || path.includes('/_immutable-')) {
          const out = new Response(req.method === 'HEAD' ? null : res.body, res)
          out.headers.set('cache-control', 'public, max-age=31536000, immutable')
          return out
        }
        return res
      }
      if (res.status !== 404) return res
      if (!navigation(req) || /^\/(?:_immutable-|(?:shell|omnishell|messages)\/)/.test(path)) {
        const out = new Response(req.method === 'HEAD' ? null : res.body, res)
        out.headers.set('cache-control', 'no-store')
        return out
      }
      // A route is the page's: the document answers a navigation to any path,
      // and nothing else, so a missing asset is a 404 and not the whole page.
      const root = await env.ASSETS.fetch(new Request(new URL('/', req.url), req))
      return req.method === 'HEAD' ? new Response(null, root) : root
    }
    const version = env.CF_VERSION_METADATA.id
    const auth = req.headers.get('authorization')
    const claims = auth?.startsWith('Bearer ') ? await verifyJwt(env.JWT_SECRET, auth.slice('Bearer '.length)) : null
    const p = url.searchParams

    if (req.method === 'GET' && path === '/electric/v1/shape') {
      const forward = () => forwardRead(object, req)
      const epochKey = keyOf(version, 'epoch')
      const epoch = await (await cache.match(epochKey))?.text()
      const rememberEpoch = async (seen: string | null) => {
        if (seen && seen !== epoch) await cache.put(epochKey, new Response(seen, { headers: { 'cache-control': `max-age=${SHAPE_TTL_S}` } }))
      }
      // Awaited when it moves, so the refetch a 409 sends finds the new key.
      const learn = async (res: Response) => {
        await rememberEpoch(epochOf(res.headers.get('electric-handle')))
        return res
      }
      const live = p.get('live') === 'true'
      const anonShape = !auth && p.get('where') === PUBLIC_WHERE
      // Subjectless public shapes use a dedicated 'anon' namespace so signed-in
      // sessions on auth.required apps cannot populate cache entries served to !auth.
      const verified = (claims?.typ === 'shape' && p.get('table') === claims.table && p.get('where') === claims.where)
        || (isSession(claims) && p.get('where') === PUBLIC_WHERE)
        || anonShape
      if (live || !verified || !epoch) return marked(await learn(await forward()), 'bypass')
      // Every parameter but a live poll's cursor: a cache buster or an
      // expired_handle is how the client asks past a stale entry.
      const params = [...p].filter(([k]) => k !== 'cursor').sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      const cacheKey = anonShape ? keyOf(version, epoch, 'anon', ...params.flat()) : keyOf(version, epoch, ...params.flat())
      return cached(cacheKey, async () => learn(await forward()), SHAPE_TTL_S, ctx)
    }
    if (req.method === 'POST' && path === '/electric/v1/live') {
      const res = await object().fetch(req)
      if (res.status !== 200) return marked(res, 'bypass')
      const text = await res.text()
      const body = JSON.parse(text) as { answers?: Array<{ headers?: Record<string, string> }> }
      const epochKey = keyOf(version, 'epoch')
      const epoch = await (await cache.match(epochKey))?.text()
      for (const answer of body.answers ?? []) {
        const seen = epochOf(answer.headers?.['electric-handle'] ?? answer.headers?.['Electric-Handle'] ?? null)
        if (seen && seen !== epoch) {
          await cache.put(epochKey, new Response(seen, { headers: { 'cache-control': `max-age=${SHAPE_TTL_S}` } }))
          break
        }
      }
      return marked(new Response(text, res), 'bypass')
    }

    const session = isSession(claims)
    const guest = session && isGuest(claims)
    const entityRead = req.method === 'GET' && entityPath.test(path)
    const servePublicHit = (publicKey: Request, publicHit: Response, lastPublicWrite: number) => {
      const storedAt = Number(publicHit.headers.get(STORED_AT))
      if (Date.now() - storedAt <= PUBLIC_CRUD_FRESH_MS && storedAt > lastPublicWrite) return marked(publicHit, 'hit')
      if (!refreshing.has(publicKey.url)) {
        const refresh = (async () => {
          const refreshRequest = new Request(req.url, { headers: req.headers })
          const res = entityRead ? await forwardRead(object, refreshRequest) : await object().fetch(refreshRequest)
          if (res.status !== 200 || res.headers.get('x-mecha-scope') !== 'public') {
            await cache.delete(publicKey)
            throw new Error(`refreshing ${url.pathname}${url.search} answered ${res.status} ${res.headers.get('x-mecha-scope') ?? 'unscoped'}: its stale entry is dropped`)
          }
          await cache.put(publicKey, storedPublic(res))
        })().finally(() => refreshing.delete(publicKey.url))
        refreshing.set(publicKey.url, refresh)
        ctx.waitUntil(refresh)
      }
      return marked(publicHit, 'stale')
    }
    if (path.startsWith('/crud/') && !auth && (req.method === 'GET' || req.method === 'HEAD') && typeof cache?.match === 'function') {
      const reset = (await (await cache.match(keyOf(version, 'reset')))?.text()) ?? '0'
      const lastPublicWrite = Number((await (await cache.match(keyOf(version, reset, 'writes', 'public')))?.text()) ?? '0')
      const anonKey = keyOf(version, reset, 'crud', 'anon', url.pathname + url.search)
      const anonHit = await cache.match(anonKey)
      if (anonHit) return servePublicHit(anonKey, anonHit, lastPublicWrite)
      const res = entityRead ? await forwardRead(object, req) : await object().fetch(req)
      if (res.status !== 200 || res.headers.get('x-mecha-scope') !== 'public') return marked(res, 'miss')
      const tp = res.headers.get('traceparent')
      const stored = storedPublic(res)
      ctx.waitUntil(cache.put(anonKey, stored.clone()))
      return withTraceparent(marked(stored, 'miss'), tp)
    }
    if (path.startsWith('/crud/') && session) {
      const reset = (await (await cache.match(keyOf(version, 'reset')))?.text()) ?? '0'
      const writesKey = keyOf(version, reset, 'writes', claims.sub as string)
      const publicWritesKey = keyOf(version, reset, 'writes', 'public')
      if (req.method === 'GET' && guest) {
        const lastPublicWrite = Number((await (await cache.match(publicWritesKey))?.text()) ?? '0')
        const lastOwnWrite = Number((await (await cache.match(writesKey))?.text()) ?? '0')
        // Only a write this read can see: a new guest's first act is a write of its own, which kept
        // it from every entry. A read that embeds could see any table's, so it asks of them all.
        const lastOwnWriteHere = url.searchParams.get('select')?.includes('(')
          ? lastOwnWrite
          : Number((await (await cache.match(keyOf(version, reset, 'writes', claims.sub as string, tableOf(path))))?.text()) ?? '0')
        const publicKey = keyOf(version, reset, 'crud', 'public', url.pathname + url.search)
        const publicHit = await cache.match(publicKey)
        const storedAt = Number(publicHit?.headers.get(STORED_AT))
        // A reader reads its own writes, so an entry older than one is no answer for them.
        if (publicHit && storedAt > lastOwnWriteHere) return servePublicHit(publicKey, publicHit, lastPublicWrite)
        const subjectKey = keyOf(version, reset, 'crud', claims.sub as string, String(lastOwnWrite), url.pathname + url.search)
        const subjectHit = await cache.match(subjectKey)
        if (subjectHit) return marked(subjectHit, 'hit')
        const res = entityRead ? await forwardRead(object, req) : await object().fetch(req)
        if (res.status !== 200) return marked(res, 'miss')
        const tp = res.headers.get('traceparent')
        const isPublic = res.headers.get('x-mecha-scope') === 'public'
        const stored = isPublic ? storedPublic(res) : new Response(res.body, res)
        if (!isPublic) {
          stripTraceHeaders(stored)
          stored.headers.set('cache-control', `max-age=${CRUD_TTL_S}`)
        }
        ctx.waitUntil(cache.put(isPublic ? publicKey : subjectKey, stored.clone()))
        return withTraceparent(marked(stored, 'miss'), tp)
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const res = await object().fetch(req)
        const now = String(Date.now())
        // Before answering, so the next read cannot find the old key.
        await cache.put(writesKey, new Response(now, { headers: { 'cache-control': `max-age=${OWN_WRITE_KEEP_S}` } }))
        await cache.put(keyOf(version, reset, 'writes', claims.sub as string, tableOf(path)), new Response(now, { headers: { 'cache-control': `max-age=${OWN_WRITE_KEEP_S}` } }))
        await cache.put(publicWritesKey, new Response(now, { headers: { 'cache-control': 'max-age=86400' } }))
        return res
      }
    }
    if (req.method === 'DELETE' && path === '/auth/account' && session) {
      const res = await object().fetch(req)
      if (res.ok) {
        const reset = (await (await cache.match(keyOf(version, 'reset')))?.text()) ?? '0'
        const now = String(Date.now())
        await cache.put(keyOf(version, reset, 'writes', claims.sub as string), new Response(now, { headers: { 'cache-control': `max-age=${OWN_WRITE_KEEP_S}` } }))
        await cache.put(keyOf(version, reset, 'writes', 'public'), new Response(now, { headers: { 'cache-control': 'max-age=86400' } }))
      }
      return res
    }
    return entityRead ? forwardRead(object, req) : object().fetch(req)
  },

  scheduled(_controller: ScheduledController, env: EdgeEnv): Promise<void> {
    return pokeCluster(env)
  },
}
