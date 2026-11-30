import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import * as path from 'node:path'

// Upstream @electric-sql/pglite's tsup bundler permutes top-level chunk
// import order in ESM barrels (index.js) between clean builds while the WASM,
// data, ICU archive, and every chunk module remain byte-identical. Normalize
// only contiguous leading chunk-import statements when comparing .js files.
const CHUNK_IMPORT = /^(import(?:\{[^}]*\}from)?"(?:\.\.?\/)+chunk-[A-Z0-9]+\.js";)/

function normalizeBarrelImports(source: string): string {
  const imports: string[] = []
  let rest = source
  while (true) {
    const match = CHUNK_IMPORT.exec(rest)
    if (!match) break
    imports.push(match[1])
    rest = rest.slice(match[1].length)
  }
  return imports.length === 0 ? source : `${imports.sort().join('')}${rest}`
}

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

function sha256(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

export async function compareDistTrees(a: string, b: string): Promise<void> {
  const [filesA, filesB] = await Promise.all([collectFiles(a), collectFiles(b)])
  assert.deepEqual(filesA, filesB, `dist file lists differ between ${a} and ${b}`)
  const diffs: string[] = []
  for (const rel of filesA) {
    const [bytesA, bytesB] = await Promise.all([
      Deno.readFile(path.join(a, rel)),
      Deno.readFile(path.join(b, rel)),
    ])
    if (sha256(bytesA) === sha256(bytesB)) continue
    if (rel.endsWith('.js')) {
      const textA = normalizeBarrelImports(new TextDecoder().decode(bytesA))
      const textB = normalizeBarrelImports(new TextDecoder().decode(bytesB))
      if (textA === textB) continue
    }
    diffs.push(rel)
  }
  assert.deepEqual(diffs, [], `dist files differ between ${a} and ${b}: ${diffs.join(', ')}`)
}

Deno.test('compareDistTrees allows reordered leading chunk imports and rejects any other difference', async () => {
  const tmp = await Deno.makeTempDir({ prefix: 'dist-parity-unit-' })
  const dirA = path.join(tmp, 'a')
  const dirB = path.join(tmp, 'b')
  const write = async (root: string, rel: string, content: string | Uint8Array) => {
    const target = path.join(root, rel)
    await Deno.mkdir(path.dirname(target), { recursive: true })
    if (typeof content === 'string') await Deno.writeTextFile(target, content)
    else await Deno.writeFile(target, content)
  }
  try {
    await write(dirA, 'pglite.wasm', new Uint8Array([0, 97, 115, 109]))
    await write(dirB, 'pglite.wasm', new Uint8Array([0, 97, 115, 109]))
    await write(dirA, 'chunk-AAA.js', 'export const a=1;\n')
    await write(dirB, 'chunk-AAA.js', 'export const a=1;\n')
    await write(dirA, 'index.js', 'import{a as s}from"./chunk-7Y6TNMAG.js";import{a as l}from"./chunk-VQDTEBLE.js";import"./chunk-N66TTF7B.js";export{s,l};')
    await write(dirB, 'index.js', 'import{a as l}from"./chunk-VQDTEBLE.js";import"./chunk-N66TTF7B.js";import{a as s}from"./chunk-7Y6TNMAG.js";export{s,l};')
    await compareDistTrees(dirA, dirB)

    await write(dirB, 'index.js', 'import{a as l}from"./chunk-VQDTEBLE.js";import{a as s}from"./chunk-7Y6TNMAG.js";export{s,l};')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /index\.js/)

    await write(dirB, 'index.js', 'import{a as s}from"./chunk-7Y6TNMAG.js";import{a as l}from"./chunk-VQDTEBLE.js";import"./chunk-N66TTF7B.js";export{s,l};')
    await write(dirB, 'chunk-AAA.js', 'export const a=2;\n')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /chunk-AAA\.js/)

    await write(dirB, 'chunk-AAA.js', 'export const a=1;\n')
    await write(dirB, 'pglite.wasm', new Uint8Array([0, 97, 115, 110]))
    await assert.rejects(() => compareDistTrees(dirA, dirB), /pglite\.wasm/)

    await write(dirB, 'pglite.wasm', new Uint8Array([0, 97, 115, 109]))
    await write(dirB, 'extra.txt', 'extra')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /dist file lists differ/)
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test('dist holds runtime artifacts without bayt scaffolding', async () => {
  const distDir = new URL('../dist', import.meta.url).pathname
  for (const required of ['index.js', 'fs/base.js', 'pglite.js', 'pglite.wasm', 'pglite.data', 'initdb.js', 'initdb.wasm', 'icu-root.tgz']) {
    const stat = await Deno.stat(path.join(distDir, required))
    assert.ok(stat.isFile, `${required} must be a file in dist/`)
  }
  await assert.rejects(() => Deno.stat(path.join(distDir, '.bayt')), Deno.errors.NotFound)
})

const sourceDist = Deno.env.get('PGLITE_WORKERD_SOURCE_DIST')?.trim() ?? ''
if (sourceDist) {
  Deno.test('pulled dist matches source build', async () => {
    const distDir = new URL('../dist', import.meta.url).pathname
    await compareDistTrees(distDir, sourceDist)
  })
}
