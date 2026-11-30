import { describe, expect, it, vi } from 'vitest'
import { IR, type LoadSubsetOptions } from '@tanstack/db'
import { coalescedLoad, type AcquisitionEvent } from '../test/acquisition.js'

const where = (key: string) => new IR.Func('eq', [new IR.PropRef(['id']), new IR.Value(key)]) as IR.BasicExpression<boolean>
const demand = (key: string, extra: Partial<LoadSubsetOptions> = {}): LoadSubsetOptions => ({ where: where(key), ...extra })
const tick = () => new Promise(resolve => setTimeout(resolve, 10))

it('pairs every physical acquisition with its own terminal event', async () => {
  const events: AcquisitionEvent[] = []
  const load = vi.fn(async (opts: LoadSubsetOptions) => opts.limit ?? 0)
  const wave = coalescedLoad(load, event => events.push(event))
  await Promise.all(Array.from({ length: 70 }, (_, n) => wave(demand(String(n), { limit: 41 }))))
  await wave(demand('cursor', { offset: 1 }))
  const dispatched = events.filter(e => e.phase === 'dispatch')
  const receipts = events.filter(e => e.phase === 'receipt')
  expect(dispatched).toHaveLength(73)
  expect(new Set(dispatched.map(e => e.acquisition)).size).toBe(73)
  expect(receipts.map(e => e.acquisition).sort()).toEqual(dispatched.map(e => e.acquisition).sort())
  expect(new Set(dispatched.slice(0, 2).map(e => e.wave)).size).toBe(1)
})

it('observes failed loads without changing their error or inventing a receipt', async () => {
  const events: AcquisitionEvent[] = []
  const error = new Error('refused')
  const wave = coalescedLoad(() => { throw error }, event => events.push(event))
  await expect(Promise.resolve().then(() => wave(demand('offset', { offset: 1 })))).rejects.toBe(error)
  await expect(wave(demand('queued'))).rejects.toBe(error)
  expect(events.map(e => e.phase)).toEqual(['dispatch', 'failed', 'dispatch', 'failed'])
  expect(events.map(e => e.acquisition)).toEqual([1, 1, 2, 2])
})

it('distinguishes canceled acquisitions from synchronously satisfied loads', async () => {
  const events: AcquisitionEvent[] = []
  const controller = new AbortController()
  const reason = new DOMException('gone', 'AbortError')
  const wave = coalescedLoad(opts => opts.signal
    ? new Promise((_resolve, reject) => opts.signal!.addEventListener('abort', () => reject(opts.signal!.reason), { once: true }))
    : true, event => events.push(event))
  expect(wave({ offset: 1 })).toBe(true)
  const pending = Promise.resolve(wave(demand('cancel', { signal: controller.signal })))
  const rejected = expect(pending).rejects.toBe(reason)
  await tick()
  controller.abort(reason)
  await rejected
  await tick()
  expect(events.map(e => [e.phase, e.acquisition])).toEqual([
    ['dispatch', 1], ['receipt', 1], ['dispatch', 2], ['failed', 2],
  ])
})

