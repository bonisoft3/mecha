import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const directory = fileURLToPath(new URL('.', import.meta.url))
export const expectedFiles = [
  'duckdb.mjs',
  'duckdb.wasm',
  'heap-strings.js',
  'native-build.json',
  'runtime.js',
  'sqlite-filesystem.js',
]

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  return [...new Uint8Array(hash)].map((n) => n.toString(16).padStart(2, '0')).join('')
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

export async function compareDistTrees(a: string, b: string): Promise<void> {
  const [filesA, filesB] = await Promise.all([collectFiles(a), collectFiles(b)])
  assert.deepEqual(filesA, filesB, `dist file lists differ between ${a} and ${b}`)
  const diffs: string[] = []
  for (const rel of filesA) {
    const [bytesA, bytesB] = await Promise.all([
      Deno.readFile(path.join(a, rel)),
      Deno.readFile(path.join(b, rel)),
    ])
    if (await sha256Hex(bytesA) !== await sha256Hex(bytesB)) diffs.push(rel)
  }
  assert.deepEqual(diffs, [], `dist files differ between ${a} and ${b}: ${diffs.join(', ')}`)
}

/** Exports the pinned duckdb-workerd package image to `out` and computes its content fingerprint. */
export async function packageDuckDB(out: string): Promise<{ fingerprint: string }> {
  const target = path.resolve(out)
  await Deno.remove(target, { recursive: true }).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error
  })
  await Deno.mkdir(path.dirname(target), { recursive: true })
  const result = await new Deno.Command('docker', {
    args: [
      'buildx',
      'bake',
      `--allow=fs.read=${directory}`,
      `--allow=fs.write=${target}`,
      '-f',
      'compose.yaml',
      '--set',
      `pull.output=type=local,dest=${target}`,
      'pull',
    ],
    cwd: path.join(directory, '.bayt'),
    env: { BUILDX_BAKE_ENTITLEMENTS_FS: '0' },
    stdout: 'inherit',
    stderr: 'inherit',
  }).output()
  if (!result.success) throw new Error(`DuckDB package export failed (${result.code})`)
  await Deno.remove(path.join(target, '.bayt'), { recursive: true }).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error
  })
  const manifest = await Promise.all(expectedFiles.map(async (name) =>
    `${name}\0${await sha256Hex(await Deno.readFile(path.join(target, name)))}`
  ))
  return { fingerprint: await sha256Hex(new TextEncoder().encode(manifest.join('\n'))) }
}

if (import.meta.main) {
  if (Deno.args.length !== 1) throw new Error('Usage: deno run -A build.ts OUTPUT_DIRECTORY')
  await packageDuckDB(Deno.args[0])
}
