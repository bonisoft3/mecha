import assert from 'node:assert/strict'
import type { PGlite } from '@electric-sql/pglite'
import { createDatabase } from '../../mecha-browser/src/database.ts'
import { createEdgeAirlock, type EdgeAirlock } from './airlock.ts'
import { type ClaimedRun, type DispatchedRun, dispatchRun, type EdgeBridges, type EdgeEffect, HANDLER_TIMEOUT_MS, type PerformConfig, runBoundMs } from './dispatch.ts'
import type { Deployment, Sink } from '../../../services/airlock/config.ts'

const sql = (file: string) => Deno.readTextFile(new URL(`../../../services/${file}`, import.meta.url))

async function ledger(setup: string): Promise<PGlite> {
  const db = await createDatabase({})
  await db.exec(await sql('durex/graphile.sql'))
  await db.exec(`${await sql('ticker/schedule.sql')}\n${await sql('airlock/airlock.sql')}`)
  await db.exec(await sql('airlock/job_key.sql'))
  await db.exec(setup)
  return db
}

function serialized(priorities: string[] = []) {
  let chain = Promise.resolve()
  return <T>(fn: () => Promise<T>, priority: 'high' | 'low' = 'high'): Promise<T> => {
    priorities.push(priority)
    const next = chain.then(fn, fn)
    chain = next.then(() => {}, () => {})
    return next
  }
}

/** Each effect bound where its run calls, as a release's config.json and
 * bridges would bind it. */
type Effects = Record<string, EdgeEffect>

/** The deployment and the bridges a release would generate for `effects`'
 * targets, with `sinks` in place of theirs. */
function released(effects: Effects, sinks: Record<string, Sink> = {}): { deployment: Deployment; bridges: EdgeBridges } {
  const bridges: EdgeBridges = {}
  const sinkOf = ({ target }: EdgeEffect): Sink => {
    if (target.kind === 'origin') return { origin: target.url }
    if (target.kind === 'tsbifrost') return { ai: 'text', tier: target.tier, url: 'http://tsbifrost:8090' }
    bridges[target.bridge] = { binding: target.binding, isolate: target.kind === 'isolate' }
    return { bridge: target.bridge, url: `http://${target.bridge}:8080` }
  }
  const effectSinks = Object.fromEntries(Object.entries(effects).map(([n, e]) => [n, Object.hasOwn(sinks, n) ? sinks[n] : sinkOf(e)]))
  return { deployment: { name: 'shop', section: {}, effects: effectSinks }, bridges }
}

// The object enqueues; this plays the dispatcher Worker, reaching the object
// through the same two calls its RPC stub makes.
function harness(db: PGlite, effects: Effects, cfg: PerformConfig = {}, gate?: Promise<void>, lease: { leaseMs?: number; leaseCapMs?: number; handlerTimeoutMs?: number; housekeepingMs?: number; send?: (run: DispatchedRun) => void } = {}, sinks: Record<string, Sink> = {}) {
  const { deployment, bridges } = released(effects, sinks)
  const queued: DispatchedRun[] = []
  const lines: string[] = []
  const priorities: string[] = []
  let retried = 0
  const airlock: EdgeAirlock = createEdgeAirlock({
    db, serialize: serialized(priorities), effects, deployment,
    dispatch: async (run) => {
      await gate
      lease.send?.(run)
      queued.push(run)
    },
    log: (l) => lines.push(l),
    retry: () => { retried++ },
    leaseMs: lease.leaseMs,
    leaseCapMs: lease.leaseCapMs,
    handlerTimeoutMs: lease.handlerTimeoutMs,
    housekeepingMs: lease.housekeepingMs,
  })
  const cluster = { effectClaim: airlock.claim, effectAnswer: airlock.answer }
  const deliver = async () => {
    const runs = queued.splice(0)
    return await Promise.all(runs.map(run => dispatchRun(cluster, effects, run, deployment, bridges, { log: (l) => lines.push(l), ...cfg })))
  }
  return { airlock, queued, lines, priorities, deliver, retried: () => retried }
}

// A claim's run without the instants its lease ends and it began, which move
// with the clock, and the row's key, which is the ledger's own.
const counted = (claimed: ClaimedRun | null) => {
  if (claimed === null) return null
  const { until: _until, at: _at, row: _row, ...run } = claimed
  return run
}
const status = async (db: PGlite, table: string, id: string) =>
  (await db.query<{ status: string }>(`SELECT status FROM ${table} WHERE id = $1`, [id])).rows[0].status
const entered = async (db: PGlite, key: string) =>
  (await db.query<{ entered: number }>('SELECT entered FROM airlock.external_effect_ledger WHERE key = $1', [key])).rows[0].entered
const job = async (db: PGlite, key: string) =>
  (await db.query<{ attempts: number; later: boolean }>(`SELECT attempts, run_at > now() AS later FROM graphile_worker._private_jobs WHERE payload->>'key' = $1`, [key])).rows[0]

const draft = (attempts: number, issue: Effects[string]['issue'], extra: Partial<Effects[string]['declaration']> = {}): Effects[string] => ({
  declaration: {
    table: 'generation_draft', field: 'status', state: 'drafting', onDone: 'done', onError: 'failed',
    row: ['id'], key: ['id'], idempotent: true, attempts, handler: 'effects/draft.js', ...extra,
  },
  target: { kind: 'tsbifrost', tier: 'cheap' },
  issue,
})
/** A deployment calling the AI gateway for `e`, as dispatchRun's own tests run it. */
const DRAFTING: Deployment = { name: 'shop', section: {}, effects: { e: { ai: 'text', tier: 'cheap', url: 'http://tsbifrost:8090' } } }
const ONE_DRAFT = `
  CREATE TABLE generation_draft (id text PRIMARY KEY, status text NOT NULL DEFAULT 'drafting');
  INSERT INTO generation_draft (id) VALUES ('d1');
  INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d1', 'e', '{"id":"d1"}', '{}');
  SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d1'), job_key => airlock.job_key('e:d1'));
`

Deno.test('the object hands each run to the dispatcher and settles its answer: Workers AI through tsbifrost', async () => {
  const db = await ledger(`
    CREATE TABLE generation_draft (id text PRIMARY KEY, topic text NOT NULL, status text NOT NULL DEFAULT 'idle', category text NOT NULL DEFAULT '');
    INSERT INTO generation_draft (id, topic, status) VALUES ('draft-cheap', 'animais', 'drafting'), ('draft-heavy', 'animais', 'illustrating');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES
      ('smollm3-draft:draft-cheap', 'smollm3-draft', '{"id":"draft-cheap"}', '{"topic":"animais"}'),
      ('sdcpp-illustrate:draft-heavy', 'sdcpp-illustrate', '{"id":"draft-heavy"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'smollm3-draft:draft-cheap'), job_key => airlock.job_key('smollm3-draft:draft-cheap'));
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'sdcpp-illustrate:draft-heavy'), job_key => airlock.job_key('sdcpp-illustrate:draft-heavy'));
  `)
  try {
    const aiCalls: string[] = []
    const effects: Effects = {
      'smollm3-draft': {
        ...draft(3, async (input, sink) => {
          const res = await sink.fetch('/v1/chat/completions', { method: 'POST', body: { tier: 'cheap', messages: [{ role: 'user', content: `Topic: ${(input as { topic: string }).topic}` }] } })
          return { done: { cards_json: (res.body as { choices: Array<{ message: { content: string } }> }).choices[0].message.content } }
        }),
      },
      'sdcpp-illustrate': {
        ...draft(3, async (_input, sink) => {
          const res = await sink.fetch('/v1/images/generations', { method: 'POST', body: { tier: 'heavy', prompt: 'Jaguar in white background', size: '1024x1024', steps: 4 } })
          return { done: { image_url: `data:image/png;base64,${(res.body as { data: Array<{ b64_json: string }> }).data[0].b64_json}` } }
        }, { state: 'illustrating' }),
        target: { kind: 'tsbifrost', tier: 'heavy' },
      },
    }
    const ai = {
      async run(model: string, input: Record<string, unknown>) {
        aiCalls.push(model)
        return 'messages' in input ? { response: '[{"word":"Onça"}]' } : new Uint8Array([137, 80, 78, 71])
      },
    }
    const { airlock, queued, deliver } = harness(db, effects, { env: { AI: ai } })
    // The drain returns with both runs enqueued and nothing called: the object
    // never waits on an effect's network.
    assert.equal(await airlock.drain(), 0)
    assert.deepEqual(queued.map(r => r.key).sort(), ['sdcpp-illustrate:draft-heavy', 'smollm3-draft:draft-cheap'])
    assert.deepEqual(aiCalls, [])
    assert.equal(await entered(db, 'smollm3-draft:draft-cheap'), 0, 'a sent run is counted only when claimed')
    assert.deepEqual(await job(db, 'smollm3-draft:draft-cheap'), { attempts: 0, later: true })
    assert.equal(typeof airlock.retryAt(), 'number')
    assert.deepEqual((await deliver()).sort(), ['answered', 'answered'])
    assert.deepEqual(aiCalls.sort(), ['@cf/google/gemma-4-26b-a4b-it', '@cf/leonardo/phoenix-1.0'])
    assert.deepEqual((await db.query(`SELECT id, status FROM generation_draft ORDER BY id`)).rows, [
      { id: 'draft-cheap', status: 'done' }, { id: 'draft-heavy', status: 'done' },
    ])
    // A settled key leaves no lease to run out.
    assert.equal((await db.query(`SELECT 1 FROM graphile_worker._private_jobs`)).rows.length, 0)
  } finally {
    await db.close()
  }
})

