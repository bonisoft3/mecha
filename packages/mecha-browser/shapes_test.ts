import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { createShapes, RETAINED } from './shapes.ts'

async function fixture(tables = ['item']) {
  const db = await PGlite.create()
  await db.exec("CREATE TABLE item(id integer PRIMARY KEY, value integer NOT NULL, scope_id text NOT NULL DEFAULT 'public:')")
  if (tables.includes('other')) await db.exec('CREATE TABLE other (LIKE item INCLUDING ALL)')
  let tail: Promise<unknown> = Promise.resolve()
  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const result = tail.then(fn)
    tail = result.then(() => {}, () => {})
    return result
  }
  const failures: Error[] = []
  const notifications: { op: string; table: string }[] = []
  let afterRead: (() => Promise<void>) | null = null
  const holdRead = () => {
    let release!: () => void
    let arrived!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    const ready = new Promise<void>(resolve => { arrived = resolve })
    afterRead = () => { arrived(); return wait }
    return { ready, release }
  }
  const shapes = await createShapes({ db, tables, serialize,
    serializeLow: async fn => { const result = await serialize(fn); const pause = afterRead; afterRead = null; if (pause) await pause(); return result },
    fail: error => failures.push(error) })
  await db.listen('shape', payload => { notifications.push(JSON.parse(payload)) })
  const serve = (query = 'offset=-1', reach = () => Promise.resolve(['public:'])) => shapes.serve(new Request('http://shape/?table=item&' + query), reach)
  const write = async (sql: string) => { await serialize(() => db.exec(sql)); await serialize(async () => {}) }
  const close = async () => { await serialize(async () => {}); await db.close(); assert.deepEqual(failures, []) }
  return { db, shapes, serialize, serve, write, close, notifications, holdRead, failures }
}
const position = (r: Response) => `offset=${r.headers.get('electric-offset')}&handle=${r.headers.get('electric-handle')}`
async function reset(response: Response) {
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), [{ headers: { control: 'must-refetch' } }])
}

for (const operation of ['INSERT', 'UPDATE', 'DELETE']) Deno.test(`bulk ${operation} emits one reset and the snapshot recovers`, async () => {
  const f = await fixture()
  try {
    if (operation !== 'INSERT') await f.write(`INSERT INTO item SELECT i,i FROM generate_series(1,${RETAINED + 1}) i`)
    const before = await f.serve('offset=now'); f.notifications.length = 0
    await f.write(operation === 'INSERT' ? `INSERT INTO item SELECT i,i FROM generate_series(1,${RETAINED + 1}) i` : operation === 'UPDATE' ? 'UPDATE item SET value=value+1' : 'DELETE FROM item')
    assert.deepEqual(f.notifications.map(x => x.op), ['RESET'])
    await reset(await f.serve(position(before)))
    const fresh = await f.serve()
    const rows = (await fresh.json() as { value?: unknown }[]).filter(x => x.value)
    assert.equal(rows.length, operation === 'DELETE' ? 0 : RETAINED + 1)
    assert.notEqual(fresh.headers.get('electric-handle'), before.headers.get('electric-handle'))
    f.notifications.length = 0
    await f.write('UPDATE item SET value=0 WHERE false; DELETE FROM item WHERE false; INSERT INTO item SELECT 0,0 WHERE false')
    assert.equal(f.notifications.length, 0)
    const caughtUp = await f.serve(position(fresh))
    assert.equal(caughtUp.status, 200)
    assert.deepEqual(await caughtUp.json(), [{ headers: { control: 'up-to-date', global_last_seen_lsn: '0' } }])
  } finally { await f.close() }
})

