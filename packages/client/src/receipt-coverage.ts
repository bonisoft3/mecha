import { getLoadSubsetPredicateBranches, type LoadSubsetOptions, type SyncMetadataApi } from '@tanstack/db'
export type Receipt = { part: string; generation: number; rowCount: number; branches?: readonly (readonly string[])[]; query?: Pick<LoadSubsetOptions, 'where' | 'limit' | 'offset'> }
export function receiptCovers(opts: LoadSubsetOptions, receipts: readonly Receipt[] | undefined, generation: number): boolean {
  if (opts.refetch || !opts.where || opts.signal?.aborted) return false
  const eligible = (receipts ?? []).filter(receipt => {
    const query = receipt.query
    return receipt.part === 'single' && receipt.generation === generation && query?.where && (query.offset ?? 0) === 0
      && Number.isSafeInteger(receipt.rowCount) && receipt.rowCount >= 0
      && (query.limit === undefined || (Number.isSafeInteger(query.limit) && query.limit > 0 && receipt.rowCount < query.limit))
  })
  return getLoadSubsetPredicateBranches(opts.where).every(branch => {
    const requested = new Set(branch)
    return eligible.some(receipt => receipt.branches?.some(known => known.every(term => requested.has(term))))
  })
}

export function collectionCovers(opts: LoadSubsetOptions, metadata: SyncMetadataApi): boolean {
  // Persisted receipt metadata can be restored before the corresponding subset rows.
  return metadata.persistence === null && receiptCovers(opts,
    metadata.collection.getApplied('electric:subset-receipts') as Receipt[] | undefined,
    (metadata.collection.get('electric:subset-generation') ?? 0) as number)
}
