import assert from 'node:assert/strict'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { createCluster, type Time } from './cluster.ts'
import { createOtlpHttpSink, createOtlpMemorySink, createTelemetry, type ExportTraceServiceRequest, type OtlpSpan, parseTraceparent, SPAN_KIND, STATUS_CODE } from './telemetry.ts'
import { createOtlpSinkFromEndpoint } from './telemetry-deno.ts'
import { createWalMemorySink, installWalCapture, removeWalCapture, type WalSink, type WalTransaction } from './wal.ts'
import { createWalFileSink } from './wal-deno.ts'

function assertValidOtlpSpan(span: OtlpSpan) {
  assert.match(span.traceId, /^[0-9a-f]{32}$/)
  assert.match(span.spanId, /^[0-9a-f]{16}$/)
  assert.equal(typeof span.kind, 'number')
  assert.ok(([SPAN_KIND.INTERNAL, SPAN_KIND.SERVER, SPAN_KIND.CLIENT, SPAN_KIND.PRODUCER, SPAN_KIND.CONSUMER] as readonly number[]).includes(span.kind))
  if (span.status !== undefined) {
    assert.equal(typeof span.status.code, 'number')
    assert.ok(([STATUS_CODE.UNSET, STATUS_CODE.OK, STATUS_CODE.ERROR] as readonly number[]).includes(span.status.code))
  }
  assert.match(span.startTimeUnixNano, /^[0-9]+$/)
  assert.match(span.endTimeUnixNano, /^[0-9]+$/)
}

const rls = await Deno.readTextFile(new URL('../../services/database/rls/rls.sql', import.meta.url))

function attr(span: OtlpSpan, key: string): unknown {
  const kv = span.attributes.find((a) => a.key === key)
  if (!kv) return undefined
  if ('stringValue' in kv.value) return kv.value.stringValue
  if ('intValue' in kv.value) return Number(kv.value.intValue)
  if ('doubleValue' in kv.value) return kv.value.doubleValue
  if ('boolValue' in kv.value) return kv.value.boolValue
  return kv.value.arrayValue.values.map((v) =>
    'stringValue' in v ? v.stringValue : 'intValue' in v ? Number(v.intValue) : 'boolValue' in v ? v.boolValue : v
  )
}

function fakeClock(startMs: number) {
  let nowMs = startMs
  const waits: Array<{ at: number; fire: () => void; cancelled: boolean }> = []
  const time: Time = {
    now: () => nowMs,
    after: (ms, fire) => {
      const w = { at: nowMs + ms, fire, cancelled: false }
      waits.push(w)
      return () => { w.cancelled = true }
    },
  }
  const advance = async (ms: number) => {
    nowMs += ms
    for (;;) {
      const idx = waits.findIndex((w) => !w.cancelled && w.at <= nowMs)
      if (idx < 0) break
      const w = waits[idx]
      w.cancelled = true
      w.fire()
      await new Promise((r) => setTimeout(r, 20))
    }
  }
  return { time, advance, now: () => nowMs }
}

const schema = `
  CREATE TABLE app_user (id uuid PRIMARY KEY, handle text NOT NULL);
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE app_user NOLOGIN;
  CREATE ROLE service NOLOGIN;
  CREATE TABLE account (
    id text PRIMARY KEY,
    balance int NOT NULL CHECK (balance >= -100),
    scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
  );
  CREATE TABLE audit_entry (
    id text PRIMARY KEY,
    account_id text NOT NULL,
    scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
  );
  CREATE FUNCTION sync_audit() RETURNS void LANGUAGE plpgsql AS $$
  BEGIN
    INSERT INTO audit_entry (id, account_id)
      SELECT 'audit-' || id, id FROM account
      ON CONFLICT (id) DO NOTHING;
  END $$;
  GRANT USAGE ON SCHEMA public TO app_user, service;
  GRANT SELECT, INSERT, UPDATE, DELETE ON account, audit_entry TO app_user, service;
  GRANT EXECUTE ON FUNCTION sync_audit() TO service;
`

