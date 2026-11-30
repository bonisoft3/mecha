import { afterEach } from 'vitest'
import { DbClient, collectionOptions, IR, getLoadSubsetDemandKey, type DehydratedDbState, type LoadSubsetOptions } from '@tanstack/db'
import { electricCollectionOptions } from '@tanstack/electric-db-collection'
import { fakeElectric } from '../src/fake-electric.js'
import { collectionCovers, type Receipt } from '../src/receipt-coverage.js'
import { coalescedLoad } from './wave-host.js'

import { persistedCollectionOptions } from '@tanstack/node-db-sqlite-persistence'

const closes: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closes.splice(0)) await close() })
export const until = async (check: () => boolean) => {
  for (let n = 0; n < 400; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) }
  throw Error('lifecycle condition did not settle')
}
export const query = (): LoadSubsetOptions => ({ where: new IR.Func('eq', [new IR.PropRef(['id']), new IR.Value('a')]) })
export function fixture(scope: string, rank = 1, seed?: DehydratedDbState, persistence?: any) {
  const fake = fakeElectric({ schema: { item: { id: { type: 'text' }, rank: { type: 'int4' } } }, rows: { item: [{ id: 'a', rank: String(rank) }, { id: 'b', rank: '3' }] } })
  const client = new DbClient()
  if (seed) client.hydrate(seed)
  let metadata: any, offline = false, failures = 0, logicalLoads = 0, resetRequested = false, incompleteReset = false
  const options = electricCollectionOptions<{ id: string; rank: number }>({ id: `item:${scope}`, getKey: row => row.id, syncMode: 'on-demand',
    shapeOptions: { url: 'http://localhost:0/v1/shape', params: { table: 'item' },
      backoffOptions: { initialDelay: 5, maxDelay: 20, multiplier: 1, maxRetries: 200 },
      fetchClient: async (input, init) => {
        if (offline) { failures++; throw new TypeError('simulated network disconnect') }
        const response = await fake.fetcher(input, init)
        if (resetRequested && new URL(String(input)).searchParams.get('live') === 'true') {
          resetRequested = false
          return new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }, ...(incompleteReset ? [] : [{ headers: { control: 'up-to-date', global_last_seen_lsn: '1' } }])]), { headers: response.headers })
        }
        return response
      }, onError: error => { throw error } } })
  const inner = options.sync.sync
  options.sync.sync = params => { metadata = params.metadata; return inner(params) }
  const collection = client.collection(collectionOptions(`item:${scope}`, () => persistence ? persistedCollectionOptions({ ...options, persistence, schemaVersion: 1 }) : options))
  collection.startSyncImmediate()
  const receipts = () => (metadata?.collection.getApplied('electric:subset-receipts') ?? []) as (Receipt & { demand: string })[]
  const covered = (opts: LoadSubsetOptions) => metadata !== undefined && collectionCovers(opts, metadata)
  const load = coalescedLoad(async opts => {
    logicalLoads++
    await collection._sync.loadSubset(opts)
    return receipts().findLast(receipt => receipt.demand === getLoadSubsetDemandKey(opts))?.rowCount
  }, undefined, covered)
  const close = async () => { load.reset(); await client.cleanup() }
  closes.push(close)
  return { collection, client, fake, receipts, covered, load, close,
    resetSource: async (incomplete = false) => {
      const generation = metadata.collection.get('electric:subset-generation') ?? 0
      incompleteReset = incomplete; resetRequested = true; fake.push('item')
      await until(() => !resetRequested && metadata.collection.get('electric:subset-generation') > generation)
      if (!incomplete) await until(() => receipts().length === 0)
    }, disconnect: () => { offline = true }, reconnect: () => { offline = false }, failures: () => failures, logicalLoads: () => logicalLoads }
}