Deno.test('a run\'s error schedules the next run after a backoff, which the drain dispatches', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    let calls = 0
    const { airlock, queued, deliver, lines } = harness(db, { e: draft(2, () => ++calls === 1 ? { retry: 'temporary upstream 503' } : { done: { ok: true } }) })
    await airlock.drain()
    await deliver()
    assert.ok(lines.some(l => l.includes('run 1 failed') && l.includes('temporary upstream 503')), JSON.stringify(lines))
    assert.deepEqual(await job(db, 'e:d1'), { attempts: 0, later: true })
    assert.equal(await status(db, 'generation_draft', 'd1'), 'drafting')
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    await airlock.drain()
    assert.deepEqual(queued.map(r => r.key), ['e:d1'])
    await deliver()
    assert.equal(await entered(db, 'e:d1'), 2)
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
  } finally {
    await db.close()
  }
})

// A translation's key carries the deck's every card, past Graphile's 512-byte
// cap on a job key: the lease's add_job threw inside the task, which Graphile
// retried for days while the row stayed drafting and the slot stayed taken.
Deno.test('a key longer than a Graphile job key allows is leased, retried and settled under its digest', async () => {
  const topic = 'x'.repeat(600)
  const key = `e:["d1", "${topic}"]`
  const db = await ledger(`
    CREATE TABLE generation_draft (id text PRIMARY KEY, topic text NOT NULL, status text NOT NULL DEFAULT 'drafting');
    INSERT INTO generation_draft (id, topic) VALUES ('d1', '${topic}');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('${key}', 'e', '{"id":"d1"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', '${key}'), job_key => airlock.job_key('${key}'));
  `)
  try {
    let calls = 0
    const { airlock, queued, deliver, lines } = harness(db, { e: draft(2, () => ++calls === 1 ? { retry: 'temporary upstream 503' } : { done: { ok: true } }, { key: ['id', 'topic'] }) })
    await airlock.drain()
    assert.deepEqual(queued.map(r => r.key), [key])
    assert.deepEqual(await job(db, key), { attempts: 0, later: true })
    await deliver()
    assert.ok(lines.some(l => l.includes('run 1 failed')), JSON.stringify(lines))
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = $1`, [key])
    await airlock.drain()
    await deliver()
    assert.equal(await entered(db, key), 2)
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    assert.equal((await db.query(`SELECT 1 FROM graphile_worker._private_jobs`)).rows.length, 0)
  } finally {
    await db.close()
  }
})

// A Workers AI call that never answered held its key while the object lived;
// now the dispatcher bounds the run and answers its timeout as the run's error.
Deno.test('a run that gives no answer is bounded in the dispatcher and answered as an error', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, deliver, lines } = harness(db, { e: draft(3, () => new Promise(() => {})) }, { handlerTimeoutMs: 20 })
    await airlock.drain()
    await deliver()
    assert.ok(lines.some((l) => l.includes('gave no answer in 20ms')), JSON.stringify(lines))
    assert.deepEqual(await job(db, 'e:d1'), { attempts: 0, later: true })
  } finally {
    await db.close()
  }
})

Deno.test('the error of an effect\'s last run settles unknown, with no lease left behind', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, deliver } = harness(db, { e: draft(1, () => { throw new Error('upstream down') }) })
    await airlock.drain()
    await deliver()
    const { rows: [l] } = await db.query<{ kind: string }>(`SELECT outcome->>'kind' AS kind FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.equal(l.kind, 'unknown')
    assert.equal(await status(db, 'generation_draft', 'd1'), 'failed')
    assert.equal(await job(db, 'e:d1'), undefined)
  } finally {
    await db.close()
  }
})