Deno.test('one transaction bounds many statements and discards queued pre-reset row reads', async () => {
  const f = await fixture()
  try {
    const before = await f.serve('offset=now')
    const query = f.db.query.bind(f.db)
    let reads = 0
    f.db.query = ((sql: string, ...args: unknown[]) => {
      if (sql.includes('WHERE "id" = $1')) reads++
      return query(sql, ...args as Parameters<typeof query> extends [string, ...infer R] ? R : never)
    }) as typeof f.db.query
    await f.write(`DO $$ BEGIN FOR i IN 1..${RETAINED + 50} LOOP INSERT INTO item VALUES(i,i); END LOOP; END $$`)
    assert.equal(f.notifications.length, RETAINED + 1)
    assert.equal(f.notifications.filter(x => x.op === 'RESET').length, 1)
    assert.equal(reads, 0, 'obsolete queued entries must not read or fill the new generation')
    await reset(await f.serve(position(before)))
    const fresh = await f.serve('offset=now')
    f.notifications.length = 0
    await f.write('UPDATE item SET value=42 WHERE id=1')
    const change = await f.serve(position(fresh))
    assert.equal(change.status, 200)
    const messages = await change.json() as { value?: { value: string }; headers: { operation?: string } }[]
    assert.equal(messages[0].headers.operation, 'update')
    assert.equal(messages[0].value?.value, '42')
    assert.equal(f.notifications.length, 1)
    assert.equal(reads, 1)
  } finally { await f.close() }
})

Deno.test('the notification budget is shared across tables in one transaction', async () => {
  const f = await fixture(['item', 'other'])
  try {
    const before = await f.serve('offset=now')
    const other = await f.shapes.serve(new Request('http://shape/?table=other&offset=now'), () => Promise.resolve(['public:']))
    const count = Math.floor(RETAINED * 0.6)
    await f.write(`BEGIN; INSERT INTO item SELECT i,i FROM generate_series(1,${count}) i;
      INSERT INTO other SELECT i,i FROM generate_series(1,${count}) i;
      UPDATE item SET value=value+1; COMMIT`)
    assert.equal(f.notifications.length, count + 2)
    assert.deepEqual(f.notifications.filter(x => x.op === 'RESET').map(x => x.table), ['other', 'item'])
    await reset(await f.serve(position(before)))
    await reset(await f.shapes.serve(new Request('http://shape/?table=other&' + position(other)), () => Promise.resolve(['public:'])))
  } finally { await f.close() }
})

Deno.test('rollback emits nothing, while truncate resets even an empty table', async () => {
  const f = await fixture()
  try {
    const before = await f.serve('offset=now')
    await f.write(`BEGIN; INSERT INTO item SELECT i,i FROM generate_series(1,${RETAINED + 1}) i; ROLLBACK`)
    assert.equal(f.notifications.length, 0)
    const caughtUp = await f.serve(position(before))
    assert.equal(caughtUp.status, 200)
    assert.deepEqual(await caughtUp.json(), [{ headers: { control: 'up-to-date', global_last_seen_lsn: '0' } }])
    await f.write('TRUNCATE item')
    await reset(await f.serve(position(before)))
    assert.deepEqual(f.notifications.map(x => x.op), ['RESET'])
  } finally { await f.close() }
})

// Observe registration on this request alone. Abort an unexpected wait so
// a missed wakeup fails the assertion without waiting for the poll timeout.
function livePoll(table: string, before: Response, onWait?: () => void) {
  const controller = new AbortController()
  const req = new Request(`http://shape/?table=${table}&${position(before)}&live=true`, { signal: controller.signal })
  let waited = false
  req.signal.addEventListener = new Proxy(req.signal.addEventListener, {
    apply(listen, signal, args) {
      Reflect.apply(listen, signal, args)
      if (args[0] === 'abort') {
        waited = true
        queueMicrotask(onWait ?? (() => controller.abort()))
      }
    },
  })
  return { req, waited: () => waited }
}

Deno.test('a live poll returns 410 when the log breaks during the scope lookup', async () => {
  const f = await fixture()
  try {
    const poll = livePoll('item', await f.serve('offset=now'))
    const response = await f.shapes.serve(poll.req, async () => {
      await f.write(`DROP TABLE item; SELECT pg_notify('shape', '{"table":"item","op":"UPDATE","key":{"id":1},"scope":"public:"}')`)
      return ['public:']
    })
    assert.match(f.failures.shift()!.message, /lost a change to item/)
    assert.equal(response.status, 410)
    assert.equal(poll.waited(), false)
  } finally { await f.close() }
})

