// An app's drains in the clusters that run no change capture: the page's
// (cluster.ts) and the Durable Object's (mecha-edge). A drain is a database
// function the cluster calls as the service role when a table it names
// changes, and the call is the whole job (pronto's #Drain): an idempotent
// batch over an absolute read, which writes its own wake tables while work
// remains and nothing when there is none. The container tier calls it from a
// stream over the change bus; here a trigger on each named table notifies, and
// the listener calls every drain whose tables changed, once per settle, as
// that stream's one-second batch does.
//
// Nothing here is durable, and the contract is why nothing need be: a call
// takes whatever is pending then, so a lost wake is a delay until the next
// change, the next tick or the next boot, and a repeated one changes nothing.
// Every drain is called once as the dispatcher installs, which is when a wake
// the last isolate heard and did not answer is recovered, as the stream's start
// is on the container tier. A failed call stays owed and is tried again after the clock's backoff,
// or at once on the next change to its tables.
//
// PGlite enforces no statement_timeout, so a call is bounded by its host: the
// platform's CPU limit at the edge, nothing in a page.
import type { PGlite } from '@electric-sql/pglite'
import { backoff } from './clock.ts'
import type { Time } from './cluster.ts'
import { SPAN_KIND, startTrace, type Telemetry, type TraceContext } from './telemetry.ts'

export interface Drain {
  name: string
  /** The tables whose change wakes it. */
  on: string[]
  /** The function, called with `body` as its named arguments. */
  call: string
  body: Record<string, boolean | number | string>
}

export interface DrainsConfig {
  db: PGlite
  drains: Drain[]
  /** The one chain every use of `db` goes through: PGlite is one connection. */
  serialize: <T>(fn: () => Promise<T>) => Promise<T>
  log: (line: string) => void
  /** The clock that decides when a batch and a retry become due. */
  time?: Time
  /** Told when the earliest retry moved — a call failed, or a failed drain
   * recovered — by a host whose timers do not outlive it (the object's
   * alarm), which reads it again from retryAt and calls retryDue when it is
   * due. Without one the dispatcher keeps the retry on its own timer. */
  retry?: () => void
  telemetry?: Telemetry
  beforeCommit?: () => Promise<void>
  onCommit?: (source: 'drain', ctx?: TraceContext) => Promise<void>
}

export interface Drains {
  /** The earliest instant a failed drain is tried again, or null. */
  retryAt: () => number | null
  /** Every failed drain whose pause is over, owed now, resolving once the
   * next pass returns where anything is owed — a fresh dispatcher's first
   * call of every drain included: what the host's timer calls. Later wakes do
   * not hold it, as idle's wait would. */
  retryDue: () => Promise<void>
  /** Resolves when no drain is owed, settling or running. */
  idle: () => Promise<void>
  /** Ends the dispatcher once a call under way returns, for a host that
   * closes the database next: no timer, listener or call outlives it. */
  stop: () => Promise<void>
}

/** The container stream's batching period. */
export const SETTLE_MS = 1000

const hostTime: Time = {
  now: () => Date.now(),
  after: (ms, fire) => {
    const timer = setTimeout(fire, ms)
    return () => clearTimeout(timer)
  },
}

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`
function refuse(message: string): never {
  throw new Error(message)
}
/** As PostgREST passes a JSON body's values to a function: untyped text,
 * which Postgres reads as the argument's own type, so `50` reaches a `text`
 * parameter as it reaches an `integer` one. */
function literal(drain: string, v: boolean | number | string): string {
  if (typeof v === 'number' && !Number.isSafeInteger(v)) refuse(`drain ${drain} passes ${v}, which is not an integer`)
  return `'${String(v).replaceAll("'", "''")}'`
}

interface State { drain: Drain; sql: string; owed: boolean; failures: number; retryAt: number | null; triggerTables: Set<string>; triggerTxids: Set<number> }

