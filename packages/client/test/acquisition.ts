import { afterEach } from 'vitest'
import { IR, createCollection, getLoadSubsetDemandKey, getLoadSubsetPredicateBranches, type LoadSubsetOptions } from '@tanstack/db'
import { receiptCovers } from '../src/receipt-coverage.js'
import type { AcquisitionEvent } from '../src/mecha-client.js'
export type { AcquisitionEvent } from '../src/mecha-client.js'
export const collections = []
import { coalescedLoad as implementation } from '../src/acquisition.js'
export function coalescedLoad(load, observe) {
  let metadata, sink
  const collection = createCollection({getKey: row => row.id, sync: {sync(api) { sink = api; metadata = api.metadata; api.markReady() }}})
  collection.startSyncImmediate(); collections.push(collection)
  const generation = () => metadata.collection.get('generation') ?? 0
  const perform = opts => {
    const epoch = generation()
    const install = count => {
      if (epoch === generation()) {
        const receipt = { part: 'single', generation: epoch, query: opts, branches: opts.where ? getLoadSubsetPredicateBranches(opts.where) : [], rowCount: typeof count === 'number' ? count : opts.limit === undefined ? 0 : NaN }
        sink.begin(); metadata.collection.set('receipts', [...(metadata.collection.get('receipts') ?? []).slice(-255), receipt]); sink.commit()
      }
      return count
    }
    const result = load(opts)
    return result === true ? install(true) : result.then(install)
  }
  const wave = implementation(perform, observe, opts => receiptCovers(opts, metadata.collection.getApplied('receipts'), generation()))
  return Object.assign(opts => wave(opts), { reset() {
    wave.reset(); sink.begin(); metadata.collection.set('generation', generation() + 1); metadata.collection.delete('receipts'); sink.commit()
  } })
}
afterEach(async () => { for (const collection of collections.splice(0)) await collection.cleanup() })