// At-least-once delivery, the ledger as the truth: an answer delivered again
// finds the outcome recorded, a superseded run's claim and error change
// nothing, and a superseded run's late outcome settles the key once.
Deno.test('a lease that runs out dispatches the next run, and late or repeated answers settle once', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(5, () => ({ done: {} })) })
    await airlock.drain()
    const [first] = queued.splice(0)
    assert.deepEqual(counted(await airlock.claim('e:d1', first.token, crypto.randomUUID())), { effect: 'e', input: {}, entered: 1 })
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    await airlock.drain()
    const [second] = queued.splice(0)
    assert.notEqual(second.token, first.token)
    assert.equal(await airlock.claim('e:d1', first.token, crypto.randomUUID()), null, 'the first run is superseded')
    assert.deepEqual(counted(await airlock.claim('e:d1', second.token, crypto.randomUUID())), { effect: 'e', input: {}, entered: 2 })
    await airlock.answer('e:d1', 1, { error: 'a late error of the first run' })
    assert.deepEqual(await job(db, 'e:d1'), { attempts: 0, later: true }, 'a superseded error reschedules nothing')
    const done = { target: 'done', kind: 'done' as const, data: { from: 'first' }, reconciled: false }
    await airlock.answer('e:d1', 1, { outcome: done })
    await airlock.answer('e:d1', 2, { outcome: { ...done, data: { from: 'second' } } })
    await airlock.answer('e:d1', 1, { outcome: done })
    const { rows: [l] } = await db.query<{ data: unknown }>(`SELECT outcome->'data' AS data FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.deepEqual(l.data, { from: 'first' })
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    assert.equal(await job(db, 'e:d1'), undefined)
    assert.equal(await airlock.claim('e:d1', second.token, crypto.randomUUID()), null, 'a settled key is claimed by no run')
  } finally {
    await db.close()
  }
})

Deno.test('a run the reentry policy settles unknown is settled in the object without dispatch', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} }), { idempotent: false, reentry: 'unknown' }) })
    await airlock.drain()
    // The first run was claimed, so it may have reached the sink; it never answered.
    assert.ok(await airlock.claim('e:d1', queued.splice(0)[0].token, crypto.randomUUID()))
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    assert.equal(await airlock.drain(), 1)
    assert.deepEqual(queued, [])
    assert.equal(await status(db, 'generation_draft', 'd1'), 'failed')
  } finally {
    await db.close()
  }
})

Deno.test('a job Graphile gave up on settles unknown without dispatch', async () => {
  const db = await ledger(`
    CREATE TABLE generation_draft (id text PRIMARY KEY, status text NOT NULL DEFAULT 'drafting');
    INSERT INTO generation_draft (id) VALUES ('d1');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d1', 'e', '{"id":"d1"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d1'), job_key => airlock.job_key('e:d1'), max_attempts => 1);
    UPDATE graphile_worker._private_jobs SET attempts = 1, last_error = 'the database went away' WHERE payload->>'key' = 'e:d1';
  `)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => { throw new Error('a job past its attempts is never run') }) })
    assert.equal(await airlock.drain(), 1)
    assert.deepEqual(queued, [])
    const { rows: [l] } = await db.query<{ outcome: { kind: string; data: { dead: string } } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.deepEqual([l.outcome.kind, l.outcome.data.dead], ['unknown', 'the database went away'])
    assert.equal(await status(db, 'generation_draft', 'd1'), 'failed')
  } finally {
    await db.close()
  }
})

// A job a drain or a settle enqueued, with no write after it, waited for the
// next write or the hourly cron: the object drains on Graphile's own insert
// notice instead, and every insert asks for a drain, a deck's fan-out twenty
// at once, so the asks share one pass.
Deno.test('Graphile announces each insert on "jobs:insert", and drains asked for during a pass share it', async () => {
  const db = await ledger('')
  try {
    const heard: string[] = []
    await db.listen('"jobs:insert"', () => heard.push('insert'))
    await db.exec(`
      CREATE TABLE generation_draft (id text PRIMARY KEY, status text NOT NULL DEFAULT 'drafting');
      INSERT INTO generation_draft (id) VALUES ('d1'), ('d2');
      INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d1', 'e', '{"id":"d1"}', '{}'), ('e:d2', 'e', '{"id":"d2"}', '{}');
      SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d1'), job_key => airlock.job_key('e:d1'));
      SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d2'), job_key => airlock.job_key('e:d2'));
    `)
    await new Promise((r) => setTimeout(r, 10))
    assert.deepEqual(heard, ['insert', 'insert'])
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const { airlock, queued, deliver } = harness(db, { e: draft(3, () => ({ done: {} })) }, {}, gate)
    const first = airlock.drain()
    const asked = [airlock.drain(), airlock.drain()]
    assert.ok(asked.every((p) => p === first))
    release()
    await first
    assert.equal(queued.length, 2)
    await deliver()
    assert.deepEqual((await db.query<{ status: string }>(`SELECT status FROM generation_draft ORDER BY id`)).rows.map((r) => r.status), ['done', 'done'])
  } finally {
    await db.close()
  }
})

// A level's pictures settled inline as data URLs: the ledger and the row each
// held every one, and the database, held in the object's memory, outgrew the
// object. The dispatcher stores an answer's bytes in the blob plane and the
// object settles the URL the plane serves them at.
Deno.test('an answer\'s bytes go to the blob plane, and the ledger and the row hold their URL', async () => {
  const db = await ledger(`
    CREATE TABLE card (id text PRIMARY KEY, status text NOT NULL DEFAULT 'drawing');
    INSERT INTO card (id) VALUES ('c1');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('draw:c1', 'draw', '{"id":"c1"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'draw:c1'), job_key => airlock.job_key('draw:c1'));
  `)
  try {
    const objects = new Map<string, Uint8Array>()
    const pdfBytes = new TextEncoder().encode('%PDF-1.4')
    const effects: Effects = {
      draw: {
        ...draft(3, () => ({
          done: {
            image: { $blob: { base64: btoa('jpeg bytes'), type: 'image/jpeg' } },
            file: { $blob: { bytes: pdfBytes, type: 'application/pdf' } },
          },
        }), { table: 'card', state: 'drawing', onDone: 'drawn' }),
      },
    }
    const { airlock, deliver } = harness(db, effects, {
      blobs: { put: (key, bytes) => Promise.resolve(void objects.set(key, bytes)), get: () => Promise.reject(new Error('unexpected get')), url: (key) => `/img/insecure/plain/s3://bucket/${key}` },
    })
    await airlock.drain()
    await deliver()
    const { rows: [l] } = await db.query<{ outcome: { data: { image: string; file: string } } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'draw:c1'`)
    const url = l.outcome.data.image
    const fileUrl = l.outcome.data.file
    assert.match(url, /^\/img\/insecure\/plain\/s3:\/\/bucket\/effects\/[0-9a-f]{64}\.jpg$/)
    assert.match(fileUrl, /^\/blobs\/mecha-objects\/effects\/[0-9a-f]{64}\.pdf$/)
    assert.equal(new TextDecoder().decode(objects.get(url.slice('/img/insecure/plain/s3://bucket/'.length))!), 'jpeg bytes')
    assert.equal(new TextDecoder().decode(objects.get(fileUrl.slice('/blobs/mecha-objects/'.length))!), '%PDF-1.4')
    assert.equal(await status(db, 'card', 'c1'), 'drawn')
  } finally {
    await db.close()
  }
})

// Regression: every sink call went out as JSON, which Stripe's form API refuses.
Deno.test('a declared content type goes out with the handler\'s own encoded body', async () => {
  const db = await ledger(`
    CREATE TABLE generation_draft (id text PRIMARY KEY, status text NOT NULL DEFAULT 'drafting');
    INSERT INTO generation_draft (id) VALUES ('d1');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d1', 'e', '{"id":"d1"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d1'), job_key => airlock.job_key('e:d1'));
  `)
  try {
    const sent: { type: string | null; body: string }[] = []
    const fetcher = ((_url: string, init: RequestInit) => {
      sent.push({ type: new Headers(init.headers).get('content-type'), body: init.body as string })
      return Promise.resolve(Response.json({ ok: true }))
    }) as unknown as typeof fetch
    const form = draft(3, async (_input, sink) => ({ done: (await sink.fetch('/v1/sessions', { method: 'POST', body: 'a=1&b=2' })).body }), { contentType: 'application/x-www-form-urlencoded' })
    const { airlock, deliver } = harness(db, { e: { ...form, target: { kind: 'origin', url: 'https://sink.example.test' } } }, { fetcher })
    await airlock.drain()
    await deliver()
    assert.deepEqual(sent, [{ type: 'application/x-www-form-urlencoded', body: 'a=1&b=2' }])
  } finally {
    await db.close()
  }
})

// The container airlock's read, on the edge: a handler names a content key, and
// the bytes reach it only when they hash to it.
Deno.test('a handler reads a blob by content key, and bytes that do not hash to it fail the run', async () => {
  const bytes = new TextEncoder().encode('artwork')
  const hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map((b) => b.toString(16).padStart(2, '0')).join('')
  const db = await ledger(`
    CREATE TABLE card (id text PRIMARY KEY, status text NOT NULL DEFAULT 'mailing');
    INSERT INTO card (id) VALUES ('good'), ('bad');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES
      ('mail:good', 'mail', '{"id":"good"}', '{"art":"${hex}.jpg"}'),
      ('mail:bad', 'mail', '{"id":"bad"}', '{"art":"${'0'.repeat(64)}.jpg"}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', k), job_key => airlock.job_key(k)) FROM unnest(ARRAY['mail:good', 'mail:bad']) k;
  `)
  try {
    const mail = draft(1, async (input, sink) => ({ done: { size: (await sink.blob((input as { art: string }).art)).length } }), { table: 'card', state: 'mailing', onDone: 'mailed', handler: 'effects/mail.js' })
    const { airlock, deliver } = harness(db, { mail }, {
      blobs: { put: () => Promise.reject(new Error('unexpected put')), get: () => Promise.resolve(bytes), url: (key) => key },
    })
    await airlock.drain()
    await deliver()
    const { rows } = await db.query<{ id: string; status: string }>(`SELECT id, status FROM card ORDER BY id`)
    assert.deepEqual(rows.map((r) => [r.id, r.status]), [['bad', 'failed'], ['good', 'mailed']])
  } finally {
    await db.close()
  }
})

// The origin once came from the last request to reach the object, so a release
// answering on its domain and on workers.dev linked back to whichever was last.
Deno.test('sink.origin is the release\'s, and a release without one fails the run that reads it', async () => {
  for (const [origin, status] of [['https://cards.example', 'mailed'], [undefined, 'failed']] as const) {
    const db = await ledger(`
      CREATE TABLE card (id text PRIMARY KEY, status text NOT NULL DEFAULT 'mailing');
      INSERT INTO card (id) VALUES ('c');
      INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('mail:c', 'mail', '{"id":"c"}', '{}');
      SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'mail:c'), job_key => airlock.job_key('mail:c'));
    `)
    try {
      const mail = draft(1, (_input, sink) => Promise.resolve({ done: { link: `${sink.origin}/orders/c` } }), { table: 'card', state: 'mailing', onDone: 'mailed', handler: 'effects/mail.js' })
      const { airlock, deliver } = harness(db, { mail }, { origin })
      await airlock.drain()
      await deliver()
      const { rows } = await db.query<{ status: string; link: string | null }>(
        `SELECT status, l.outcome->'data'->>'link' AS link FROM card, airlock.external_effect_ledger l`)
      assert.deepEqual(rows, [{ status, link: origin ? `${origin}/orders/c` : null }])
    } finally {
      await db.close()
    }
  }
})

// A handler's realm has no clock: a token it signs takes its instant from the
// run, which the ledger recorded as it counted the run, so one signed on a
// retry an hour after the claim is not already expired.
Deno.test('sink.at is the instant the ledger recorded the run as begun, the same on a claim asked again', async () => {
  const stamped = draft(1, (_input, sink) => Promise.resolve({ done: { at: sink.at } }))
  const ran = await ledger(ONE_DRAFT)
  try {
    const { airlock, deliver } = harness(ran, { e: stamped })
    await airlock.drain()
    await deliver()
    const { rows: [l] } = await ran.query<{ at: string; entered_at: Date }>(`SELECT outcome->'data'->>'at' AS at, entered_at FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.equal(l.at, l.entered_at.toISOString())
  } finally {
    await ran.close()
  }
  const asked = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(asked, { e: stamped })
    await airlock.drain()
    const claimant = crypto.randomUUID()
    const first = await airlock.claim('e:d1', queued[0].token, claimant)
    const again = await airlock.claim('e:d1', queued[0].token, claimant)
    const { rows: [l] } = await asked.query<{ entered_at: Date }>(`SELECT entered_at FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.equal(first?.at, l.entered_at.toISOString())
    assert.equal(again?.at, first?.at)
  } finally {
    await asked.close()
  }
})

// The handler's realm reads no database, so a condition of the send's own
// moment (a reader's consent) is the object's to read, right before the run.
Deno.test('a precondition the object reads at the claim settles the run skipped, and calls no handler', async () => {
  const db = await ledger(`${ONE_DRAFT}
    CREATE TABLE allowed (who text PRIMARY KEY);
    UPDATE airlock.external_effect_ledger SET input = '{"who":"ana"}' WHERE key = 'e:d1';`)
  try {
    let called = 0
    const gated = draft(1, () => { called++; return Promise.resolve({ done: { sent: true } }) }, {
      precondition: { sql: "SELECT EXISTS (SELECT 1 FROM allowed WHERE who = $1::jsonb ->> 'who')", skip: 'consent' },
    })
    const { airlock, deliver } = harness(db, { e: gated })
    await airlock.drain()
    await deliver()
    assert.equal(called, 0)
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    const { rows: [l] } = await db.query<{ outcome: { data: unknown } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.deepEqual(l.outcome.data, { skipped: 'consent' })
  } finally {
    await db.close()
  }
  const allowed = await ledger(`${ONE_DRAFT}
    CREATE TABLE allowed (who text PRIMARY KEY);
    INSERT INTO allowed VALUES ('ana');
    UPDATE airlock.external_effect_ledger SET input = '{"who":"ana"}' WHERE key = 'e:d1';`)
  try {
    const gated = draft(1, () => Promise.resolve({ done: { sent: true } }), {
      precondition: { sql: "SELECT EXISTS (SELECT 1 FROM allowed WHERE who = $1::jsonb ->> 'who')", skip: 'consent' },
    })
    const { airlock, deliver } = harness(allowed, { e: gated })
    await airlock.drain()
    await deliver()
    const { rows: [l] } = await allowed.query<{ outcome: { data: unknown } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.deepEqual(l.outcome.data, { sent: true })
  } finally {
    await allowed.close()
  }
})

// A claim asked again, as after its reply was lost, returned the counted run
// without reading the precondition, so a refusal recorded between the two
// was sent anyway.
Deno.test('a claim asked again reads the precondition again', async () => {
  const db = await ledger(`${ONE_DRAFT}
    CREATE TABLE allowed (who text PRIMARY KEY);
    INSERT INTO allowed VALUES ('ana');
    UPDATE airlock.external_effect_ledger SET input = '{"who":"ana"}' WHERE key = 'e:d1';`)
  try {
    const gated = draft(1, () => Promise.resolve({ done: {} }), {
      precondition: { sql: "SELECT EXISTS (SELECT 1 FROM allowed WHERE who = $1::jsonb ->> 'who')", skip: 'consent' },
    })
    const { airlock, queued } = harness(db, { e: gated })
    await airlock.drain()
    const claimant = crypto.randomUUID()
    assert.notEqual(await airlock.claim('e:d1', queued[0].token, claimant), null)
    await db.query(`DELETE FROM allowed`)
    assert.equal(await airlock.claim('e:d1', queued[0].token, claimant), null)
    const { rows: [l] } = await db.query<{ outcome: { data: unknown } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.deepEqual(l.outcome.data, { skipped: 'consent' })
  } finally {
    await db.close()
  }
})

// A precondition query that failed rolled the run's count back with it, so
// the effect was dispatched again every lease and never settled.
Deno.test('a precondition query that fails is a failed run, counted and settled at the last attempt', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    let called = 0
    const broken = draft(1, () => { called++; return Promise.resolve({ done: {} }) }, { precondition: { sql: 'SELECT jsonb_array_length($1::jsonb) = 1', skip: 'consent' } })
    const { airlock, queued, lines } = harness(db, { e: broken })
    await airlock.drain()
    assert.equal(await airlock.claim('e:d1', queued[0].token, crypto.randomUUID()), null)
    assert.equal(called, 0)
    assert.equal(await entered(db, 'e:d1'), 1)
    const { rows: [l] } = await db.query<{ outcome: { kind: string } }>(`SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.equal(l.outcome.kind, 'unknown')
    assert.ok(lines.some((line) => line.includes('non-array')), lines.join('\n'))
  } finally {
    await db.close()
  }
})