for (const { timing, hidden } of [
  { timing: 'before scan' },
  { timing: 'between scan and registration' },
  { timing: 'between scan and registration', hidden: true },
  { timing: 'after registration' },
]) Deno.test(`live poll ${hidden ? 'filters' : 'receives'} a fill ${timing}`, async () => {
  const f = await fixture()
  try {
    const before = await f.serve('offset=now')
    const reading = Promise.withResolvers<void>()
    const row = Promise.withResolvers<Awaited<ReturnType<typeof f.db.query>>>()
    const query = f.db.query.bind(f.db)
    f.db.query = ((sql: string, ...args: unknown[]) => {
      if (!sql.includes('WHERE "id" = $1')) return Reflect.apply(query, f.db, [sql, ...args])
      reading.resolve()
      return row.promise
    }) as typeof f.db.query
    await f.serialize(() => f.db.exec(`SELECT pg_notify('shape', '{"table":"item","op":"UPDATE","key":{"id":1},"scope":"public:","txid":17018}')`))
    await reading.promise
    const fill = () => row.resolve({ fields: [], rows: [{ r: { id: '1', value: '42', scope_id: 'public:' } }] })
    const poll = livePoll('item', before, timing === 'after registration' ? fill : undefined)
    if (timing === 'before scan') fill()
    // Let pending() subscribe first. Resolving reach queues the scan just ahead of the fill.
    const reach = () => new Promise<string[]>(resolve => {
      queueMicrotask(() => {
        resolve(hidden ? ['user:other'] : ['public:'])
        if (timing === 'between scan and registration') fill()
      })
    })
    const response = await f.shapes.serve(poll.req, reach)
    assert.equal(poll.waited(), timing === 'after registration')
    assert.equal(response.headers.get('electric-offset'), '1_0')
    const messages = await response.json()
    if (hidden) assert.deepEqual(messages, [{ headers: { control: 'up-to-date', global_last_seen_lsn: '1' } }])
    else assert.deepEqual(messages[0].headers.txids, [17018])
    assert.equal(f.notifications.length, 1)
  } finally {
    await f.close()
  }
})

Deno.test('reset wakes long polls and fences delayed scope and subset reads', async () => {
  const f = await fixture()
  try {
    const before = await f.serve('offset=now')
    const live = f.serve(position(before) + '&live=true')
    await f.write(`INSERT INTO item SELECT i,i FROM generate_series(1,${RETAINED + 1}) i`)
    await reset(await live)
    const fresh = await f.serve('offset=now')
    let release!: () => void
    const held = new Promise<void>(resolve => { release = resolve })
    const subset = f.serve(position(fresh) + '&subset__where=true', async () => { await held; return ['public:'] })
    await f.write('TRUNCATE item')
    release()
    await reset(await subset)
    await reset(await f.serve(position(fresh) + '&subset__where=true'))
    const current = await f.serve('offset=now')
    await f.write('INSERT INTO item VALUES(1,1)')
    let resume!: () => void
    const deferred = new Promise<void>(resolve => { resume = resolve })
    const log = f.serve(position(current), async () => { await deferred; return ['public:'] })
    await f.write('TRUNCATE item')
    resume()
    await reset(await log)
  } finally { await f.close() }
})

Deno.test('a completed subset read cannot answer with its old generation after reset', async () => {
  const f = await fixture()
  try {
    await f.write('INSERT INTO item VALUES(1,1)')
    const before = await f.serve('offset=now')
    for (const query of [position(before) + '&subset__where=true', 'offset=-1']) {
      const gate = f.holdRead()
      const response = f.serve(query)
      await gate.ready
      await f.write('TRUNCATE item')
      gate.release()
      await reset(await response)
    }
  } finally { await f.close() }
})