Deno.test('W3C traceparent propagates into mecha.txn_trace and links OTLP file + WAL JSONL cleanly', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'mecha-otlp-file-' })
  const otlpPath = path.join(dir, 'traces.otlp.jsonl')
  const walPath = path.join(dir, 'wal.ndjson')
  const db = await PGlite.create()
  const clock = fakeClock(1_700_000_000_000)

  const sink = createOtlpSinkFromEndpoint(pathToFileURL(otlpPath).href, 'test-service')
  const telemetry = createTelemetry(sink, { now: clock.now })
  const wal = createWalFileSink(walPath)

  try {
    const cluster = await createCluster({
      db,
      sql: [rls, schema],
      tables: ['account', 'audit_entry'],
      drains: [{ name: 'sync_audit', on: ['account'], call: 'sync_audit', body: {} }],
      clock: 'disabled',
      time: clock.time,
      telemetry,
      wal,
      seed: 'deterministic-test-seed',
      log: console.error,
      fail: (e) => { throw e },
    })

    const incomingTrace = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
    const res1 = await cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'return=representation', traceparent: incomingTrace },
      body: JSON.stringify({ id: 'a1', balance: 50 }),
    }))
    assert.equal(res1.status, 201)
    const txid1 = Number(res1.headers.get('x-txid'))
    assert.ok(Number.isFinite(txid1) && txid1 > 0)
    const respTp = parseTraceparent(res1.headers.get('traceparent'))
    assert.ok(respTp)
    assert.equal(respTp.traceId, '4bf92f3577b34da6a3ce929d0e0e4736')

    // Rolled-back transaction must leave zero WAL / txn_trace / tx.commit records.
    const badRes = await cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'bad', balance: -500 }),
    }))
    assert.equal(badRes.status, 400)

    // Advance virtual clock across drain SETTLE_MS = 1000 and let drain complete.
    await clock.advance(1100)
    await cluster.drains.idle()

    // Read shape stream to capture shape.emit with link back to tx.commit.
    const shapeRes = await cluster.handle(new Request('http://cluster.local/electric/v1/shape?table=account&offset=-1'))
    assert.equal(shapeRes.status, 200)
    await shapeRes.body?.cancel()

    const txnTrace = (await db.query<{ txid: string; traceparent: string }>('SELECT txid::text, traceparent FROM mecha.txn_trace ORDER BY txid')).rows
    await cluster.stop()

    const otlpLines = (await Deno.readTextFile(otlpPath)).trim().split('\n').filter(Boolean)
    const requests = otlpLines.map((l) => JSON.parse(l) as ExportTraceServiceRequest)
    const spans = requests.flatMap((r) => r.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)))

    // Monotonic pronto.seq with zero gaps & conforming OTLP numeric enums.
    const seqs = spans.map((s) => attr(s, 'pronto.seq') as number)
    assert.ok(seqs.length >= 6)
    seqs.forEach((s, i) => assert.equal(s, i + 1))
    for (const s of spans) assertValidOtlpSpan(s)

    // OTLP spans must not leak row values.
    for (const s of spans) {
      assert.equal(JSON.stringify(s).includes('old_row'), false)
      assert.equal(JSON.stringify(s).includes('new_row'), false)
    }

    // Parse WAL NDJSON.
    const walLines = (await Deno.readTextFile(walPath)).trim().split('\n').filter(Boolean)
    const walTxs = walLines.map((l) => JSON.parse(l) as WalTransaction)
    assert.equal(walTxs.some((w) => w.source === 'boot' && w.ops.some((o) => o.table === 'app_user')), true)

    const a1Wal = walTxs.find((w) => w.source === 'crud' && w.ops.some((o) => o.table === 'account'))
    assert.ok(a1Wal)
    assert.equal(a1Wal.txid, txid1)
    assert.equal(a1Wal.ops[0].op, 'INSERT')
    assert.deepEqual(a1Wal.ops[0].pk, { id: 'a1' })
    assert.equal((a1Wal.ops[0].new as { balance: number }).balance, 50)
    assert.equal(walTxs.some((w) => JSON.stringify(w.ops).includes('"bad"')), false, 'rolled-back write must not enter WAL')

    // Bijection between mecha.txn_trace, WAL txid8, and OTLP tx.commit spans.
    const otlpCommits = spans.filter((s) => attr(s, 'pronto.kind') === 'tx.commit')
    assert.deepEqual(
      otlpCommits.map((s) => String(attr(s, 'pronto.txid8'))),
      walTxs.map((w) => w.txid8),
    )
    assert.deepEqual(
      txnTrace.map((r) => r.txid),
      walTxs.map((w) => w.txid8).sort((a, b) => Number(BigInt(a) - BigInt(b))),
    )

    // Verify incoming HTTP -> tx.commit parent-child tree & drain.run async link.
    const postHttpSpan = spans.find((s) => attr(s, 'pronto.kind') === 'http' && attr(s, 'url.path') === '/crud/account' && attr(s, 'http.response.status_code') === 201)!
    const commit1Span = otlpCommits.find((s) => attr(s, 'pronto.txid') === txid1)!
    assert.equal(commit1Span.traceId, '4bf92f3577b34da6a3ce929d0e0e4736')
    assert.equal(commit1Span.parentSpanId, postHttpSpan.spanId)

    const drainSpan = spans.find((s) => attr(s, 'pronto.kind') === 'drain.run' && attr(s, 'pronto.drain.name') === 'sync_audit' && ((attr(s, 'pronto.drain.trigger_txids') as number[]) ?? []).includes(txid1))!
    assert.ok(drainSpan, 'expected drain.run span triggered by txid1')
    assert.ok(drainSpan.links?.some((l) => l.spanId === commit1Span.spanId && l.traceId === commit1Span.traceId))

    const shapeSpan = spans.find((s) => attr(s, 'pronto.kind') === 'shape.emit' && attr(s, 'pronto.shape.table') === 'account')!
    assert.ok(shapeSpan.links?.some((l) => l.spanId === commit1Span.spanId && l.traceId === commit1Span.traceId))
  } finally {
    await db.close()
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('WAL preserves rapid intermediate row transitions without coalescing or dropping', async () => {
  const db = await PGlite.create()
  const clock = fakeClock(1_700_000_010_000)
  const wal = createWalMemorySink()
  try {
    const cluster = await createCluster({
      db,
      sql: [rls, schema],
      tables: ['account'],
      clock: 'disabled',
      time: clock.time,
      wal,
      log: console.error,
      fail: (e) => { throw e },
    })

    const post = (body: Record<string, unknown>) =>
      cluster.handle(new Request('http://cluster.local/crud/account', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }))
    const patch = (id: string, balance: number) =>
      cluster.handle(new Request(`http://cluster.local/crud/account?id=eq.${id}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ balance }),
      }))
    const del = (id: string) =>
      cluster.handle(new Request(`http://cluster.local/crud/account?id=eq.${id}`, { method: 'DELETE' }))

    assert.equal((await post({ id: 'b1', balance: 5 })).status, 201)
    const p1 = patch('b1', -2)
    await Promise.resolve()
    const p2 = patch('b1', 8)
    assert.equal((await p1).status, 204)
    assert.equal((await p2).status, 204)
    const pi = post({ id: 'temp', balance: 1 })
    await Promise.resolve()
    const pd = del('temp')
    assert.equal((await pi).status, 201)
    assert.equal((await pd).status, 204)

    await cluster.stop()

    const crudOps = wal.transactions.filter((t) => t.source === 'crud').flatMap((t) => t.ops)
    assert.equal(crudOps.length, 5)
    assert.equal(crudOps[0].op, 'INSERT')
    assert.equal((crudOps[0].new as { balance: number }).balance, 5)
    assert.equal(crudOps[1].op, 'UPDATE')
    assert.equal((crudOps[1].old as { balance: number }).balance, 5)
    assert.equal((crudOps[1].new as { balance: number }).balance, -2)
    assert.equal(crudOps[2].op, 'UPDATE')
    assert.equal((crudOps[2].old as { balance: number }).balance, -2)
    assert.equal((crudOps[2].new as { balance: number }).balance, 8)
    assert.equal(crudOps[3].op, 'INSERT')
    assert.deepEqual(crudOps[3].pk, { id: 'temp' })
    assert.equal(crudOps[4].op, 'DELETE')
    assert.deepEqual(crudOps[4].pk, { id: 'temp' })
  } finally {
    await db.close()
  }
})

Deno.test('OTLP HTTP sink batches to collector and emits ledger.gap on overflow without failing requests', async () => {
  const received: ExportTraceServiceRequest[] = []
  const ac = new AbortController()
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', signal: ac.signal, onListen: () => {} }, async (req) => {
    received.push(await req.json() as ExportTraceServiceRequest)
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })

  try {
    const port = (server.addr as Deno.NetAddr).port
    const sink = createOtlpHttpSink(`http://127.0.0.1:${port}`, {
      serviceName: 'gap-test',
      maxQueue: 2,
      batchSize: 10,
      flushMs: 60_000,
    })
    const telemetry = createTelemetry(sink)
    for (let i = 0; i < 5; i++) {
      telemetry.record({
        ctx: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: String(i + 1).padStart(16, '0'), flags: '01', traceparent: `00-4bf92f3577b34da6a3ce929d0e0e4736-${String(i + 1).padStart(16, '0')}-01` },
        name: `op-${i}`,
      })
    }
    await telemetry.flush()
    await telemetry.close()

    const spans = received.flatMap((r) => r.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)))
    const gap = spans.find((s) => attr(s, 'pronto.kind') === 'ledger.gap')
    assert.ok(gap, 'expected ledger.gap span after queue overflow')
    assertValidOtlpSpan(gap)
    assert.equal(gap.status?.code, STATUS_CODE.ERROR)
    assert.equal(attr(gap, 'pronto.gap.from_seq'), 3)
    assert.equal(attr(gap, 'pronto.gap.to_seq'), 5)
    assert.equal(attr(gap, 'pronto.gap.count'), 3)
  } finally {
    ac.abort()
    await server.finished
  }
})

