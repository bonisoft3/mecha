// Data-plane WAL emulator for PGlite (mimicking production pgoutput + mecha.txn_trace).
// Browser-safe (zero Deno/Node APIs, zero external dependencies).
// Captures exact committed row transitions into `mecha.wal_staging` via SECURITY DEFINER
// triggers (so aborted/rolled-back transactions emit nothing) and drains them right
// after commit inside `createCluster`'s serialized connection queue.
import type { PGlite } from '@electric-sql/pglite'
import { childSpan, parseTraceparent, SPAN_KIND, startTrace, type Telemetry, type TraceContext } from './telemetry.ts'

export type WalSource = 'boot' | 'crud' | 'drain' | 'clock' | 'compute' | 'direct'
export type WalOpKind = 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE'

export interface WalOp {
  seq_in_tx: number
  schema: string
  table: string
  op: WalOpKind
  pk: Record<string, unknown>
  old?: Record<string, unknown>
  new?: Record<string, unknown>
  /** Raw JSON lexemes from Postgres (preserving exact bigint/numeric values beyond Number.MAX_SAFE_INTEGER). */
  pk_json?: string
  old_json?: string
  new_json?: string
}

export function serializeWalTransaction(tx: WalTransaction): string {
  const opsJson = tx.ops.map((op) => {
    const pkPart = op.pk_json ?? JSON.stringify(op.pk)
    const oldPart = op.old_json !== undefined ? `,"old":${op.old_json}` : op.old !== undefined ? `,"old":${JSON.stringify(op.old)}` : ''
    const newPart = op.new_json !== undefined ? `,"new":${op.new_json}` : op.new !== undefined ? `,"new":${JSON.stringify(op.new)}` : ''
    return `{"seq_in_tx":${op.seq_in_tx},"schema":${JSON.stringify(op.schema)},"table":${JSON.stringify(op.table)},"op":${JSON.stringify(op.op)},"pk":${pkPart}${oldPart}${newPart}}`
  }).join(',')
  return `{"v":${tx.v},"wal_seq":${tx.wal_seq},"txid":${tx.txid},"txid8":${JSON.stringify(tx.txid8)},"traceparent":${JSON.stringify(tx.traceparent)},"clock_ms":${tx.clock_ms},"source":${JSON.stringify(tx.source)},"ops":[${opsJson}]}`
}

export interface WalTransaction {
  v: 1
  wal_seq: number
  txid: number
  txid8: string
  traceparent: string
  clock_ms: number
  source: WalSource
  ops: WalOp[]
}

export interface WalSink {
  emit: (tx: WalTransaction) => void
  flush: () => Promise<void>
  close: () => Promise<void>
}

export function createWalMemorySink(): WalSink & { transactions: WalTransaction[] } {
  const transactions: WalTransaction[] = []
  return {
    transactions,
    emit: (tx) => { transactions.push(tx) },
    flush: async () => {},
    close: async () => {},
  }
}

export interface WalCaptureConfig {
  db: PGlite
  captureRows: boolean
  wal?: WalSink
  telemetry?: Telemetry
  now: () => number
  wallNow?: () => number
  fail: (error: Error) => void
}

