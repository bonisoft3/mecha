// Electric's shape protocol over PGlite, for the clusters that run without
// Electric: the page's (cluster.ts) and the Durable Object's (mecha-edge). A
// per-table log is fed by triggers this installs; whoever embeds it decides who
// a request is and hands over the scopes that subject reaches.
// A shape is served whole from offset -1, or from `offset=now` with only the
// changes after it, and then by subset snapshots its client asks for: what the
// stack's Electric answers a collection synced on demand.
import {
  isSubsetWhere,
  SHAPE_FIXED_PARAMS,
  shapeWhere,
  SUBSET_LIMIT,
  SUBSET_ORDER,
  SUBSET_PARAMS,
  subsetParams,
  subsetPositions,
} from '../../services/auth/where.ts'
import { childSpan, parseTraceparent, SPAN_KIND, startTrace, type Telemetry } from './telemetry.ts'

export interface ShapesDb {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<{ rows: T[] }>
  exec(text: string): Promise<unknown>
  listen(channel: string, onNotify: (payload: string) => void): Promise<() => Promise<void>>
}

export interface ShapesConfig {
  db: ShapesDb
  /** Server tables that carry shapes. */
  tables: string[]
  schema?: Record<string, { durability?: string }>
  /** Changes to a protected row invalidate snapshots: the log is read with service privileges. */
  permissioned?: boolean
  /** The one chain every use of `db` goes through: PGlite is one connection. */
  serialize: <T>(fn: () => Promise<T>) => Promise<T>
  serializeLow?: <T>(fn: () => Promise<T>) => Promise<T>
  /** Where a failure no request can answer is raised: a change whose row
   * could not be read back, after which every read of its table is a 410. */
  fail: (error: Error) => void
  telemetry?: Telemetry
}

export type ShapeRead = ShapesDb['query']

export type LivePollResolver = (
  req: Request,
  poll: { id: string; query: string; authorization: string },
) => Promise<
  | { ok: true; reach: () => Promise<string[]>; subject?: string | null; read?: ShapeRead }
  | { ok: false; response: Response; refused?: true }
>

export interface Shapes {
  has: (table: string) => boolean
  /** Answers `/electric/v1/shape` for `subject`, who reaches `reach()`'s
   * scopes and, of a table that declares its reach (mecha.reach), the rows it
   * names for them. */
  serve: (req: Request, reach: () => Promise<string[]>, subject?: string | null, read?: ShapeRead, traceparent?: string) => Promise<Response>
  /** Batched live shape endpoint (`/electric/v1/live`), resolving each poll
   * independently and returning ready continuations together. */
  serveLive: (req: Request, resolve: LivePollResolver, traceparent?: string) => Promise<Response>
  /** The predicate a shape over `table` carries for `subject`, or null where
   * the table declares no reach and its scopes are the predicate: answered
   * then without a turn of the connection, which a public table's token
   * must not wait for. */
  reachWhere: (table: string, subject: string | null | undefined) => Promise<string | null>
  close: () => Promise<void>
}

/** Entries kept per table; a client further behind than this refetches. */
export const RETAINED = 1000

type Row = Record<string, unknown>
/** A change, numbered when its notification arrives and filled once its row
 * is read back; `message` is null until then. */