Deno.test('WAL preserves bigint keys > MAX_SAFE_INTEGER, keeps app wal_capture_* triggers, and handles partitioned tables in both modes', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'mecha-wal-bigint-' })
  const walPath = path.join(dir, 'wal.ndjson')
  const partSql = `
    ${schema}
    CREATE TABLE big_item (
      id bigint PRIMARY KEY,
      label text NOT NULL,
      scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON big_item TO app_user, service;

    CREATE TABLE trigger_log (note text NOT NULL);
    GRANT SELECT, INSERT ON trigger_log TO app_user, service;
    CREATE FUNCTION app_wal_custom_fn() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
    BEGIN
      INSERT INTO trigger_log (note) VALUES (NEW.id);
      RETURN NEW;
    END $$;
    CREATE TRIGGER wal_capture_custom AFTER INSERT ON account
      FOR EACH ROW EXECUTE FUNCTION app_wal_custom_fn();

    CREATE TABLE "OrderHistory" (
      id text PRIMARY KEY,
      qty int NOT NULL,
      scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON "OrderHistory" TO app_user, service;

    CREATE TABLE nested_row (
      id text PRIMARY KEY,
      val text NOT NULL,
      scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON nested_row TO app_user, service;
    CREATE FUNCTION a_touch_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE nested_row SET val = 'touched' WHERE id = NEW.id;
      RETURN NULL;
    END $$;
    CREATE TRIGGER a_touch AFTER INSERT ON nested_row FOR EACH ROW EXECUTE FUNCTION a_touch_fn();

    CREATE TABLE partitioned_ev (
      id int NOT NULL,
      bucket int NOT NULL,
      scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL,
      PRIMARY KEY (id, bucket)
    ) PARTITION BY RANGE (bucket);
    CREATE TABLE partitioned_ev_0 PARTITION OF partitioned_ev FOR VALUES FROM (0) TO (10);
    GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON partitioned_ev, partitioned_ev_0 TO app_user, service;
  `

  // Mode A: captureRows = true (WAL sink active)
  const db1 = await PGlite.create()
  try {
    const wal = createWalFileSink(walPath)
    const cluster = await createCluster({
      db: db1, sql: [rls, partSql], tables: ['big_item', 'account'], clock: 'disabled', wal,
      log: console.error, fail: (e) => { throw e },
    })

    // Re-installing capture over a partitioned schema must not fail dropping cloned leaf triggers.
    const reinstall = await installWalCapture({ db: db1, captureRows: true, wal: createWalMemorySink(), now: () => 0, fail: (e) => { throw e } })
    await reinstall.close()

    const bigRes = await cluster.handle(new Request('http://cluster.local/crud/big_item', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '9007199254740993', label: 'exact' }),
    }))
    assert.equal(bigRes.status, 201)

    const ohRes = await cluster.handle(new Request('http://cluster.local/crud/OrderHistory', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'oh-1', qty: 4 }),
    }))
    assert.equal(ohRes.status, 201)

    const nestedRes = await cluster.handle(new Request('http://cluster.local/crud/nested_row', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'nr-1', val: 'initial' }),
    }))
    assert.equal(nestedRes.status, 201)

    const acctRes = await cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'custom-trig', balance: 1 }),
    }))
    assert.equal(acctRes.status, 201, await acctRes.clone().text())

    assert.equal((await cluster.handle(new Request('http://cluster.local/crud/partitioned_ev', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 7, bucket: 3 }),
    }))).status, 201)

    // Direct truncation of leaf partition must be captured.
    await db1.exec('TRUNCATE partitioned_ev_0')

    assert.deepEqual((await db1.query('SELECT note FROM trigger_log')).rows, [{ note: 'custom-trig' }])
    await cluster.stop()

    const walRaw = await Deno.readTextFile(walPath)
    assert.equal(walRaw.includes('9007199254740993'), true, `expected verbatim bigint lexeme in WAL:\n${walRaw}`)
    assert.equal(walRaw.includes('9007199254740992'), false, `bigint precision lost in WAL:\n${walRaw}`)
    const lines = walRaw.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as WalTransaction)
    assert.equal(lines.some((w) => w.ops.some((o) => o.table === 'partitioned_ev_0' && o.op === 'INSERT')), true)
    assert.equal(lines.some((w) => w.ops.some((o) => o.table === 'partitioned_ev_0' && o.op === 'TRUNCATE')), true)
    assert.equal(lines.some((w) => w.ops.some((o) => o.table === 'OrderHistory' && o.op === 'INSERT')), true)

    // Fold WAL ops on nested_row sequentially and verify final folded state matches committed DB row.
    const nestedOps = lines.flatMap((w) => w.ops).filter((o) => o.table === 'nested_row')
    assert.deepEqual(nestedOps.map((o) => o.op), ['INSERT', 'UPDATE'])
    const folded = new Map<string, Record<string, unknown>>()
    for (const op of nestedOps) {
      const k = String(op.pk.id)
      if (op.op === 'INSERT' || op.op === 'UPDATE') folded.set(k, op.new!)
      else if (op.op === 'DELETE') folded.delete(k)
    }
    const dbNested = (await db1.query<{ id: string; val: string }>('SELECT id, val FROM nested_row WHERE id = $1', ['nr-1'])).rows[0]
    assert.deepEqual(folded.get('nr-1')?.val, dbNested.val)
  } finally {
    await db1.close()
    await Deno.remove(dir, { recursive: true })
  }

  // Mode B: captureRows = false (OTLP-only metadata mode over partitioned table + direct vs crud provenance)
  const db2 = await PGlite.create()
  try {
    const sink = createOtlpMemorySink()
    const telemetry = createTelemetry(sink)
    const cluster = await createCluster({
      db: db2, sql: [rls, partSql], tables: ['account'], clock: 'disabled', telemetry,
      log: console.error, fail: (e) => { throw e },
    })
    // Zero-row UPDATE on partitioned table must emit zero commit spans; 3-row INSERT must report count 3.
    await db2.query('UPDATE partitioned_ev SET id = id WHERE bucket = 999')
    await db2.query('INSERT INTO partitioned_ev (id, bucket) VALUES (1, 1), (2, 2), (3, 3)')
    const beforeLen = sink.spans.length
    assert.equal((await cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST',
      headers: { 'content-type': 'application/json', traceparent: '00-11111111111111111111111111111111-2222222222222222-01' },
      body: JSON.stringify({ id: 'after-direct', balance: 5 }),
    }))).status, 201)
    await cluster.stop()

    const partCommit = sink.spans.find((s) => attr(s, 'pronto.kind') === 'tx.commit' && ((attr(s, 'pronto.tables') as string[]) ?? []).includes('partitioned_ev_0'))
    assert.ok(partCommit, 'expected commit span for multi-row partitioned insert')
    assert.equal(attr(partCommit, 'pronto.tx.op_count'), 3)
    assert.equal(attr(partCommit, 'pronto.tx.source'), 'direct')
    assert.notEqual(partCommit.traceId, '11111111111111111111111111111111', 'direct write must not inherit subsequent crud traceId')
    assert.ok(sink.spans.length > beforeLen)
  } finally {
    await db2.close()
  }
})

