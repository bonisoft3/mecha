import { fileURLToPath, pathToFileURL } from 'node:url'
import * as path from 'node:path'

const PACKAGE = fileURLToPath(new URL('.', import.meta.url))

/** The image `#MechaPglite` pins in published.cue. */
export async function pin(): Promise<string> {
  const published = await Deno.readTextFile(new URL('../../published.cue', import.meta.url))
  const match = /^#MechaPglite:.*"(bonitao\/mecha-pglite:[^"@]+@sha256:[0-9a-f]{64})"$/m.exec(published)
  if (!match) throw new Error('published.cue states no #MechaPglite pin')
  return match[1]
}

/** Pull the pinned build's files beside `dest` and hand them to `place`. Bake
 * reads the project's compose from its .bayt/ and resolves the include against
 * the working directory. The image also carries bayt's scaffolding, which no
 * consumer reads. */
async function pull(dest: string, place: (tree: string) => Promise<void>): Promise<void> {
  const work = await Deno.makeTempDir({ dir: path.dirname(path.resolve(dest)), prefix: '.mecha-pglite-' })
  try {
    const tree = path.join(work, 'tree')
    const args = ['buildx', 'bake', `--allow=fs.read=${PACKAGE}`, `--allow=fs.write=${work}`, '-f', 'compose.yaml', '--set', `pull.output=type=local,dest=${tree}`, 'pull']
    const { code } = await new Deno.Command('docker', { args, cwd: path.join(PACKAGE, '.bayt'), env: { BUILDX_BAKE_ENTITLEMENTS_FS: '0' }, stdin: 'null', stdout: 'inherit', stderr: 'inherit' }).output()
    if (code !== 0) throw new Error(`docker ${args.join(' ')} exited ${code}`)
    await Deno.remove(path.join(tree, '.bayt'), { recursive: true })
    await place(tree)
  } finally {
    await Deno.remove(work, { recursive: true })
  }
}

const exists = (dir: string) => Deno.stat(dir).then(() => true, (error) => {
  if (error instanceof Deno.errors.NotFound) return false
  throw error
})

/** Export the pinned build's files to `dest`, replacing it. */
export async function fetchMechaPglite(dest: string): Promise<void> {
  await pull(dest, async (tree) => {
    await Deno.remove(dest, { recursive: true }).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error
    })
    await Deno.rename(tree, dest)
  })
}

/** The pinned build under `root`, in a directory its digest names, fetched
 * when that directory is absent. Returns it as a directory URL. */
export async function mechaPglite(root: string, offline = false): Promise<URL> {
  const digest = (await pin()).split('@sha256:')[1]
  const dest = path.resolve(root, `mecha-pglite-${digest.slice(0, 16)}`)
  if (!await exists(dest)) {
    if (offline) throw new Error(`Missing pinned PGlite runtime at ${dest}; run sayt setup`)
    await Deno.mkdir(root, { recursive: true })
    // A concurrent caller may place the same digest first: its directory
    // stands, since it may already be reading from it.
    await pull(dest, (tree) => Deno.rename(tree, dest).catch(async (error) => {
      if (!await exists(dest)) throw error
    }))
  }
  return pathToFileURL(dest + path.sep)
}

if (import.meta.main) {
  if (Deno.args.length === 2 && Deno.args[0] === '--prepare') await mechaPglite(Deno.args[1])
  else if (Deno.args.length !== 1) throw new Error('usage: fetch.ts <dest>')
  else await fetchMechaPglite(Deno.args[0])
}
