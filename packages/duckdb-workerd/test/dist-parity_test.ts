import assert from 'node:assert/strict'
import * as path from 'node:path'
import { compareDistTrees, expectedFiles } from '../build.ts'
import { FORBIDDEN_TOKENS, sha256 } from '../native/dist.ts'

async function collectFiles(root: string, rel = ''): Promise<string[]> {
  const entries: string[] = []
  const dir = rel ? path.join(root, rel) : root
  for await (const entry of Deno.readDir(dir)) {
    const next = rel ? `${rel}/${entry.name}` : entry.name
    if (entry.isDirectory) entries.push(...await collectFiles(root, next))
    else if (entry.isFile) entries.push(next)
    else throw new Error(`${next}: unsupported directory entry in dist tree`)
  }
  return entries.sort()
}

Deno.test('dist holds static-linked runtime artifacts without bayt scaffolding', async () => {
  const distDir = new URL('../dist', import.meta.url).pathname
  assert.deepEqual(await collectFiles(distDir), expectedFiles)
  await assert.rejects(() => Deno.stat(path.join(distDir, '.bayt')), Deno.errors.NotFound)

  const wasm = await Deno.readFile(path.join(distDir, 'duckdb.wasm'))
  assert.equal(WebAssembly.validate(wasm), true)
  const buildInfo = JSON.parse(await Deno.readTextFile(path.join(distDir, 'native-build.json')))
  assert.equal(buildInfo.wasmSha256, await sha256(wasm))
  assert.match(buildInfo.nativeGlueSha256, /^[0-9a-f]{64}$/)
  assert.deepEqual(buildInfo.staticExtensions, ['core_functions', 'json', 'icu', 'nanoarrow', 'httplib'])

  const loader = await Deno.readTextFile(path.join(distDir, 'duckdb.mjs'))
  for (const forbidden of FORBIDDEN_TOKENS) {
    assert.equal(loader.includes(forbidden), false, `dist/duckdb.mjs must not contain ${forbidden}`)
  }
})

const sourceDist = Deno.env.get('DUCKDB_WORKERD_SOURCE_DIST')?.trim() ?? ''
if (sourceDist) {
  Deno.test('pulled dist matches source build', async () => {
    const distDir = new URL('../dist', import.meta.url).pathname
    await compareDistTrees(distDir, sourceDist)
  })
}
