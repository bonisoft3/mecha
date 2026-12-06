import assert from 'node:assert/strict'
import { BridgeLifetime } from './bridge-lifetime.ts'

const request = (key: string) => new Request('https://bridge/command', { method: 'POST', headers: { 'Idempotency-Key': key } })

Deno.test('a racing command cannot restart a closing bridge and a lost close receipt survives eviction', async () => {
  const closing = Promise.withResolvers<void>()
  let running = true
  let calls = 0
  let receipt: { key: string; status: number; body: string } | undefined
  const instance = {
    receipt: async () => receipt,
    retire: async (value: NonNullable<typeof receipt>) => { receipt = value },
    running: () => running,
    destroy: async () => { assert.ok(receipt); running = false },
    fetch: async () => {
      calls++
      await closing.promise
      return Response.json({ closed: true }, { headers: { 'X-Pronto-Bridge-Retire': '1' } })
    },
  }
  const bridge = new BridgeLifetime(instance)
  const close = bridge.fetch(request('close-1'))
  const stale = bridge.fetch(request('open-2'))
  closing.resolve()
  assert.deepEqual(await (await close).json(), { closed: true })
  assert.equal((await stale).status, 410)
  assert.equal(running, false)
  assert.deepEqual(await (await new BridgeLifetime(instance).fetch(request('close-1'))).json(), { closed: true })
  assert.equal(calls, 1)
})

Deno.test('a viewer may attach to a running instance and cannot allocate one', async () => {
  let live = false
  const stream = new Response()
  const bridge = new BridgeLifetime({
    running: () => live,
    receipt: async () => undefined,
    fetch: async () => { assert.ok(live); return stream },
    destroy: async () => assert.fail(),
    retire: async () => assert.fail(),
  })
  const viewer = new Request('https://bridge/view', { headers: { Upgrade: 'websocket' } })
  assert.equal((await bridge.fetch(viewer)).status, 410)
  live = true
  assert.equal(await bridge.fetch(viewer), stream)
})

Deno.test('an oversized receipt leaves the bridge running', async () => {
  const bridge = new BridgeLifetime({
    running: () => true,
    receipt: async () => undefined,
    fetch: async () => Response.json('x'.repeat(65536), { headers: { 'X-Pronto-Bridge-Retire': '1' } }),
    destroy: async () => assert.fail(),
    retire: async () => assert.fail(),
  })
  await assert.rejects(bridge.fetch(request('close')), /exceeds 64 KiB/)
})