describe('subset acquisition waves', () => {
  it('keeps an isolated window bounded', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const opts = demand('one', { limit: 40 })
    await coalescedLoad(load)(opts)
    expect(load).toHaveBeenCalledExactlyOnceWith(opts)
  })

  it('unions concurrent acquisition demands and preserves revalidation', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const wave = coalescedLoad(load)
    await Promise.all([wave(demand('one')), wave(demand('two', { refetch: true }))])
    expect(load).toHaveBeenCalledTimes(1)
    const opts = load.mock.calls[0][0]
    expect(opts).toEqual({ where: new IR.Func('or', [where('one'), where('two')]), refetch: true })
  })

  it('keeps cursor, offset and unfiltered windows out of unions', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const wave = coalescedLoad(load)
    const windows = [demand('cursor', { cursor: { whereFrom: where('from'), whereCurrent: where('current') } }), demand('offset', { offset: 1 }), { limit: 40 }]
    await Promise.all(windows.map(wave))
    expect(load.mock.calls.map(([opts]) => opts)).toEqual(windows)
  })

  it('bounds a large wave and starts a new wave after dependency resolution', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const wave = coalescedLoad(load)
    await Promise.all(Array.from({ length: 130 }, (_, n) => wave(demand(String(n)))))
    expect(load).toHaveBeenCalledTimes(3)
    await wave(demand('child'))
    expect(load).toHaveBeenCalledTimes(4)
    expect(load.mock.calls[3][0]).toEqual(demand('child'))
  })

  it('never combines different shape instances', async () => {
    const left = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const right = vi.fn(async (_opts: LoadSubsetOptions) => {})
    await Promise.all([coalescedLoad(left)(demand('one')), coalescedLoad(right)(demand('two'))])
    expect(left).toHaveBeenCalledExactlyOnceWith(demand('one'))
    expect(right).toHaveBeenCalledExactlyOnceWith(demand('two'))
  })

  it.each([80, undefined])('retains each ordered window when the aggregate receipt is %s', async (receipt) => {
    const orderBy: IR.OrderBy = [{ expression: new IR.PropRef(['id']), compareOptions: { direction: 'asc' } }]
    const windows = [demand('dense', { limit: 40, orderBy }), demand('sparse', { limit: 40, orderBy })]
    const load = vi.fn(async (_opts: LoadSubsetOptions): Promise<number | undefined> => receipt)
    const wave = coalescedLoad(load)
    await Promise.all(windows.map(wave))
    expect(load.mock.calls.map(([opts]) => opts)).toEqual([
      { where: new IR.Func('or', windows.map(opts => opts.where!)), limit: 80, orderBy },
      ...windows,
    ])
    // An exactly full snapshot cannot certify a missing branch as empty.
    await wave(windows[1])
    expect(load).toHaveBeenCalledTimes(4)
    expect(load.mock.calls[3][0]).toEqual(windows[1])
  })

  it('keeps bounded demands with different orderBy separate while coalescing identical orderBy', async () => {
    const ascending: IR.OrderBy = [{ expression: new IR.PropRef(['id']), compareOptions: { direction: 'asc' } }]
    const descending: IR.OrderBy = [{ expression: new IR.PropRef(['id']), compareOptions: { direction: 'desc' } }]
    const windows = [
      demand('one', { limit: 40, orderBy: ascending }),
      demand('two', { limit: 40, orderBy: descending }),
      demand('three', { limit: 40, orderBy: ascending }),
    ]
    const load = vi.fn(async (_opts: LoadSubsetOptions) => 0)
    await Promise.all(windows.map(coalescedLoad(load)))
    expect(load).toHaveBeenCalledTimes(2)
    expect(load.mock.calls[0][0]).toEqual({
      where: new IR.Func('or', [windows[0].where!, windows[2].where!]), limit: 80, orderBy: ascending,
    })
    expect(load.mock.calls[1][0]).toEqual(windows[1])
  })

  it('settles an individual window independently of a failing sibling after a full union', async () => {
    let succeed!: (count: number) => void
    let fail!: (error: Error) => void
    const load = vi.fn<Parameters<typeof coalescedLoad>[0]>()
      .mockResolvedValueOnce(80)
      .mockImplementationOnce(() => new Promise<number>(resolve => { succeed = resolve }))
      .mockImplementationOnce(() => new Promise<number>((_resolve, reject) => { fail = reject }))
    const wave = coalescedLoad(load)
    const succeeded = vi.fn()
    const first = Promise.resolve(wave(demand('one', { limit: 40 }))).then(succeeded)
    const second = Promise.resolve(wave(demand('two', { limit: 40 })))
    const outcomes = Promise.allSettled([first, second])
    await tick()
    succeed(10)
    await tick()
    const settledBeforeSibling = succeeded.mock.calls.length
    const error = new Error('second window failed')
    fail(error)
    expect(await outcomes).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'rejected', reason: error },
    ])
    expect(settledBeforeSibling).toBe(1)
  })

  it('keeps refills fenced until every individual window settles after a sibling fails', async () => {
    let fail!: (error: Error) => void
    let succeed!: (count: number) => void
    const load = vi.fn<Parameters<typeof coalescedLoad>[0]>()
      .mockResolvedValueOnce(80)
      .mockImplementationOnce(() => new Promise<number>((_resolve, reject) => { fail = reject }))
      .mockImplementationOnce(() => new Promise<number>(resolve => { succeed = resolve }))
      .mockResolvedValue(0)
    const wave = coalescedLoad(load)
    const first = Promise.resolve(wave(demand('one', { limit: 40 })))
    const second = wave(demand('two', { limit: 40 }))
    const outcomes = Promise.allSettled([first, second])
    await tick()
    const refill = wave(demand('later', { refetch: true }))
    const error = new Error('first window failed')
    fail(error)
    await tick()
    const callsBeforeSibling = load.mock.calls.length
    succeed(10)
    expect(await outcomes).toEqual([
      { status: 'rejected', reason: error },
      { status: 'fulfilled', value: undefined },
    ])
    await refill
    expect(callsBeforeSibling).toBe(3)
    expect(load).toHaveBeenCalledTimes(4)
    expect(load.mock.calls[3][0]).toEqual(demand('later', { refetch: true }))
  })

  it.each([0, 57])('certifies all branches only after an exhausted aggregate receipt of %s rows', async (receipt) => {
    const windows = ['dense', 'empty', 'sparse'].map(key => demand(key, { limit: 40 }))
    const load = vi.fn(async (_opts: LoadSubsetOptions) => receipt)
    const wave = coalescedLoad(load)
    await Promise.all(windows.map(wave))
    expect(load).toHaveBeenCalledExactlyOnceWith({
      where: new IR.Func('or', windows.map(opts => opts.where!)), limit: 120,
    })
    // 55/0/2 is complete despite the first branch exceeding its display cap.
    for (const window of windows) expect(wave(window)).toBe(true)
    await wave(demand('unrelated', { limit: 40 }))
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('rechecks cursor refills awakened while the shared snapshot is being installed', async () => {
    let finish!: (count: number) => void
    const load = vi.fn((_opts: LoadSubsetOptions) => new Promise<number>(resolve => { finish = resolve }))
    const wave = coalescedLoad(load)
    const initial = Promise.all(['dense', 'empty'].map(key => wave(demand(key, { limit: 40 }))))
    await tick()
    const refill = wave(demand('dense', {
      limit: 40,
      cursor: { whereFrom: where('after'), whereCurrent: where('tie') },
    }))
    expect(load).toHaveBeenCalledTimes(1)
    finish(55)
    await Promise.all([initial, refill])
    expect(load).toHaveBeenCalledTimes(1)
  })

  it('forgets exhaustion proofs on reset and honors explicit revalidation', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => 0)
    const wave = coalescedLoad(load)
    const window = demand('empty', { limit: 40 })
    await wave(window)
    expect(wave(window)).toBe(true)
    await wave({ ...window, refetch: true })
    expect(load).toHaveBeenCalledTimes(2)
    expect(load.mock.calls[1][0]).toEqual({ ...window, refetch: true })
    wave.reset()
    await wave(window)
    expect(load).toHaveBeenCalledTimes(3)
  })

  it('does not reuse a proof from an acquisition that crossed a reset', async () => {
    let finish!: (count: number) => void
    const load = vi.fn((_opts: LoadSubsetOptions): Promise<number> => Promise.resolve(0))
      .mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve }))
    const wave = coalescedLoad(load)
    const window = demand('empty', { limit: 40 })
    const acquiring = wave(window)
    await tick()
    wave.reset()
    finish(0)
    await acquiring
    await wave(window)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('caps aggregate acquisition budgets across a large bounded wave', async () => {
    const load = vi.fn(async (_opts: LoadSubsetOptions) => 0)
    const wave = coalescedLoad(load)
    await Promise.all(Array.from({ length: 50 }, (_, n) => wave(demand(String(n), { limit: 100 }))))
    expect(load.mock.calls.map(([opts]) => opts.limit)).toEqual([4000, 1000])
  })

  it('rejects every participant when shared acquisition fails', async () => {
    const error = new Error('snapshot failed')
    const wave = coalescedLoad(() => { throw error })
    const outcomes = await Promise.allSettled([wave(demand('one')), wave(demand('two'))])
    expect(outcomes).toEqual([{ status: 'rejected', reason: error }, { status: 'rejected', reason: error }])
  })

  it('does not acquire canceled queued demands', async () => {
    const controller = new AbortController()
    const load = vi.fn(async (_opts: LoadSubsetOptions) => {})
    const wave = coalescedLoad(load)
    const aborted = Promise.resolve(wave(demand('gone', { signal: controller.signal })))
    const check = expect(aborted).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await check
    expect(load).not.toHaveBeenCalled()
  })

  it('does not cancel surviving participants when a shared demand leaves', async () => {
    let finish!: () => void
    const load = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const wave = coalescedLoad(load)
    const controller = new AbortController()
    const first = Promise.resolve(wave(demand('gone', { signal: controller.signal })))
    const check = expect(first).rejects.toMatchObject({ name: 'AbortError' })
    const second = wave(demand('standing'))
    await tick()
    controller.abort()
    finish()
    await check
    await second
    expect(load).toHaveBeenCalledTimes(1)
  })
})

