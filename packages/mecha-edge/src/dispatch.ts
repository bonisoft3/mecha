// The edge airlock's dispatcher: the Worker that runs an effect's handler
// against its sink, apart from the database's Durable Object
// ([[../../../docs/archive/2026-11-06-edge-airlock-dispatcher]]). The object
// claims and settles (airlock.ts); this module performs one run of a claimed
// effect and answers the object with its outcome or its error.
import {
  type AiDeploymentConfig,
  TSBIFROST_PORT,
  type CloudflareAiBinding,
  createTsBifrost,
} from '../../../services/airlock/tsbifrost.ts'
import { type Answer, sinkCallTimeout, type Effect, encodedBody, outcome, type Outcome, sinkHeaders, sinkMethod, step } from '../../../services/airlock/reentry.ts'
import { type Config, type Deployment, tieredBody } from '../../../services/airlock/config.ts'
import { type EdgeBridges, edgeDeployment, type EdgeTarget, edgeTarget } from './deployment.ts'

export { type EdgeBridges, edgeDeployment, type EdgeTarget, edgeTarget } from './deployment.ts'
import { type BlobStore, contentBlob, stowed } from '../../../services/airlock/blobs.ts'
import { MULTIPART, multipartBody } from '../../../services/airlock/multipart.ts'
import { openFields, refuseDevKey, type SealKeys, sealKeys } from '../../../services/airlock/seal.ts'

export interface EdgeSink {
  key: string
  fetch(path: unknown, init?: unknown): Promise<{ status: number; body: unknown }>
  /** A content-addressed blob, checked against its key (blobs.ts contentBlob). */
  blob(key: unknown): Promise<Blob>
  /** The deployment's origin, for a sink that calls or links back. */
  readonly origin: string
  /** The instant the ledger recorded this run as begun, RFC 3339. */
  readonly at: string
}

/** A bridge's container on cloudflare: a Durable Object namespace of this
 * Worker whose stub (bridge.ts) starts the container and proxies to its
 * port, and rejects what the infrastructure fails at. */
export interface ContainerBinding {
  getByName(name: string): { fetch(request: Request): Promise<Response> }
}

/** An isolate hatch's Worker, as the dispatcher's service binding holds it. */
export interface IsolateBinding {
  fetch(request: Request): Promise<Response>
}

/** An effect as the dispatcher holds it: its declaration and handler. */
export interface EdgeHandler {
  declaration: Effect
  issue(input: unknown, sink: EdgeSink, secrets: Record<string, string>, flags: Record<string, unknown>): Promise<unknown> | unknown
  reconcile?(input: unknown, sink: EdgeSink, secrets: Record<string, string>): Promise<unknown> | unknown
}

/** An effect bound to where this run calls. */
export interface EdgeEffect extends EdgeHandler {
  target: EdgeTarget
}

export type EdgeEffects = Record<string, EdgeHandler>


/** A dispatcher overlapping deployment of the database Worker must agree on
 * every keyed container's address before it enters a run. Unkeyed deployments
 * use the same claim as a dispatcher predating keyed containers. */
export function keyedEffectRoutes(deployment: Deployment, bridges: EdgeBridges): string | undefined {
  const routes = []
  for (const name of Object.keys(deployment.effects).sort()) {
    const sink = deployment.effects[name]
    if (!sink || !('bridge' in sink) || 'deployed' in sink) continue
    const bridge = bridges[sink.bridge]
    if (bridge && !bridge.isolate && bridge.instanceKey !== undefined) routes.push([name, sink.bridge, bridge.instanceKey])
  }
  return routes.length ? JSON.stringify(routes) : undefined
}

/** One run as the object hands it to the dispatcher: the ledger key and the
 * dispatch it was sent under, which only one claim can redeem. */
export interface DispatchedRun {
  key: string
  token: string
}

/** A run the object counted when the dispatcher claimed it: its effect,
 * frozen input, and number, which the object fences answers by, and the
 * instant its lease ends, past which the object may run it again. */
export interface ClaimedRun {
  effect: string
  input: unknown
  /** The invoking row's primary key, as the ledger names it. */
  row: Record<string, unknown>
  entered: number
  /** The instant the ledger recorded the run as begun, RFC 3339: sink.at. */
  at: string
  until: number
  /** The row's secret fields, sealed, from the object's memory: what the
   * dispatcher opens for the handler, absent where none was held. */
  sealed?: Record<string, string>
}