// The ledger's column was brought once per object and the promise kept: one
// failure answered every later claim until the object was evicted.
Deno.test('a claim after the ledger failed to be brought brings it again', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const exec = db.exec.bind(db)
    let failing = true
    db.exec = ((query: string) => {
      if (failing && query.includes('entered_at')) {
        failing = false
        return Promise.reject(new Error('transient'))
      }
      return exec(query)
    }) as typeof db.exec
    const { airlock, queued } = harness(db, { e: draft(1, () => Promise.resolve({ done: {} })) })
    await airlock.drain()
    await assert.rejects(airlock.claim('e:d1', queued[0].token, crypto.randomUUID()), /transient/)
    assert.notEqual(await airlock.claim('e:d1', queued[0].token, crypto.randomUUID()), null)
  } finally {
    await db.close()
  }
})

// A run counted before the ledger had entered_at holds it NULL: a claim of
// it asked again read NULL.toISOString() and threw until the lease ran out.
// The re-claim stamps it then, once, and answers that instant.
Deno.test('a claim asked again of a run counted without entered_at stamps it once', async () => {
  const stamped = draft(1, (_input, sink) => Promise.resolve({ done: { at: sink.at } }))
  const asked = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(asked, { e: stamped })
    await airlock.drain()
    const claimant = crypto.randomUUID()
    await airlock.claim('e:d1', queued[0].token, claimant)
    await asked.query(`UPDATE airlock.external_effect_ledger SET entered_at = NULL WHERE key = 'e:d1'`)
    const again = await airlock.claim('e:d1', queued[0].token, claimant)
    const { rows: [l] } = await asked.query<{ entered_at: Date | null }>(`SELECT entered_at FROM airlock.external_effect_ledger WHERE key = 'e:d1'`)
    assert.notEqual(l.entered_at, null)
    assert.equal(again?.at, l.entered_at!.toISOString())
    const third = await airlock.claim('e:d1', queued[0].token, claimant)
    assert.equal(third?.at, again?.at)
  } finally {
    await asked.close()
  }
})

// An effect its deployment does not reach (a bridge its target does not run,
// or a conversion a sandbox never sends) settles failed at once, saying so
// and on which deployment, and nothing is dispatched.
Deno.test('an effect its deployment does not reach settles onError without dispatch', async () => {
  const db = await ledger(`
    CREATE TABLE sofa_request (id text PRIMARY KEY, status text NOT NULL DEFAULT 'acquiring');
    INSERT INTO sofa_request (id) VALUES ('r1'), ('r2');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('acquire:r1', 'acquire', '{"id":"r1"}', '{}'), ('conversion-google-ads:r2', 'conversion-google-ads', '{"id":"r2"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', k), job_key => airlock.job_key(k)) FROM unnest(ARRAY['acquire:r1', 'conversion-google-ads:r2']) k;
  `)
  try {
    const never = (name: string): EdgeEffect => ({
      declaration: {
        table: 'sofa_request', field: 'status', state: 'acquiring', onDone: 'applied', onError: 'failed',
        row: ['id'], key: ['id'], idempotent: false, reentry: 'repeat', attempts: 5, handler: `effects/${name}.js`,
      },
      target: { kind: 'origin', url: 'https://never.example.test' },
      issue: () => { throw new Error('never issued') },
    })
    const effects: Effects = { acquire: never('acquire'), 'conversion-google-ads': never('conversion-google-ads') }
    const { airlock, queued } = harness(db, effects, {}, undefined, {}, { acquire: { bridge: 'sofascore', deployed: false }, 'conversion-google-ads': null })
    assert.equal(await airlock.drain(), 2)
    assert.deepEqual(queued, [])
    const { rows } = await db.query<{ status: string; entered: number; kind: string; data: unknown }>(
      `SELECT r.status, l.entered, l.outcome->>'kind' AS kind, l.outcome->'data' AS data
         FROM sofa_request r JOIN airlock.external_effect_ledger l ON l.row->>'id' = r.id ORDER BY r.id`,
    )
    assert.deepEqual(rows, [
      { status: 'failed', entered: 0, kind: 'failed', data: { bridge: 'sofascore', deployment: 'shop', reason: 'not deployed' } },
      { status: 'failed', entered: 0, kind: 'failed', data: { deployment: 'shop', reason: 'not deployed' } },
    ])
  } finally {
    await db.close()
  }
})