Deno.test('queued write rejects before committing when an earlier post-commit WAL capture halts the cluster', async () => {
  const db = await PGlite.create()
  let failWal = false
  const fatal: Error[] = []
  const wal: WalSink = {
    emit() { if (failWal) throw new Error('wal broken') },
    flush: async () => {},
    close: async () => {},
  }
  try {
    const cluster = await createCluster({
      db, sql: [rls, schema], tables: ['account'], clock: 'disabled', wal,
      log: console.error, fail: (e) => { fatal.push(e) },
    })
    failWal = true
    const w1 = cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'q1', balance: 1 }),
    }))
    await Promise.resolve()
    const w2 = cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'q2', balance: 2 }),
    }))
    const [r1, r2] = await Promise.allSettled([w1, w2])
    assert.equal(r1.status, 'rejected')
    assert.equal(r2.status, 'rejected')
    assert.equal(fatal.length, 1)
    const rows = (await db.query<{ id: string }>('SELECT id FROM account ORDER BY id')).rows
    assert.deepEqual(rows, [{ id: 'q1' }], 'queued write q2 must never commit after cluster halted')
  } finally {
    await db.close()
  }
})

Deno.test('OTLP HTTP sink treats partialSuccess.rejectedSpans as error and rejects close on undelivered telemetry', async () => {
  const ac = new AbortController()
  let mode: 'partial' | 'down' = 'partial'
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', signal: ac.signal, onListen: () => {} }, async (req) => {
    await req.text()
    if (mode === 'partial') {
      return new Response(JSON.stringify({ partialSuccess: { rejectedSpans: 1, errorMessage: 'bad span' } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('down', { status: 503 })
  })
  try {
    const port = (server.addr as Deno.NetAddr).port
    const errors: Error[] = []
    const sink = createOtlpHttpSink(`http://127.0.0.1:${port}`, {
      serviceName: 'partial-test', maxQueue: 10, batchSize: 10, flushMs: 60_000,
      onError: (e) => errors.push(e),
    })
    const telemetry = createTelemetry(sink)
    telemetry.record({
      ctx: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '0000000000000001', flags: '01', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000001-01' },
      name: 's1',
    })
    await telemetry.flush()
    assert.equal(errors.length, 1)
    assert.match(errors[0].message, /partialSuccess rejected 1 span/)
    mode = 'down'
    await assert.rejects(() => telemetry.close(), /OTLP export incomplete on close/)
  } finally {
    ac.abort()
    await server.finished
  }
})

Deno.test('post-commit WAL failure halts the cluster cleanly and prevents drain retries', async () => {
  const db = await PGlite.create()
  const clock = fakeClock(1_700_000_020_000)
  let failWrites = false
  const fatal: Error[] = []
  const failingWal: WalSink = {
    emit() { if (failWrites) throw new Error('disk full') },
    flush: async () => {},
    close: async () => {},
  }
  try {
    const cluster = await createCluster({
      db, sql: [rls, schema], tables: ['account', 'audit_entry'],
      drains: [{ name: 'sync_audit', on: ['account'], call: 'sync_audit', body: {} }],
      clock: 'disabled', time: clock.time, wal: failingWal,
      log: console.error,
      fail: (e) => { fatal.push(e) },
    })
    await clock.advance(1100)
    await cluster.drains.idle()

    // Trigger a drain run and fail WAL emission during drain post-commit capture.
    assert.equal((await cluster.handle(new Request('http://cluster.local/crud/account', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: 'd1', balance: 10 }),
    }))).status, 201)
    failWrites = true
    await clock.advance(1100)
    await cluster.drains.idle()

    assert.equal(fatal.length, 1)
    assert.match(fatal[0].message, /post-commit WAL capture failed/)
    assert.equal(cluster.drains.retryAt(), null, 'already-committed drain must not schedule a retry after WAL failure')
    await assert.rejects(() => cluster.handle(new Request('http://cluster.local/crud/account?select=id')), /post-commit WAL capture failed/)
  } finally {
    await db.close()
  }
})

