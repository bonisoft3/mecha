import assert from 'node:assert/strict'
import { startWorker } from '../wrangler-dev.ts'
import { seed } from './seed.ts'
import { load } from '../load.ts'

type Failure = { error: string; detail: string }

// The `plv8` language is QuickJS's pljs on every tier: PGlite's must behave as
// PostgreSQL's does (services/database/pljs/pins.cue).
Deno.test({ name: 'plv8 in workerd PGlite is pljs as PostgreSQL runs it', sanitizeResources: false, sanitizeOps: false }, async (t) => {
  const tmp = await Deno.makeTempDir({ prefix: 'pglite-pljs-' })
  await seed(`${tmp}/empty`, false)
  const worker = await startWorker(new URL('wrangler.jsonc', import.meta.url), `${tmp}/state`)
  // A failed step does not end the test, so a request that never answers
  // would hold every later one and the worker's stop.
  const post = (route: string, body: string, signal = AbortSignal.timeout(30_000)) =>
    fetch(`${worker.origin}/${route}?do=pljs&codec=raw`, { method: 'POST', body, signal })
  const sql = async (query: string) => {
    const res = await post('sql', JSON.stringify({ sql: query }))
    return { status: res.status, body: await res.json() as Failure & unknown[] }
  }
  const rows = async (query: string) => {
    const { status, body } = await sql(query)
    assert.equal(status, 200, JSON.stringify(body))
    return body
  }
  try {
    await load(`${tmp}/empty`, (route, init) => fetch(`${worker.origin}/import/${route}${route.includes('?') ? '&' : '?'}do=pljs&codec=raw`, init), { log: () => {} })
    await t.step('plv8 runs QuickJS with the plv8 and print globals', async () => {
      await rows('CREATE EXTENSION plv8')
      assert.deepEqual(await rows("SELECT extversion FROM pg_extension WHERE extname='plv8'"), [{ extversion: '1.0.5' }])
      await rows("CREATE FUNCTION globals() RETURNS text LANGUAGE plv8 AS $$ return typeof plv8 + typeof print $$")
      assert.deepEqual(await rows('SELECT globals() AS g'), [{ g: 'objectfunction' }])
    })
    await t.step('a throw raises its first line and only its statement fails', async () => {
      await rows("CREATE FUNCTION refuse() RETURNS int LANGUAGE plv8 AS $$ throw new Error('no\\nmore') $$")
      const { status, body } = await sql('SELECT refuse()')
      assert.equal(status, 500)
      assert.equal(body.error, 'Error: no')
      assert.match(body.detail, /no\nmore/)
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
    await t.step('deep recursion raises, it does not trap the instance', async () => {
      await rows("CREATE FUNCTION deep() RETURNS int LANGUAGE plv8 AS $$ const f = n => f(n + 1); return f(0) $$")
      const { status, body } = await sql('SELECT deep()')
      assert.equal(status, 500)
      assert.match(body.error, /stack|recursion/i)
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
    // Wasm keeps C frames on V8's stack, but QuickJS measures only the
    // shadow stack: recursion through C overflows V8 first. PGlite's loop
    // once dropped that error, answered [] and hung every later query.
    await t.step('recursion through C fails its statement and the object restarts', async () => {
      await rows("CREATE FUNCTION nested() RETURNS int LANGUAGE plv8 AS $$ return JSON.parse('['.repeat(100000) + ']'.repeat(100000)).length $$")
      await rows("CREATE FUNCTION mapped() RETURNS int LANGUAGE plv8 AS $$ const f = n => [n].map(f); return f(0).length $$")
      for (const fn of ['nested', 'mapped']) {
        const res = await post('sql', JSON.stringify({ sql: `SELECT ${fn}()` }), AbortSignal.timeout(10_000))
        const text = await res.text()
        assert.equal(res.status, 500, `${fn}: ${text}`)
        assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
      }
    })
    await t.step('pljs.memory_limit raises, it does not exhaust the instance', async () => {
      await rows("CREATE FUNCTION hog() RETURNS int LANGUAGE plv8 AS $$ const a = []; for (;;) a.push('x'.repeat(1 << 24) + a.length) $$")
      // Cloudflare's isolate holds 128 MB for PostgreSQL, the Worker and
      // QuickJS together, so QuickJS's own limit sits at pljs's minimum.
      assert.deepEqual(await rows('SHOW pljs.memory_limit'), [{ 'pljs.memory_limit': '64' }])
      const { status, body } = await sql('SELECT hog()')
      assert.equal(status, 500)
      assert.match(body.error, /out of memory/i)
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
    await t.step('normalize decomposes as PostgreSQL does', async () => {
      await rows("CREATE FUNCTION nfd(s text) RETURNS int LANGUAGE plv8 AS $$ return s.normalize('NFD').length $$")
      assert.deepEqual(await rows("SELECT nfd('é') AS n"), [{ n: 2 }])
      // QuickJS's libunicode and PostgreSQL's src/common both define
      // unicode_normalize; one link once bound both callers to one of them.
      assert.deepEqual(await rows("SELECT length(normalize('é', NFD)) AS n"), [{ n: 2 }])
    })
    await t.step('plv8 survives eviction', async () => {
      const aborted = await fetch(`${worker.origin}/abort?do=pljs&codec=raw`, { method: 'POST' })
      await aborted.body?.cancel()
      assert.equal(aborted.ok, false)
      assert.deepEqual(await rows('SELECT globals() AS g'), [{ g: 'objectfunction' }])
    })
    // Last: a loop the timeout cannot stop holds the object for good.
    await t.step('statement_timeout interrupts an infinite loop', async () => {
      await rows("CREATE FUNCTION spin() RETURNS int LANGUAGE plv8 AS $$ while (true) {} $$")
      const { status, body } = await (async () => {
        await rows("SET statement_timeout = '200ms'")
        const res = await post('sql', JSON.stringify({ sql: 'SELECT spin()' }), AbortSignal.timeout(10_000))
        return { status: res.status, body: await res.json() as Failure }
      })()
      assert.equal(status, 500)
      assert.match(body.error, /interrupted|statement timeout/)
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
    // A stopped script's error is pljs's own, which a handler can catch; the
    // statement must still end as cancelled, as PostgreSQL's timer ends it.
    await t.step('statement_timeout cancels a statement that catches the script error', async () => {
      await rows(`CREATE FUNCTION swallow() RETURNS int LANGUAGE plpgsql AS $$ BEGIN LOOP BEGIN PERFORM spin(); EXCEPTION WHEN OTHERS THEN NULL; END; END LOOP; END $$`)
      await rows("SET statement_timeout = '200ms'")
      const res = await post('sql', JSON.stringify({ sql: 'SELECT swallow()' }), AbortSignal.timeout(10_000))
      const body = await res.json() as Failure
      assert.equal(res.status, 500)
      assert.match(body.error, /cancel/)
      await rows("SET statement_timeout = 0")
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
    // PostgreSQL arms the timeout when the statement starts; a function's own
    // SET changes the setting, not the armed timer.
    await t.step("a function's statement_timeout neither arms nor disarms the statement's", async () => {
      await rows("CREATE FUNCTION brief() RETURNS int LANGUAGE plv8 SET statement_timeout = '1ms' AS $$ let n = 0; for (let i = 0; i < 3e6; i++) n += i; return 1 $$")
      await rows("SET statement_timeout = 0")
      assert.deepEqual(await rows('SELECT brief() AS b'), [{ b: 1 }])
      await rows("CREATE FUNCTION unbounded() RETURNS int LANGUAGE plv8 SET statement_timeout = 0 AS $$ while (true) {} $$")
      await rows("SET statement_timeout = '200ms'")
      const res = await post('sql', JSON.stringify({ sql: 'SELECT unbounded()' }), AbortSignal.timeout(10_000))
      const body = await res.json() as Failure
      assert.equal(res.status, 500)
      assert.match(body.error, /interrupted|statement timeout|cancel/)
      await rows("SET statement_timeout = 0")
      assert.deepEqual(await rows('SELECT 1 AS one'), [{ one: 1 }])
    })
  } finally {
    await worker.stop()
  }
})
