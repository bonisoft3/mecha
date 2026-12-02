const here = new URL('../', import.meta.url)
await Deno.stat(new URL('dist/runtime.js', here))
await Deno.mkdir(new URL('.build', here), { recursive: true })
await Deno.writeTextFile(new URL('.build/wrangler.json', here), JSON.stringify({
  name: 'duckdb-workerd-test',
  main: '../test/worker.js',
  compatibility_date: '2026-09-01',
  durable_objects: { bindings: [{ name: 'DISK', class_name: 'DiskFixture' }, { name: 'CRASH', class_name: 'CrashFixture' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['DiskFixture', 'CrashFixture'] }],
  rules: [{ type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: true }],
}, null, 2))