Deno.test('OTLP HTTP sink retains pending ledger.gap across failed retries until export succeeds', async () => {
  const received: ExportTraceServiceRequest[] = []
  let failRequests = true
  const ac = new AbortController()
  const server = Deno.serve({ port: 0, hostname: '127.0.0.1', signal: ac.signal, onListen: () => {} }, async (req) => {
    const body = await req.json() as ExportTraceServiceRequest
    if (failRequests) return new Response('unavailable', { status: 503 })
    received.push(body)
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
  })

  try {
    const port = (server.addr as Deno.NetAddr).port
    const sink = createOtlpHttpSink(`http://127.0.0.1:${port}`, {
      serviceName: 'gap-retain', maxQueue: 10, batchSize: 10, flushMs: 20,
    })
    const telemetry = createTelemetry(sink)
    telemetry.record({
      ctx: { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '0000000000000001', flags: '01', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000001-01' },
      name: 'first',
    })
    // First flush fails (503) -> seq 1 enters pending gap.
    await telemetry.flush()
    assert.equal(received.length, 0)

    // Collector recovers; scheduled retry exports pending gap with ZERO new spans emitted.
    failRequests = false
    for (let i = 0; i < 20 && received.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    await telemetry.close()

    const spans = received.flatMap((r) => r.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)))
    const gap = spans.find((s) => attr(s, 'pronto.kind') === 'ledger.gap')
    assert.ok(gap, 'expected pending ledger.gap to flush automatically once collector recovered')
    assert.equal(attr(gap, 'pronto.gap.from_seq'), 1)
    assert.equal(attr(gap, 'pronto.gap.to_seq'), 1)
    assert.equal(attr(gap, 'pronto.gap.count'), 1)
  } finally {
    ac.abort()
    await server.finished
  }
})