// A bridge on cloudflare is the dispatcher's own container: the object counts
// and sends its run like any sink's, and the dispatcher's answer settles it.
const SOFA_REQUEST = `
  CREATE TABLE sofa_request (id text PRIMARY KEY, status text NOT NULL DEFAULT 'acquiring');
  INSERT INTO sofa_request (id) VALUES ('r1');
  INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('acquire:r1', 'acquire', '{"id":"r1"}', '{}');
  SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'acquire:r1'), job_key => airlock.job_key('acquire:r1'));
`
const acquire = (attempts: number, issue: Effects[string]['issue']): Effects => ({
  acquire: {
    declaration: {
      table: 'sofa_request', field: 'status', state: 'acquiring', onDone: 'applied', onError: 'failed',
      row: ['id'], key: ['id'], idempotent: false, reentry: 'repeat', attempts, handler: 'effects/acquire.js',
    },
    target: { kind: 'container', bridge: 'sofascore', binding: 'BRIDGE_SOFASCORE' },
    issue,
  },
})
/** A container binding whose one stub answers every call as told. */
const stub = (answer: () => Promise<Response>, asked: string[] = []) => ({
  getByName: (name: string) => ({ fetch: (request: Request) => { asked.push(`${name} ${request.method} ${request.url}`); return answer() } }),
})
const judge: Effects[string]['issue'] = async (_input, sink) => {
  const res = await sink.fetch('/acquire', { method: 'POST', body: { path: '/x' } })
  return res.status === 200 ? { done: res.body } : { failed: { status: res.status } }
}

Deno.test('a bridge deployed on cloudflare as a container is dispatched', async () => {
  const db = await ledger(SOFA_REQUEST)
  try {
    const asked: string[] = []
    const { airlock, queued, deliver } = harness(db, acquire(5, judge), { env: { BRIDGE_SOFASCORE: stub(() => Promise.resolve(new Response('{"accepted":true}', { status: 200 })), asked) } })
    await airlock.drain()
    assert.equal(queued.length, 1)
    assert.equal(await status(db, 'sofa_request', 'r1'), 'acquiring')
    await deliver()
    assert.deepEqual(asked, ['sofascore POST http://sofascore/acquire'])
    assert.equal(await status(db, 'sofa_request', 'r1'), 'applied')
    assert.equal(await entered(db, 'acquire:r1'), 1)
  } finally {
    await db.close()
  }
})

// @cloudflare/containers answered a first deploy's provisioning as a 503 the
// handler judged, so the effect settled failed on its first run; the stub
// (bridge.ts) now rejects what the infrastructure fails at, and the object
// treats it as an origin's transport error: counted, backed off, run again,
// unknown when the attempts run out.
Deno.test("a container the infrastructure cannot provide is the run's error, retried and unknown at the last attempt", async () => {
  const db = await ledger(SOFA_REQUEST)
  try {
    let calls = 0
    const provisioning = stub(() => { calls++; return Promise.reject(new Error('there is no container instance that can be provided to this durable object')) })
    const { airlock, deliver, lines } = harness(db, acquire(2, judge), { env: { BRIDGE_SOFASCORE: provisioning } })
    await airlock.drain()
    await deliver()
    assert.equal(calls, 1)
    assert.ok(lines.some(l => l.includes('run 1 failed') && l.includes('no container instance that can be provided')), JSON.stringify(lines))
    assert.deepEqual(await job(db, 'acquire:r1'), { attempts: 0, later: true })
    assert.equal(await status(db, 'sofa_request', 'r1'), 'acquiring')
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'acquire:r1'`)
    await airlock.drain()
    await deliver()
    assert.equal(calls, 2)
    const { rows: [l] } = await db.query<{ kind: string; entered: number }>(`SELECT outcome->>'kind' AS kind, entered FROM airlock.external_effect_ledger WHERE key = 'acquire:r1'`)
    assert.deepEqual(l, { kind: 'unknown', entered: 2 })
    assert.equal(await status(db, 'sofa_request', 'r1'), 'failed')
    assert.equal(await job(db, 'acquire:r1'), undefined)
  } finally {
    await db.close()
  }
})

// What the container itself answers is the sink's answer, for the handler to
// judge as it judges any sink's.
Deno.test("a container's own 500 is the handler's to judge", async () => {
  const db = await ledger(SOFA_REQUEST)
  try {
    const { airlock, deliver } = harness(db, acquire(5, judge), { env: { BRIDGE_SOFASCORE: stub(() => Promise.resolve(new Response('no such page', { status: 500 }))) } })
    await airlock.drain()
    await deliver()
    const { rows: [l] } = await db.query<{ kind: string; data: unknown; entered: number }>(`SELECT outcome->>'kind' AS kind, outcome->'data' AS data, entered FROM airlock.external_effect_ledger WHERE key = 'acquire:r1'`)
    assert.deepEqual(l, { kind: 'failed', data: { status: 500 }, entered: 1 })
    assert.equal(await status(db, 'sofa_request', 'r1'), 'failed')
    assert.equal(await job(db, 'acquire:r1'), undefined)
  } finally {
    await db.close()
  }
})

const secondsLeft = async (db: PGlite, key: string) =>
  (await db.query<{ s: number }>(`SELECT extract(epoch FROM run_at - now())::float AS s FROM graphile_worker._private_jobs WHERE payload->>'key' = $1`, [key])).rows[0].s

// The lease used to run out at the handler's bound and a minute from the
// send, while a claimed run could still be reconciling, issuing and storing
// bytes: the next run was dispatched over it, and a non-idempotent call was
// made twice.
Deno.test('a claim leases its run for as long as the run can still call its sink', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} })) }, {}, undefined, { leaseMs: 1_000, handlerTimeoutMs: 10_000 })
    await airlock.drain()
    assert.equal(queued.length, 1)
    assert.ok(await secondsLeft(db, 'e:d1') <= 1, 'unclaimed, the run holds the key for its delivery')
    assert.deepEqual(counted(await airlock.claim('e:d1', queued[0].token, crypto.randomUUID())), { effect: 'e', input: {}, entered: 1 })
    assert.ok(await secondsLeft(db, 'e:d1') > 60, 'claimed, it holds the key for its own bound')
    assert.equal(runBoundMs(draft(3, () => ({ done: {} })).declaration, 1), 2 * HANDLER_TIMEOUT_MS, 'issue and storing')
    assert.equal(runBoundMs(draft(3, () => ({ done: {} }), { idempotent: false, reentry: 'reconcile' }).declaration, 2), 3 * HANDLER_TIMEOUT_MS, 'reconcile, issue and storing')
  } finally {
    await db.close()
  }
})

// A lease that fires while its run is being claimed is a job Graphile already
// holds: the claim's renewal takes the key from it, and that job, running on,
// would have counted and sent a second run beside the claimed one.
Deno.test('a lease that fired while its run was claimed sends no second run', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} })) })
    await airlock.drain()
    assert.ok(await airlock.claim('e:d1', queued.splice(0)[0].token, crypto.randomUUID()))
    // The fired lease, as Graphile leaves it once a renewal took its key.
    await db.query(`SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d1'))`)
    await airlock.drain()
    assert.equal(queued.length, 0)
    assert.equal(await entered(db, 'e:d1'), 1)
  } finally {
    await db.close()
  }
})

// A run used to be counted as it was sent, inside a transaction held across
// the queue's round-trip: the object's database waited on the network, and a
// send that never arrived spent an attempt. Now the lease is committed first
// and the run counted when claimed, so a lost send costs only a resend.
Deno.test('a send that fails counts no run, and its lease sends it again under a new token', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    let refuse = true
    const { airlock, queued } = harness(db, { e: draft(1, () => ({ done: {} })) }, {}, undefined, {
      send: () => { if (refuse) { refuse = false; throw new Error('the queue refused the send') } },
    })
    await airlock.drain()
    assert.equal(queued.length, 0)
    assert.equal(await entered(db, 'e:d1'), 0)
    assert.deepEqual(await job(db, 'e:d1'), { attempts: 0, later: true }, 'the committed lease holds the key')
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    await airlock.drain()
    assert.equal(queued.length, 1)
    assert.deepEqual(counted(await airlock.claim('e:d1', queued[0].token, crypto.randomUUID())), { effect: 'e', input: {}, entered: 1 }, 'a one-attempt effect still runs')
  } finally {
    await db.close()
  }
})

