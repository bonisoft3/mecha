import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { expect, it } from 'vitest'
import { createNodeSQLitePersistence } from '@tanstack/node-db-sqlite-persistence'
import { IR } from '@tanstack/db'
import { fixture, query, until } from './lifecycle-fixture.js'
const require = createRequire(createRequire(import.meta.url).resolve('@tanstack/node-db-sqlite-persistence'))
const Database = require('better-sqlite3')

it.each([false, true])('disk reopen delegates coverage to persistence after prior reset=%s', async priorReset => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-wave-'))
  const filename = join(directory, 'cache.sqlite')
  let database = new Database(filename)
  let first: ReturnType<typeof fixture> | undefined, reopened: ReturnType<typeof fixture> | undefined, other: ReturnType<typeof fixture> | undefined
  try {
    first = fixture('device-a', 1, undefined, createNodeSQLitePersistence({ database }))
    await first.load(query())
    expect(first.covered(query())).toBe(false)
    if (priorReset) { await first.resetSource(); await first.load(query()); expect(first.receipts()[0].generation).toBe(1) }
    await first.close(); expect(first.receipts()).toEqual([]); database.close()
    database = new Database(filename)
    reopened = fixture('device-a', 1, undefined, createNodeSQLitePersistence({ database }))
    if (reopened.covered(query())) expect(reopened.collection.get('a')?.rank).toBe(1)
    await reopened.load(query())
    expect(reopened.collection.get('a')?.rank).toBe(1)
    expect(reopened.covered(query())).toBe(false)
    const missing = { where: new IR.Func('eq', [new IR.PropRef(['id']), new IR.Value('missing')]) }
    await reopened.load(missing)
    expect(reopened.covered(missing)).toBe(false)
    await reopened.resetSource(true)
    expect(reopened.covered(query())).toBe(false)
    reopened.fake.push('item')
    await until(() => reopened!.receipts().length === 0)
    await reopened.load(query())
    expect(reopened.covered(query())).toBe(false)
    expect(reopened.receipts()[0].generation).toBe(priorReset ? 2 : 1)
    await reopened.close()
    other = fixture('user-b', 2, undefined, createNodeSQLitePersistence({ database }))
    expect(other.collection.has('a')).toBe(false)
    expect(other.covered(query())).toBe(false)
    await other.load(query())
    expect(other.collection.get('a')?.rank).toBe(2)
    expect(other.covered(query())).toBe(false)
  } finally {
    await other?.close(); await reopened?.close(); await first?.close()
    database.close(); rmSync(directory, { recursive: true })
  }
}, 30000)

it('restoring one subset must not certify another subset whose rows remain on disk', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-eviction-'))
  const filename = join(directory, 'cache.sqlite')
  let database = new Database(filename)
  let first: ReturnType<typeof fixture> | undefined, reopened: ReturnType<typeof fixture> | undefined
  const b = { where: new IR.Func('eq', [new IR.PropRef(['id']), new IR.Value('b')]) }
  try {
    first = fixture('device-a', 1, undefined, createNodeSQLitePersistence({ database }))
    await first.load(query()); await first.load(b)
    expect(first.collection.has('b')).toBe(true)
    await first.close(); database.close()
    database = new Database(filename)
    reopened = fixture('device-a', 1, undefined, createNodeSQLitePersistence({ database }))
    await reopened.load(query())
    expect(reopened.covered(b)).toBe(false)
    await reopened.load(b)
    expect(reopened.collection.get('b')?.rank).toBe(3)
  } finally {
    await reopened?.close(); await first?.close()
    database.close(); rmSync(directory, { recursive: true })
  }
}, 30000)
it('an expired cache claim is handled by persistence before a new demand settles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-expiry-'))
  const database = new Database(join(directory, 'cache.sqlite'))
  let now = 1000000
  let f: ReturnType<typeof fixture> | undefined
  try {
    const persistence = createNodeSQLitePersistence({ database, now: () => now, cacheGenerationClaimTtlMs: 60000 })
    f = fixture('device-a', 1, undefined, persistence)
    await f.load(query())
    const previous = f.fake.subsets.length
    now += 120000
    expect(f.covered(query())).toBe(false)
    const missing = { where: new IR.Func('eq', [new IR.PropRef(['id']), new IR.Value('missing')]) }
    await f.load(missing)
    expect(f.fake.subsets.length).toBeGreaterThan(previous)
    expect(f.collection.has('missing')).toBe(false)
    expect(f.covered(missing)).toBe(false)
  } finally {
    await f?.close(); database.close(); rmSync(directory, { recursive: true })
  }
}, 30000)
it('removing a cached row leaves no receipt shortcut around native retention checks', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'receipt-retention-'))
  const database = new Database(join(directory, 'cache.sqlite'))
  let first: ReturnType<typeof fixture> | undefined, reopened: ReturnType<typeof fixture> | undefined
  try {
    const persistence = createNodeSQLitePersistence({ database })
    first = fixture('device-a', 1, undefined, persistence)
    await first.load(query()); await first.close()
    const adapter = persistence.adapter
    const claim = await adapter.claimCacheGeneration!('item:device-a')
    const target = { kind: 'managed' as const, storageCollectionId: claim.storageCollectionId, claimId: claim.claimId }
    try {
      const before = await adapter.loadResumeSnapshot(target)
      expect(before.rows.some(row => row.key === 'a')).toBe(true)
      await adapter.applyCommittedTx(target, { txId: 'retention', term: before.latestTerm + 1,
        seq: before.latestSeq + 1, rowVersion: before.latestRowVersion + 1,
        cacheGenerationClaimId: claim.claimId, mutations: [{ type: 'delete', key: 'a', value: { id: 'a', rank: 1 } }] })
      const after = await adapter.loadResumeSnapshot(target)
      expect(after.rows).toEqual([])
      expect(after.collectionMetadata.some(entry => entry.key === 'electric:subset-receipts')).toBe(true)
    } finally { await adapter.releaseCacheGenerationClaim!(claim.claimId) }
    reopened = fixture('device-a', 1, undefined, createNodeSQLitePersistence({ database }))
    expect(reopened.covered(query())).toBe(false)
    await reopened.load(query())
    expect(reopened.collection.get('a')?.rank).toBe(1)
    expect(reopened.fake.subsets.length).toBeGreaterThan(0)
  } finally {
    await reopened?.close(); await first?.close()
    database.close(); rmSync(directory, { recursive: true })
  }
}, 30000)