/** What a dispatcher answers the object for one run. */
export type RunAnswer = { outcome: Outcome } | { error: string }

export const HANDLER_TIMEOUT_MS = 90_000

/** The longest a claimed run can still be calling its sink: reconcile where
 * the reentry policy asks for it, issue, and stowing the answer's bytes, each
 * bounded by the handler's bound. The object leases a claimed run for this,
 * so it never dispatches the next run while this one can still issue. */
export function runBoundMs(effect: Effect, entered: number, handlerTimeoutMs = HANDLER_TIMEOUT_MS): number {
  return (step(effect, entered) === 'reconcile' ? 3 : 2) * handlerTimeoutMs
}

// Each call and each handler run is bounded, as the container airlock bounds
// them (services/airlock/handler.ts): a run past its bound is an error the
// object schedules again.
// `expire` runs inside the timer's own callback, before anything else can.
async function within<T>(ms: number, what: string, run: Promise<T>, expire?: () => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      expire?.()
      reject(new Error(`${what} gave no answer in ${ms}ms`))
    }, ms)
  })
  try {
    return await Promise.race([run, timeout])
  } finally {
    clearTimeout(timer)
  }
}

function extractEnv(raw: Record<string, unknown> = {}): {
  strings: Record<string, string | undefined>
  aiBinding?: CloudflareAiBinding
} {
  const strings: Record<string, string | undefined> = {}
  let aiBinding: CloudflareAiBinding | undefined
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') strings[k] = v
    else if (k === 'AI' && v !== null && typeof v === 'object' && typeof (v as CloudflareAiBinding).run === 'function') {
      aiBinding = v as CloudflareAiBinding
    }
  }
  return { strings, aiBinding }
}

function checkAnswer(call: 'issue' | 'reconcile', result: unknown): Answer {
  const keys = typeof result === 'object' && result !== null && !Array.isArray(result) ? Object.keys(result) : []
  if (keys.length !== 1) {
    throw new TypeError(`${call} must return {done}, {failed}${call === 'reconcile' ? ', {absent: true}' : ''} or {retry}, got ${JSON.stringify(result)}`)
  }
  const [k] = keys
  const v = (result as Record<string, unknown>)[k]
  if (k === 'retry') {
    if (typeof v !== 'string' || v === '') throw new TypeError(`${call} {retry} must be a non-empty string`)
    throw new Error(`the sink asked for a retry: ${v}`)
  }
  if (k === 'absent') {
    if (call !== 'reconcile' || v !== true) throw new TypeError('{absent: true} is only an answer from reconcile')
    return { absent: true }
  }
  if (k !== 'done' && k !== 'failed') throw new TypeError(`${call} returned unknown key ${k}`)
  return { [k]: v } as Answer
}

// Stowing replaces any {$blob: {bytes: Uint8Array, type}} with its served URL
// first; a JSON round-trip before stowing would turn Uint8Array into a plain
// object that stowed() then refuses.
function jsonAnswer(call: 'issue' | 'reconcile', answer: Answer): Answer {
  if ('absent' in answer) return answer
  const k = 'done' in answer ? 'done' : 'failed'
  const v = 'done' in answer ? answer.done : answer.failed
  let text: string | undefined
  try {
    text = JSON.stringify(v)
  } catch {
    text = undefined
  }
  if (text === undefined) throw new TypeError(`${call} {${k}} is not JSON`)
  return { [k]: JSON.parse(text) } as Answer
}

export interface PerformConfig {
  flags?: () => Promise<Record<string, unknown>>
  /** The deployment's models, its section's `ai`. */
  ai?: AiDeploymentConfig
  env?: Record<string, unknown>
  fetcher?: typeof fetch
  log?: (line: string) => void
  callTimeoutMs?: number
  handlerTimeoutMs?: number
  /** The blob plane an answer's bytes go to and a handler's content keys are
   * read from; absent without one. */
  blobs?: BlobStore
  /** The release's origin: sink.origin. */
  origin?: string
}

