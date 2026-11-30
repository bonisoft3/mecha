import { receiptCovers } from '../src/receipt-coverage.js'
import { afterEach, expect, it } from 'vitest'
import { IR, createCollection, createTransaction, getLoadSubsetDemandKey, type LoadSubsetOptions } from '@tanstack/db'
import { electricCollectionOptions } from '@tanstack/electric-db-collection'
import { fakeElectric } from '../src/fake-electric.js'
const closes: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of closes.splice(0)) await close() })
const until = async (check: () => boolean) => { for (let i = 0; i < 400; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)) } throw Error('condition did not settle') }
const pred = (name: string, column: string, value: string | number) => new IR.Func(name, [new IR.PropRef([column]), new IR.Value(value)]) as IR.BasicExpression<boolean>
const demand = (id: string, extra: Partial<LoadSubsetOptions> = {}): LoadSubsetOptions => ({ where: pred('eq', 'id', id), ...extra })
type Receipt = { id: string; rowCount: number; demand: string; part: string; generation: number; branches?: string[][]; query?: Pick<LoadSubsetOptions, 'where' | 'offset' | 'limit'>; params: object }
function fixture(gate?: (input: RequestInfo | URL, init: RequestInit | undefined, fetcher: typeof fetch) => Promise<Response>) {
  const fake = fakeElectric({ schema: { item: { id: { type: 'text' }, rank: { type: 'int4' } } }, rows: { item: [{ id: 'a', rank: '1' }, { id: 'b', rank: '2' }] } })
  let metadata: any
  const options = electricCollectionOptions<{ id: string; rank: number }>({ getKey: row => row.id, syncMode: 'on-demand',
    shapeOptions: { onError: error => { throw error }, url: 'http://localhost:0/v1/shape', params: { table: 'item' }, fetchClient: gate ? (input, init) => gate(input, init, fake.fetcher) : fake.fetcher } })
  const inner = options.sync.sync
  options.sync.sync = params => { metadata = params.metadata; return inner(params) }
  const collection = createCollection(options)
  collection.startSyncImmediate(); closes.push(() => collection.cleanup())
  const receipts = () => (metadata?.collection.getApplied('electric:subset-receipts') ?? []) as Receipt[]
  return { collection, fake, receipts, covered: (opts: LoadSubsetOptions) => receiptCovers(opts, receipts(), metadata.collection.get('electric:subset-generation') ?? 0), load: (opts: LoadSubsetOptions) => Promise.resolve(collection._sync.loadSubset(opts)) }
}
it('installs request identity and count in the same commit as the rows', async () => {
  const f = fixture(); const opts = demand('a'); const observations: Receipt[][] = []
  f.collection.subscribeChanges(changes => { if (changes.some(change => change.value.id === 'a')) observations.push([...f.receipts()]) })
  await f.load(opts)
  expect(f.collection.get('a')?.rank).toBe(1)
  expect(f.receipts()).toHaveLength(1)
  expect(f.receipts()[0]).toMatchObject({ demand: getLoadSubsetDemandKey(opts), rowCount: 1, part: 'single', generation: 0 })
  expect(observations).toHaveLength(1); expect(observations[0]).toEqual(f.receipts())
})
it('records empty acquisitions and distinguishes equal overlapping requests', async () => {
  const f = fixture(); const opts = demand('missing', { refetch: true })
  await Promise.all([f.load(opts), f.load(opts)])
  expect(f.receipts()).toHaveLength(2)
  expect(new Set(f.receipts().map(receipt => receipt.id)).size).toBe(2)
  expect(f.receipts().map(receipt => receipt.rowCount)).toEqual([0, 0])
  expect(f.receipts().every(receipt => receipt.demand === getLoadSubsetDemandKey(opts))).toBe(true)
  expect(f.collection.size).toBe(0)
})
it('an optimistic write holds the receipt and rows until installation applies', async () => {
  const f = fixture(); let release!: () => void
  const tx = createTransaction({ autoCommit: false, mutationFn: () => new Promise<void>(done => { release = done }) })
  tx.mutate(() => f.collection.insert({ id: 'optimistic', rank: 3 }))
  const persisted = tx.commit(); let settled = false
  const loading = f.load(demand('a')).then(() => { settled = true })
  await until(() => f.collection._state.pendingSyncedTransactions.some(tx => tx.collectionMetadataWrites.has('electric:subset-receipts')))
  expect(f.receipts()).toEqual([]); expect(f.collection.has('a')).toBe(false); expect(settled).toBe(false)
  release(); await persisted; await loading
  expect(f.receipts()).toHaveLength(1); expect(f.collection.has('a')).toBe(true)
})
it('canceled snapshot fetches cannot inject rows or receipts and do not block their successor', async () => {
  let release!: () => void; let held = false
  const f = fixture(async (input, init, fetcher) => {
    const response = await fetcher(input, init)
    if (!held && String(input).includes('subset__where')) { held = true; await new Promise<void>(done => { release = done }) }
    return response
  })
  const abort = new AbortController()
  const canceled = expect(f.load(demand('a', { signal: abort.signal }))).rejects.toBeDefined()
  await until(() => held); abort.abort(); await canceled
  const successor = f.load(demand('b')); release(); await successor
  expect(f.collection.has('a')).toBe(false); expect(f.collection.has('b')).toBe(true)
  expect(f.receipts()).toHaveLength(1); expect(f.receipts()[0].demand).toBe(getLoadSubsetDemandKey(demand('b')))
})
it('cursor parts have distinct physical identities and never claim to be a single snapshot', async () => {
  const f = fixture()
  const opts: LoadSubsetOptions = { where: pred('gt', 'rank', 0), limit: 1,
    orderBy: [{ expression: new IR.PropRef(['rank']), compareOptions: { direction: 'asc', nulls: 'last', stringSort: 'lexical' } }],
    cursor: { whereCurrent: pred('eq', 'rank', 1), whereFrom: pred('gt', 'rank', 1) } }
  await f.load(opts)
  expect(f.receipts().map(receipt => receipt.part)).toEqual(['current', 'from'])
  expect(f.receipts().map(receipt => receipt.rowCount)).toEqual([1, 1])
  expect(new Set(f.receipts().map(receipt => receipt.id)).size).toBe(2)
  expect(f.receipts().every(receipt => receipt.demand === getLoadSubsetDemandKey(opts))).toBe(true)
})
it('cleanup retires committed receipts and suppresses a late physical snapshot', async () => {
  let release!: () => void; let held = false
  const f = fixture(async (input, init, fetcher) => {
    const response = await fetcher(input, init)
    if (JSON.parse(new URL(String(input)).searchParams.get('subset__params') ?? '{}')['1'] === 'b') { held = true; await new Promise<void>(done => { release = done }) }
    return response
  })
  await f.load(demand('a'))
  const later = f.load(demand('b')); await until(() => held)
  await f.collection.cleanup(); release(); await later
  expect(f.receipts()).toEqual([]); expect(f.collection.has('b')).toBe(false)
})
it('a must-refetch invalidates receipts before the next snapshot generation', async () => {
  let reset = false
  const f = fixture(async (input, init, fetcher) => {
    const response = await fetcher(input, init)
    if (reset && new URL(String(input)).searchParams.get('live') === 'true') {
      reset = false
      return new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }, { headers: { control: 'up-to-date', global_last_seen_lsn: '1' } }]), { headers: response.headers })
    }
    return response
  })
  await f.load(demand('a')); expect(f.receipts()).toHaveLength(1)
  reset = true; f.fake.push('item')
  await until(() => !reset && f.receipts().length === 0)
  await f.load(demand('b'))
  expect(f.receipts()).toHaveLength(1); expect(f.receipts()[0].generation).toBe(1)
})
it('physical receipt retention is bounded independently of the number of past requests', async () => {
  const f = fixture()
  for (let n = 0; n < 257; n++) {
    await f.load(demand(`missing-${n}`))
    // Advance the fake stream so this retention test does not trigger SDK replay-loop recovery.
    f.fake.push('item')
    await until(() => f.fake.requests.some(url => url.searchParams.get('live') === 'true' && url.searchParams.get('offset') === `0_${n + 1}`))
  }
  expect(f.receipts()).toHaveLength(256)
  expect(f.receipts()[0].demand).toBe(getLoadSubsetDemandKey(demand('missing-1')))
  expect(f.receipts().at(-1)?.demand).toBe(getLoadSubsetDemandKey(demand('missing-256')))
}, 30000)
it('a failed snapshot creates no receipt and does not certify a later request', async () => {
  const f = fixture(); f.fake.fail('item', [400, { message: 'rejected subset' }])
  await expect(f.load(demand('a'))).rejects.toBeDefined()
  expect(f.receipts()).toEqual([]); expect(f.collection.has('a')).toBe(false)
  await f.load(demand('b'))
  expect(f.receipts()).toHaveLength(1); expect(f.receipts()[0].demand).toBe(getLoadSubsetDemandKey(demand('b')))
})
it('cancellation after commit acceptance rejects the caller but does not retract accepted rows', async () => {
  const f = fixture(); let release!: () => void
  const tx = createTransaction({ autoCommit: false, mutationFn: () => new Promise<void>(done => { release = done }) })
  tx.mutate(() => f.collection.insert({ id: 'optimistic', rank: 3 }))
  const persisted = tx.commit(); const controller = new AbortController()
  const canceled = expect(f.load(demand('a', { signal: controller.signal }))).rejects.toBeDefined()
  await until(() => f.collection._state.pendingSyncedTransactions.some(tx => tx.committed && tx.collectionMetadataWrites.has('electric:subset-receipts')))
  controller.abort(); await canceled
  expect(f.receipts()).toEqual([]); expect(f.collection.has('a')).toBe(false)
  release(); await persisted; await until(() => f.receipts().length === 1)
  expect(f.collection.has('a')).toBe(true)
})
it('coverage is available in the row callback before the load promise completes', async () => {
  const f = fixture(); let finished = false
  const seen: boolean[] = []
  f.collection.subscribeChanges(changes => {
    if (changes.some(change => change.value.id === 'a')) {
      seen.push(f.covered(demand('a'))); expect(finished).toBe(false)
    }
  })
  await f.load(demand('a')).then(() => { finished = true })
  expect(seen).toEqual([true])
})
it('a staged reset invalidates coverage before its replacement is complete', async () => {
  let reset = false
  const f = fixture(async (input, init, fetcher) => {
    const response = await fetcher(input, init)
    if (reset && new URL(String(input)).searchParams.get('live') === 'true') {
      reset = false
      return new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }]), { headers: response.headers })
    }
    return response
  })
  await f.load(demand('a')); expect(f.covered(demand('a'))).toBe(true)
  reset = true; f.fake.push('item')
  await until(() => f.collection._state.pendingSyncedTransactions.some(tx => tx.collectionMetadataWrites.has('electric:subset-generation')))
  expect(f.receipts()).toHaveLength(1); expect(f.collection.has('a')).toBe(true)
  expect(f.covered(demand('a'))).toBe(false)
  f.fake.push('item'); await until(() => f.receipts().length === 0)
  await f.load(demand('b')); expect(f.covered(demand('b'))).toBe(true)
})
it('a recreated collection reacquires instead of inheriting the previous lifetime coverage', async () => {
  const first = fixture(); await first.load(demand('a'))
  expect(first.covered(demand('a'))).toBe(true)
  await first.collection.cleanup()
  const next = fixture()
  expect(next.covered(demand('a'))).toBe(false)
  await next.load(demand('a'))
  expect(next.covered(demand('a'))).toBe(true)
  expect(first.receipts()).toEqual([])
})
it('separate account collections cannot certify each other even with identical predicates', async () => {
  const first = fixture(), second = fixture()
  await first.load(demand('a'))
  expect(first.covered(demand('a'))).toBe(true)
  expect(second.covered(demand('a'))).toBe(false)
  await first.collection.cleanup(); await second.load(demand('a'))
  expect(first.receipts()).toEqual([])
  expect(second.covered(demand('a'))).toBe(true)
})
it('an unavailable bounded snapshot cannot establish coverage and can be retried after recovery', async () => {
  const f = fixture(); const opts = demand('a', { limit: 2, orderBy: [{ expression: new IR.PropRef(['rank']), compareOptions: { direction: 'asc', nulls: 'last', stringSort: 'lexical' } }] })
  f.fake.fail('item', [400, { message: 'snapshot unavailable' }])
  await expect(f.load(opts)).rejects.toBeDefined()
  expect(f.covered(opts)).toBe(false)
  await f.load(opts)
  expect(f.covered(opts)).toBe(true)
  expect(f.receipts()).toHaveLength(1)
})
it('a reset queued during a bounded snapshot retires its coverage before reacquisition', async () => {
  let release!: () => void; let held = false; let reset = false
  const f = fixture(async (input, init, fetcher) => {
    const response = await fetcher(input, init)
    const url = new URL(String(input))
    if (!held && url.searchParams.has('subset__where')) {
      held = true; await new Promise<void>(done => { release = done })
    }
    if (reset && url.searchParams.get('live') === 'true') {
      reset = false
      return new Response(JSON.stringify([{ headers: { control: 'must-refetch' } }, { headers: { control: 'up-to-date', global_last_seen_lsn: '1' } }]), { headers: response.headers })
    }
    return response
  })
  const opts = demand('a', { limit: 2, orderBy: [{ expression: new IR.PropRef(['rank']), compareOptions: { direction: 'asc', nulls: 'last', stringSort: 'lexical' } }] })
  const loading = f.load(opts)
  await until(() => held)
  reset = true; f.fake.push('item')
  // The SDK pauses the live stream while the physical snapshot is in flight.
  release(); await loading
  await until(() => !reset && f.receipts().length === 0)
  expect(f.covered(opts)).toBe(false)
  expect(f.receipts()).toEqual([])
  await f.load(demand('b'))
  expect(f.covered(demand('b'))).toBe(true)
  expect(f.receipts()[0].generation).toBe(1)
})
