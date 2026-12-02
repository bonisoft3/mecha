# DuckDB for workerd

[[../build.ts]] packages DuckDB-Wasm `1.33.1-dev127.0` (engine `v2.0.1`) for a
separate query Worker by exporting the digest-pinned `bonitao/mecha-duckdb-workerd`
image built by [[../bayt.cue]]. [[../src/runtime.js]] supplies its synchronous
blocking facade.

`core_functions`, `json`, `icu`, `parquet`, `nanoarrow`, and `httplib` are statically linked
into `duckdb.wasm` (`-DDISABLE_EXTENSION_LOAD=1`, `-sFILESYSTEM=0`,
`-sENVIRONMENT=web`, `-sEXPORT_ES6=1`). There are no loadable extension modules,
no callback thunks, and no external `ASSETS` downloads.

```ts
import { packageDuckDB } from './build.ts'
const { fingerprint } = await packageDuckDB('/output/duckdb')
```

`fingerprint` hashes the names and complete bytes of the six packaged files
(`duckdb.mjs`, `duckdb.wasm`, `heap-strings.js`, `native-build.json`,
`runtime.js`, `sqlite-filesystem.js`). The output has no npm imports or account
configuration and is relocatable as one directory.

The caller owns the Worker entrypoint and Wrangler configuration. Add a
`CompiledWasm` rule for `**/*.wasm`. The runtime entrypoint uses static imports
relative to itself:

```js
import { createDuckDB } from './duckdb/runtime.js'
const db = await createDuckDB({ memoryLimit: '64MB' })
const connection = db.connect()
try {
  const statement = connection.prepare('SELECT ?::INTEGER AS answer')
  try { return statement.query(42).toArray().map((row) => row.toJSON()) }
  finally { statement.close() }
} finally { connection.close() }
```

Initialize inside an event or Durable Object initialization scope. SQL queries,
prepared statements and connection close use DuckDB's synchronous blocking
bindings; results are Arrow tables. The facade excludes upstream async
streaming and raw WASM APIs, and exposes synchronous Arrow inserts, file
registration/cleanup methods, `getVersion()`, `getFeatureFlags()` and
`memoryBytes`.

The adapter allocates C-call string arguments on the WASM heap and releases them
after each call. Upstream Emscripten copies those strings onto a fixed stack,
which can trap before executing a large prepared parameter. Heap allocation
removes that stack-size restriction; large JSON inserts still need bounded
batches to limit DuckDB's parsing and expression working set.

Each instance gets its own browser runtime (isolated file and UDF maps) via
`createWorkerdRuntime()`, and every synchronous engine call saves, selects and
restores `globalThis.DUCKDB_RUNTIME`. Initializations serialize on a module queue
while a ready instance can execute during another initialization and restores
its runtime afterward. Preflight failures reject the caller and release the
queue; failures after engine instantiation begins poison subsequent attempts in
the isolate.

Dynamic JavaScript evaluation (`eval`, `new Function`), dynamic WebAssembly
compilation, and Node.js runtime fallbacks are stripped or stubbed to throw at
build and bundle time. The runtime sets UTC, one thread, default `64MB` engine
memory limit, preserves insertion order, and disables external access. SQL
reads no local or remote file, nor a registered buffer, except under the
directory `createDuckDB({ readable: '/reads/' })` names: a buffer registered
there is readable (`read_parquet('/reads/x.parquet')`), through DuckDB's
`allowed_directories`. Without `readable`, materialize captured rows through
inserts.

## Durable Object storage

Pass `ctx.storage.sql` and explicit byte budgets to keep the DuckDB database,
WAL and temporary spill files outside WASM memory:

```js
const db = await createDuckDB({
  storage: ctx.storage.sql,
  path: '/database.duckdb',
  temporaryDirectory: '/tmp',
  maxDatabaseBytes: 256_000_000,
  maxTemporaryBytes: 512_000_000,
  memoryLimit: '32MB',
})
```

Storage mode defaults to `32MB` and disables insertion order preservation.
[[../src/sqlite-filesystem.js]] implements DuckDB's synchronous filesystem
callbacks over 64 KiB SQLite rows with no JavaScript block cache. Database budget
covers files outside `temporaryDirectory` (including WAL); temporary budget
covers `temporaryDirectory` and sets DuckDB's temporary storage limit. Growth is
checked before writes; directory enumeration fails.

Only one open runtime may own a SQLite binding in a module. Close all
connections and statements before `db.close()`; `db.reopen()` synchronously
reacquires ownership and reapplies settings while reusing WASM linear memory.
A fresh initialization discards abandoned temporary files while preserving the
database and WAL.

