import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import * as path from 'node:path'

// tsup's output varies between clean builds of the same inputs (chunk names,
// import order, declaration unions), so the bundle is held to inputs.sha256,
// which the dist stage writes over everything it bundles: upstream's patched
// tree, the wasm stage's release/, and the pinned node and pnpm. Every other
// file is the wasm stage's or the ICU archive's, compared byte for byte.
// initdb.js is the wasm stage's loader, copied unbundled. The bundle's file
// names hold but for tsup's hashed ones: chunk-<base32>.{js,cjs}[.map] and a
// declaration chunk's -<hash>.d.{ts,cts}, which carries a capital or digit.
const BUNDLED = /\.(?:c?js|map|d\.c?ts)$/
const UNBUNDLED = new Set(['initdb.js'])
const INPUTS = 'inputs.sha256'

function bundled(rel: string): boolean {
  return BUNDLED.test(rel) && !UNBUNDLED.has(rel)
}

function layout(files: string[]): string[] {
  return files.map((rel) => rel
    .replace(/(^|\/)chunk-[A-Z0-9]{8}(?=\.c?js(?:\.map)?$)/, '$1chunk-#')
    .replace(/-(?=[A-Za-z0-9_-]*[A-Z0-9])[A-Za-z0-9_-]{8}(?=\.d\.c?ts$)/, '-#')).sort()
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
  assert.deepEqual(layout(filesA), layout(filesB), `dist file lists differ between ${a} and ${b}`)
  const ownA = filesA.filter((rel) => !bundled(rel))
  assert.ok(ownA.includes(INPUTS), `${INPUTS} is missing from ${a} and ${b}`)
  const diffs: string[] = []
  for (const rel of ownA) {
    const [bytesA, bytesB] = await Promise.all([
      Deno.readFile(path.join(a, rel)),
      Deno.readFile(path.join(b, rel)),
    ])
    if (sha256(bytesA) !== sha256(bytesB)) diffs.push(rel)
  }
  assert.deepEqual(diffs, [], `dist files differ between ${a} and ${b}: ${diffs.join(', ')}`)
}

// Regression: rc.2 of mecha-pglite 0.61.0 failed parity against CI's build of
// the same tree because tsup named its chunks differently between clean
// builds; the release then differed again in index.js's import order. A
// bundle is held to its inputs' hash, never to its bytes.
Deno.test('compareDistTrees holds the bundle to its inputs and every other file to its bytes', async () => {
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
    for (const dir of [dirA, dirB]) {
      await write(dir, 'pglite.wasm', new Uint8Array([0, 97, 115, 109]))
      await write(dir, 'contrib/plv8.tar.gz', new Uint8Array([31, 139]))
      await write(dir, 'inputs.sha256', 'a'.repeat(64) + '\n')
    }
    await write(dirA, 'chunk-OTBM6PJA.js', 'export const a=1;\n')
    await write(dirA, 'chunk-OTBM6PJA.js.map', '{}')
    await write(dirA, 'index.d.ts', 'export type T = Blob | File\n')
    await write(dirB, 'chunk-A27QO3ZC.js', 'export const a=1;\n')
    await write(dirB, 'chunk-A27QO3ZC.js.map', '{}')
    await write(dirB, 'index.d.ts', 'export type T = File | Blob\n')
    await compareDistTrees(dirA, dirB)

    await write(dirB, 'inputs.sha256', 'b'.repeat(64) + '\n')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /inputs\.sha256/)
    await write(dirB, 'inputs.sha256', 'a'.repeat(64) + '\n')

    await write(dirB, 'contrib/plv8.tar.gz', new Uint8Array([31, 140]))
    await assert.rejects(() => compareDistTrees(dirA, dirB), /contrib\/plv8\.tar\.gz/)
    await write(dirB, 'contrib/plv8.tar.gz', new Uint8Array([31, 139]))

    for (const dir of [dirA, dirB]) {
      await write(dir, 'index.cjs', 'module.exports={}\n')
      await write(dir, 'worker/index.js', 'export{}\n')
      await write(dir, 'fs/memfs-frontend.d.ts', 'export{}\n')
      await write(dir, 'initdb.js', 'async function Module(){}\n')
    }
    await write(dirA, 'interface-ymvJB3xs.d.ts', 'export{}\n')
    await write(dirB, 'interface-CLioBvG1.d.ts', 'export{}\n')
    await compareDistTrees(dirA, dirB)

    await Deno.remove(path.join(dirB, 'worker/index.js'))
    await assert.rejects(() => compareDistTrees(dirA, dirB), /dist file lists differ/)
    await write(dirB, 'worker/index.js', 'export{}\n')

    await Deno.remove(path.join(dirB, 'chunk-A27QO3ZC.js'))
    await assert.rejects(() => compareDistTrees(dirA, dirB), /dist file lists differ/)
    await write(dirB, 'chunk-A27QO3ZC.js', 'export const a=1;\n')

    await write(dirB, 'initdb.js', 'async function Module(){ }\n')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /initdb\.js/)
    await write(dirB, 'initdb.js', 'async function Module(){}\n')

    await write(dirB, 'pglite.data', 'extra')
    await assert.rejects(() => compareDistTrees(dirA, dirB), /dist file lists differ/)
    await Deno.remove(path.join(dirB, 'pglite.data'))

    await Deno.remove(path.join(dirA, 'inputs.sha256'))
    await Deno.remove(path.join(dirB, 'inputs.sha256'))
    await assert.rejects(() => compareDistTrees(dirA, dirB), /inputs\.sha256/)
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})

Deno.test('dist holds runtime artifacts without bayt scaffolding', async () => {
  const distDir = new URL('../dist', import.meta.url).pathname
  for (const required of ['index.js', 'fs/base.js', 'pglite.js', 'pglite.wasm', 'pglite.data', 'initdb.js', 'initdb.wasm', 'icu-root.tgz', 'inputs.sha256']) {
    const stat = await Deno.stat(path.join(distDir, required))
    assert.ok(stat.isFile, `${required} must be a file in dist/`)
  }
  await assert.rejects(() => Deno.stat(path.join(distDir, '.bayt')), Deno.errors.NotFound)
})

const sourceDist = Deno.env.get('MECHA_PGLITE_SOURCE_DIST')?.trim() ?? ''
if (sourceDist) {
  Deno.test('pulled dist matches source build', async () => {
    const distDir = new URL('../dist', import.meta.url).pathname
    await compareDistTrees(distDir, sourceDist)
  })
}
