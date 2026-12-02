import type { PGlite } from '@electric-sql/pglite'
import { clearMetadataCache, metadataCache, readRest, readRestBatch, type ReadSchema } from '@mecha/postgrest-js'

export class PublicSnapshotCapacity extends Error {}
export const PUBLIC_SNAPSHOT_LIMIT = 16
export const BACKGROUND_SNAPSHOT_LIMIT = 4

export function snapshotAdmission() {
  const pending = { high: 0, low: 0 }
  return async <T>(priority: 'high' | 'low', work: () => Promise<T>): Promise<T> => {
    const limit = priority === 'high' ? PUBLIC_SNAPSHOT_LIMIT : BACKGROUND_SNAPSHOT_LIMIT
    if (pending[priority] >= limit) throw new PublicSnapshotCapacity('public snapshot queue full')
    pending[priority]++
    try { return await work() } finally { pending[priority]-- }
  }
}

export interface PublicSnapshot {
  revision: string
  read(path: string): Promise<unknown[]>
  readMany(paths: string[]): Promise<unknown[][]>
}

const generations = new WeakMap<PGlite, string>()

/** PGlite has one connection. Its owner must serialize this with every other use.
 * Generation changes when the data directory is replaced, even by an older copy. */
export async function publicSnapshot<T>(
  db: PGlite,
  generation: string,
  use: (snapshot: PublicSnapshot) => Promise<T>,
  schema?: ReadSchema,
  priority: 'high' | 'low' = 'high',
): Promise<T> {
  if (!generation) throw new Error('snapshot requires a database generation')
  const cache = metadataCache(db)
  if (generations.get(db) !== generation) {
    clearMetadataCache(cache)
    generations.set(db, generation)
  }
  const result = await db.transaction(async tx => {
    // No subject and no session lookup: policies see anon with the public scope alone.
    const [, { rows }] = await tx.exec(`
      SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY;
      SELECT pg_current_snapshot()::text AS revision,
             set_config('request.jwt.claims', '{"role":"anon"}', true),
             set_config('app.scopes', 'public:', true);
      ${priority === 'low' ? "SET LOCAL work_mem = '1MB';" : ''}
      SET LOCAL ROLE anon;
    `) as [unknown, { rows: { revision: string }[] }]
    const revision = JSON.stringify([generation, rows[0].revision])
    let active = true
    let chain: Promise<unknown> = Promise.resolve()
    const reads: Promise<{ error: unknown } | undefined>[] = []
    const read = (path: string): Promise<unknown[]> => {
      if (!active) throw new Error('snapshot is closed')
      if (!/^\/[A-Za-z_][A-Za-z0-9_]*(\?|$)/.test(path)) throw new Error('invalid snapshot read path')
      const run = async () => {
        const response = await readRest(tx, new Request('https://snapshot.invalid' + path), schema, db, 'anon')
        if (!response.ok) throw new Error(`snapshot read ${response.status}: ${await response.text()}`)
        return await response.json() as unknown[]
      }
      const pending = chain.then(run, run)
      chain = pending.then(() => undefined, () => undefined)
      // Attach settlement immediately: a caller can issue reads concurrently.
      reads.push(pending.then(() => undefined, error => ({ error })))
      return pending
    }
    const readMany = (paths: string[]): Promise<unknown[][]> => {
      if (!active) throw new Error('snapshot is closed')
      const pending = chain.then(() => readRestBatch(tx, paths, schema, db, 'anon'))
      chain = pending.then(() => undefined, () => undefined)
      reads.push(pending.then(() => undefined, error => ({ error })))
      return pending
    }
    try {
      return { value: await use({ revision, read, readMany }) }
    } finally {
      active = false
      // A detached failed read must roll back rather than let the transaction commit.
      for (const outcome of await Promise.all(reads)) {
        if (outcome) throw outcome.error
      }
    }
  })
  if (!result) throw new Error('public snapshot transaction rolled back')
  return result.value
}
