import assert from 'node:assert/strict'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

// A release of mecha carries this package's sources and published.cue, and
// no dist/: the machine tests' SQL check failed there with
// "Module not found .../dist/index.js" while it read dist/ in place. The tree
// below is that shape, and the fetch has to stand on it alone.
Deno.test('a release-shaped tree fetches the pinned build under a root, once', async () => {
  const release = await Deno.makeTempDir({ prefix: 'mecha-release-' })
  try {
    const pkg = path.join(release, 'packages', 'mecha-pglite')
    await Deno.mkdir(pkg, { recursive: true })
    await Deno.copyFile(new URL('../../../published.cue', import.meta.url), path.join(release, 'published.cue'))
    await Deno.copyFile(new URL('../fetch.ts', import.meta.url), path.join(pkg, 'fetch.ts'))
    await Deno.mkdir(path.join(pkg, '.bayt'))
    for await (const entry of Deno.readDir(new URL('../.bayt/', import.meta.url))) await Deno.copyFile(new URL(`../.bayt/${entry.name}`, import.meta.url), path.join(pkg, '.bayt', entry.name))
    const { mechaPglite } = await import(pathToFileURL(path.join(pkg, 'fetch.ts')).href) as { mechaPglite: (root: string) => Promise<URL> }
    const root = path.join(release, 'app', '.pronto', 'development')
    const dist = await mechaPglite(root)
    for (const required of ['index.js', 'fs/base.js', 'pglite.wasm', 'pglite.data', 'initdb.wasm', 'icu-root.tgz']) {
      assert.ok((await Deno.stat(new URL(required, dist))).isFile, `${required} must be a file in the fetched build`)
    }
    await assert.rejects(() => Deno.stat(new URL('.bayt', dist)), Deno.errors.NotFound)
    const fetched = (await Deno.stat(dist)).birthtime
    assert.equal((await mechaPglite(root)).href, dist.href)
    assert.deepEqual((await Deno.stat(dist)).birthtime, fetched)
    assert.deepEqual([...Deno.readDirSync(root)].map((entry) => entry.name), [path.basename(dist.pathname)])
  } finally {
    await Deno.remove(release, { recursive: true })
  }
})