function containerStub(env: Record<string, unknown> | undefined, binding: string, bridge: string, name: string) {
  const namespace = env?.[binding] as ContainerBinding | undefined
  if (typeof namespace?.getByName !== 'function') {
    throw new Error(`${binding} is not a Durable Object binding of this dispatcher: the bridge ${bridge} is on cloudflare and its container is not bound`)
  }
  return namespace.getByName(name)
}

function isolateService(env: Record<string, unknown> | undefined, binding: string, bridge: string): IsolateBinding {
  const service = env?.[binding] as IsolateBinding | undefined
  if (typeof service?.fetch !== 'function') {
    throw new Error(`${binding} is not a service binding of this dispatcher: the bridge ${bridge} is an isolate on cloudflare and its Worker is not bound`)
  }
  return service
}

function recordedContainerName(target: Extract<EdgeEffect['target'], { kind: 'container' }>, input: unknown): string | undefined {
  if (target.instanceKey === undefined) return target.bridge
  const field = target.instanceKey
  const value = input !== null && typeof input === 'object' && Object.hasOwn(input, field) ? (input as Record<string, unknown>)[field] : undefined
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined
}

/** Whether the handler call a sink was handed for is over: its answer, its
 * throw or its bound decided, after which the sink starts no call. */
type Gate = { over: boolean }

function makeSink(spec: EdgeEffect, key: string, at: string, input: unknown, cfg: PerformConfig, { strings, aiBinding }: ReturnType<typeof extractEnv>, gate: Gate = { over: false }): EdgeSink {
  const { fetcher = fetch, callTimeoutMs } = cfg
  const instance = spec.target.kind === 'container' ? recordedContainerName(spec.target, input) : undefined
  const tsbifrost = createTsBifrost({ target: 'cloudflare', config: cfg.ai, env: strings, aiBinding, fetcher })
  const credHeader: Record<string, string> = {}
  if (spec.declaration.credential) {
    const { header, scheme, secret } = spec.declaration.credential
    const val = strings[secret]
    // Fails the run instead of calling the sink unauthenticated.
    if (!val) throw new Error(`effect ${spec.declaration.handler}: secret ${secret} is not set on this deployment`)
    credHeader[header] = scheme ? `${scheme} ${val}` : val
  }
  const base = spec.target.kind === 'origin' ? spec.target.url : undefined
  return {
    key,
    at,
    blob: async (blobKey: unknown) => new Blob([await contentBlob(cfg.blobs, blobKey) as Uint8Array<ArrayBuffer>]),
    get origin(): string {
      return cfg.origin ?? die(`${key}: this release names no origin: give it a domain`)
    },
    async fetch(path: unknown, init: unknown = {}): Promise<{ status: number; body: unknown }> {
      if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
        throw new Error(`sink.fetch path must begin with one '/', got ${JSON.stringify(path)}`)
      }
      const { method: asking = 'GET', body: requested, headers: asked, timeoutMs } = (init ?? {}) as { method?: unknown; body?: unknown; headers?: unknown; timeoutMs?: unknown }
      // A body naming no tier takes the deployment's (tieredBody), as the node airlock sends it.
      const body = spec.target.kind === 'tsbifrost' ? tieredBody(spec.declaration.handler, spec.target.tier, requested) : requested
      const method = sinkMethod(asking, body)
      // Taken at the call, before any await, as the container's cage takes
      // them when it posts the call: a later change to the handler's object
      // reaches no call already asked.
      const own = sinkHeaders(asked, spec.declaration.credential ? [spec.declaration.credential.header] : [])
      let payload: string | Uint8Array<ArrayBuffer> | undefined
      let contentType = spec.declaration.contentType ?? 'application/json'
      if (body !== undefined) {
        if (contentType === MULTIPART) {
          const encoded = await multipartBody(body, (blobKey) => contentBlob(cfg.blobs, blobKey))
          contentType = encoded.contentType
          payload = encoded.bytes
        } else {
          payload = encodedBody(spec.declaration.contentType, body)
        }
      }
      const headers = new Headers({
        ...own,
        // A multipart type is nothing without its boundary, which only a body has.
        ...(payload === undefined && contentType === MULTIPART ? {} : { 'content-type': contentType }),
        'Idempotency-Key': encodeURIComponent(key),
        ...credHeader,
      })
      const request = { method, headers, ...(payload !== undefined ? { body: payload } : {}) }
      // The guarantee, as the dispatcher observes it: a call starts only if,
      // a turn after its body is encoded, the handler's promise has not
      // settled and its bound has not passed; a call still encoding when
      // either happens, as one awaiting a blob, starts nothing, since the
      // object may already run the effect again. The turn lets a handler that
      // answered without awaiting this call settle first.
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (gate.over) throw new Error(`${key}: ${method} ${path} after its handler call ended`)
      const answered = await within(callTimeoutMs ?? sinkCallTimeout(timeoutMs), `${key}: ${method} ${path}`, (async () => {
        let res: Response
        if (spec.target.kind === 'tsbifrost') {
          res = await tsbifrost(new Request(`http://tsbifrost:${TSBIFROST_PORT}${path}`, request))
        } else if (spec.target.kind === 'origin') {
          res = await fetcher(new URL(path, base).href, request)
        } else {
          // A container's stub dials the class's own port, and an isolate's
          // service binding its Worker, so the URL names only the bridge. What
          // either answers is the sink's answer; what the infrastructure fails
          // at (no instance while a first deploy provisions, a port never
          // ready, a connection lost mid-flight, an isolate that threw) the
          // binding rejects, and the run errs as on an origin's transport.
          const { bridge, binding } = spec.target
          const bound = spec.target.kind === 'container'
            ? containerStub(cfg.env, binding, bridge, instance ?? die(`effect input lacks a valid instance key for bridge ${bridge}`))
            : isolateService(cfg.env, binding, bridge)
          res = await bound.fetch(new Request(`http://${bridge}${path}`, request))
        }
        return { status: res.status, text: await res.text() }
      })())
      let parsed: unknown = answered.text
      try {
        parsed = JSON.parse(answered.text)
      } catch {
        // A body that is not JSON stays text, as the container's sink answers it.
      }
      return { status: answered.status, body: parsed }
    },
  }
}