it('settles cancellation while another wave is still unresolved', async () => {
  let finish!: () => void
  const load = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
  const wave = coalescedLoad(load)
  const shared = new AbortController()
  const first = Promise.resolve(wave(demand('first', { signal: shared.signal })))
  const surviving = wave(demand('surviving'))
  const firstCheck = expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await tick()
  const queued = new AbortController()
  const later = Promise.resolve(wave(demand('later', { signal: queued.signal })))
  const laterCheck = expect(later).rejects.toMatchObject({ name: 'AbortError' })
  shared.abort()
  queued.abort()
  await Promise.all([firstCheck, laterCheck])
  expect(load).toHaveBeenCalledTimes(1)
  finish()
  await surviving
  await tick()
  expect(load).toHaveBeenCalledTimes(1)
})

it('attempts an unrelated demand after an earlier wave fails', async () => {
  let fail!: (error: Error) => void
  const load = vi.fn().mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { fail = reject }))
    .mockResolvedValue(undefined)
  const wave = coalescedLoad(load)
  const first = Promise.resolve(wave(demand('first')))
  const firstCheck = expect(first).rejects.toThrow('first failed')
  await tick()
  const second = wave(demand('second', { refetch: true }))
  fail(new Error('first failed'))
  await firstCheck
  await second
  expect(load).toHaveBeenCalledTimes(2)
  expect(load.mock.calls[1][0]).toEqual(demand('second', { refetch: true }))
})