// An object evicted after the commit and before the send leaves the lease and
// no message: the lease fires and sends one, and nothing was counted.
Deno.test('a commit whose send never happened is sent again by its lease', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} })) })
    await airlock.drain()
    const [lost] = queued.splice(0)
    await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    await airlock.drain()
    const [resent] = queued.splice(0)
    assert.equal(await airlock.claim('e:d1', lost.token, crypto.randomUUID()), null, 'the lost send names a stale dispatch')
    assert.deepEqual(counted(await airlock.claim('e:d1', resent.token, crypto.randomUUID())), { effect: 'e', input: {}, entered: 1 })
  } finally {
    await db.close()
  }
})

// The queue delivers at least once: the same message twice is one run.
Deno.test('a message delivered twice is claimed once', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} })) })
    await airlock.drain()
    const [run] = queued.splice(0)
    assert.ok(await airlock.claim('e:d1', run.token, crypto.randomUUID()))
    assert.equal(await airlock.claim('e:d1', run.token, crypto.randomUUID()), null)
    assert.equal(await entered(db, 'e:d1'), 1)
  } finally {
    await db.close()
  }
})

// A message sent before a reset names a key the loaded ledger may not hold.
Deno.test("a claim for a key the ledger does not hold is no run's", async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock } = harness(db, { e: draft(3, () => ({ done: {} })) })
    assert.equal(await airlock.claim('gone', '1:0', crypto.randomUUID()), null)
  } finally {
    await db.close()
  }
})

// Claims and answers share the object's one connection with its readers; at
// the default priority a deck's fan-out queued ahead of them.
Deno.test('claims and answers wait behind the online path, and an answer re-arms the clock', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, deliver, priorities, retried } = harness(db, { e: draft(3, () => ({ done: {} })) })
    await airlock.drain()
    const before = retried()
    priorities.splice(0)
    await deliver()
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    assert.ok(priorities.length > 0 && priorities.every((p) => p === 'low'), priorities.join(','))
    // A settle may arm a machine's deadline although no job is due.
    assert.ok(retried() > before, 'the clock is re-read after an answer')
  } finally {
    await db.close()
  }
})

// A transient failure reaching the object used to drop the run's answer: it
// waited out the lease, and an effect settling unknown on its next run was
// settled unknown for nothing.
Deno.test("the dispatcher retries reaching the object on what Cloudflare marks retryable, and on nothing else", async () => {
  const transient = () => Object.assign(new Error('Durable Object reset because its code was updated'), { retryable: true })
  let claims = 0, flagReads = 0
  const answers: unknown[] = []
  const cluster = {
    effectClaim: async () => {
      if (++claims < 3) throw transient()
      return { effect: 'e', input: {}, row: {}, entered: 1, at: '2026-11-27T10:00:00.000Z', until: Infinity }
    },
    effectFlags: async () => {
      if (++flagReads === 1) throw transient()
      return { active: true }
    },
    effectAnswer: async (_k: string, _n: number, a: unknown) => { answers.push(a) },
  }
  assert.equal(await dispatchRun(cluster, { e: draft(3, (_input, _sink, _secrets, flags) => ({ done: { ok: flags.active } })) }, { key: 'e:d1', token: '1:0' }, { ...DRAFTING, section: { flags: { active: 'on' } } }, {}, { rpcBackoffMs: 1 }), 'answered')
  assert.equal(claims, 3)
  assert.equal(flagReads, 2)
  assert.deepEqual((answers[0] as { outcome: { data: unknown } }).outcome.data, { ok: true })
  assert.equal(answers.length, 1)
  let refused = 0
  const refusing = { ...cluster, effectClaim: async () => { refused++; throw new Error('the data directory is loading') } }
  await assert.rejects(dispatchRun(refusing, {}, { key: 'e:d1', token: '1:0' }, DRAFTING, {}, { rpcBackoffMs: 1 }), /loading/)
  assert.equal(refused, 1)
})

// While a publish deploys the object before its dispatcher, the old
// dispatcher can claim a run for an effect only the new one knows: it threw
// past its answer, and the run waited out its lease.
Deno.test("an effect the dispatcher does not know is answered as the run's error", async () => {
  const answers: unknown[] = []
  const cluster = {
    effectClaim: async () => ({ effect: 'new', input: {}, row: {}, entered: 1, at: '2026-11-27T10:00:00.000Z', until: Infinity }),
    effectAnswer: async (_k: string, _n: number, a: unknown) => { answers.push(a) },
  }
  assert.equal(await dispatchRun(cluster, {}, { key: 'e:d1', token: '1:0' }, DRAFTING, {}), 'answered')
  assert.match((answers[0] as { error: string }).error, /not in this dispatcher's effects\.json/)
})

// A claim counts its run and renews the lease, which makes its token stale: a
// reply lost on the way back, asked again, found the token stale and dropped
// a counted run, which then settled unknown for an effect with no second try.
Deno.test('a claim asked again by its own claimant, after a lost reply, returns the run it counted', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(1, () => ({ done: {} })) })
    await airlock.drain()
    const [run] = queued.splice(0)
    const claimant = crypto.randomUUID()
    const first = await airlock.claim('e:d1', run.token, claimant)
    const again = await airlock.claim('e:d1', run.token, claimant)
    assert.deepEqual(again, first)
    assert.equal(await entered(db, 'e:d1'), 1, 'counted once')
    assert.equal(await airlock.claim('e:d1', run.token, crypto.randomUUID()), null, 'another delivery of the message claims nothing')
  } finally {
    await db.close()
  }
})

// A row the machine put back into the invoking state for another invocation
// was moved by a late answer for the first: the second's outcome then found
// the row gone from its state and its move was dropped.
Deno.test("a late answer moves only the invocation its key names, never the row's next one", async () => {
  const db = await ledger(`
    CREATE TABLE generation_draft (id text PRIMARY KEY, round int NOT NULL, status text NOT NULL DEFAULT 'drafting');
    INSERT INTO generation_draft (id, round) VALUES ('d1', 2);
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input, outcome) VALUES
      ('e:["d1", "1"]', 'e', '{"id":"d1"}', '{}', '{"target":"done","kind":"done","data":{},"reconciled":false}');
  `)
  try {
    const { airlock } = harness(db, { e: draft(3, () => ({ done: {} }), { key: ['id', 'round'] }) })
    await airlock.answer('e:["d1", "1"]', 1, { outcome: { target: 'done', kind: 'done', data: {}, reconciled: false } })
    assert.equal(await status(db, 'generation_draft', 'd1'), 'drafting', "round 2's invocation keeps its state")
  } finally {
    await db.close()
  }
})

// Regression: an onDone action that raised (an ON CONFLICT DO UPDATE meeting
// one row twice) refused the move, and only the airlock's own log said why.
// The outcome is the sink's answer and stands; the refusal is the program's,
// recorded beside it until a delivery lands the move.
Deno.test('a move the program refuses keeps its outcome, records the refusal, and lands once the program takes it', async () => {
  const db = await ledger(`${ONE_DRAFT}
    CREATE FUNCTION refuse_done() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status = 'done' THEN RAISE EXCEPTION 'ON CONFLICT DO UPDATE command cannot affect row a second time' USING ERRCODE = '21000'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER refuse_done BEFORE UPDATE ON generation_draft FOR EACH ROW EXECUTE FUNCTION refuse_done();
  `)
  try {
    const { airlock, lines } = harness(db, { e: draft(3, () => ({ done: { rates: 2 } })) })
    const done = { target: 'done', kind: 'done' as const, data: { rates: 2 }, reconciled: false }
    await assert.rejects(airlock.answer('e:d1', 1, { outcome: done }), /cannot affect row a second time/)
    assert.equal(await status(db, 'generation_draft', 'd1'), 'drafting')
    const ledgerRow = async () => (await db.query<{ outcome: unknown; refused: { sqlstate: string; message: string; at: string } | null }>(
      "SELECT outcome, refused FROM airlock.external_effect_ledger WHERE key = 'e:d1'")).rows[0]
    const refused = await ledgerRow()
    assert.deepEqual(refused.outcome, done)
    assert.equal(refused.refused?.sqlstate, '21000')
    assert.equal(refused.refused?.message, 'ON CONFLICT DO UPDATE command cannot affect row a second time')
    assert.ok(lines.some((l) => l.startsWith('e:d1: generation_draft {"id":"d1"} refused its move to done:')), lines.join('\n'))

    await db.exec('DROP TRIGGER refuse_done ON generation_draft')
    await airlock.answer('e:d1', 1, { outcome: done })
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    assert.deepEqual(await ledgerRow(), { outcome: done, refused: null })
  } finally {
    await db.close()
  }
})