export async function createDrains(cfg: DrainsConfig): Promise<Drains> {
  const { db, serialize, log, telemetry, beforeCommit, onCommit } = cfg
  const time = cfg.time ?? hostTime
  const states: State[] = cfg.drains.map((drain) => {
    if (!IDENTIFIER.test(drain.call)) refuse(`drain ${drain.name} calls ${drain.call}, which is not a function's name`)
    // A trigger reports its table unqualified, so a qualified name never wakes.
    for (const t of drain.on) if (!IDENTIFIER.test(t)) refuse(`drain ${drain.name} names ${t}, which is not a table's name`)
    const args = Object.entries(drain.body).map(([k, v]) => {
      if (!IDENTIFIER.test(k)) refuse(`drain ${drain.name} passes ${k}, which is not an argument's name`)
      return `${ident(k)} => ${literal(drain.name, v)}`
    })
    return {
      drain,
      sql: `SELECT ${ident(drain.call)}(${args.join(', ')})`,
      owed: true,
      failures: 0,
      retryAt: null,
      triggerTables: new Set(),
      triggerTxids: new Set(),
    }
  })
  const tables = [...new Set(states.flatMap((s) => s.drain.on))]

  // Empty transition tables must not wake a queue drain's own empty UPDATE.
  await serialize(async () => {
    const installed = (await db.query<{ schema: string; table: string; trigger: string }>(`
      SELECT n.nspname AS schema, c.relname AS table, g.tgname AS trigger
      FROM pg_trigger g JOIN pg_class c ON c.oid = g.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE g.tgfoid = to_regprocedure('drain_notify()') AND NOT g.tgisinternal`)).rows
    if (tables.length === 0 && installed.length === 0) return
    const drop = installed.map(r => `DROP TRIGGER ${ident(r.trigger)} ON ${ident(r.schema)}.${ident(r.table)};`).join('\n')
    await db.exec(`CREATE OR REPLACE FUNCTION drain_notify() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF TG_OP <> 'TRUNCATE' THEN
          IF NOT EXISTS (SELECT 1 FROM changed_rows) THEN RETURN NULL; END IF;
        END IF;
        PERFORM pg_notify('drain', json_build_object('table', TG_TABLE_NAME, 'txid', pg_current_xact_id()::xid::text::bigint)::text); RETURN NULL;
      END $$;` +
      drop +
      tables.map((t) => `
        CREATE TRIGGER drain_inserted AFTER INSERT ON ${ident(t)} REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION drain_notify();
        CREATE TRIGGER drain_updated AFTER UPDATE ON ${ident(t)} REFERENCING NEW TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION drain_notify();
        CREATE TRIGGER drain_deleted AFTER DELETE ON ${ident(t)} REFERENCING OLD TABLE AS changed_rows FOR EACH STATEMENT EXECUTE FUNCTION drain_notify();
        CREATE TRIGGER drain_truncate AFTER TRUNCATE ON ${ident(t)} FOR EACH STATEMENT EXECUTE FUNCTION drain_notify();`).join('\n'))
  })
  if (states.length === 0) return { retryAt: () => null, retryDue: () => Promise.resolve(), idle: () => Promise.resolve(), stop: () => Promise.resolve() }

  let settling: (() => void) | null = null
  let retrying: (() => void) | null = null
  let busy = false
  let current: Promise<void> = Promise.resolve()
  let stopped = false
  let waiters: (() => void)[] = []
  /** Waiting for the end of the next pass. */
  let passing: (() => void)[] = []
  const quiet = () => stopped || (settling === null && !busy && !states.some((s) => s.owed))
  const wake = () => {
    for (const w of waiters) w()
    waiters = []
  }

  const settle = () => {
    if (!stopped && settling === null && !busy) settling = time.after(SETTLE_MS, () => { current = run() }, { kind: 'drain-batch' })
  }
  const retryAt = () => states.reduce<number | null>((m, s) => s.retryAt !== null && (m === null || s.retryAt < m) ? s.retryAt : m, null)
  const retryDue = (): Promise<void> => {
    for (const s of states) {
      if (s.retryAt === null || s.retryAt > time.now()) continue
      s.owed = true
      s.retryAt = null
    }
    if (stopped || (!busy && !states.some((s) => s.owed))) return Promise.resolve()
    settle()
    return new Promise((resolve) => passing.push(resolve))
  }
  const armRetry = () => {
    retrying?.()
    retrying = null
    const at = retryAt()
    if (at === null || stopped || cfg.retry) return
    // A timer may fire a little before its instant; what is not yet due is
    // armed again rather than dropped.
    retrying = time.after(Math.max(at - time.now(), 0), () => {
      retrying = null
      void retryDue()
      armRetry()
    }, { kind: 'drain-retry' })
  }

  // A call's own writes notify after its commit, while it still runs, so a
  // queue drain is owed again for the next settle until a call writes nothing.
  async function run() {
    settling = null
    busy = true
    const before = retryAt()
    const ending = passing
    passing = []
    let failed = false
    let ran = false
    for (const s of states) {
      if (stopped) break
      if (!s.owed) continue
      s.owed = false
      ran = true
      const triggerTables = [...s.triggerTables]
      const triggerTxids = [...s.triggerTxids]
      s.triggerTables.clear()
      s.triggerTxids.clear()
      const ctx = telemetry ? startTrace() : undefined
      const startClockMs = telemetry?.now()
      const startWallMs = telemetry?.wallNow()
      const attempt = s.failures + 1
      let callError: string | undefined
      let committed = false
      try {
        await serialize(async () => {
          await beforeCommit?.()
          await db.transaction(async (tx) => {
            await tx.exec(
              `SELECT set_config('request.jwt.claims', '{"role":"service"}', true); SELECT set_config('app.scopes', '', true); SET LOCAL ROLE service;` +
              (ctx ? ` SELECT set_config('mecha.traceparent', '${ctx.traceparent}', true);` : ''),
            )
            await tx.query(s.sql)
          })
          committed = true
          await onCommit?.('drain', ctx)
        })
        s.failures = 0
        s.retryAt = null
      } catch (e) {
        if (committed) {
          // SQL already committed; post-commit capture failure halted the cluster, so never retry the write.
          stopped = true
          retrying?.()
          retrying = null
          break
        }
        s.failures++
        s.retryAt = time.now() + backoff(s.failures)
        failed = true
        callError = e instanceof Error ? e.message : String(e)
        log(`drain ${s.drain.name} failed (${s.failures} in a row): ${callError}`)
      }
      if (telemetry && ctx) {
        const links: Array<{ traceId: string; spanId: string; rel: string }> = []
        const seen = new Set<string>()
        for (const txid of triggerTxids) {
          const link = telemetry.txLink(txid, 'triggers')
          if (link && !seen.has(link.spanId)) {
            seen.add(link.spanId)
            links.push(link)
          }
        }
        telemetry.record({
          ctx,
          name: `drain ${s.drain.name}`,
          kind: SPAN_KIND.INTERNAL,
          startClockMs,
          startWallMs,
          links,
          attributes: {
            'pronto.kind': 'drain.run',
            'pronto.drain.name': s.drain.name,
            'pronto.drain.call': s.drain.call,
            'pronto.drain.trigger_tables': triggerTables,
            'pronto.drain.trigger_txids': triggerTxids,
            'pronto.drain.attempt': attempt,
            ...(s.retryAt !== null ? { 'pronto.drain.retry_at_ms': s.retryAt } : {}),
          },
          ...(callError !== undefined ? { error: callError } : {}),
        })
      }
      // Resolved PGlite promises alone never admit the host's pending requests.
      await new Promise<void>(resolve => setTimeout(resolve, 0))
    }
    busy = false
    if (failed) armRetry()
    if (ran || retryAt() !== before) cfg.retry?.()
    for (const p of ending) p()
    if (states.some((s) => s.owed)) settle()
    else {
      // Asked for during this pass, with nothing left owed: no pass follows.
      for (const p of passing) p()
      passing = []
    }
    if (quiet()) wake()
  }

  const unlisten = await serialize(() => db.listen('drain', (payload: string) => {
    const parsed = payload.startsWith('{')
      ? (JSON.parse(payload) as { table: string; txid?: number | null })
      : { table: payload, txid: null }
    let woke = false
    for (const s of states) {
      if (!s.drain.on.includes(parsed.table)) continue
      s.owed = true
      s.triggerTables.add(parsed.table)
      if (parsed.txid !== null && parsed.txid !== undefined && Number.isFinite(Number(parsed.txid))) {
        s.triggerTxids.add(Number(parsed.txid))
      }
      woke = true
    }
    if (woke) settle()
  }))
  settle()

  return {
    retryAt,
    retryDue,
    idle: () => quiet() ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve)),
    stop: async () => {
      stopped = true
      settling?.()
      retrying?.()
      settling = retrying = null
      await current
      await serialize(() => unlisten())
      for (const p of passing) p()
      passing = []
      wake()
    },
  }
}