[[../native/filesystem.patch]] fixes upstream filesystem and static extension
wiring: append handles start at EOF in both layers, reopened buffered handles
retain flags, unlink evicts closed buffered pages before removing physical
files, buffered page cache is bounded to 256 16 KiB pages (4 MiB),
`use_direct_io` bypasses the page cache via `SetForceDirectIO`, and
`StaticExtensionsInit` registers `core_functions`, `json`, `icu`, `parquet`, `nanoarrow`,
and `httplib`.

[[../test/crash-worker.js]] and [[../test/storage-worker.js]] verify WAL and
`PagedExecution` crash recovery across repeated checkpoints and `ctx.abort()`,
as well as a 2.5 million row database (~199.8 MB on disk, 320 MB string payload,
forced external sort/hash join/aggregation spill, peak 60.4 MB WASM heap at a
`32MB` engine memory limit) and [[../../mecha-edge/src/paged-query.ts]] capture
transfer across close/reopen.

## Containerized static-link build

[[../bayt.cue]] splits compilation into three reproducible stages:

1. `core` ([[../native/core.sh]] + [[../native/extension_config_workerd.cmake]]):
   compiles unmodified upstream DuckDB `v2.0.1` + `duckdb-nanoarrow` into static
   archives (`core_functions`, `json`, `icu`, `parquet`, `nanoarrow`, no `tpcds`/`tpch`).
2. `wasm` ([[../native/wasm.sh]] + [[../native/workerd-wasm.cmake]]): applies
   [[../native/filesystem.patch]], compiles the workerd C++ wrapper, and links
   `duckdb.wasm` + `native-glue.js`.
3. `dist` ([[../native/dist.ts]]): bundles `duckdb-browser-blocking.mjs`,
   `apache-arrow@17.0.0`, and `src/*.js` with pinned Deno into `dist/`, verifying
   no `eval`, `new Function`, `WebAssembly.Module`, `require(`,
   `ENVIRONMENT_IS_NODE`, `globalThis.process`, or `process.versions` tokens
   exist.

`package` exports `dist/` at `/` to `bonitao/mecha-duckdb-workerd` (pinned in
[[../../../published.cue]]). Default `sayt build` pulls and extracts this image
into `dist/`; `sayt build@source` rebuilds from source via Depot on non-`x86_64`
hosts (never QEMU) or local Docker on `x86_64`.

## Republishing after native or runtime changes

`dist/native-build.json` hashes all `native/*` inputs and `dist` bundles
`src/*.js`, so CI's `verify source matches pin` check fails until the pushed
image matches the checkout before merging:

1. Regenerate `.bayt/*` (`nu plugins/bayt/bayt.nu generate --all --runtime plugins/bayt`).
2. Bake and push `package` for `linux/amd64` (via `depot bake --project "$DEPOT_PROJECT_ID" --build-platform linux/amd64 --provenance=false --sbom=false --set '*.platform=linux/amd64' --set "package.tags=bonitao/mecha-duckdb-workerd:<version>" --push -f - package` from `.bayt/`) and also export `package` locally to inspect and verify parity.
3. Read the pushed manifest digest (`docker buildx imagetools inspect ...`) and pin `<version>@sha256:<digest>` in [[../../../published.cue]] (`#DuckdbWorkerd`) and [[../../../../plugins/pronto/clusters/mecha.cue]].
   `bootstrap_test.ts` holds `clusters/mecha.cue` to the pinned mecha version tag while `@sha256:` guarantees immutability; tagged mecha releases in [[../../../.github/workflows/cd.yml]] overwrite that version tag after checking two clean `core` + `wasm` builds match byte-for-byte.
4. Re-run `nu plugins/bayt/bayt.nu generate --all --runtime plugins/bayt` so `Dockerfile.pull` embeds the updated digest, then re-pull `dist/` via `sayt build` and run parity tests with `DUCKDB_WORKERD_SOURCE_DIST`.

## Verification

From this package:

```sh
sayt setup
sayt build
sayt lint
sayt test
sayt integrate
```

To verify that a pulled `dist/` matches a source build byte-for-byte, set
`DUCKDB_WORKERD_SOURCE_DIST` to the source-built directory and run
[[../test/dist-parity_test.ts]] (part of `sayt test`).
[[../test/runtime_test.ts]] checks initialization queueing and runtime isolation;
[[../test/sqlite-filesystem_test.ts]] checks SQLite block storage and budgets;
[[../test/integrate.ts]] exercises real `workerd` Durable Objects without
deploying.