// A trigger returning NULL suppresses the move without an error.
Deno.test('a move a trigger suppresses is recorded as refused, with no SQLSTATE', async () => {
  const db = await ledger(`${ONE_DRAFT}
    CREATE FUNCTION suppress() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$;
    CREATE TRIGGER suppress BEFORE UPDATE ON generation_draft FOR EACH ROW EXECUTE FUNCTION suppress();
  `)
  try {
    const { airlock } = harness(db, { e: draft(3, () => ({ failed: {} })) })
    await assert.rejects(airlock.answer('e:d1', 1, { outcome: { target: 'failed', kind: 'failed', data: {}, reconciled: false } }), /stays in drafting/)
    assert.equal(await status(db, 'generation_draft', 'd1'), 'drafting')
    const { rows: [{ outcome, refused }] } = await db.query<{ outcome: unknown; refused: { sqlstate: string | null } }>(
      "SELECT outcome, refused FROM airlock.external_effect_ledger WHERE key = 'e:d1'")
    assert.deepEqual(outcome, { target: 'failed', kind: 'failed', data: {}, reconciled: false })
    assert.equal(refused.sqlstate, null)
  } finally {
    await db.close()
  }
})

// The lease owns the retry once it is committed: the job that sent it used to
// throw on a failed send and stay behind as a dead job no sweep could see,
// one more each lease for every key the queue refused.
Deno.test('a send the queue refuses leaves no failed job behind, and says so', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, lines } = harness(db, { e: draft(3, () => ({ done: {} })) }, {}, undefined, {
      send: () => { throw new Error('the queue refused the send') },
    })
    await airlock.drain()
    const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE key IS NULL OR attempts > 0`)
    assert.equal(rows[0].n, 0, 'only the lease remains')
    assert.ok(lines.some((l) => l.includes("the dispatcher's queue refused run 1")), JSON.stringify(lines))
  } finally {
    await db.close()
  }
})

// Nothing is counted before a claim, so a queue backlog longer than the
// lease kept a run re-sent behind itself forever: each unclaimed send now
// waits twice as long as the last, up to the cap.
Deno.test('an unclaimed run is sent again after a lease that doubles each time, up to its cap', async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, queued } = harness(db, { e: draft(3, () => ({ done: {} })) }, {}, undefined, { leaseMs: 10_000, leaseCapMs: 30_000 })
    const leases: number[] = []
    for (let send = 0; send < 3; send++) {
      await airlock.drain()
      leases.push(Math.round(await secondsLeft(db, 'e:d1')))
      await db.query(`UPDATE graphile_worker._private_jobs SET run_at = now() WHERE payload->>'key' = 'e:d1'`)
    }
    assert.deepEqual(leases, [10, 20, 30])
    assert.equal(queued.length, 3)
  } finally {
    await db.close()
  }
})

// A wake that found nothing due re-read the clock on every insert's notice;
// it is re-read only when a lease or retry moved, or something settled.
Deno.test("a pass re-reads the clock when what is due moves, and leaves it when nothing did", async () => {
  const db = await ledger(ONE_DRAFT)
  try {
    const { airlock, retried } = harness(db, { e: draft(3, () => ({ done: {} })) })
    await airlock.drain()
    const leased = retried()
    assert.ok(leased > 0, 'the lease moved what is due')
    await airlock.drain()
    assert.equal(retried(), leased, 'a wake that changed nothing leaves the clock')
  } finally {
    await db.close()
  }
})

// An answer the object refused while its directory loaded was dropped: a
// paid call, its bytes already stored, was made again after the lease.
Deno.test('an answer refused while the directory loads is held until the run\'s lease would end, then fails loudly', async () => {
  const loading = () => new Error('the data directory is loading')
  let now = 0
  let refusals = 2
  const answers: unknown[] = []
  const cluster = {
    effectClaim: async () => ({ effect: 'e', input: {}, row: {}, entered: 1, at: '2026-11-27T10:00:00.000Z', until: 1_000 }),
    effectAnswer: async (_k: string, _n: number, a: unknown) => {
      now += 100
      if (refusals-- > 0) throw loading()
      answers.push(a)
    },
  }
  assert.equal(await dispatchRun(cluster, { e: draft(3, () => ({ done: { ok: true } })) }, { key: 'e:d1', token: '1:0' }, DRAFTING, {}, { rpcBackoffMs: 1, now: () => now }), 'answered')
  assert.equal(answers.length, 1)
  const stuck = { ...cluster, effectAnswer: async () => { now += 400; throw loading() } }
  now = 0
  await assert.rejects(dispatchRun(stuck, { e: draft(3, () => ({ done: {} })) }, { key: 'e:d1', token: '1:0' }, DRAFTING, {}, { rpcBackoffMs: 1, now: () => now }), /loading/)
})

Deno.test('dead sweep deliveries stop at moves, surface in airlock.dead_letter, and resume only on redrive', async () => {
  const db = await ledger(`
    DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service') THEN CREATE ROLE service; END IF; END $$;
    ${ONE_DRAFT}
    INSERT INTO generation_draft (id) VALUES ('d2');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d2', 'e', '{"id":"d2"}', '{"secret":"keep"}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d2'), job_key => airlock.job_key('e:d2'));
    UPDATE graphile_worker._private_jobs SET attempts = max_attempts, last_error = 'sink unreachable'
     WHERE key IN (airlock.job_key('e:d1'), airlock.job_key('e:d2'));
    CREATE FUNCTION refuse_move() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.status IN ('done', 'failed') THEN RAISE EXCEPTION 'deterministic action failure' USING ERRCODE = '21000'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER refuse_move BEFORE UPDATE ON generation_draft FOR EACH ROW EXECUTE FUNCTION refuse_move();
  `)
  try {
    const { airlock, lines } = harness(db, { e: draft(3, () => ({ done: {} }), { moves: 2 }) }, {}, undefined, { housekeepingMs: 0 })
    const done = { target: 'done', kind: 'done' as const, data: {}, reconciled: false }
    await db.query("UPDATE airlock.external_effect_ledger SET outcome = $1::jsonb WHERE key = 'e:d1'", [JSON.stringify(done)])

    await airlock.drain()
    assert.deepEqual((await db.query("SELECT key, moves, dead_at IS NOT NULL AS dead FROM airlock.external_effect_ledger ORDER BY key")).rows, [
      { key: 'e:d1', moves: 1, dead: false },
      { key: 'e:d2', moves: 1, dead: false },
    ])
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM airlock.dead_letter")).rows[0].n, 0)

    await airlock.drain()
    const dead = (await db.query<{ key: string; effect: string; row: unknown; last_error: string; moves: number; refused: { sqlstate: string } | null }>(
      "SELECT key, effect, row, last_error, moves, refused FROM airlock.dead_letter ORDER BY key")).rows
    assert.equal(dead.length, 2)
    assert.equal(dead[0].key, 'e:d1')
    assert.equal(dead[0].moves, 2)
    assert.match(dead[0].last_error, /deterministic action failure/)
    assert.equal(dead[0].refused?.sqlstate, '21000')
    assert.equal(dead[1].key, 'e:d2')
    assert.equal(dead[1].moves, 2)
    assert.ok(!('input' in dead[1]), 'dead_letter omits input')
    assert.ok(lines.some((l) => l.startsWith('e:d1: parked as dead letter after 2 sweep deliveries:')), lines.join('\n'))

    const linesBefore = lines.length
    await airlock.drain()
    assert.equal(lines.length, linesBefore, 'parked dead letters are skipped on later sweeps')

    const priv = (await db.query<{ dl: boolean; ledger: boolean; redrive: boolean; end_inv: boolean }>(`
      SELECT has_table_privilege('service', 'airlock.dead_letter', 'SELECT') AS dl,
             has_table_privilege('service', 'airlock.external_effect_ledger', 'SELECT') AS ledger,
             has_function_privilege('service', 'airlock.redrive(text)', 'EXECUTE') AS redrive,
             has_function_privilege('service', 'airlock.end_invocation(text, text, text, text, text)', 'EXECUTE') AS end_inv`)).rows[0]
    assert.deepEqual(priv, { dl: true, ledger: false, redrive: false, end_inv: false })

    await assert.rejects(db.query("SELECT airlock.redrive('e:missing')"), /holds no e:missing/)
    await db.exec("DROP TRIGGER refuse_move ON generation_draft")
    await db.query("SELECT airlock.redrive('e:d1')")
    await assert.rejects(db.query("SELECT airlock.redrive('e:d1')"), /not a dead letter/)

    await airlock.drain()
    assert.equal(await status(db, 'generation_draft', 'd1'), 'done')
    assert.equal(await status(db, 'generation_draft', 'd2'), 'drafting', 'd2 stays parked until redriven')
    assert.deepEqual((await db.query("SELECT key FROM airlock.dead_letter")).rows, [{ key: 'e:d2' }])
  } finally {
    await db.close()
  }
})

Deno.test('end_invocation forces a stuck row out without re-running onDone and fences late runs', async () => {
  const db = await ledger(`
    ${ONE_DRAFT}
    INSERT INTO generation_draft (id) VALUES ('d2');
    INSERT INTO airlock.external_effect_ledger (key, effect, row, input) VALUES ('e:d2', 'e', '{"id":"d2"}', '{}');
    SELECT graphile_worker.add_job('external_effect', json_build_object('key', 'e:d2'), job_key => airlock.job_key('e:d2'));
    CREATE FUNCTION guard_draft() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      outcome jsonb;
      ending_ok boolean;
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NEW; END IF;
      IF TG_OP = 'UPDATE' AND OLD.status = 'drafting' THEN
        IF coalesce(current_setting('airlock.ending', true), '') <> '' THEN
          IF current_setting('airlock.ending', true) IS DISTINCT FROM jsonb_build_object('key', 'e:' || OLD.id, 'target', NEW.status)::text THEN
            RAISE EXCEPTION 'bad ending guc';
          END IF;
          EXECUTE 'SELECT EXISTS (SELECT 1 FROM airlock.external_effect_ledger WHERE key = $1 AND ended->>''target'' = $2)'
            INTO ending_ok USING 'e:' || OLD.id, NEW.status;
          IF NOT ending_ok THEN RAISE EXCEPTION 'missing ended record'; END IF;
          PERFORM set_config('airlock.ending', 'ended', true);
          RETURN NEW;
        END IF;
        SELECT l.outcome INTO outcome FROM airlock.external_effect_ledger l WHERE l.key = 'e:' || OLD.id;
        IF outcome IS NULL OR outcome->>'target' IS DISTINCT FROM NEW.status THEN
          RAISE EXCEPTION 'leaves drafting only by recorded outcome';
        END IF;
        IF NEW.status = 'done' THEN
          RAISE EXCEPTION 'onDone bug' USING ERRCODE = '21000';
        END IF;
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER guard_draft BEFORE UPDATE ON generation_draft FOR EACH ROW EXECUTE FUNCTION guard_draft();
  `)
  try {
    const { airlock } = harness(db, { e: draft(3, () => ({ done: {} }), { moves: 1 }) }, {}, undefined, { housekeepingMs: 0 })
    const done = { target: 'done', kind: 'done' as const, data: { paid: true }, reconciled: false }
    await db.query("UPDATE airlock.external_effect_ledger SET outcome = $1::jsonb WHERE key = 'e:d1'", [JSON.stringify(done)])
    await db.query("UPDATE graphile_worker._private_jobs SET attempts = max_attempts, last_error = 'dead' WHERE key = airlock.job_key('e:d1')")
    await airlock.drain()
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM airlock.dead_letter WHERE key = 'e:d1'")).rows[0].n, 1)

    await assert.rejects(db.query("SELECT airlock.end_invocation('e:d1', 'generation_draft', 'status', 'failed', '   ')"), /reason is required/)
    await assert.rejects(db.query("SELECT airlock.end_invocation('e:d1', 'generation_draft', 'status', NULL, 'abort')"), /target state is required/)
    await assert.rejects(db.query("SELECT airlock.end_invocation('e:missing', 'generation_draft', 'status', 'failed', 'abort')"), /holds no e:missing/)

    await db.query("SELECT airlock.end_invocation('e:d1', 'generation_draft', 'status', 'failed', 'onDone broken')")
    assert.equal(await status(db, 'generation_draft', 'd1'), 'failed')
    const l1 = (await db.query<{ outcome: unknown; refused: { sqlstate: string }; dead_at: unknown; ended: { target: string; reason: string; by: string } }>(
      "SELECT outcome, refused, dead_at, ended FROM airlock.external_effect_ledger WHERE key = 'e:d1'")).rows[0]
    assert.deepEqual(l1.outcome, done, 'recorded outcome stands')
    assert.equal(l1.refused.sqlstate, '21000', 'recorded refusal stands')
    assert.equal(l1.dead_at, null)
    assert.equal(l1.ended.target, 'failed')
    assert.equal(l1.ended.reason, 'onDone broken')
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM airlock.dead_letter WHERE key = 'e:d1'")).rows[0].n, 0)
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE key = airlock.job_key('e:d1')")).rows[0].n, 0)

    await assert.rejects(db.query("SELECT airlock.end_invocation('e:d1', 'generation_draft', 'status', 'failed', 'again')"), /already ended/)
    await assert.rejects(db.query("SELECT airlock.redrive('e:d1')"), /was ended/)

    // Ending an in-flight (outcome IS NULL) invocation fences subsequent claim/answer/drain.
    await airlock.drain()
    const token = (await db.query<{ t: string }>("SELECT id || ':' || revision AS t FROM graphile_worker._private_jobs WHERE key = airlock.job_key('e:d2')")).rows[0].t
    await db.query("SELECT airlock.end_invocation('e:d2', 'generation_draft', 'status', 'failed', 'operator cancel')")
    assert.equal(await status(db, 'generation_draft', 'd2'), 'failed')
    assert.equal(await airlock.claim('e:d2', token, 'worker-1'), null)
    await airlock.answer('e:d2', 1, { outcome: done })
    assert.equal(await status(db, 'generation_draft', 'd2'), 'failed')
    assert.equal((await db.query<{ outcome: unknown }>("SELECT outcome FROM airlock.external_effect_ledger WHERE key = 'e:d2'")).rows[0].outcome, null)

    // A row no longer in its invoking state cannot be ended.
    await db.query("UPDATE generation_draft SET status = 'done' WHERE id = 'd2'")
    await db.query("UPDATE airlock.external_effect_ledger SET ended = NULL WHERE key = 'e:d2'")
    await assert.rejects(db.query("SELECT airlock.end_invocation('e:d2', 'generation_draft', 'status', 'failed', 'too late')"), /not in its invoking state/)

    // A late answer or LANDED_SQL cannot clear refused after end_invocation.
    await db.query("UPDATE airlock.external_effect_ledger SET ended = jsonb_build_object('target', 'failed') WHERE key = 'e:d2'")
    await db.query("UPDATE airlock.external_effect_ledger SET refused = jsonb_build_object('message', 'kept') WHERE key = 'e:d2'")
    await airlock.answer('e:d2', 1, { outcome: done })
    assert.deepEqual((await db.query<{ refused: unknown }>("SELECT refused FROM airlock.external_effect_ledger WHERE key = 'e:d2'")).rows[0].refused, { message: 'kept' })
  } finally {
    await db.close()
  }
})

Deno.test('readDue schedules next housekeeping sweep while exhausted un-parked jobs remain', async () => {
  const db = await ledger(`
    ${ONE_DRAFT}
    CREATE FUNCTION refuse_done() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_OP = 'UPDATE' AND OLD.status = 'drafting' AND NEW.status = 'done' THEN
        RAISE EXCEPTION 'onDone bug';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER refuse_done BEFORE UPDATE ON generation_draft FOR EACH ROW EXECUTE FUNCTION refuse_done();
  `)
  try {
    const { airlock, retried } = harness(db, { e: draft(3, () => ({ done: {} }), { moves: 2 }) }, {}, undefined, { housekeepingMs: 50 })
    const done = { target: 'done', kind: 'done' as const, data: {}, reconciled: false }
    await db.query("UPDATE airlock.external_effect_ledger SET outcome = $1::jsonb WHERE key = 'e:d1'", [JSON.stringify(done)])
    await db.query("UPDATE graphile_worker._private_jobs SET attempts = max_attempts, last_error = 'dead' WHERE key = airlock.job_key('e:d1')")

    // First sweep fails once (moves=1/2); retryAt() stays scheduled for the next housekeeping sweep.
    const beforeFirst = Date.now()
    await airlock.drain()
    const firstDue = airlock.retryAt()
    assert.notEqual(firstDue, null)
    assert.ok(firstDue! >= beforeFirst && firstDue! <= beforeFirst + 500)
    assert.equal(retried(), 1)

    await new Promise((r) => setTimeout(r, 60))
    await airlock.drain()
    // Second sweep parks dead_at (moves=2/2); retryAt() clears to null.
    assert.equal(airlock.retryAt(), null)
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM airlock.dead_letter WHERE key = 'e:d1'")).rows[0].n, 1)
  } finally {
    await db.close()
  }
})