interface Entry { offset: number; message: unknown | null; scope: string | null }
interface Log {
  handle: string
  tail: number
  /** The last offset every entry up to which is filled: how far a client may
   * read the log, and the position a response reports. Entries fill in the
   * order they were numbered, through the one serialized connection, so the
   * `tail - filled` newest are the unfilled ones. */
  filled: number
  /** The highest offset evicted from `entries` by `RETAINED`. */
  trimmed: number
  entries: Entry[]
  waiters: Map<string, Set<() => void>>
  waitersAll: Set<() => void>
  schema: Record<string, { type: string; pk_index?: number; not_null?: boolean }>
  /** The primary key's columns, in the key's order. */
  pk: string[]
  /** Why a change could not be filled: the log holds a hole no read can step
   * over, so every read of the table is refused until the cluster restarts. */
  broken?: Error
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** A subset refused as Electric refuses one, a 400 whose `errors.subset` names
 * the parameter: the store takes it for a predicate the program stated wrong,
 * and any other 4xx for one a retry may answer. */
const refuse = (param: string, message: string) => json(400, { message: 'Invalid request', errors: { subset: { [param]: [message] } } })

const offsetOf = (n: number) => `${n}_0`

// A subset is spliced into SQL run as PGlite's superuser, so what reaches the
// splice is the grammar the stack's gate admits (jwt.ts): Electric refuses the
// rest itself, and here the grammar has to, or a parenthesis closed early would
// OR a predicate onto the shape's reach, and a subquery or a function would
// read any table.
const parseOffset = (s: string) => (s === '-1' ? -1 : Number(s.split('_')[0]))
const ident = (s: string) => `"${s.replaceAll('"', '""')}"`
const literal = (s: string) => `'${s.replaceAll("'", "''")}'`

export async function createShapes(cfg: ShapesConfig): Promise<Shapes> {
  const { db, serialize, serializeLow = serialize, fail, telemetry } = cfg
  const emitReset = (table: string, oldHandle: string, newHandle: string, reason: string) => {
    if (!telemetry) return
    telemetry.record({
      ctx: startTrace(),
      name: `electric.reset ${table}`,
      kind: SPAN_KIND.INTERNAL,
      attributes: {
        'pronto.kind': 'shape.reset',
        'pronto.shape.table': table,
        'pronto.shape.old_handle': oldHandle,
        'pronto.shape.new_handle': newHandle,
        'pronto.shape.reset_reason': reason,
      },
      ...(reason === 'readback_failed' ? { error: reason } : {}),
    })
  }
  const logs = new Map<string, Log>()
  const bootId = crypto.randomUUID().slice(0, 8)
  for (const table of cfg.tables) {
    // Physical server tables can invalidate live joins. A request-only view
    // has no independent changes, primary key, or notification trigger.
    if (cfg.schema?.[table]?.durability === 'server') {
      const relation = await db.query<{ relkind: string }>(
        'SELECT relkind FROM pg_class WHERE oid = $1::regclass', [table],
      )
      if (relation.rows[0]?.relkind === 'v') continue
    }
    const cols = await db.query<{ column_name: string; udt_name: string; is_nullable: string }>(
      `SELECT column_name, udt_name, is_nullable FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
      [table],
    )
    const pks = await db.query<{ attname: string }>(
      `SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = $1::regclass AND i.indisprimary ORDER BY array_position(i.indkey::int2[], a.attnum)`,
      [table],
    )
    // A shape keys every row by its primary key; a table without one has no
    // rows a client could tell apart.
    if (pks.rows.length === 0) throw new Error(`${table} carries a shape and has no primary key`)
    const pk = pks.rows.map((p) => p.attname)
    const schema: Log['schema'] = {}
    for (const c of cols.rows) {
      const at = pk.indexOf(c.column_name)
      schema[c.column_name] = { type: c.udt_name, ...(at >= 0 ? { pk_index: at } : {}), ...(c.is_nullable === 'NO' ? { not_null: true } : {}) }
    }
    logs.set(table, { handle: `${table}-${bootId}`, tail: 0, filled: 0, trimmed: 0, entries: [], waiters: new Map(), waitersAll: new Set(), schema, pk })
  }

  // The tables whose reach is one question of an edge table (mecha.reach,
  // rls.sql), each by the column that names the row the edges are of.
  const reaches = new Map<string, string>()
  const bare = (name: string) => name.replace(/^public\./, '')
  const declared = (await db.query<{ has: boolean }>("SELECT to_regclass('mecha.reach') IS NOT NULL AS has")).rows[0].has
    ? (await db.query<{ table_name: string; key_column: string; reach_table: string; members: string | null; row_type: string }>(`SELECT r.table_name, r.key_column, r.reach_table, r.members,
        (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a WHERE a.attrelid = to_regclass(r.reach_table) AND a.attname = 'row_id' AND NOT a.attisdropped) AS row_type FROM mecha.reach r`)).rows
    : []
  // What an edge's key is typed as: a table's own is read as that to meet it,
  // as mecha.reach_where reads it.
  const edgeTypes = new Map<string, string>()
  for (const r of declared) {
    if (!logs.has(bare(r.table_name))) continue
    reaches.set(bare(r.table_name), r.key_column)
    edgeTypes.set(bare(r.table_name), r.row_type)
  }
  const reachWhere = async (table: string, subject: string | null | undefined): Promise<string | null> => {
    if (!reaches.has(table)) return null
    if (!subject) return 'false'
    return (await serialize(() => db.query<{ w: string }>('SELECT mecha.reach_where($1, $2) AS w', [`public.${table}`, subject]))).rows[0].w
  }

  // The notification carries the key and the scope, not the row: pg_notify
  // caps a payload at eight kilobytes and a row need not fit. The transaction's
  // own id rides along, since a deleted row's column holds the transaction that
  // last wrote it and the client confirms a delete by the one that removed it.
  // Ids are the 32-bit xid, as Electric reports them and as the CRUD handler
  // names a write's (postgrest-js); a snapshot's bounds below are too. A row's
  // own `txid` column is the 64-bit xid8 it is ordered by, which differs from
  // the xid once the epoch moves, so no message's txids read it.
  await db.exec(`CREATE OR REPLACE FUNCTION shape_notify() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE r jsonb; k jsonb; c text; n integer;
      used integer := COALESCE(NULLIF(current_setting('mecha.shape_notifications', true), ''), '0')::integer;
      reset_key text := 'mecha.shape_reset_' || TG_RELID;
    BEGIN
      IF current_setting(reset_key, true) = 'true' THEN RETURN NULL; END IF;
      IF TG_OP <> 'TRUNCATE' THEN
        SELECT count(*) INTO n FROM (SELECT 1 FROM shape_rows LIMIT ${RETAINED} - used + 1) bounded;
        IF n = 0 THEN RETURN NULL; END IF;
      END IF;
      IF TG_OP = 'TRUNCATE' OR used + n > ${RETAINED} THEN
        PERFORM set_config(reset_key, 'true', true);
        PERFORM pg_notify('shape', json_build_object('table', TG_TABLE_NAME, 'op', 'RESET')::text);
        RETURN NULL;
      END IF;
      PERFORM set_config('mecha.shape_notifications', (used + n)::text, true);
      FOR r IN SELECT to_jsonb(t) FROM shape_rows t LOOP
        IF TG_OP = 'DELETE' THEN
          SELECT coalesce(jsonb_object_agg(kv.key, kv.value), '{}'::jsonb) INTO k
            FROM jsonb_each(r) kv
            WHERE kv.key = ANY(TG_ARGV) OR octet_length(coalesce(kv.value #>> '{}', '')) <= 200;
        ELSE
          k := '{}'::jsonb;
          FOREACH c IN ARRAY TG_ARGV LOOP k := k || jsonb_build_object(c, r -> c); END LOOP;
        END IF;
        PERFORM pg_notify('shape', json_build_object('table', TG_TABLE_NAME, 'op', TG_OP, 'key', k, 'scope', r -> 'scope_id', 'txid', pg_current_xact_id()::xid::text::bigint)::text);
      END LOOP;
      RETURN NULL;
    END $$;`)
  // An edge that appears says its row again, to whoever reaches it now. One
  // that goes while its row stays has taken a reader's reach with it, and so
  // has any change of the membership list, and so has a row moved under
  // another (`rekeyed`): nothing here says which rows a reader lost, so the
  // tables they decide start over.
  await db.exec(`CREATE OR REPLACE FUNCTION shape_reach_moved() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE dep text; rid text; kept boolean := false; n integer;
    BEGIN
      IF TG_ARGV[0] = 'rekeyed' THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM shape_gone g JOIN shape_rows n ON n.%1$I = g.%1$I WHERE n.%2$I IS DISTINCT FROM g.%2$I)', TG_ARGV[1], TG_ARGV[2]) INTO kept;
        IF kept THEN PERFORM pg_notify('shape', json_build_object('table', TG_TABLE_NAME, 'op', 'RESET')::text); END IF;
        RETURN NULL;
      ELSIF TG_ARGV[0] = 'members' OR TG_OP = 'TRUNCATE' THEN
        kept := true;
      ELSIF TG_OP <> 'INSERT' THEN
        EXECUTE format('SELECT EXISTS (SELECT 1 FROM shape_gone g JOIN %s r ON r.%I = g.row_id)', TG_ARGV[1], TG_ARGV[2]) INTO kept;
      END IF;
      IF NOT kept AND TG_OP IN ('INSERT', 'UPDATE') THEN
        SELECT count(*) INTO n FROM shape_rows;
        IF n > 200 THEN kept := true; END IF;
      END IF;
      FOR dep IN SELECT d FROM unnest(TG_ARGV[3:]) d LOOP
        IF kept THEN
          PERFORM pg_notify('shape', json_build_object('table', dep, 'op', 'RESET')::text);
        ELSIF TG_OP IN ('INSERT', 'UPDATE') THEN
          FOR rid IN SELECT DISTINCT row_id::text FROM shape_rows LOOP
            PERFORM pg_notify('shape', json_build_object('table', dep, 'op', 'REACH', 'row', rid)::text);
          END LOOP;
        END IF;
      END LOOP;
      RETURN NULL;
    END $$;`)
  const installed = await db.query<{ schema: string; table: string; trigger: string }>(`
    SELECT n.nspname AS schema, c.relname AS table, t.tgname AS trigger
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE t.tgfoid IN ('shape_notify()'::regprocedure, 'shape_reach_moved()'::regprocedure) AND NOT t.tgisinternal`)
  for (const row of installed.rows) {
    await db.exec(`DROP TRIGGER ${ident(row.trigger)} ON ${ident(row.schema)}.${ident(row.table)}`)
  }
  for (const [table, l] of logs) {
    for (const op of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      const trigger = ident('shape_notify_' + op.toLowerCase())
      const transition = op === 'TRUNCATE' ? '' : `REFERENCING ${op === 'DELETE' ? 'OLD' : 'NEW'} TABLE AS shape_rows`
      await db.exec(`CREATE TRIGGER ${trigger} AFTER ${op} ON ${ident(table)} ${transition}
        FOR EACH STATEMENT EXECUTE FUNCTION shape_notify(${l.pk.map(literal).join(', ')});`)
    }
  }

  const edges = new Map<string, { root: string; rootKey: string; deps: string[] }>()
  const lists = new Map<string, string[]>()
  for (const r of declared) {
    const dep = bare(r.table_name)
    if (!logs.has(dep)) continue
    const held = edges.get(r.reach_table) ?? { root: '', rootKey: '', deps: [] }
    held.deps.push(dep)
    // The row an edge is of is the table's that keys its reach by its own key.
    if (logs.get(dep)!.pk.length === 1 && logs.get(dep)!.pk[0] === r.key_column) Object.assign(held, { root: r.table_name, rootKey: r.key_column })
    edges.set(r.reach_table, held)
    if (r.members !== null) lists.set(r.members, [...new Set([...(lists.get(r.members) ?? []), dep])])
  }
  // The table a reach's edges are of, and every table that reach decides.
  const roots = new Map<string, string[]>()
  for (const { root, deps } of edges.values()) if (root !== '') roots.set(bare(root), deps)
  for (const [reach, { root, rootKey, deps }] of edges) {
    if (root === '') throw new Error(`${reach} names the reach of ${deps.join(', ')} and of no table by its own key`)
    const args = ['edges', root, rootKey, ...deps].map(literal).join(', ')
    await db.exec(`CREATE TRIGGER shape_reach_insert AFTER INSERT ON ${reach} REFERENCING NEW TABLE AS shape_rows FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved(${args});
      CREATE TRIGGER shape_reach_update AFTER UPDATE ON ${reach} REFERENCING OLD TABLE AS shape_gone NEW TABLE AS shape_rows FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved(${args});
      CREATE TRIGGER shape_reach_delete AFTER DELETE ON ${reach} REFERENCING OLD TABLE AS shape_gone FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved(${args});
      CREATE TRIGGER shape_reach_truncate AFTER TRUNCATE ON ${reach} FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved(${args});`)
  }
  // A row under another, by a key of one column: moved, its former readers hold it still.
  for (const [table, column] of reaches) {
    const l = logs.get(table)!
    if (l.pk.length !== 1 || l.pk[0] === column) continue
    await db.exec(`CREATE TRIGGER shape_reach_rekeyed AFTER UPDATE ON ${ident(table)} REFERENCING OLD TABLE AS shape_gone NEW TABLE AS shape_rows
      FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved('rekeyed', ${literal(l.pk[0])}, ${literal(column)});`)
  }
  for (const [members, deps] of lists) {
    const args = ['members', '', '', ...deps].map(literal).join(', ')
    for (const op of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
      await db.exec(`CREATE TRIGGER ${ident('shape_reach_' + op.toLowerCase())} AFTER ${op} ON ${members} FOR EACH STATEMENT EXECUTE FUNCTION shape_reach_moved(${args});`)
    }
  }

  // A row as Electric sends it: each value Postgres's text for it, which the
  // client parses by the column's type.
  const asText = (table: string) => {
    const cols = Object.keys(logs.get(table)!.schema)
    return `json_object(ARRAY[${cols.map(literal).join(', ')}]::text[], ARRAY[${cols.map((c) => `t.${ident(c)}::text`).join(', ')}]::text[])`
  }

  /** `txid` is the transaction that wrote the row, or null for a row no change
   * carries (a subset snapshot's, which a client would judge as a change it
   * already holds). */
  const rowMessage = (table: string, operation: string, row: Row, txid: number | null) => {
    const l = logs.get(table)!
    const headers: Record<string, unknown> = { operation, relation: ['public', table] }
    if (txid !== null) headers.txids = [txid]
    return { key: `"public"."${table}"/${l.pk.map((c) => `"${String(row[c])}"`).join('/')}`, value: row, headers }
  }

  const wake = (l: Log, scope: string | null) => {
    if (scope === null) {
      wakeAll(l)
      return
    }
    const toWake = new Set<() => void>(l.waitersAll)
    const set = l.waiters.get(scope)
    if (set) {
      for (const w of set) toWake.add(w)
    }
    for (const w of toWake) w()
  }

  const wakeAll = (l: Log) => {
    const toWake = new Set<() => void>(l.waitersAll)
    for (const set of l.waiters.values()) {
      for (const w of set) toWake.add(w)
    }
    for (const w of toWake) w()
  }

  // A change is numbered as its notification arrives, which is before any
  // request queued after the write runs: a subset snapshot taken then counts it
  // as seen. Its row is read back by its key, in the order the notifications
  // came; a row already gone by then is left to the delete that follows it.
  const resetLog = (name: string, handlePrefix: string, reason: string) => {
    const l = logs.get(name)
    if (!l) return
    const prev = l.handle
    l.handle = `${handlePrefix}-${crypto.randomUUID().slice(0, 8)}`
    l.tail = l.filled = l.trimmed = 0
    l.entries = []
    wakeAll(l)
    l.waiters.clear()
    l.waitersAll.clear()
    emitReset(name, prev, l.handle, reason)
  }

  const unlisten = await db.listen('shape', (payload: string) => {
    const said = JSON.parse(payload) as { table: string; op: string; key: Row; scope: string | null; txid: number | null; row?: string }
    const { table, op, scope, txid } = said
    if (cfg.permissioned) {
      const affected = op === 'AUTHORIZATION' ? [...logs.keys()] : [table]
      for (const name of affected) {
        resetLog(name, name, op === 'AUTHORIZATION' ? 'permissioned' : op.toLowerCase())
      }
      return
    }
    const l = logs.get(table)
    if (!l) return
    if (op === 'REACH') {
      // The rows an edge now reaches, each said again as it stands.
      const generation = l.handle
      serialize(async () => {
        if (l.handle !== generation) return
        const scoped = 'scope_id' in l.schema ? ', scope_id' : ''
        const rows = await db.query<Row>(`SELECT ${l.pk.map(ident).join(', ')}${scoped} FROM ${ident(table)} WHERE ${ident(reaches.get(table)!)}::${edgeTypes.get(table)!} = $1::${edgeTypes.get(table)!}`, [said.row])
        for (const r of rows.rows) append(l, table, 'UPDATE', Object.fromEntries(l.pk.map((c) => [c, r[c]])), (r.scope_id as string | null) ?? null, null)
      }).catch((e) => fail(e instanceof Error ? e : new Error(String(e))))
      return
    }
    // A row whose edges went with it: who read it is no longer known, and its
    // key is theirs alone, so its table and those under it start over. A row
    // that went from under one that stands is its readers' to hear of, by
    // the key that names the row above it.
    const rooted = op === 'DELETE' && roots.has(table)
    for (const reset of rooted ? roots.get(table)! : op === 'RESET' ? [table] : []) {
      resetLog(reset, table, rooted ? 'reach_lost' : 'reset')
    }
    if (rooted || op === 'RESET') return
    const under = op === 'DELETE' ? reaches.get(table) : undefined
    const key = under === undefined ? said.key : Object.fromEntries([...l.pk, under].map((c) => [c, said.key[c]]))
    append(l, table, op, key, scope, txid)
  })

  function append(l: Log, table: string, op: string, key: Row, scope: string | null, txid: number | null) {
    const generation = l.handle
    const entry: Entry = { offset: ++l.tail, message: null, scope }
    l.entries.push(entry)
    serialize(async () => {
      if (l.handle !== generation) return
      let row: Row = Object.fromEntries(Object.entries(key).map(([c, v]) => [c, v === null ? null : String(v)]))
      if (op !== 'DELETE') {
        const where = l.pk.map((c, i) => `${ident(c)} = $${i + 1}`).join(' AND ')
        const r = await db.query<{ r: Row }>(`SELECT ${asText(table)} AS r FROM ${ident(table)} t WHERE ${where}`, l.pk.map((c) => key[c]))
        if (l.handle !== generation) return
        if (r.rows.length === 0) {
          l.entries.splice(l.entries.length - (l.tail - l.filled), 1)
          l.filled = entry.offset
          wakeAll(l)
          return
        }
        row = r.rows[0].r
      }
      const operation = op === 'INSERT' ? 'insert' : op === 'UPDATE' ? 'update' : 'delete'
      const base = rowMessage(table, operation, row, txid === null ? null : Number(txid))
      entry.message = { ...base, headers: { ...base.headers, lsn: String(entry.offset), op_position: 0, last: true } }
      l.filled = entry.offset
      const trim = l.entries.length - (l.tail - l.filled) - RETAINED
      if (trim > 0) {
        l.trimmed = l.entries[trim - 1].offset
        l.entries.splice(0, trim)
      }
      wake(l, entry.scope)
    }).catch((e) => {
      if (l.handle !== generation) return
      const first = l.broken === undefined
      l.broken ??= e instanceof Error ? e : new Error(String(e))
      wakeAll(l)
      if (first) {
        emitReset(table, l.handle, l.handle, 'readback_failed')
        fail(new Error(`cluster lost a change to ${table}: ${l.broken.message}`, { cause: l.broken }))
      }
    })
  }

  /** Until the log moves, the time runs out, or the request is abandoned. */
  function waitFor(l: Log, reach: string[], ms: number, signal: AbortSignal | null): Promise<void> {
    if (signal?.aborted) return Promise.resolve()
    return new Promise((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(t)
        signal?.removeEventListener('abort', done)
        l.waitersAll.delete(done)
        for (const s of reach) {
          const set = l.waiters.get(s)
          if (set) {
            set.delete(done)
            if (set.size === 0) l.waiters.delete(s)
          }
        }
        resolve()
      }
      const t = setTimeout(done, ms)
      signal?.addEventListener('abort', done, { once: true })
      if (reach.length === 0) {
        l.waitersAll.add(done)
      } else {
        for (const s of reach) {
          let set = l.waiters.get(s)
          if (!set) {
            set = new Set()
            l.waiters.set(s, set)
          }
          set.add(done)
        }
      }
    })
  }

  async function readEdgedPending(table: string, l: Log, after: number, edged: string, subject?: string | null) {
    const upTo = l.filled
    const since = l.entries.filter((e) => e.offset > after && e.offset <= upTo)
    const named = [...new Set(since.map((e) => (e.message as { value: Row }).value[edged]).filter((v) => v !== null && v !== undefined).map(String))]
    const held = new Set(named.length === 0 || !subject ? [] : (await serialize(() => db.query<{ v: string }>(
      'SELECT mecha.reach_holds($1, $2, $3::text[]) AS v', [`public.${table}`, subject, named]))).rows.map((r) => r.v))
    return { entries: since.filter((e) => held.has(String((e.message as { value: Row }).value[edged]))), upTo }
  }

  let cursor = Date.now()
  const refetch = (l: Log) => new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }]), {
    status: 409, headers: { 'electric-handle': l.handle, 'cache-control': 'no-store', 'content-type': 'application/json' },
  })

  type ServeCapture = { table: string; handle: string; offsetFrom: string; offsetTo: string; isSubset: boolean; msgCount: number; txids: number[] }
  async function serve(req: Request, reachOf: () => Promise<string[]>, subject?: string | null, read: ShapeRead = db.query.bind(db), traceparent?: string): Promise<Response> {
    if (!telemetry) return serveInner(req, reachOf, subject, read)
    const p = new URL(req.url).searchParams
    const table = p.get('table') ?? ''
    const offset = p.get('offset') ?? '-1'
    const live = p.get('live') === 'true'
    const parsed = parseTraceparent(traceparent ?? req.headers.get('traceparent'))
    const ctx = parsed ? childSpan(parsed) : startTrace()
    const startClockMs = telemetry.now()
    const startWallMs = telemetry.wallNow()
    const cap: ServeCapture = { table, handle: p.get('handle') ?? '', offsetFrom: offset, offsetTo: offset, isSubset: false, msgCount: 0, txids: [] }
    let res: Response
    try {
      res = await serveInner(req, reachOf, subject, read, cap)
    } catch (e) {
      telemetry.record({
        ctx,
        name: `electric.shape ${table}`,
        kind: SPAN_KIND.SERVER,
        startClockMs,
        startWallMs,
        attributes: {
          'pronto.kind': 'shape.emit',
          'pronto.shape.table': table,
          'pronto.shape.offset_from': offset,
          'pronto.shape.live': live,
        },
        error: e instanceof Error ? e.message : String(e),
      })
      throw e
    }
    const links: Array<{ traceId: string; spanId: string; rel: string }> = []
    const seenSpan = new Set<string>()
    for (const txid of cap.txids) {
      const link = telemetry.txLink(txid, 'delivers')
      if (link && !seenSpan.has(link.spanId)) {
        seenSpan.add(link.spanId)
        links.push(link)
      }
    }
    telemetry.record({
      ctx,
      name: `electric.shape ${table}`,
      kind: SPAN_KIND.SERVER,
      startClockMs,
      startWallMs,
      links,
      attributes: {
        'pronto.kind': 'shape.emit',
        'pronto.shape.table': table,
        'pronto.shape.handle': res.headers.get('electric-handle') ?? cap.handle,
        'pronto.shape.offset_from': cap.offsetFrom,
        'pronto.shape.offset_to': res.headers.get('electric-offset') ?? cap.offsetTo,
        'pronto.shape.live': live,
        'pronto.shape.is_subset': cap.isSubset,
        'pronto.shape.status': res.status,
        'pronto.shape.msg_count': cap.msgCount,
        'pronto.shape.txids': cap.txids,
      },
      ...(res.status >= 400 ? { error: `HTTP ${res.status}` } : {}),
    })
    return res
  }

  async function serveInner(req: Request, reachOf: () => Promise<string[]>, subject?: string | null, read: ShapeRead = db.query.bind(db), cap?: ServeCapture): Promise<Response> {
    const p = new URL(req.url).searchParams
    const table = p.get('table') ?? ''
    const offset = p.get('offset') ?? '-1'
    const handle = p.get('handle')
    const live = p.get('live') === 'true'
    const changesOnly = p.get('log') === 'changes_only'
    const l = logs.get(table)
    if (!l) return json(400, { error: `${table} is not a shape table` })
    const edged = reaches.get(table)
    const predicate = async () => (await reachWhere(table, subject)) ?? shapeWhere(await reachOf())
    const generation = l.handle
    // A 410, which Electric's client does not retry as it does a 500: its
    // stream stops, and a subset's read fails.
    const lost = () => l.broken && json(410, { error: `${table}'s log lost a change whose row could not be read back: ${l.broken.message}` })
    const gone = lost()
    if (gone) return gone
    if (handle !== null && handle !== generation) return refetch(l)
    // Every update here carries its whole row, which is what `full` asks for.
    for (const [k, v] of Object.entries(SHAPE_FIXED_PARAMS)) {
      if (p.has(k) && p.get(k) !== v) return json(400, { error: `${k}=${p.get(k)} is not served here` })
    }
    const subset = [...p.keys()].filter((k) => k.startsWith('subset__'))
    const unknown = subset.find((k) => !SUBSET_PARAMS.has(k))
    if (unknown !== undefined) return refuse(unknown.slice('subset__'.length), `${unknown} is not served here`)
    // Electric reads a repeated parameter's last value and the stack's gate
    // refuses it, so neither is read at its first here.
    const repeated = subset.find((k, i) => subset.indexOf(k) !== i)
    if (repeated !== undefined) return refuse(repeated.slice('subset__'.length), `${repeated} repeated`)
    const base: Record<string, string> = { 'electric-handle': l.handle, 'cache-control': 'no-store', 'content-type': 'application/json' }
    const upToDate = () => ({ headers: { control: 'up-to-date', global_last_seen_lsn: String(l.filled) } })

    if (subset.length > 0) {
      if (cap) cap.isSubset = true
      return await snapshot(table, l, p, predicate, base, read, cap)
    }
    // From now, or from the start with no snapshot: no rows, only the position.
    if (offset === 'now' || (offset === '-1' && changesOnly)) {
      if (cap) cap.offsetTo = offsetOf(l.filled)
      return new Response(JSON.stringify([upToDate()]), {
        headers: { ...base, 'electric-offset': offsetOf(l.filled), 'electric-cursor': String(++cursor), 'electric-schema': JSON.stringify(l.schema), 'electric-up-to-date': 'true' },
      })
    }
    if (offset === '-1') {
      const whereClause = await predicate()
      if (l.handle !== generation) return refetch(l)
      // Snapshot visibility confirms committed deletes too, when no surviving
      // row's xmin can acknowledge the transaction after a reset.
      const { rows, seen } = await serializeLow(async () => ({
        seen: await visibility(),
        rows: (await read<{ r: Row; x: string }>(`SELECT ${asText(table)} AS r, t.xmin::text AS x FROM ${ident(table)} t WHERE ${whereClause}`)).rows,
      }))
      if (l.handle !== generation) return refetch(l)
      const msgs: unknown[] = rows.map((x) => rowMessage(table, 'insert', x.r, Number(x.x)))
      if (cap) {
        cap.msgCount = rows.length
        cap.txids = [...new Set(rows.map((x) => Number(x.x)).filter((n) => Number.isFinite(n)))]
        cap.offsetTo = offsetOf(l.filled)
      }
      msgs.push({ headers: { control: 'snapshot-end', xmin: seen.xmin, xmax: seen.xmax, xip_list: seen.xip } }, upToDate())
      return new Response(JSON.stringify(msgs), {
        headers: { ...base, 'electric-offset': offsetOf(l.filled), 'electric-cursor': String(++cursor), 'electric-schema': JSON.stringify(l.schema), 'electric-up-to-date': 'true' },
      })
    }
    const after = parseOffset(offset)
    // A client behind the retained window has missed entries nothing can
    // replay; it starts over from a snapshot.
    const expired = () => handle !== l.handle || after < l.trimmed
    if (expired()) return refetch(l)
    let reached: string[] | undefined
    // What of the log is the reader's: an entry of a scope they hold, or,
    // of a table that states its reach, a row the edges name for them now.
    const pending = async () => {
      if (edged !== undefined) return await readEdgedPending(table, l, after, edged, subject)
      const reach = reached ??= await reachOf()
      const upTo = l.filled
      const candidates = l.entries.filter((e) => e.offset > after && e.offset <= upTo && e.scope !== null)
      if (candidates.length === 0) return { entries: [], upTo }
      return { entries: candidates.filter((e) => reach.includes(e.scope!)), upTo }
    }
    let { entries, upTo } = await pending()
    if (expired()) return refetch(l)
    if (entries.length === 0 && live) {
      const reach = edged !== undefined ? [] : (reached ??= await reachOf())
      if (!l.broken && l.filled === upTo) await waitFor(l, reach, 20_000, req.signal)
      if (expired()) return refetch(l)
      const gone = lost()
      if (gone) return gone
      ;({ entries, upTo } = await pending())
      if (expired()) return refetch(l)
    }
    const headers: Record<string, string> = {
      ...base,
      'electric-offset': offsetOf(entries.length ? entries[entries.length - 1].offset : upTo),
      'electric-cursor': String(++cursor),
      'electric-up-to-date': 'true',
    }
    if (!live) headers['electric-schema'] = JSON.stringify(l.schema)
    const msgs: unknown[] = entries.map((e) => e.message)
    if (cap) {
      cap.msgCount = entries.length
      const txidSet = new Set<number>()
      for (const e of entries) {
        const m = e.message as { headers?: { txids?: number[] } } | null
        if (m?.headers?.txids) for (const t of m.headers.txids) if (Number.isFinite(t)) txidSet.add(t)
      }
      cap.txids = [...txidSet]
      cap.offsetTo = headers['electric-offset']
    }
    msgs.push(upToDate())
    return new Response(JSON.stringify(msgs), { headers })
  }

  // A subset is the shape's rows its predicate also admits, read with the
  // visibility a client needs to merge it with the log: Postgres's snapshot,
  // whose transactions a change's txid is judged against, and the first log
  // position not in it: the client retires a snapshot when a change at its
  // `database_lsn` arrives, before judging that change against it.
  const visibility = async () => (await db.query<{ xmin: string; xmax: string; xip: string[] }>(
    'SELECT pg_snapshot_xmin(s)::xid::text AS xmin, pg_snapshot_xmax(s)::xid::text AS xmax, ARRAY(SELECT pg_snapshot_xip(s)::xid::text) AS xip FROM pg_current_snapshot() s',
  )).rows[0]
  let marks = 0
  async function snapshot(table: string, l: Log, p: URLSearchParams, predicate: () => Promise<string>, base: Record<string, string>, readRows: ShapeRead, cap?: ServeCapture): Promise<Response> {
    const bound = subsetParams(p.get('subset__params'))
    if (bound === undefined) return refuse('params', `subset__params=${p.get('subset__params')} is not an object of positions to strings`)
    const where = p.get('subset__where')
    const order = p.get('subset__order_by')
    const limit = p.get('subset__limit')
    if (limit !== null && !SUBSET_LIMIT.test(limit)) return refuse('limit', `subset__limit=${limit} is not a count`)
    if (where !== null && !isSubsetWhere(where)) return refuse('where', `subset__where=${where} is not a predicate a subset may state`)
    // Bound by position: the client leaves out a null it compiled, so $n is
    // the n-th value, and a position it skipped binds null.
    const arity = Math.max(0, ...subsetPositions(where ?? ''))
    const stray = [...bound.keys()].find((n) => n > arity)
    if (stray !== undefined) return refuse('params', `subset__params binds $${stray}, which subset__where does not use`)
    const params = Array.from({ length: arity }, (_, i) => bound.get(i + 1) ?? null)
    if (order !== null && !SUBSET_ORDER.test(order)) return refuse('order_by', `subset__order_by=${order} is not a list of columns`)
    // The client moves its stream to the position a subset answers, so the
    // position is the requester's own: one past it would skip the changes in
    // between to rows outside the subset. Only a stream with no position yet
    // takes the snapshot's.
    const from = p.get('offset')
    const own = from === null || from === 'now' || from === '-1' ? null : from
    if (own !== null && !/^[0-9]+_0$/.test(own)) return refuse('offset', `offset=${own} is not a position`)
    const generation = l.handle
    const whereClause = await predicate()
    if (l.handle !== generation) return refetch(l)
    const sql = `SELECT ${asText(table)} AS r FROM ${ident(table)} t WHERE (${whereClause})` +
      (where === null ? '' : ` AND (${where})`) + (order === null ? '' : ` ORDER BY ${order}`) + (limit === null ? '' : ` LIMIT ${limit}`)
    const read = await serializeLow(async () => {
      const seen = await visibility()
      // A predicate Postgres refuses (a column it lacks, a literal its column
      // cannot hold) is the client's error; a 500 would be retried as the
      // server's. Any other failure is the server's.
      try {
        return { rows: (await readRows<{ r: Row }>(sql, params)).rows, seen: { ...seen, lsn: l.tail } }
      } catch (e) {
        const code = (e as { code?: unknown }).code
        if (typeof code === 'string' && /^(42|22)/.test(code)) return { refused: (e as Error).message }
        throw e
      }
    })
    if (l.handle !== generation) return refetch(l)
    if (read.refused !== undefined) return refuse('where', read.refused)
    const { rows, seen } = read
    const mark = ++marks
    const metadata = { xmin: seen.xmin, xmax: seen.xmax, xip_list: seen.xip, snapshot_mark: mark, database_lsn: String(seen.lsn + 1) }
    const data = rows.map((x) => {
      const m = rowMessage(table, 'insert', x.r, null)
      m.headers.snapshot_mark = mark
      return m
    })
    if (cap) {
      cap.msgCount = data.length
      cap.offsetTo = own ?? offsetOf(l.filled)
    }
    return new Response(JSON.stringify({ metadata, data }), {
      headers: { ...base, 'electric-offset': own ?? offsetOf(l.filled), 'electric-schema': JSON.stringify(l.schema), 'electric-snapshot': 'true', 'electric-up-to-date': 'true' },
    })
  }

  const LIVE_MAX_POLLS = 1024
  const LIVE_MAX_BYTES = 4 * 1024 * 1024
  const LIVE_ANSWER_BYTES = 16 * 1024 * 1024
  const LIVE_OFFSET = /^[0-9]+_([0-9]+|inf)$/
  const liveBytes = new TextEncoder()

  const isLiveContinuation = (p: URLSearchParams): boolean => {
    if (p.get('live') !== 'true') return false
    if (!LIVE_OFFSET.test(p.get('offset') ?? '')) return false
    if (!p.get('handle')) return false
    for (const k of p.keys()) if (k.startsWith('subset__') || k.endsWith('live_sse')) return false
    return true
  }

  async function readBoundedText(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
    if (body === null) return ''
    const chunks: Uint8Array[] = []
    let bytes = 0
    for await (const chunk of body) {
      bytes += chunk.byteLength
      if (bytes > limit) return null
      chunks.push(chunk)
    }
    return await new Blob(chunks as BlobPart[]).text()
  }

  async function serveLive(req: Request, resolve: LivePollResolver, traceparent?: string): Promise<Response> {
    if (req.signal.aborted) return new Response(null, { status: 499 })
    const rawText = await readBoundedText(req.body, LIVE_MAX_BYTES)
    if (req.signal.aborted) return new Response(null, { status: 499 })
    if (rawText === null) {
      return json(413, { error: `a batch is at most ${LIVE_MAX_BYTES} bytes` })
    }
    let parsedBody: unknown
    try {
      parsedBody = JSON.parse(rawText)
    } catch {
      return json(400, { error: 'live request body must be JSON' })
    }
    const rawPolls = (parsedBody as { polls?: unknown } | null)?.polls
    if (!Array.isArray(rawPolls) || rawPolls.length === 0 || rawPolls.length > LIVE_MAX_POLLS) {
      return json(400, { error: `polls must be 1 to ${LIVE_MAX_POLLS} of {id, query, authorization}` })
    }
    type Stated = {
      query: string
      authorization: string
      ids: string[]
      params: URLSearchParams
      resolved?: { reach: () => Promise<string[]>; subject?: string | null; read?: ShapeRead }
      reach?: string[]
      reachSet?: Set<string>
      checkedFilled?: number
      checkedHandle?: string
    }
    const ids = new Set<string>()
    const stated = new Map<string, Stated>()
    for (const p of rawPolls) {
      if (typeof p !== 'object' || p === null) return json(400, { error: 'invalid poll entry' })
      const { id, query, authorization = '' } = p as Record<string, unknown>
      if (typeof id !== 'string' || id.length === 0 || id.length > 64 || ids.has(id)) {
        return json(400, { error: 'poll id must be unique non-empty string' })
      }
      if (typeof query !== 'string' || typeof authorization !== 'string') {
        return json(400, { error: 'poll query and authorization must be strings' })
      }
      ids.add(id)
      const dedupeKey = `${authorization}\n${query}`
      const existing = stated.get(dedupeKey)
      if (existing) {
        existing.ids.push(id)
      } else {
        stated.set(dedupeKey, { query, authorization, ids: [id], params: new URLSearchParams(query) })
      }
    }

    type AnswerPayload = { id: string; status: number; headers: Record<string, string>; body: string; refused?: true }
    const answers: AnswerPayload[] = []
    let written = 0
    const pushAnswers = (group: Stated, res: { status: number; headers: Record<string, string>; body: string; refused?: true }): boolean => {
      const size = liveBytes.encode(res.body).byteLength
      for (const id of group.ids) {
        if (answers.length > 0 && written + size > LIVE_ANSWER_BYTES) return false
        written += size
        answers.push({ id, status: res.status, headers: res.headers, body: res.body, ...(res.refused ? { refused: true } : {}) })
      }
      return true
    }

    const admitted: Stated[] = []
    for (const group of stated.values()) {
      if (req.signal.aborted) return new Response(null, { status: 499 })
      if (!isLiveContinuation(group.params)) {
        pushAnswers(group, { status: 400, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'not a live poll' }) })
        continue
      }
      const verdict = await resolve(req, { id: group.ids[0], query: group.query, authorization: group.authorization })
      if (!verdict.ok) {
        pushAnswers(group, {
          status: verdict.response.status,
          headers: Object.fromEntries(verdict.response.headers.entries()),
          body: await verdict.response.text(),
          ...(verdict.refused ? { refused: true } : {}),
        })
        continue
      }
      group.resolved = { reach: verdict.reach, subject: verdict.subject, read: verdict.read }
      admitted.push(group)
    }
    if (req.signal.aborted) return new Response(null, { status: 499 })

    if (answers.length > 0 || admitted.length === 0) {
      return new Response(JSON.stringify({ answers }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      })
    }

    const isGroupReady = async (g: Stated): Promise<boolean> => {
      const p = g.params
      const table = p.get('table') ?? ''
      const l = logs.get(table)
      if (!l || l.broken !== undefined) return true
      const handle = p.get('handle')
      if (handle !== null && handle !== l.handle) return true
      const after = parseOffset(p.get('offset') ?? '-1')
      if (!Number.isFinite(after) || after < l.trimmed) return true
      g.checkedHandle = l.handle
      g.checkedFilled = l.filled
      if (l.filled <= after) return false
      const edged = reaches.get(table)
      if (edged !== undefined) {
        return (await readEdgedPending(table, l, after, edged, g.resolved!.subject)).entries.length > 0
      }
      const reach = g.reach ??= await g.resolved!.reach()
      const reachSet = g.reachSet ??= new Set(reach)
      return l.entries.some((e) => e.offset > after && e.offset <= l.filled && e.scope !== null && reachSet.has(e.scope))
    }

    const findReady = async (): Promise<Stated[]> => {
      const out: Stated[] = []
      for (const g of admitted) {
        if (req.signal.aborted) break
        if (await isGroupReady(g)) out.push(g)
      }
      return out
    }

    const waitStart = Date.now()
    let ready = await findReady()
    while (ready.length === 0 && !req.signal.aborted) {
      const remaining = 20_000 - (Date.now() - waitStart)
      if (remaining <= 0) break
      await new Promise<void>((resolveWait) => {
        let settled = false
        const cleanups: Array<() => void> = []
        const done = () => {
          if (settled) return
          settled = true
          clearTimeout(t)
          req.signal.removeEventListener('abort', done)
          for (const fn of cleanups) fn()
          resolveWait()
        }
        const t = setTimeout(done, remaining)
        req.signal.addEventListener('abort', done, { once: true })
        void (async () => {
          for (const g of admitted) {
            if (settled || req.signal.aborted) break
            const table = g.params.get('table') ?? ''
            const l = logs.get(table)
            if (!l || l.broken !== undefined || l.handle !== g.checkedHandle || l.filled !== g.checkedFilled) {
              done()
              return
            }
            const edged = reaches.get(table)
            if (edged !== undefined) {
              l.waitersAll.add(done)
              cleanups.push(() => { l.waitersAll.delete(done) })
              continue
            }
            const reach = g.reach ??= await g.resolved!.reach()
            if (settled || req.signal.aborted || l.broken !== undefined || l.handle !== g.checkedHandle || l.filled !== g.checkedFilled) {
              done()
              return
            }
            if (reach.length === 0) {
              l.waitersAll.add(done)
              cleanups.push(() => { l.waitersAll.delete(done) })
            } else {
              for (const s of reach) {
                let set = l.waiters.get(s)
                if (!set) {
                  set = new Set()
                  l.waiters.set(s, set)
                }
                set.add(done)
                cleanups.push(() => {
                  set!.delete(done)
                  if (set!.size === 0) l.waiters.delete(s)
                })
              }
            }
          }
          if (settled) for (const fn of cleanups) fn()
        })()
      })
      if (req.signal.aborted) break
      ready = await findReady()
    }
    if (req.signal.aborted) return new Response(null, { status: 499 })

    const toAnswer = ready.length > 0 ? ready : admitted
    for (const group of toAnswer) {
      if (req.signal.aborted) return new Response(null, { status: 499 })
      if (answers.length > 0 && written >= LIVE_ANSWER_BYTES) break
      const qp = new URLSearchParams(group.params)
      qp.set('live', 'false')
      const headers = new Headers()
      if (group.authorization) headers.set('authorization', group.authorization)
      const url = new URL(`/electric/v1/shape?${qp.toString()}`, req.url).href
      const res = await serve(
        new Request(url, { headers, signal: req.signal }),
        group.resolved!.reach,
        group.resolved!.subject,
        group.resolved!.read,
        traceparent,
      )
      const body = await res.text()
      if (!pushAnswers(group, { status: res.status, headers: Object.fromEntries(res.headers.entries()), body })) break
    }
    return new Response(JSON.stringify({ answers }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
    })
  }

  return { has: (table) => logs.has(table), serve, serveLive, reachWhere, close: unlisten }
}
