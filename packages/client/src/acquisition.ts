import { IR, type LoadSubsetOptions } from '@tanstack/db'
import { stepWave, waveDriver, type WaveStep } from './acquisition-driver.js'
export type AcquisitionEvent = {
  phase: 'dispatch' | 'receipt' | 'failed' | 'covered' | 'reset'
  acquisition?: number
  epoch?: number
  wave?: number
  demands?: LoadSubsetOptions[]
  request?: LoadSubsetOptions
  count?: number
  exhausted?: boolean
}

export function coalescedLoad(
  load: (opts: LoadSubsetOptions) => true | Promise<void | number>,
  observe: ((event: AcquisitionEvent) => void) | undefined,
  covered: (opts: LoadSubsetOptions) => boolean,
  createStep: () => WaveStep = () => stepWave,
) {
  type Waiting = { opts: LoadSubsetOptions; resolve: () => void; reject: (e: unknown) => void }
  let batch: Waiting[] | null = null
  let generation = 0
  let wave = 0
  let sequence = 0
  const perform = (request: LoadSubsetOptions, wave: number, demands: LoadSubsetOptions[]) => {
    const acquisition = ++sequence
    observe?.({ phase: 'dispatch', acquisition, wave, demands, request })
    const received = (count: void | number | true) => {
      observe?.({ phase: 'receipt', acquisition, wave,
        count: typeof count === 'number' ? count : undefined,
        exhausted: request.limit === undefined || (typeof count === 'number' && count < request.limit),
      })
      return count
    }
    let result: true | Promise<void | number>
    try { result = load(request) }
    catch (error) { observe?.({ phase: 'failed', acquisition, wave }); throw error }
    if (result === true) { received(result); return result }
    return result.then(count => { received(count); return count }, error => {
      observe?.({ phase: 'failed', acquisition, wave }); throw error
    })
  }
  let pending: Promise<void> | undefined
  const abortReason = (signal: AbortSignal) => signal.reason ?? new DOMException("Aborted", "AbortError")
  const settle = (w: Waiting) => {
    if (w.opts.signal?.aborted) w.reject(abortReason(w.opts.signal))
    else w.resolve()
  }
  const flush = () => {
    const currentWave = ++wave
    const waiting = batch!
    const epoch = generation
    batch = null
    const active = waiting.filter(w => {
      if (!w.opts.signal?.aborted) return true
      w.reject(abortReason(w.opts.signal))
      return false
    })
    const driver = waveDriver(createStep(), {
      generation: () => generation,
      fetch(request) {
        const part = request.members.map((id: number) => active[id])
        if (part.length === 1 && part[0].opts.signal?.aborted) return true
        const limit = request.limit === null ? undefined : request.limit
        const opts = part.length === 1 ? part[0].opts : {
          where: new IR.Func('or', part.map((w: Waiting) => w.opts.where!)) as IR.BasicExpression<boolean>,
          ...(limit === undefined ? {} : { limit, orderBy: part[0].opts.orderBy }),
          ...(part.some((w: Waiting) => w.opts.refetch) ? { refetch: true } : {}),
        }
        return perform(opts, currentWave, part.map((w: Waiting) => w.opts))
      },
      effect(effect, error) {
        if (effect.kind === 'resolve') settle(active[effect.id])
        else if (effect.kind === 'reject') active[effect.id].reject(error)
        else if (effect.kind === 'cancel') active[effect.id].reject(abortReason(active[effect.id].opts.signal!))
        else throw Error(`unexpected compatibility effect ${effect.kind}`)
      },
    })
    pending = driver.done.then(() => { pending = undefined })
    driver.send({ type: 'seal', epoch, members: active.map((w, id) => ({
      id,
      limit: w.opts.limit ?? null,
      orderKey: w.opts.limit !== undefined && w.opts.orderBy ? JSON.stringify(w.opts.orderBy) : '',
    })) })
    const detach = active.map((w, id) => {
      const signal = w.opts.signal
      const cancel = () => driver.send({ type: 'cancel', id })
      signal?.addEventListener('abort', cancel, { once: true })
      if (signal?.aborted) cancel()
      return () => signal?.removeEventListener('abort', cancel)
    })
    void driver.done.then(() => { for (const remove of detach) remove() })
  }
  const acquire = (opts: LoadSubsetOptions): true | Promise<void> => {
    if (opts.signal?.aborted) return Promise.reject(abortReason(opts.signal))
    if (covered(opts)) { observe?.({ phase: 'covered', demands: [opts] }); return true }
    // Installing a wave wakes cursor/refill demands before its receipt settles.
    if (pending) return pending.then(async () => { await acquire(opts) })
    if (opts.where === undefined || opts.cursor !== undefined || (opts.offset ?? 0) !== 0 ||
        (opts.limit !== undefined && (!Number.isSafeInteger(opts.limit) || opts.limit <= 0 || opts.limit > 4096))) {
      const result = perform(opts, ++wave, [opts])
      return result === true ? true : result.then(() => {})
    }
    return new Promise<void>((resolve, reject) => {
      if (batch === null) {
        batch = []
        setTimeout(flush, 0)
      }
      batch.push({ opts, resolve, reject })
    })
  }
  const abortable = (opts: LoadSubsetOptions): true | Promise<void> => {
    const signal = opts.signal
    if (signal?.aborted) return Promise.reject(abortReason(signal))
    const result = acquire(opts)
    if (result === true || !signal) return result
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(abortReason(signal))
      signal.addEventListener("abort", abort, { once: true })
      result.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
      if (signal.aborted) abort()
    })
  }
  return Object.assign(abortable, { reset() { generation++; observe?.({ phase: 'reset' }) } })
}