Deno.test('WAL excludes INCLUDE columns from PK, preserves zero-row TRUNCATE op_count, and removes capture triggers cleanly', async () => {
  const db = await PGlite.create()
  await db.exec(`
    CREATE TABLE inc_item (
      id text NOT NULL,
      label text NOT NULL,
      PRIMARY KEY (id) INCLUDE (label)
    );
  `)
  const otlp = createOtlpMemorySink()
  const telemetry = createTelemetry(otlp)
  const wal = createWalMemorySink()
  try {
    const cap = await installWalCapture({ db, captureRows: true, wal, telemetry, now: () => 1000, fail: (e) => { throw e } })
    await db.exec("INSERT INTO inc_item (id, label) VALUES ('k1', 'before')")
    await db.exec("UPDATE inc_item SET label = 'after' WHERE id = 'k1'")
    await db.exec('TRUNCATE inc_item')
    await cap.drain('direct')
    await telemetry.flush()

    assert.equal(wal.transactions.length, 3)
    assert.deepEqual(wal.transactions[0].ops[0].pk, { id: 'k1' })
    assert.deepEqual(wal.transactions[1].ops[0].pk, { id: 'k1' })
    assert.equal(wal.transactions[2].ops[0].op, 'TRUNCATE')

    const truncCommit = otlp.spans.filter((s) => attr(s, 'pronto.kind') === 'tx.commit')[2]
    assert.equal(attr(truncCommit, 'pronto.tx.op_count'), 0)

    await removeWalCapture(db)
    await db.exec("INSERT INTO inc_item (id, label) VALUES ('k2', 'after-remove')")
    const staged = await db.query<{ c: number }>('SELECT count(*)::int AS c FROM mecha.wal_staging')
    assert.equal(staged.rows[0].c, 0)
  } finally {
    await db.close()
  }
})