it('does not reuse a receipt delivered after its collection was reset', async () => {
  let finish!: (count: number) => void
  const load = vi.fn().mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve }))
    .mockResolvedValue(0)
  const wave = coalescedLoad(load)
  const opts = demand('same-key', { limit: 40 })
  const old = wave(opts)
  await tick()
  wave.reset()
  finish(0)
  await old
  await wave(opts)
  expect(load).toHaveBeenCalledTimes(2)
})

it('keeps one wave barrier across completion orders, failures, resets and canceled waiters', async () => {
  const orders = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
  for (const order of orders) for (const failed of [-1, 0, 1, 2]) for (const reset of [false, true]) {
    const receipts: { resolve: (count: number) => void; reject: (reason: Error) => void }[] = []
    const load = vi.fn(() => receipts.length < 3
      ? new Promise<number>((resolve, reject) => receipts.push({ resolve, reject }))
      : Promise.resolve(0))
    const wave = coalescedLoad(load)
    const error = new Error('one partition failed')
    const settled: number[] = []
    const original = [0, 1, 2].map(id => Promise.resolve(wave(demand(`initial:${id}`, { limit: 4096 })))
      .then(() => { settled.push(id) }))
    const outcomes = Promise.allSettled(original)
    await tick()
    expect(load).toHaveBeenCalledTimes(3)
    const controller = new AbortController()
    const canceled = Promise.resolve(wave(demand('canceled', { signal: controller.signal })))
    const reason = new Error('canceled waiter')
    const cancellation = expect(canceled).rejects.toBe(reason)
    controller.abort(reason)
    await cancellation
    const followers: (true | Promise<void>)[] = []
    for (const [step, id] of order.entries()) {
      followers.push(wave(demand(`follower:${step}`, { refetch: true, limit: 1 })))
      if (reset && step === 1) wave.reset()
      if (id === failed) receipts[id].reject(error)
      else receipts[id].resolve(0)
      await tick()
      if (id !== failed) expect(settled).toContain(id)
      if (step < 2) expect(load).toHaveBeenCalledTimes(3)
    }
    expect(await outcomes).toEqual([0, 1, 2].map(id => id === failed
      ? { status: 'rejected', reason: error } : { status: 'fulfilled', value: undefined }))
    await Promise.all(followers)
    expect(load).toHaveBeenCalledTimes(4)
    await wave(demand('next-wave'))
    expect(load).toHaveBeenCalledTimes(5)
  }
}, 15000)