/** One run of a claimed effect: reconcile where its reentry policy asks, then
 * issue. A throw is the run's error, which the object retries or settles
 * `unknown` on the effect's last attempt. */
export async function performEffect(spec: EdgeEffect, run: { key: string; entered: number; at: string; row?: Record<string, unknown>; sealed?: Record<string, string> }, input: unknown, cfg: PerformConfig = {}): Promise<Outcome> {
  const { log = console.error, handlerTimeoutMs = HANDLER_TIMEOUT_MS } = cfg
  const effect = spec.declaration
  const { key, entered } = run
  const env = extractEnv(cfg.env)
  // One sink per handler call, each closed when its call ends, as the
  // container airlock ends each call's cage.
  const reconciling: Gate = { over: false }
  const issuing: Gate = { over: false }
  const reconcileSink = makeSink(spec, key, run.at, input, cfg, env, reconciling)
  const sink = makeSink(spec, key, run.at, input, cfg, env, issuing)
  // Closed in the bound's own callback, so a blob read that lands in the same
  // moment as the bound finds it closed, and again when the call settles.
  // and the moment the handler's own promise settles, ahead of the race.
  const closing = async <T>(gate: Gate, what: string, call: () => unknown): Promise<T> => {
    const close = () => { gate.over = true }
    const handled = Promise.resolve().then(call).then((v) => (close(), v), (e) => { close(); throw e })
    try {
      return await within(handlerTimeoutMs, what, handled as Promise<T>, close)
    } finally {
      close()
    }
  }
  const { strings } = env
  const typed: Record<string, string> = {}
  if (effect.secretFields?.length) {
    // The object held the sealed values in memory; this Worker alone holds
    // the key that opens them. One the object lost, as to an eviction, is a
    // value never written: the first run fails, a later one is unknown.
    const keys = await sealKeysOf(strings)
    const opened = await openFields(keys, effect.table, String(run.row?.[effect.row[0]]), effect.secretFields, run.sealed ?? {})
    if (opened.missing) return entered > 1 ? outcome(effect, 'unknown', false) : outcome(effect, { failed: opened.missing }, false)
    Object.assign(typed, opened.values)
  }
  const secrets = { ...Object.fromEntries((effect.secrets ?? []).map(name => [name, strings[name] || die(`effect ${effect.handler}: secret ${name} is not set on this deployment`)])), ...typed }
  const stow = async (call: 'issue' | 'reconcile', answer: Answer) =>
    jsonAnswer(call, await within(handlerTimeoutMs, `${key}: storing the answer's bytes`, stowed(answer, key, cfg.blobs)))
  if (step(effect, entered) === 'reconcile') {
    if (!spec.reconcile) throw new TypeError(`effect ${effect.handler} exports no reconcile function`)
    const known = checkAnswer('reconcile', await closing(reconciling, `effect ${effect.handler}: reconcile`, () => spec.reconcile!(input, reconcileSink, secrets)))
    if (!('absent' in known)) return outcome(effect, await stow('reconcile', known), true)
  }
  const flags = cfg.flags ? await cfg.flags() : {}
  const ans = await stow('issue', checkAnswer('issue', await closing(issuing, `effect ${effect.handler}: issue`, () => spec.issue(input, sink, secrets, flags))))
  if ('failed' in ans) log(`airlock effect ${key} returned failed on attempt ${entered}: ${JSON.stringify(ans.failed)}`)
  return outcome(effect, ans, false)
}