Deno.test('WAL preserves cross-row AFTER trigger mutation order across multi-row statements', async () => {
  const db = await PGlite.create()
  await db.exec(`
    CREATE TABLE xrow (id text PRIMARY KEY, val text NOT NULL);
    CREATE FUNCTION xrow_after_fn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.id = 'a' THEN UPDATE xrow SET val = 'updated-by-a' WHERE id = 'b'; END IF;
      IF NEW.id = 'c' THEN DELETE FROM xrow WHERE id = 'd'; END IF;
      RETURN NULL;
    END $$;
    CREATE TRIGGER z_xrow_after AFTER INSERT ON xrow FOR EACH ROW EXECUTE FUNCTION xrow_after_fn();
  `)
  const wal = createWalMemorySink()
  try {
    const cap = await installWalCapture({ db, captureRows: true, wal, now: () => 1000, fail: (e) => { throw e } })
    await db.exec(`
      BEGIN;
      INSERT INTO xrow VALUES ('a', '1'), ('b', '2');
      INSERT INTO xrow VALUES ('c', '3'), ('d', '4');
      COMMIT;
    `)
    await cap.drain('direct')
    assert.equal(wal.transactions.length, 1)
    const ops = wal.transactions[0].ops
    const folded = new Map<string, Record<string, unknown>>()
    for (const op of ops) {
      if (op.op === 'INSERT' || op.op === 'UPDATE') folded.set(String(op.pk.id), op.new!)
      else if (op.op === 'DELETE') folded.delete(String(op.pk.id))
    }
    const dbRows = (await db.query<{ id: string; val: string }>('SELECT id, val FROM xrow ORDER BY id')).rows
    const foldedRows = [...folded.values()]
      .map((r) => ({ id: String(r.id), val: String(r.val) }))
      .sort((x, y) => x.id.localeCompare(y.id))
    assert.deepEqual(foldedRows, dbRows)
    assert.deepEqual(dbRows, [
      { id: 'a', val: '1' },
      { id: 'b', val: 'updated-by-a' },
      { id: 'c', val: '3' },
    ])
  } finally {
    await db.close()
  }
})