for (const syncMode of ['on-demand', 'eager'] as const) Deno.test(`Electric ${syncMode} collection reloads and confirms bulk updates and deletes after reset`, async () => {
  const { createCollection, createLiveQueryCollection, eq } = await import('@tanstack/db')
  const { electricCollectionOptions } = await import('@tanstack/electric-db-collection')
  const f = await fixture()
  await f.write(`INSERT INTO item SELECT i,i FROM generate_series(1,${RETAINED + 1}) i`)
  const requests: URL[] = []
  const collection = createCollection(electricCollectionOptions({
    id: 'shape-reset-regression', getKey: (row: { id: number; value: number }) => row.id, syncMode,
    shapeOptions: {
      url: 'http://shape/', params: { table: 'item' },
      fetchClient: (input, init) => {
        const request = new Request(input, init)
        requests.push(new URL(request.url))
        return f.shapes.serve(request, () => Promise.resolve(['public:']))
      },
    },
  }))
  const view = createLiveQueryCollection({ query: q => q.from({ row: collection }).where(({ row }) => eq(row.id, 1)) })
  // Keep the consumer alive while asserting recovery; unobserved live queries are collected.
  const subscription = view.subscribeChanges(() => {})
  const until = async (condition: () => boolean) => {
    for (let i = 0; i < 1000; i++) {
      if (condition()) return
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('active collection did not recover after shape reset')
  }
  try {
    view.startSyncImmediate()
    await until(() => view.get(1)?.value === 1)
    const subsets = () => requests.filter(url => url.searchParams.has('subset__where')).length
    const before = subsets()
    const change = async (sql: string) => await f.serialize(async () => {
      await f.db.exec('BEGIN')
      await f.db.exec(sql)
      const txid = Number((await f.db.query<{ id: string }>('SELECT pg_current_xact_id()::xid::text AS id')).rows[0].id)
      await f.db.exec('COMMIT')
      return txid
    })
    const updated = await change('UPDATE item SET value=value+100')
    await collection.utils.awaitTxId(updated, 10_000)
    await until(() => view.get(1)?.value === 101)
    if (syncMode === 'on-demand') assert.ok(subsets() > before, 'existing demand must reload without recreating the collection')
    const deleted = await change('DELETE FROM item')
    await collection.utils.awaitTxId(deleted, 10_000)
    await until(() => view.size === 0)
  } finally {
    subscription.unsubscribe()
    await view.cleanup()
    await collection.cleanup()
    await f.close()
  }
})

Deno.test('shape upgrades remove retired row and statement triggers with qualified relation names', async () => {
  const db = await PGlite.create()
  const notifications: string[] = []
  try {
    await db.exec(`CREATE TABLE kept(id integer PRIMARY KEY, scope_id text DEFAULT 'public:');
      CREATE TABLE retired(id integer PRIMARY KEY, scope_id text DEFAULT 'public:');
      CREATE SCHEMA "Archive"; CREATE TABLE "Archive".kept(LIKE kept INCLUDING ALL);
      CREATE VIEW retired_view AS SELECT * FROM retired;
      CREATE FUNCTION shape_notify() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_notify('shape','legacy'); RETURN NEW; END $$;
      CREATE TRIGGER shape_notify AFTER INSERT ON retired FOR EACH ROW EXECUTE FUNCTION shape_notify();
      CREATE TRIGGER shape_notify_insert AFTER INSERT ON "Archive".kept REFERENCING NEW TABLE AS shape_rows
        FOR EACH STATEMENT EXECUTE FUNCTION shape_notify();
      CREATE TRIGGER shape_notify INSTEAD OF INSERT ON retired_view FOR EACH ROW EXECUTE FUNCTION shape_notify();`)
    await db.listen('shape', payload => { notifications.push(payload) })
    await createShapes({ db, tables: ['kept', 'retired_view'], schema: { retired_view: { durability: 'server' } },
      serialize: fn => fn(), fail: error => { throw error } })
    await db.exec('INSERT INTO retired VALUES(1); INSERT INTO "Archive".kept VALUES(1); INSERT INTO retired_view VALUES(2)')
    assert.deepEqual(notifications, [])
    assert.deepEqual((await db.query('SELECT id FROM retired ORDER BY id')).rows, [{ id: 1 }, { id: 2 }])
    assert.deepEqual((await db.query(`SELECT n.nspname AS schema,c.relname AS relation,count(*)::integer AS triggers
      FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE t.tgfoid='shape_notify()'::regprocedure GROUP BY n.nspname,c.relname`)).rows,
    [{ schema: 'public', relation: 'kept', triggers: 4 }])
  } finally { await db.close() }
})

// A table that states its reach is read by whoever its edges name, as the
// stack's Electric reads one shape's predicate over them.
Deno.test('a table that states its reach is served by its edges: snapshot, subset, changes, and reach that moves', async () => {
  const db = await PGlite.create()
  try {
    const reach = await Deno.readTextFile(new URL('../../services/database/rls/reach.sql', import.meta.url))
    const part = (from: string, to: string) => reach.slice(reach.indexOf(from), reach.indexOf(to, reach.indexOf(from)) + to.length)
    await db.exec(`CREATE SCHEMA mecha;
      ${part('CREATE TABLE IF NOT EXISTS mecha.reach (', ');')}
      ${part('CREATE OR REPLACE FUNCTION mecha.reach_where', 'END $$;')}
      ${part('CREATE OR REPLACE FUNCTION mecha.reach_holds', 'END $$;')}
      CREATE TABLE member(id integer PRIMARY KEY, group_id text NOT NULL, user_id text NOT NULL, scope_id text);
      CREATE TABLE note(id integer PRIMARY KEY, title text, scope_id text);
      CREATE TABLE line(id integer PRIMARY KEY, note_id integer NOT NULL, scope_id text);
      CREATE TABLE note_reach(row_id integer NOT NULL REFERENCES note(id) ON DELETE CASCADE, group_id text NOT NULL, PRIMARY KEY (row_id, group_id));
      INSERT INTO mecha.reach VALUES ('public.note', 'id', 'public.note_reach', 'public.member', 'group_id', 'user_id'),
        ('public.line', 'note_id', 'public.note_reach', 'public.member', 'group_id', 'user_id');
      INSERT INTO member VALUES (1, 'team', 'ana');
      INSERT INTO note VALUES (1, 'hers', null), (2, 'the team''s', null), (3, 'another''s', null);
      INSERT INTO note_reach VALUES (1, 'user:ana'), (2, 'team'), (3, 'user:bob');
      INSERT INTO line VALUES (10, 1, null), (20, 2, null), (30, 3, null);`)
    let tail: Promise<unknown> = Promise.resolve()
    const serialize = <T>(fn: () => Promise<T>): Promise<T> => { const result = tail.then(fn); tail = result.then(() => {}, () => {}); return result }
    const shapes = await createShapes({ db, tables: ['member', 'note', 'line'], serialize, fail: (error) => { throw error } })
    const ask = (table: string, query: string, who: string | null = 'ana') => shapes.serve(new Request(`http://shape/?table=${table}&${query}`), () => Promise.resolve([]), who)
    const ids = async (res: Response) => ((await res.json()) as { value?: { id: string }; headers: { operation?: string } }[]).filter((m) => m.value).map((m) => `${m.headers.operation}:${m.value!.id}`)
    const settled = async () => { for (let i = 0; i < 5; i++) await serialize(() => new Promise((r) => setTimeout(r, 5))) }

    let note = await ask('note', 'offset=-1')
    let line = await ask('line', 'offset=-1')
    assert.deepEqual([await ids(note.clone()), await ids(line.clone())], [['insert:1', 'insert:2'], ['insert:10', 'insert:20']])
    assert.deepEqual(await ids(await ask('note', 'offset=-1', null)), [])
    const page = await (await ask('note', 'subset__where="id"%20%3E%201')).json() as { data: { value: { id: string } }[] }
    assert.deepEqual(page.data.map((m) => m.value.id), ['2'])

    // The first scan sees only Bob's note. Queue Ana's fill ahead of
    // reach_holds so its wakeup precedes the empty scan's return.
    const poll = livePoll('note', await ask('note', 'offset=now'))
    await db.exec("UPDATE note SET title = 'hidden' WHERE id = 3")
    await serialize(async () => {})
    const { live } = await serialize(async () => {
      await db.exec("UPDATE note SET title = 'visible' WHERE id = 1")
      return { live: shapes.serve(poll.req, () => Promise.resolve([]), 'ana') }
    })
    assert.deepEqual(await ids(await live), ['update:1'])
    assert.equal(poll.waited(), false)
    note = await ask('note', 'offset=now')

    // A change is the reader's while the edges name its row for them.
    await db.exec("UPDATE note SET title = 'x' WHERE id IN (2, 3); INSERT INTO line VALUES (31, 3, null), (21, 2, null)")
    await settled()
    assert.deepEqual([await ids(await ask('note', position(note))), await ids(await ask('line', position(line)))], [['update:2'], ['insert:21']])

    // A row that goes from under one that stands is said to that one's readers alone.
    line = await ask('line', 'offset=now')
    await db.exec('DELETE FROM line WHERE id IN (30, 10)')
    await settled()
    assert.deepEqual(await ids(await ask('line', position(line))), ['delete:10'])

    // One moved under a row its readers do not reach starts the table over:
    // nothing says who held it.
    line = await ask('line', 'offset=now')
    await db.exec('UPDATE line SET note_id = 3 WHERE id = 21')
    await settled()
    assert.equal((await ask('line', position(line))).status, 409)
    assert.deepEqual(await ids(await ask('line', 'offset=-1')), ['insert:20'])

    // A row newly shared is said again with what is under it.
    note = await ask('note', 'offset=now'); line = await ask('line', 'offset=now')
    await db.exec("INSERT INTO note_reach VALUES (3, 'team')")
    await settled()
    assert.deepEqual([await ids(await ask('note', position(note))), (await ids(await ask('line', position(line)))).sort()], [['update:3'], ['update:21', 'update:31']])

    // Reach withdrawn, by an edge or by the membership list, starts its tables over.
    note = await ask('note', 'offset=now'); line = await ask('line', 'offset=now')
    await db.exec("DELETE FROM note_reach WHERE row_id = 3 AND group_id = 'team'")
    await settled()
    assert.deepEqual([(await ask('note', position(note))).status, (await ask('line', position(line))).status], [409, 409])
    note = await ask('note', 'offset=now')
    await db.exec('DELETE FROM member WHERE id = 1')
    await settled()
    assert.equal((await ask('note', position(note))).status, 409)
    assert.deepEqual(await ids(await ask('note', 'offset=-1')), ['insert:1'])


    // A row that goes with its edges starts its table and those under it over.
    note = await ask('note', 'offset=now'); line = await ask('line', 'offset=now')
    await db.exec('DELETE FROM line WHERE note_id = 1; DELETE FROM note WHERE id = 1')
    await settled()
    assert.deepEqual([(await ask('note', position(note))).status, (await ask('line', position(line))).status], [409, 409])
  } finally { await db.close() }
})

Deno.test('a row inserted and deleted before read-back does not expire a client at offset 0_0', async () => {
  const f = await fixture()
  try {
    const snap = await f.serve('offset=-1')
    assert.equal(snap.headers.get('electric-offset'), '0_0')
    await f.write("BEGIN; INSERT INTO item VALUES (1, 10, 'public:'); DELETE FROM item WHERE id = 1; COMMIT")
    const changes = await f.serve(position(snap))
    assert.equal(changes.status, 200)
    const msgs = (await changes.json() as { value?: { id: string }; headers: { operation?: string } }[]).filter(x => x.value)
    assert.deepEqual(msgs.map(m => ({ op: m.headers.operation, id: m.value!.id })), [
      { op: 'delete', id: '1' },
    ])
  } finally { await f.close() }
})

Deno.test('serveLive batches, dedupes identical (auth, query), answers ready polls immediately, and wakes on insert', async () => {
  const f = await fixture(['item', 'other'])
  try {
    const item0 = await f.serve('offset=now')
    const other0 = await f.shapes.serve(new Request('http://shape/?table=other&offset=now'), () => Promise.resolve(['public:']))

    // Immediate reply when already ready (item has a change, other does not).
    await f.write("INSERT INTO item VALUES (1, 10, 'public:')")
    let resolvedCalls = 0
    const immediate = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'i1', query: `table=item&live=true&${position(item0)}`, authorization: 'Bearer tok-a' },
          { id: 'i2', query: `table=item&live=true&${position(item0)}`, authorization: 'Bearer tok-a' },
          { id: 'o1', query: `table=other&live=true&${position(other0)}`, authorization: 'Bearer tok-a' },
        ],
      }),
    }), async () => {
      resolvedCalls++
      return { ok: true, reach: () => Promise.resolve(['public:']) }
    })
    assert.equal(immediate.status, 200)
    assert.equal(immediate.headers.get('cache-control'), 'no-store')
    assert.equal(resolvedCalls, 2, 'identical (authorization, query) must be resolved once')
    const immBody = await immediate.json() as { answers: Array<{ id: string; status: number; body: string }> }
    // Only ready polls (i1, i2) are answered; non-ready other (o1) stays out until ready or timeout.
    assert.deepEqual(immBody.answers.map((a) => a.id).sort(), ['i1', 'i2'])
    for (const ans of immBody.answers) {
      assert.equal(ans.status, 200)
      const msgs = JSON.parse(ans.body) as Array<{ value?: { id: string; value: string } }>
      assert.deepEqual(msgs.filter((m) => m.value).map((m) => m.value), [{ id: '1', value: '10', scope_id: 'public:' }])
    }

    // Wake on insert: wait on item (at new offset) and other; write to other and verify prompt wakeup.
    const item1 = await f.serve('offset=now')
    const livePromise = f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        polls: [
          { id: 'i-wait', query: `table=item&live=true&${position(item1)}`, authorization: '' },
          { id: 'o-wait', query: `table=other&live=true&${position(other0)}`, authorization: '' },
        ],
      }),
    }), async () => ({ ok: true, reach: () => Promise.resolve(['public:']) }))
    await new Promise((r) => setTimeout(r, 25))
    const t0 = Date.now()
    await f.write("INSERT INTO other VALUES (9, 99, 'public:')")
    const woken = await livePromise
    assert.ok(Date.now() - t0 < 2000, 'serveLive should wake promptly on insert')
    assert.equal(woken.status, 200)
    const wokenBody = await woken.json() as { answers: Array<{ id: string; status: number; body: string }> }
    assert.deepEqual(wokenBody.answers.map((a) => a.id), ['o-wait'])
    const otherMsgs = JSON.parse(wokenBody.answers[0].body) as Array<{ value?: { id: string; value: string } }>
    assert.deepEqual(otherMsgs.filter((m) => m.value).map((m) => m.value), [{ id: '9', value: '99', scope_id: 'public:' }])
  } finally { await f.close() }
})

