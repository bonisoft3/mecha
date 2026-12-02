import assert from 'node:assert/strict'

const globals = globalThis as typeof globalThis & { DUCKDB_RUNTIME?: unknown; duckdbWorkerdFixture?: unknown }

async function fixtureRuntime(fixture: unknown, label: string) {
  globals.duckdbWorkerdFixture = fixture
  const runtimeSource = await Deno.readTextFile(new URL('../src/runtime.js', import.meta.url))
  const source = runtimeSource.replace("import * as duckdb from './duckdb.mjs'\nimport wasm from './duckdb.wasm'", 'const {duckdb,wasm}=globalThis.duckdbWorkerdFixture')
    .replace("import { installHeapStrings } from './heap-strings.js'", 'const installHeapStrings=()=>{}')
    .replace("import { SqliteFilesystem } from './sqlite-filesystem.js'", 'const SqliteFilesystem=globalThis.duckdbWorkerdFixture.SqliteFilesystem')
  return await import(`data:text/javascript,${encodeURIComponent(source + `\n// ${label}`)}`)
}

Deno.test('initialization is serialized and synchronous calls restore an initializing instance after success or failure', async () => {
  const previous = globals.DUCKDB_RUNTIME
  const marker = {}
  globals.DUCKDB_RUNTIME = marker
  let nextId = 0
  let active = 0
  let maxActive = 0
  const created: number[] = []
  let releaseSecond!: () => void
  let secondStarted!: () => void
  const started = new Promise<void>((resolve) => { secondStarted = resolve })
  const suspended = new Promise<void>((resolve) => { releaseSecond = resolve })
  globals.duckdbWorkerdFixture = {
    duckdb: {
      VoidLogger: class {},
      createWorkerdRuntime: () => ({ id: ++nextId }),
      createDuckDB(_bundles: unknown, _logger: unknown, runtime: { id: number }) {
        created.push(runtime.id)
        const correctRuntime = () => assert.equal(globals.DUCKDB_RUNTIME, runtime)
        const connection = {
          query(sql: string) { correctRuntime(); if (sql === 'fail') throw new Error('query failed'); return runtime.id },
          close: correctRuntime,
          prepare() { correctRuntime(); return { query: connection.query, close: correctRuntime } },
        }
        return {
          async instantiate() {
            correctRuntime()
            maxActive = Math.max(maxActive, ++active)
            if (runtime.id === 2) { secondStarted(); await suspended; correctRuntime() }
            active--
          },
          connect() { correctRuntime(); return connection },
          getVersion() { correctRuntime(); return runtime.id },
          mod: { HEAPU8: new Uint8Array(3) },
        }
      },
    },
    wasm: null,
  }
  const { createDuckDB } = await fixtureRuntime(globals.duckdbWorkerdFixture, 'serialized initialization')
  try {
    const first = await createDuckDB()
    assert.equal(globals.DUCKDB_RUNTIME, marker)
    const connection = first.connect()
    const statement = connection.prepare('select ?')
    const second = createDuckDB()
    await started
    const third = createDuckDB()
    const initializingRuntime = globals.DUCKDB_RUNTIME
    assert.equal(connection.query('select 1'), 1)
    assert.equal(statement.query(42), 1)
    assert.throws(() => statement.query('fail'), /query failed/)
    statement.close()
    connection.close()
    assert.equal(first.getVersion(), 1)
    assert.equal(first.memoryBytes, 3)
    assert.equal(globals.DUCKDB_RUNTIME, initializingRuntime)
    assert.deepEqual(created, [1, 2])
    releaseSecond()
    const [b, c] = await Promise.all([second, third])
    assert.equal(b.connect().query('select 2'), 2)
    assert.equal(c.connect().query('select 3'), 3)
    assert.equal(maxActive, 1)
    assert.equal(globals.DUCKDB_RUNTIME, marker)
  } finally {
    releaseSecond()
    globals.DUCKDB_RUNTIME = previous
    delete globals.duckdbWorkerdFixture
  }
})

Deno.test('preflight failure releases queued initialization while partial engine failure poisons it', async () => {
  const previous = globals.DUCKDB_RUNTIME
  try {
    for (const failureStage of ['preflight', 'engine'] as const) {
      let instantiates = 0
      const engineFailure = new Error('partial engine initialization')
      const connection = { query() {}, close() {} }
      const fixture = {
        wasm: null,
        duckdb: {
          VoidLogger: class {},
          createWorkerdRuntime: () => ({}),
          createDuckDB: () => ({
            instantiate() {
              instantiates++
              if (failureStage === 'engine') throw engineFailure
            },
            connect: () => connection,
            mod: { HEAPU8: new Uint8Array(3) },
          }),
        },
        SqliteFilesystem: class {
          calls = 0
          install() {
            this.calls++
            if (failureStage === 'preflight' && this.calls === 1) throw new Error('preflight boom')
          }
          release() {}
        },
      }
      const { createDuckDB } = await fixtureRuntime(fixture, `failed ${failureStage}`)
      if (failureStage === 'preflight') {
        const storage = { exec() {} }
        const first = createDuckDB({ storage, maxDatabaseBytes: 1024, maxTemporaryBytes: 1024 })
        const queued = createDuckDB()
        await assert.rejects(() => first, /preflight boom/)
        const db = await queued
        assert.equal(db.memoryBytes, 3)
        assert.equal(instantiates, 1)
      } else {
        const first = createDuckDB()
        const queued = createDuckDB()
        await assert.rejects(() => first, (error) => error === engineFailure)
        await assert.rejects(() => queued, (error) => error === engineFailure)
        await assert.rejects(() => createDuckDB(), (error) => error === engineFailure)
        assert.equal(instantiates, 1)
      }
      assert.equal(globals.DUCKDB_RUNTIME, previous)
    }
  } finally {
    globals.DUCKDB_RUNTIME = previous
    delete globals.duckdbWorkerdFixture
  }
})