// The dispatcher's seal key and the one a rotation replaced, imported once
// per isolate for as long as the deployment's secrets stay the same. A
// deployment is always a release: the development key is refused here.
let sealed: { from: string; keys: Promise<SealKeys> } | undefined
function sealKeysOf(strings: Record<string, string | undefined>): Promise<SealKeys> {
  const current = strings.AIRLOCK_SEAL_KEY || die('an effect reads a secret field, and AIRLOCK_SEAL_KEY is not set on this deployment')
  const previous = strings.AIRLOCK_SEAL_KEY_PREVIOUS || undefined
  const from = `${current}\n${previous ?? ''}`
  if (sealed?.from !== from) sealed = { from, keys: sealKeys(current, previous).then((keys) => refuseDevKey(keys, false)) }
  return sealed.keys
}

/** The cluster object's side of the protocol, as the dispatcher reaches it. */
export interface ClusterRuns {
  effectFlags?(): Promise<Record<string, unknown>>
  effectClaim(key: string, token: string, claimant: string, keyedRoutes?: string): Promise<ClaimedRun | null>
  effectAnswer(key: string, entered: number, answer: RunAnswer): Promise<void>
}

// The object's two calls are retried a few times on what Cloudflare marks
// retryable (an object reset, a connection lost on the way), never on a
// refusal: a lost answer would wait out the lease, and an effect that
// settles unknown on a second run would be settled unknown for nothing. A
// claim may be asked again for the same dispatch, so a lost reply costs
// nothing. An answer the object refuses while its directory loads is held
// until the run's lease would end, then fails loudly: past that the object
// may already be running it again.
const RPC_ATTEMPTS = 4
const RPC_BACKOFF_MS = 200
const LOADING = 'the data directory is loading'
const loading = (e: unknown) => e instanceof Error && e.message.includes(LOADING)
async function reaching<T>(call: () => Promise<T>, backoffMs: number, until = -Infinity, now = Date.now): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call()
    } catch (e) {
      const retryable = typeof e === 'object' && e !== null && (e as { retryable?: unknown }).retryable === true && (e as { overloaded?: unknown }).overloaded !== true
      const wait = backoffMs * 2 ** Math.min(attempt - 1, 10)
      if (loading(e) && now() + wait < until) {
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      if (!retryable || attempt >= RPC_ATTEMPTS) throw e
      await new Promise((resolve) => setTimeout(resolve, wait))
    }
  }
}

/** Runs one dispatched run end to end: a claim the object still holds, the
 * handler, the answer. A run the object has moved past is skipped unrun; an
 * effect this dispatcher does not know, as while a publish deploys the
 * object before it, is the run's error. */