Deno.test('serveLive validates bodies, propagates refused:true, and aborts with 499', async () => {
  const f = await fixture()
  try {
    const snap = await f.serve('offset=now')
    const resolveOk = async () => ({ ok: true as const, reach: () => Promise.resolve(['public:']) })

    const badJson = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: '{not json',
    }), resolveOk)
    assert.equal(badJson.status, 400)

    const emptyPolls = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: JSON.stringify({ polls: [] }),
    }), resolveOk)
    assert.equal(emptyPolls.status, 400)

    const badPoll = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: JSON.stringify({ polls: [{ id: 'p1', query: 'table=item&offset=-1', authorization: '' }] }),
    }), resolveOk)
    assert.equal(badPoll.status, 200)
    const badPollBody = await badPoll.json() as { answers: Array<{ id: string; status: number }> }
    assert.equal(badPollBody.answers[0].status, 400)

    // 413 oversized body (> 4 MiB)
    const big = new Uint8Array(4 * 1024 * 1024 + 1)
    const tooBig = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: big,
    }), resolveOk)
    assert.equal(tooBig.status, 413)

    // Refusal propagation with refused: true
    const refused = await f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: JSON.stringify({
        polls: [
          { id: 'r1', query: `table=item&live=true&${position(snap)}`, authorization: 'Bearer bad' },
          { id: 'ok1', query: `table=item&live=true&${position(snap)}`, authorization: 'Bearer good' },
        ],
      }),
    }), async (_req, poll) => {
      if (poll.authorization === 'Bearer bad') {
        return {
          ok: false,
          response: new Response(JSON.stringify({ error: 'invalid shape token' }), { status: 401, headers: { 'content-type': 'application/json' } }),
          refused: true,
        }
      }
      return { ok: true, reach: () => Promise.resolve(['public:']) }
    })
    assert.equal(refused.status, 200)
    const refusedBody = await refused.json() as { answers: Array<{ id: string; status: number; refused?: boolean }> }
    assert.deepEqual(refusedBody.answers.map((a) => ({ id: a.id, status: a.status, refused: a.refused })), [
      { id: 'r1', status: 401, refused: true },
    ])

    // Aborted request returns 499
    const ac = new AbortController()
    const waiting = f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      signal: ac.signal,
      body: JSON.stringify({ polls: [{ id: 'a1', query: `table=item&live=true&${position(snap)}`, authorization: '' }] }),
    }), resolveOk)
    await new Promise((r) => setTimeout(r, 20))
    ac.abort()
    assert.equal((await waiting).status, 499)
  } finally { await f.close() }
})