Deno.test('OTLP HTTP sink enforces timeouts, rejects malformed 200 JSON, and reports exact partialSuccess drop count', async () => {
  const ctx = { traceId: '4bf92f3577b34da6a3ce929d0e0e4736', spanId: '0000000000000001', flags: '01', traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000001-01' }

  // 1. Hung collector fetch settles within timeoutMs and does not hang close().
  const timeoutErrors: Error[] = []
  const slowSink = createOtlpHttpSink('http://127.0.0.1:1/v1/traces', {
    timeoutMs: 50,
    flushMs: 60_000,
    onError: (e) => timeoutErrors.push(e),
    fetch: () => new Promise<Response>(() => {}),
  })
  const slowTel = createTelemetry(slowSink)
  slowTel.record({ ctx, name: 'hang' })
  await slowTel.flush()
  assert.equal(timeoutErrors.length, 1)
  assert.match(timeoutErrors[0].message, /timeout after 50ms/)
  await assert.rejects(() => slowTel.close(), /OTLP export incomplete on close/)

  // 2. Malformed non-empty 200 body fails export, whereas whitespace-only 200 succeeds.
  const badErrors: Error[] = []
  const badSink = createOtlpHttpSink('http://127.0.0.1:1/v1/traces', {
    flushMs: 60_000,
    onError: (e) => badErrors.push(e),
    fetch: async () => new Response('<html>not json</html>', { status: 200 }),
  })
  const badTel = createTelemetry(badSink)
  badTel.record({ ctx, name: 'bad-json' })
  await badTel.flush()
  assert.equal(badErrors.length, 1)
  assert.match(badErrors[0].message, /returned invalid JSON/)
  await assert.rejects(() => badTel.close(), /OTLP export incomplete on close/)

  const blankSink = createOtlpHttpSink('http://127.0.0.1:1/v1/traces', {
    flushMs: 60_000,
    onError: (e) => { throw e },
    fetch: async () => new Response('   \n', { status: 200 }),
  })
  const blankTel = createTelemetry(blankSink)
  blankTel.record({ ctx, name: 'blank-ok' })
  await blankTel.close()

  // 3. partialSuccess with rejectedSpans: 2 on a 5-span batch records gap count 2 without fake seq range.
  const payloads: ExportTraceServiceRequest[] = []
  let call = 0
  const partialSink = createOtlpHttpSink('http://127.0.0.1:1/v1/traces', {
    flushMs: 60_000,
    batchSize: 10,
    onError: () => {},
    fetch: async (_input, init) => {
      payloads.push(JSON.parse(String(init?.body)) as ExportTraceServiceRequest)
      call++
      if (call === 1) {
        return new Response(JSON.stringify({ partialSuccess: { rejectedSpans: 2, errorMessage: 'bad pair' } }), { status: 200 })
      }
      return new Response('{}', { status: 200 })
    },
  })
  const partialTel = createTelemetry(partialSink)
  for (let i = 0; i < 5; i++) partialTel.record({ ctx, name: `s${i}` })
  await partialTel.flush()
  await partialTel.close()
  const spans = payloads.flatMap((p) => p.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)))
  const gap = spans.find((s) => attr(s, 'pronto.kind') === 'ledger.gap')
  assert.ok(gap)
  assert.equal(attr(gap, 'pronto.gap.count'), 2)
  assert.equal(attr(gap, 'pronto.gap.from_seq'), undefined)
  assert.equal(attr(gap, 'pronto.gap.to_seq'), undefined)
})
