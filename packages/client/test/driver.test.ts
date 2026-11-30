import { it, expect } from 'vitest'
import { stepWave, waveDriver } from '../src/acquisition-driver.js'
it('one native wave delivers forty bounded region outcomes without per-region promises', async () => {
  const effects: any[] = [], requests: any[] = []
  const driver = waveDriver(stepWave, {
    generation: () => 0,
    fetch: request => { requests.push(request); return Promise.resolve(0) },
    effect: effect => { effects.push(effect) },
  })
  driver.send({ type: 'seal', epoch: 0, members: Array.from({ length: 40 }, (_, id) => ({ id, limit: 40 })) })
  await driver.done
  expect(requests).toHaveLength(1)
  expect(requests[0].limit).toBe(1600)
  expect(effects.filter(e => e.kind === 'resolve').map(e => e.id)).toEqual(Array.from({ length: 40 }, (_, id) => id))
  expect(driver.snapshot().phase).toBe('settled')
  driver.send({ type: 'receipt', request: 1, count: 0, generation: 0 })
  expect(requests).toHaveLength(1)
  expect(effects.filter(e => e.kind === 'resolve')).toHaveLength(40)
})
it('cancellation retracts only one recipient from a saturated native wave', async () => {
  const requests: any[] = [], effects: any[] = []
  let receive!: (count: number) => void
  const driver = waveDriver(stepWave, {
    generation: () => 0,
    fetch: request => {
      requests.push(request)
      return request.primary ? new Promise<number>(resolve => { receive = resolve }) : Promise.resolve(0)
    },
    effect: effect => { effects.push(effect) },
  })
  driver.send({ type: 'seal', epoch: 0, members: [{ id: 0, limit: 40 }, { id: 1, limit: 40 }] })
  await Promise.resolve()
  driver.send({ type: 'cancel', id: 0 })
  receive(80)
  await driver.done
  expect(requests.map(r => r.members)).toEqual([[0, 1], [1]])
  expect(effects.map(e => [e.kind, e.id])).toEqual([['cancel', 0], ['resolve', 1]])
})

it('canceling every recipient keeps the fence until accepted acquisition finishes', async () => {
  let receive!: (count: number) => void
  let finished = false
  const effects: any[] = []
  const driver = waveDriver(stepWave, {
    generation: () => 0,
    fetch: () => new Promise<number>(resolve => { receive = resolve }),
    effect: effect => { effects.push(effect) },
  })
  void driver.done.then(() => { finished = true })
  driver.send({ type: 'seal', epoch: 0, members: [{ id: 0, limit: 40 }, { id: 1, limit: 40 }] })
  await Promise.resolve()
  driver.send({ type: 'cancel', id: 0 })
  driver.send({ type: 'cancel', id: 1 })
  await Promise.resolve()
  expect(finished).toBe(false)
  expect(driver.snapshot().phase).toBe('running')
  receive(80)
  await driver.done
  expect(driver.snapshot().phase).toBe('settled')
  expect(effects.map(e => e.kind)).toEqual(['cancel', 'cancel'])
})
