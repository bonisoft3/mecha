import { expect, it } from 'vitest'
import { fixture, query, until } from './lifecycle-fixture.js'

it('public hydration restores display rows but requires fresh receipt evidence', async () => {
  const first = fixture('device-a')
  await first.load(query())
  expect(first.covered(query())).toBe(true)
  const snapshot = JSON.parse(JSON.stringify(first.client.dehydrate()))
  expect(snapshot.collections[0].rows).toHaveLength(1)
  expect(JSON.stringify(snapshot)).not.toContain('electric:subset-receipts')
  await first.close()
  const resumed = fixture('device-a', 2, snapshot)
  expect(resumed.collection.get('a')?.rank).toBe(1)
  expect(resumed.covered(query())).toBe(false)
  await resumed.load(query())
  expect(resumed.collection.get('a')?.rank).toBe(2)
  expect(resumed.covered(query())).toBe(true)
  console.log(JSON.stringify({ probe: 'hydrated-subsets', queries: resumed.fake.subsets.map(s => ({ where: s.where, params: s.params })), receipts: resumed.receipts().map(r => ({ demand: r.demand, generation: r.generation })) }))
  expect(resumed.logicalLoads()).toBe(1)
  const attempts = resumed.fake.subsets.length
  expect(attempts).toBeGreaterThan(0)
  expect(resumed.load(query())).toBe(true)
  expect(resumed.fake.subsets).toHaveLength(attempts)
})
it('a pending revalidation recovers from network failure without certifying unfinished work', async () => {
  const f = fixture('guest-device')
  await f.load(query())
  const original = [...f.receipts()]
  f.disconnect()
  let settled = false
  const revalidation = Promise.resolve(f.load({ ...query(), refetch: true })).then(() => { settled = true })
  await until(() => f.failures() > 0)
  expect(settled).toBe(false)
  expect(f.receipts()).toEqual(original)
  expect(f.collection.get('a')?.rank).toBe(1)
  expect(f.covered({ ...query(), refetch: true })).toBe(false)
  f.reconnect(); await revalidation
  expect(f.receipts()).toHaveLength(2)
  expect(f.covered(query())).toBe(true)
})
it('a different principal namespace cannot hydrate or certify the previous principal rows', async () => {
  const guest = fixture('device-a')
  await guest.load(query())
  const snapshot = JSON.parse(JSON.stringify(guest.client.dehydrate()))
  await guest.close()
  const user = fixture('user-b', 2, snapshot)
  expect(user.collection.has('a')).toBe(false)
  expect(user.covered(query())).toBe(false)
  await user.load(query())
  expect(user.collection.get('a')?.rank).toBe(2)
  expect(user.receipts()).toHaveLength(1)
  expect(guest.receipts()).toEqual([])
})
