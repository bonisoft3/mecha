import type { EdgeEffects } from '../src/dispatch.ts'
import type { Config } from '../../../services/airlock/config.ts'

// The stub origin the test serves; each run's answer is chosen by its input.
// The deployment names it by an https origin, as every deployment's is, which
// the dispatcher's fetch reaches over plain HTTP on loopback.
export const STUB_PORT = 18766
export const STUB_ORIGIN = 'https://stub.example.test'
const declaration = (attempts: number) => ({
  table: 'effect_row', field: 'status', state: 'running', onDone: 'done', onError: 'failed',
  row: ['id'], key: ['id'], idempotent: true, attempts, handler: 'effects/stub.js',
})
const issue = async (input: unknown, sink: { fetch(path: unknown, init?: unknown): Promise<{ status: number; body: unknown }> }) => {
  const { id, mode } = input as { id: string; mode: string }
  const res = await sink.fetch(`/answer/${mode}/${id}`, { method: 'POST', body: input })
  if (res.status >= 300) throw new Error(`the stub answered ${res.status}`)
  return { done: res.body }
}
// A PIN its row's writer sealed, handed to the sink, which answers whether
// it took it.
const pinned = async (input: unknown, sink: { fetch(path: unknown, init?: unknown): Promise<{ status: number; body: unknown }> }, secrets: Record<string, string>) => {
  const { id } = input as { id: string }
  const res = await sink.fetch(`/answer/pin/${id}`, { method: 'POST', body: { pin: secrets.pin } })
  return { done: res.body }
}
export const bridges = { fixture: { binding: 'BRIDGE_FIXTURE', isolate: false, instanceKey: 'id' } }
export const effects: EdgeEffects = {
  keyed: { declaration: declaration(1), issue: () => ({ done: { claimed: true } }) },
  pinned: { declaration: { ...declaration(1), secretFields: ['pin'] }, issue: pinned },
  // Two more effects naming the same field of the same rows.
  repinned: { declaration: { ...declaration(1), secretFields: ['pin'] }, issue: pinned },
  latepin: { declaration: { ...declaration(1), secretFields: ['pin'] }, issue: pinned },
  stub: { declaration: declaration(3), issue },
  once: { declaration: declaration(1), issue },
  bridged: {
    declaration: { ...declaration(3), idempotent: false, reentry: 'repeat' },
    issue: () => { throw new Error('a bridge not deployed here is never issued') },
  },
}

// The release's config.json: one deployment on cloudflare, which both
// Workers' PRONTO_DEPLOYMENT names.
export const config: Config = {
  deployments: {
    test: {
      tier: 'production',
      target: 'cloudflare',
      effects: { ...Object.fromEntries(['pinned', 'repinned', 'latepin', 'stub', 'once'].map((n) => [n, { origin: STUB_ORIGIN }])), keyed: { bridge: 'fixture', url: 'http://fixture:8080' }, bridged: { bridge: 'fixture', deployed: false } },
    },
  },
}