export async function dispatchRun(cluster: ClusterRuns, effects: EdgeEffects, run: DispatchedRun, deployment: Deployment, bridges: EdgeBridges, cfg: Omit<PerformConfig, 'ai'> & { rpcBackoffMs?: number; now?: () => number } = {}): Promise<'answered' | 'superseded'> {
  const backoff = cfg.rpcBackoffMs ?? RPC_BACKOFF_MS
  // This delivery's own name: asked again after a lost reply, the claim it
  // made comes back; a second delivery of the same message claims nothing.
  const claimant = crypto.randomUUID()
  const routes = keyedEffectRoutes(deployment, bridges)
  const claimed = await reaching(() => cluster.effectClaim(run.key, run.token, claimant, routes), backoff)
  if (claimed === null) return 'superseded'
  const { entered } = claimed
  let answer: RunAnswer
  try {
    const handler = effects[claimed.effect] ?? die(`${run.key}: effect ${claimed.effect} is not in this dispatcher's effects.json`)
    const target = edgeTarget(deployment, claimed.effect, bridges, extractEnv(cfg.env).strings)
    // The deployment's models, its section's `ai`, as its sinks are its section's.
    answer = { outcome: await performEffect({ ...handler, target }, { key: run.key, entered, at: claimed.at, row: claimed.row, sealed: claimed.sealed }, claimed.input, { ...cfg, flags: deployment.section.flags === undefined ? undefined : () => reaching(() => cluster.effectFlags?.() ?? die('flag-enabled deployment needs effectFlags'), backoff, claimed.until, cfg.now), ai: deployment.section.ai as AiDeploymentConfig | undefined }) }
  } catch (e) {
    answer = { error: e instanceof Error ? e.message : String(e) }
  }
  await reaching(() => cluster.effectAnswer(run.key, entered, answer), backoff, claimed.until, cfg.now)
  return 'answered'
}

export function die(message: string): never {
  throw new Error(message)
}

export interface DispatcherEnv {
  CLUSTER: DurableObjectNamespace
  AI?: unknown
  BLOB_OBJECTS?: { put(key: string, bytes: Uint8Array, options: { httpMetadata: { contentType: string } }): Promise<unknown>; head(key: string): Promise<unknown>; get(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | null> }
  BLOB_URL?: string
  /** The release's origin, from its domain: a handler's sink.origin, the same
   * on every run of that release. */
  ORIGIN?: string
  /** The deployment of config.json this Worker runs as (edgeDeployment). */
  PRONTO_DEPLOYMENT?: string
  /** A bridge's container, BRIDGE_<NAME> (pronto's edge-bridges.ts). */
  [binding: `BRIDGE_${string}`]: ContainerBinding | undefined
}

/** Where an answer's bytes go: the bucket every other object is in, served by
 * the same route. */
export function imagePlane(env: DispatcherEnv): BlobStore | undefined {
  const bucket = env.BLOB_OBJECTS
  if (bucket === undefined || env.BLOB_URL === undefined) return undefined
  return {
    put: async (key, bytes, type) => { await bucket.put(key, bytes, { httpMetadata: { contentType: type } }) },
    get: async (key) => {
      const object = await bucket.get(key)
      if (object === null) throw new Error(`blob ${key} is not in the plane`)
      return new Uint8Array(await object.arrayBuffer())
    },
    url: (key) => `${env.BLOB_URL}${key}`,
  }
}

/** The dispatcher Worker: the airlock queue's consumer. Each message is one
 * run; the queue never redelivers (max_retries 0), since the object's lease
 * on the run is what dispatches it again. Each run calls the sink its
 * deployment's section names (edgeTarget). */
export function edgeDispatcher({ effects, bridges = {}, config }: { effects: EdgeEffects; bridges?: EdgeBridges; config: Config }) {
  return {
    async queue(batch: { messages: { body: unknown; ack(): void }[] }, env: DispatcherEnv): Promise<void> {
      const cluster = env.CLUSTER.get(env.CLUSTER.idFromName('cluster')) as unknown as ClusterRuns
      const deployment = edgeDeployment(config, env as unknown as Record<string, unknown>)
      await Promise.all(batch.messages.map(async (message) => {
        const run = message.body as DispatchedRun
        try {
          await dispatchRun(cluster, effects, run, deployment, bridges, { env: env as unknown as Record<string, unknown>, blobs: imagePlane(env), origin: env.ORIGIN })
        } finally {
          message.ack()
        }
      }))
    },
  }
}
