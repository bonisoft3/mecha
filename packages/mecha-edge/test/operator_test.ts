import assert from 'node:assert/strict'
import { isOperator, requireOperatorMode } from '../src/operator.ts'

const account = 'acct-1'
const memberships = (roles: string[], status = 200, accountId = account) => ({
  calls: [] as string[],
  fetch(url: string, init: RequestInit) {
    this.calls.push(`${url} ${new Headers(init.headers).get('authorization')}`)
    if (status !== 200) return Promise.resolve(new Response('{"success":false}', { status }))
    return Promise.resolve(Response.json({ success: true, result: [{ status: 'accepted', account: { id: accountId }, roles }] }))
  },
})
const asking = (token?: string) => new Request('https://app.example/import/status', token ? { headers: { authorization: `Bearer ${token}` } } : {})
let clock = 0
const now = () => clock

Deno.test('an account administrator imports with their own Cloudflare token, held for a minute', async () => {
  const api = memberships(['Super Administrator - All Privileges'])
  assert.equal(await isOperator(asking('admin-a'), { CLOUDFLARE_ACCOUNT_ID: account }, api.fetch.bind(api), now), true)
  assert.deepEqual(api.calls, ['https://api.cloudflare.com/client/v4/memberships?account.id=acct-1 Bearer admin-a'])
  clock += 59_000
  assert.equal(await isOperator(asking('admin-a'), { CLOUDFLARE_ACCOUNT_ID: account }, api.fetch.bind(api), now), true)
  assert.equal(api.calls.length, 1)
  clock += 2_000
  assert.equal(await isOperator(asking('admin-a'), { CLOUDFLARE_ACCOUNT_ID: account }, api.fetch.bind(api), now), true)
  assert.equal(api.calls.length, 2)
})

// Worker settings, secrets and versions admit read-only permissions such as
// Workers Tail Read, so a reader of logs must not reach the database.
Deno.test('a member without an administrator role, another account, a forged token and no token are refused, and a refusal is not held', async () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: account }
  const reader = memberships(['Workers Tail Read', 'Analytics'])
  assert.equal(await isOperator(asking('reader'), env, reader.fetch.bind(reader), now), false)
  assert.equal(await isOperator(asking('reader'), env, reader.fetch.bind(reader), now), false)
  assert.equal(reader.calls.length, 2)
  const elsewhere = memberships(['Administrator'], 200, 'acct-2')
  assert.equal(await isOperator(asking('elsewhere'), env, elsewhere.fetch.bind(elsewhere), now), false)
  const forged = memberships([], 401)
  assert.equal(await isOperator(asking('forged'), env, forged.fetch.bind(forged), now), false)
  const none = memberships(['Administrator'])
  assert.equal(await isOperator(asking(), env, none.fetch.bind(none), now), false)
  assert.equal(none.calls.length, 0)
})

Deno.test('an answer the Worker cannot read fails the request instead of refusing it', async () => {
  const down = memberships([], 503)
  await assert.rejects(() => isOperator(asking('admin-b'), { CLOUDFLARE_ACCOUNT_ID: account }, down.fetch.bind(down), now), /memberships answered 503/)
})

Deno.test('a local runtime keeps its static token and never asks Cloudflare', async () => {
  const api = memberships(['Administrator'])
  assert.equal(await isOperator(asking('local'), { IMPORT_TOKEN: 'local' }, api.fetch.bind(api), now), true)
  assert.equal(await isOperator(asking('other'), { IMPORT_TOKEN: 'local' }, api.fetch.bind(api), now), false)
  assert.equal(api.calls.length, 0)
})

Deno.test('a Worker names its operator, and a deployed one ignores the token a deploy kept from before', async () => {
  requireOperatorMode({ CLOUDFLARE_ACCOUNT_ID: account })
  requireOperatorMode({ IMPORT_TOKEN: 'local' })
  assert.throws(() => requireOperatorMode({}), /CLOUDFLARE_ACCOUNT_ID or IMPORT_TOKEN/)
  const api = memberships([], 401)
  assert.equal(await isOperator(asking('left-over'), { CLOUDFLARE_ACCOUNT_ID: account, IMPORT_TOKEN: 'left-over' }, api.fetch.bind(api), now), false)
  assert.equal(api.calls.length, 1)
})