export interface WalCapture {
  drain: (source: WalSource, fallbackCtx?: TraceContext) => Promise<void>
  close: () => Promise<void>
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`
const literal = (s: string) => `'${s.replaceAll("'", "''")}'`

type StagingRow = {
  id: number | string
  stmt_id: number | string
  txid32: number | string
  txid8: number | string
  traceparent: string
  schema_name: string
  table_name: string
  op: WalOpKind
  pk_json: string
  old_json: string | null
  new_json: string | null
  op_count: number | string
}

function asObj(v: string | null | undefined): Record<string, unknown> | undefined {
  if (v === null || v === undefined) return undefined
  return JSON.parse(v) as Record<string, unknown>
}

export async function removeWalCapture(db: Pick<PGlite, 'query' | 'exec'>): Promise<void> {
  // Drop only root triggers owned by mecha's WAL capture functions (tgparentid = 0 cascades to partition clones).
  const prior = await db.query<{ schema: string; table: string; trigger: string }>(`
    SELECT n.nspname AS schema, c.relname AS table, t.tgname AS trigger
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE t.tgfoid = ANY(ARRAY[
      to_regprocedure('mecha.wal_capture_row()'),
      to_regprocedure('mecha.wal_capture_stmt()'),
      to_regprocedure('mecha.wal_capture_part_row()'),
      to_regprocedure('mecha.wal_capture_truncate()'),
      to_regprocedure('mecha.wal_stmt_enter()'),
      to_regprocedure('mecha.wal_stmt_exit()')
    ]::oid[]) AND t.tgparentid = 0 AND NOT t.tgisinternal
  `)
  for (const row of prior.rows) {
    await db.exec(`DROP TRIGGER ${ident(row.trigger)} ON ${ident(row.schema)}.${ident(row.table)}`)
  }
}

export async function installWalCapture(cfg: WalCaptureConfig): Promise<WalCapture> {
  const { db, captureRows, wal, telemetry, now, fail } = cfg
  const wallNow = cfg.wallNow ?? (() => Date.now())

  await db.exec(`
    CREATE SCHEMA IF NOT EXISTS mecha;
    CREATE SEQUENCE IF NOT EXISTS mecha.wal_stmt_seq;
    CREATE TABLE IF NOT EXISTS mecha.wal_staging (
      id bigserial PRIMARY KEY,
      stmt_id bigint NOT NULL DEFAULT 0,
      txid32 bigint NOT NULL,
      txid8 bigint NOT NULL,
      traceparent text NOT NULL,
      schema_name text NOT NULL,
      table_name text NOT NULL,
      op text NOT NULL,
      pk jsonb NOT NULL DEFAULT '{}'::jsonb,
      old_row jsonb,
      new_row jsonb,
      op_count integer NOT NULL DEFAULT 1
    );
    ALTER TABLE mecha.wal_staging ADD COLUMN IF NOT EXISTS stmt_id bigint NOT NULL DEFAULT 0;
  `)

  const exempt = (await db.query<{ has: boolean }>("SELECT to_regclass('mecha.rls_exempt') IS NOT NULL AS has")).rows[0].has
  if (exempt) {
    await db.exec(`
      INSERT INTO mecha.rls_exempt VALUES
        ('mecha.wal_staging', 'PGlite WAL staging: written by SECURITY DEFINER triggers')
      ON CONFLICT DO NOTHING;
    `)
  }

  const hasTxnTrace = (await db.query<{ has: boolean }>("SELECT to_regclass('mecha.txn_trace') IS NOT NULL AS has")).rows[0].has
  const markTxnSql = hasTxnTrace
    ? `INSERT INTO mecha.txn_trace (txid, traceparent) VALUES (xid8_val, tp) ON CONFLICT (txid) DO NOTHING;`
    : ''

  await db.exec(`
    CREATE OR REPLACE FUNCTION mecha.wal_traceparent() RETURNS text
      LANGUAGE sql STABLE
      SET search_path = pg_catalog
      AS $$
        SELECT coalesce(substring(
          coalesce(nullif(current_setting('mecha.traceparent', true), ''),
                   nullif(current_setting('request.headers', true), '')::json->>'traceparent')
          FROM '^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$'), '')
      $$;
  `)

  if (captureRows) {
    await db.exec(`
      CREATE OR REPLACE FUNCTION mecha.wal_stmt_enter() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          sid text := pg_catalog.nextval('mecha.wal_stmt_seq')::text;
          cur text := coalesce(nullif(pg_catalog.current_setting('mecha.wal_stmt_stack', true), ''), '');
        BEGIN
          PERFORM pg_catalog.set_config('mecha.wal_stmt_stack', CASE WHEN cur = '' THEN sid ELSE cur || ',' || sid END, true);
          RETURN NULL;
        END $$;

      CREATE OR REPLACE FUNCTION mecha.wal_stmt_exit() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          cur text := coalesce(nullif(pg_catalog.current_setting('mecha.wal_stmt_stack', true), ''), '');
          pos integer;
        BEGIN
          IF pg_catalog.strpos(cur, ',') = 0 THEN
            PERFORM pg_catalog.set_config('mecha.wal_stmt_stack', '', true);
          ELSE
            pos := pg_catalog.length(cur) - pg_catalog.strpos(pg_catalog.reverse(cur), ',') + 1;
            PERFORM pg_catalog.set_config('mecha.wal_stmt_stack', pg_catalog.substr(cur, 1, pos - 1), true);
          END IF;
          RETURN NULL;
        END $$;

      CREATE OR REPLACE FUNCTION mecha.wal_stmt_current() RETURNS bigint
        LANGUAGE sql STABLE
        SET search_path = pg_catalog
        AS $$
          SELECT coalesce(
            nullif(
              pg_catalog.split_part(
                pg_catalog.current_setting('mecha.wal_stmt_stack', true),
                ',',
                pg_catalog.array_length(pg_catalog.string_to_array(pg_catalog.current_setting('mecha.wal_stmt_stack', true), ','), 1)
              ),
              ''
            )::bigint,
            0
          )
        $$;

      CREATE OR REPLACE FUNCTION mecha.wal_capture_row() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          r jsonb;
          old_r jsonb;
          new_r jsonb;
          pk_obj jsonb := '{}'::jsonb;
          c text;
          xid8_val bigint := pg_current_xact_id()::text::bigint;
          xid32_val bigint := pg_current_xact_id()::xid::text::bigint;
          tp text := mecha.wal_traceparent();
        BEGIN
          ${markTxnSql}
          IF TG_OP = 'INSERT' THEN
            new_r := to_jsonb(NEW);
            r := new_r;
          ELSIF TG_OP = 'UPDATE' THEN
            old_r := to_jsonb(OLD);
            new_r := to_jsonb(NEW);
            r := new_r;
          ELSE
            old_r := to_jsonb(OLD);
            r := old_r;
          END IF;
          IF TG_NARGS > 0 THEN
            FOREACH c IN ARRAY TG_ARGV LOOP
              pk_obj := pk_obj || jsonb_build_object(c, r -> c);
            END LOOP;
          END IF;
          INSERT INTO mecha.wal_staging (stmt_id, txid32, txid8, traceparent, schema_name, table_name, op, pk, old_row, new_row, op_count)
            VALUES (mecha.wal_stmt_current(), xid32_val, xid8_val, tp, TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, pk_obj, old_r, new_r, 1);
          RETURN NULL;
        END $$;

      CREATE OR REPLACE FUNCTION mecha.wal_capture_truncate() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          xid8_val bigint := pg_current_xact_id()::text::bigint;
          xid32_val bigint := pg_current_xact_id()::xid::text::bigint;
          tp text := mecha.wal_traceparent();
        BEGIN
          ${markTxnSql}
          INSERT INTO mecha.wal_staging (stmt_id, txid32, txid8, traceparent, schema_name, table_name, op, pk, old_row, new_row, op_count)
            VALUES (mecha.wal_stmt_current(), xid32_val, xid8_val, tp, TG_TABLE_SCHEMA, TG_TABLE_NAME, 'TRUNCATE', '{}'::jsonb, NULL, NULL, 0);
          RETURN NULL;
        END $$;
    `)
  } else {
    await db.exec(`
      CREATE OR REPLACE FUNCTION mecha.wal_capture_stmt() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          n integer := 0;
          xid8_val bigint := pg_current_xact_id()::text::bigint;
          xid32_val bigint := pg_current_xact_id()::xid::text::bigint;
          tp text := mecha.wal_traceparent();
        BEGIN
          IF TG_OP <> 'TRUNCATE' THEN
            SELECT count(*) INTO n FROM wal_rows;
            IF n = 0 THEN RETURN NULL; END IF;
          END IF;
          ${markTxnSql}
          INSERT INTO mecha.wal_staging (txid32, txid8, traceparent, schema_name, table_name, op, pk, old_row, new_row, op_count)
            VALUES (xid32_val, xid8_val, tp, TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, '{}'::jsonb, NULL, NULL, n);
          RETURN NULL;
        END $$;

      CREATE OR REPLACE FUNCTION mecha.wal_capture_part_row() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER
        SET search_path = pg_catalog
        AS $$
        DECLARE
          xid8_val bigint := pg_current_xact_id()::text::bigint;
          xid32_val bigint := pg_current_xact_id()::xid::text::bigint;
          tp text := mecha.wal_traceparent();
        BEGIN
          ${markTxnSql}
          INSERT INTO mecha.wal_staging (txid32, txid8, traceparent, schema_name, table_name, op, pk, old_row, new_row, op_count)
            VALUES (xid32_val, xid8_val, tp, TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP, '{}'::jsonb, NULL, NULL, 1);
          RETURN NULL;
        END $$;
    `)
  }

  await removeWalCapture(db)

  // Trigger names begin with `!wal_capture_` (ASCII '!' = 0x21) so PostgreSQL runs our AFTER
  // triggers before application AFTER triggers that may execute nested mutations on the same row.
  const tables = await db.query<{ oid: string | number; relname: string; relkind: string; relispartition: boolean }>(`
    SELECT c.oid::bigint AS oid, c.relname, c.relkind, c.relispartition
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
    ORDER BY c.relname
  `)
  for (const { oid, relname, relkind, relispartition } of tables.rows) {
    if (captureRows) {
      if (!relispartition) {
        const pks = await db.query<{ attname: string }>(
          `SELECT a.attname FROM pg_index i
           JOIN LATERAL unnest(i.indkey::int2[]) WITH ORDINALITY AS k(attnum, ord) ON k.ord <= i.indnkeyatts
           JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
           WHERE i.indrelid = $1::oid AND i.indisprimary ORDER BY k.ord`,
          [Number(oid)],
        )
        const pkArgs = pks.rows.map((r) => literal(r.attname)).join(', ')
        await db.exec(`
          CREATE TRIGGER ${ident('!wal_capture_row')} AFTER INSERT OR UPDATE OR DELETE ON public.${ident(relname)}
            FOR EACH ROW EXECUTE FUNCTION mecha.wal_capture_row(${pkArgs});
        `)
      }
      // Statement triggers are not cloned onto leaf partitions, so install statement enter/exit and TRUNCATE on both parents and leaves.
      await db.exec(`
        CREATE TRIGGER ${ident('!wal_stmt_enter')} BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.${ident(relname)}
          FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_stmt_enter();
        CREATE TRIGGER ${ident('~wal_stmt_exit')} AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON public.${ident(relname)}
          FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_stmt_exit();
        CREATE TRIGGER ${ident('!wal_capture_truncate')} AFTER TRUNCATE ON public.${ident(relname)}
          FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_capture_truncate();
      `)
    } else if (relkind === 'p' && !relispartition) {
      await db.exec(`
        CREATE TRIGGER ${ident('!wal_capture_part_row')} AFTER INSERT OR UPDATE OR DELETE ON public.${ident(relname)}
          FOR EACH ROW EXECUTE FUNCTION mecha.wal_capture_part_row();
        CREATE TRIGGER ${ident('!wal_capture_truncate')} AFTER TRUNCATE ON public.${ident(relname)}
          FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_capture_stmt();
      `)
    } else if (relispartition) {
      // Leaf row mutations are captured by the parent's cloned !wal_capture_part_row trigger; direct leaf TRUNCATE needs its own trigger.
      await db.exec(`
        CREATE TRIGGER ${ident('!wal_capture_truncate')} AFTER TRUNCATE ON public.${ident(relname)}
          FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_capture_stmt();
      `)
    } else {
      for (const op of ['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE']) {
        const transition = op === 'TRUNCATE' ? '' : `REFERENCING ${op === 'DELETE' ? 'OLD' : 'NEW'} TABLE AS wal_rows`
        await db.exec(`
          CREATE TRIGGER ${ident('!wal_capture_' + op.toLowerCase())} AFTER ${op} ON public.${ident(relname)} ${transition}
            FOR EACH STATEMENT EXECUTE FUNCTION mecha.wal_capture_stmt();
        `)
      }
    }
  }

  const cmpBig = (a: number | string, b: number | string) => {
    const ba = BigInt(a)
    const bb = BigInt(b)
    return ba < bb ? -1 : ba > bb ? 1 : 0
  }

  let walSeq = 0
  let broken: Error | null = null

  async function drain(source: WalSource, fallbackCtx?: TraceContext): Promise<void> {
    if (broken) throw broken
    try {
      const { rows } = await db.query<StagingRow>(
        `DELETE FROM mecha.wal_staging
         RETURNING id, stmt_id, txid32, txid8, traceparent, schema_name, table_name, op, pk::text AS pk_json, old_row::text AS old_json, new_row::text AS new_json, op_count`,
      )
      if (rows.length === 0) return
      rows.sort((a, b) => cmpBig(a.id, b.id))

      const grouped = new Map<string, StagingRow[]>()
      for (const r of rows) {
        const k = String(r.txid8)
        const list = grouped.get(k)
        if (list) list.push(r)
        else grouped.set(k, [r])
      }

      for (const [txid8, group] of grouped) {
        group.sort((a, b) => cmpBig(a.stmt_id, b.stmt_id) || cmpBig(a.id, b.id))
        const first = group[0]
        const txid = Number(first.txid32)
        const tp = first.traceparent || fallbackCtx?.traceparent || ''
        const parsed = parseTraceparent(tp)
        const ctx = parsed
          ? childSpan(parsed)
          : (fallbackCtx ? childSpan(fallbackCtx) : startTrace())
        const clockMs = now()
        const wallMs = wallNow()

        if (wal && captureRows) {
          const ops: WalOp[] = group.map((r, idx) => ({
            seq_in_tx: idx + 1,
            schema: r.schema_name,
            table: r.table_name,
            op: r.op,
            pk: asObj(r.pk_json) ?? {},
            pk_json: r.pk_json,
            ...(r.old_json !== null ? { old: asObj(r.old_json), old_json: r.old_json } : {}),
            ...(r.new_json !== null ? { new: asObj(r.new_json), new_json: r.new_json } : {}),
          }))
          wal.emit({
            v: 1,
            wal_seq: ++walSeq,
            txid,
            txid8,
            traceparent: tp,
            clock_ms: clockMs,
            source,
            ops,
          })
        }

        if (telemetry) {
          telemetry.rememberTx(txid, ctx)
          const touched = [...new Set(group.map((r) => r.table_name))]
          const opCount = group.reduce((acc, r) => acc + Number(r.op_count), 0)
          telemetry.record({
            ctx,
            name: `pg.commit ${touched.join(',')}`,
            kind: SPAN_KIND.INTERNAL,
            startClockMs: clockMs,
            endClockMs: clockMs,
            startWallMs: wallMs,
            endWallMs: wallMs,
            attributes: {
              'pronto.kind': 'tx.commit',
              'db.system.name': 'postgresql',
              'pronto.txid': txid,
              'pronto.txid8': txid8,
              'pronto.tx.source': source,
              'pronto.tables': touched,
              'pronto.tx.op_count': opCount,
              ...(tp ? { 'pronto.traceparent': tp } : {}),
            },
          })
        }
      }
    } catch (e) {
      const cause = e instanceof Error ? e : new Error(String(e))
      broken = new Error(`post-commit WAL capture failed (${source}): ${cause.message}`, { cause })
      fail(broken)
      throw broken
    }
  }

  return {
    drain,
    close: async () => {
      if (wal) {
        await wal.flush()
        await wal.close()
      }
    },
  }
}