Deno.test('serveLive stays scoped on shared tables and stops collecting once batch budget is reached', async () => {
  const f = await fixture(['item', 'other'])
  try {
    await f.db.exec('CREATE TABLE third (LIKE item INCLUDING ALL)')
    const snapItem = await f.serve('offset=now')

    let settled = false
    const scopedWait = f.shapes.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: JSON.stringify({ polls: [{ id: 'scope-a', query: `table=item&live=true&${position(snapItem)}`, authorization: '' }] }),
    }), async () => ({ ok: true, reach: () => Promise.resolve(['scope:a']) })).then((r) => {
      settled = true
      return r
    })

    // A write to another scope on the same table must not wake or complete a scoped batch.
    await f.write("INSERT INTO item VALUES (1, 10, 'scope:b')")
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(settled, false)

    await f.write("INSERT INTO item VALUES (2, 20, 'scope:a')")
    const scopedRes = await scopedWait
    assert.equal(scopedRes.status, 200)
    const scopedBody = await scopedRes.json() as { answers: Array<{ id: string; body: string }> }
    const msgs = JSON.parse(scopedBody.answers[0].body) as Array<{ value?: { id: string; scope_id: string } }>
    assert.deepEqual(msgs.filter((m) => m.value).map((m) => m.value), [{ id: '2', value: '20', scope_id: 'scope:a' }])

    // Now test the 16 MiB LIVE_ANSWER_BYTES budget before materializing remaining ready polls.
    const db3 = await PGlite.create()
    await db3.exec("CREATE TABLE a(id integer PRIMARY KEY, pad text NOT NULL, scope_id text NOT NULL DEFAULT 'public:')")
    await db3.exec('CREATE TABLE b (LIKE a INCLUDING ALL)')
    await db3.exec('CREATE TABLE c (LIKE a INCLUDING ALL)')
    let qTail: Promise<unknown> = Promise.resolve()
    const ser = <T>(fn: () => Promise<T>): Promise<T> => {
      const r = qTail.then(fn)
      qTail = r.then(() => {}, () => {})
      return r
    }
    const shapes3 = await createShapes({ db: db3, tables: ['a', 'b', 'c'], serialize: ser, fail: (e) => { throw e } })
    const bigText = 'x'.repeat(256 * 1024)
    const snapA = await shapes3.serve(new Request('http://shape/?table=a&offset=now'), () => Promise.resolve(['public:']))
    const snapB = await shapes3.serve(new Request('http://shape/?table=b&offset=now'), () => Promise.resolve(['public:']))
    const snapC = await shapes3.serve(new Request('http://shape/?table=c&offset=now'), () => Promise.resolve(['public:']))
    for (const tbl of ['a', 'b', 'c']) {
      await ser(() => db3.exec(`INSERT INTO ${tbl} SELECT i, '${bigText}' FROM generate_series(1, 36) i`))
    }
    await ser(async () => {})
    let cReachCalls = 0
    const budgetRes = await shapes3.serveLive(new Request('http://shape/electric/v1/live', {
      method: 'POST',
      body: JSON.stringify({
        polls: [
          { id: 'pa', query: `table=a&live=true&${position(snapA)}`, authorization: '' },
          { id: 'pb', query: `table=b&live=true&${position(snapB)}`, authorization: '' },
          { id: 'pc', query: `table=c&live=true&${position(snapC)}`, authorization: '' },
        ],
      }),
    }), async (_req, poll) => ({
      ok: true,
      reach: async () => {
        if (poll.id === 'pc') cReachCalls++
        return ['public:']
      },
    }))
    assert.equal(budgetRes.status, 200)
    const budgetBody = await budgetRes.json() as { answers: Array<{ id: string }> }
    // Polls pa + pb exceed 16 MiB (~9 MiB each -> pa kept, pb stopped/skipped or 2nd pushed -> check < 3).
    assert.ok(budgetBody.answers.length < 3, `expected batch budget to stop before pc, got ${budgetBody.answers.map((x) => x.id)}`)
    // pc was checked in isGroupReady (1 call), and must never be served by serve() after budget exhaustion.
    assert.equal(cReachCalls, 1)
    await db3.close()
  } finally { await f.close() }
})
