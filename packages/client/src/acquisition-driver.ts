import acquisitionReducer from './acquisition-reducer.js'

export type WaveStep = (row: any, event: any) => any

export function stepWave(row: any, event: any, reducer: (input: { context: any; event: any }) => any = acquisitionReducer) {
  if ((row.phase === 'idle' && event.type === 'seal') ||
      (row.phase === 'running' && (event.type === 'receipt' || event.type === 'failure' || event.type === 'cancel'))) {
    const record = reducer({ context: row.record, event })
    return { phase: record.requests.every((request: any) => request.state !== 'pending') ? 'settled' : 'running', record }
  }
  return { phase: row.phase, record: { ...row.record, effects: [] } }
}

export function waveDriver(step: WaveStep, hooks: {
  fetch(request: any): true | Promise<void | number>
  effect(effect: any, error?: unknown): void
  generation(): number
}) {
  let row: any = { phase: 'idle', record: { requests: [], effects: [] } }
  let finish!: () => void
  const done = new Promise<void>(resolve => { finish = resolve })
  const send = (event: any, error?: unknown) => {
    row = step(row, event)
    for (const effect of row.record.effects) {
      if (effect.kind !== 'fetch') { hooks.effect(effect, error); continue }
      Promise.resolve().then<true | void | number>(() => hooks.fetch(effect.request)).then(
        count => send({ type: 'receipt', request: effect.request.id, count: typeof count === 'number' ? count : null, generation: hooks.generation() }),
        failure => send({ type: 'failure', request: effect.request.id }, failure),
      )
    }
    if (row.phase === 'settled') finish()
  }
  return { send, done, snapshot: () => row }
}
