import assert from 'node:assert/strict'
import { dispatchRun, keyedEffectRoutes, edgeDeployment, type EdgeEffect, type EdgeHandler, type EdgeSink, edgeTarget, performEffect } from './dispatch.ts'

const AT = '2026-11-27T10:00:00.000Z'

const acquire = (issue: EdgeEffect['issue']): EdgeEffect => ({
  declaration: {
    table: 'sofa_request', field: 'status', state: 'acquiring', onDone: 'applied', onError: 'failed',
    row: ['id'], key: ['id'], idempotent: false, reentry: 'repeat', attempts: 5, handler: 'effects/acquire.js',
  },
  target: { kind: 'container', bridge: 'sofascore', binding: 'BRIDGE_SOFASCORE' },
  issue,
})

/** A binding whose one stub records what it is asked and answers as told. */
function binding(answer: () => Promise<Response>) {
  const seen: { name: string; request: Request }[] = []
  return {
    seen,
    namespace: { getByName: (name: string) => ({ fetch: (request: Request) => { seen.push({ name, request }); return answer() } }) },
  }
}

const judge: EdgeEffect['issue'] = async (input, sink) => {
  const res = await sink.fetch('/acquire', { method: 'POST', body: input })
  return res.status === 200 ? { done: res.body } : { failed: { status: res.status, reason: res.body } }
}

Deno.test('the edge re-evaluates flags before each issue of the same frozen input', async () => {
  let enabled = false
  const plan = acquire((input, _sink, _secrets, flags) => flags.acquire ? { done: input } : { failed: 'paused' })
  const placed = { env: {}, log: () => {}, flags: () => Promise.resolve({ acquire: enabled }) }
  const input = { id: 'r1' }
  const run = (entered: number) => performEffect(plan, { key: 'acquire:r1', entered, at: AT }, input, placed)
  assert.equal((await run(1)).kind, 'failed')
  enabled = true
  assert.equal((await run(2)).kind, 'done')
})

// A bridge on cloudflare is its container's Durable Object: the sink's call
// goes to the binding's stub under the bridge's name, on the port the stub's
// class holds, with the same headers every sink gets, and the stub's answer
// comes back as any sink's.
Deno.test('a container target is called through its binding, as the origin it stands for', async () => {
  const { seen, namespace } = binding(() => Promise.resolve(new Response(JSON.stringify({ accepted: true }), { status: 200 })))
  const got = await performEffect(acquire(judge), { key: 'acquire:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_SOFASCORE: namespace }, log: () => {} })
  assert.deepEqual(got, { target: 'applied', kind: 'done', data: { accepted: true }, reconciled: false })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].name, 'sofascore')
  assert.equal(seen[0].request.url, 'http://sofascore/acquire')
  assert.equal(seen[0].request.method, 'POST')
  assert.equal(seen[0].request.headers.get('Idempotency-Key'), encodeURIComponent('acquire:r1'))
  assert.deepEqual(await seen[0].request.json(), { id: 'r1' })
})

Deno.test('a sink can request a bounded call timeout', async () => {
  const { namespace } = binding(() => new Promise<Response>(() => {}))
  for (const [timeoutMs, error] of [[10, /gave no answer in 10ms/], [90001, /between 1 and 90000/]] as const) {
    const effect = acquire(async (input, sink) => ({ done: (await sink.fetch('/acquire', { method: 'POST', body: input, timeoutMs })).body }))
    await assert.rejects(performEffect(effect, { key: 'acquire:test', entered: 1, at: AT }, {}, { env: { BRIDGE_SOFASCORE: namespace }, log: () => {} }), error)
  }
})

Deno.test('a keyed container uses the frozen input even when the handler changes its payload', async () => {
  const { seen, namespace } = binding(async () => Response.json(true))
  const effect = acquire(async (input, sink) => {
    if (input !== null && typeof input === 'object') Object.assign(input, { slot: 'other' })
    return { done: (await sink.fetch('/acquire', { method: 'POST', body: input })).body }
  })
  effect.target = { kind: 'container', bridge: 'sofascore', binding: 'BRIDGE_SOFASCORE', instanceKey: 'slot' }
  const env = { BRIDGE_SOFASCORE: namespace }
  for (const slot of ['a', 'b']) await performEffect(effect, { key: slot, entered: 1, at: AT }, { slot }, { env })
  for (const input of [{}, { slot: '' }, { slot: 'a/b' }, { slot: 3 }, Object.create({ slot: 'a' })]) {
    await assert.rejects(performEffect(effect, { key: 'x', entered: 1, at: AT }, input, { env }), /instance key/)
  }
  assert.deepEqual(seen.map(s => s.name), ['a', 'b'])
})

Deno.test('overlapping ceremonies each receive their own container response', async () => {
  const ids = ['ceremony-a', 'ceremony-b']
  const calls: string[] = []
  const both = Promise.withResolvers<void>()
  const markers = new Map(ids.map(id => [id, crypto.randomUUID()]))
  const namespace = {
    getByName: (instance: string) => ({
      async fetch(request: Request) {
        const { ceremony_id } = await request.json() as { ceremony_id: string }
        assert.equal(instance, ceremony_id)
        calls.push(instance)
        if (calls.length === 2) both.resolve()
        await both.promise
        return Response.json(markers.get(instance))
      },
    }),
  }
  const effect = acquire(judge)
  effect.target = { kind: 'container', bridge: 'browser', binding: 'BRIDGE_BROWSER', instanceKey: 'ceremony_id' }
  const answers = await Promise.all(ids.map(id =>
    performEffect(effect, { key: id, entered: 1, at: AT }, { ceremony_id: id }, { env: { BRIDGE_BROWSER: namespace } })))
  assert.deepEqual(calls.sort(), ids)
  assert.deepEqual(answers.map(answer => answer.data), ids.map(id => markers.get(id)))
})

// What the container itself answers is the sink's refusal for the handler to
// judge; what the stub rejects, as bridge.ts rejects an instance the
// infrastructure could not provide, is the run's error and no outcome.
Deno.test("a container's own 500 is the sink's answer, and the stub's rejection the run's error", async () => {
  const { seen, namespace } = binding(() => Promise.resolve(new Response('no such page', { status: 500 })))
  const got = await performEffect(acquire(judge), { key: 'acquire:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_SOFASCORE: namespace }, log: () => {} })
  assert.deepEqual(got, { target: 'failed', kind: 'failed', data: { status: 500, reason: 'no such page' }, reconciled: false })
  assert.equal(seen.length, 1)
  const provisioning = binding(() => Promise.reject(new Error('there is no container instance that can be provided to this durable object')))
  await assert.rejects(
    performEffect(acquire(judge), { key: 'acquire:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_SOFASCORE: provisioning.namespace }, log: () => {} }),
    /no container instance that can be provided/,
  )
  assert.equal(provisioning.seen.length, 1)
})

Deno.test('a container target whose binding the dispatcher lacks is the run\'s error', async () => {
  await assert.rejects(
    performEffect(acquire(judge), { key: 'acquire:r1', entered: 1, at: AT }, { id: 'r1' }, { env: {}, log: () => {} }),
    /BRIDGE_SOFASCORE is not a Durable Object binding of this dispatcher/,
  )
})

const render = (issue: EdgeEffect['issue']): EdgeEffect => ({
  declaration: {
    table: 'receipt', field: 'status', state: 'rendering', onDone: 'rendered', onError: 'failed',
    row: ['id'], key: ['id'], idempotent: false, reentry: 'repeat', attempts: 3, handler: 'effects/render.js',
  },
  target: { kind: 'isolate', bridge: 'pdf', binding: 'BRIDGE_PDF' },
  issue,
})

// An isolate on cloudflare is a Worker of its own: the sink's call goes to its
// service binding under the bridge's name, with the headers every sink gets;
// what it answers is the sink's answer, and what the binding rejects, as a
// Worker past its limits is, is the run's error.
Deno.test('an isolate target is called through its service binding, as the container it stands for', async () => {
  const seen: Request[] = []
  const answering = (answer: () => Promise<Response>) => ({ fetch: (request: Request) => { seen.push(request); return answer() } })
  const ok = await performEffect(render(judge), { key: 'render:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_PDF: answering(() => Promise.resolve(Response.json({ pages: 1 }))) }, log: () => {} })
  assert.deepEqual(ok, { target: 'rendered', kind: 'done', data: { pages: 1 }, reconciled: false })
  assert.equal(seen[0].url, 'http://pdf/acquire')
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].headers.get('Idempotency-Key'), encodeURIComponent('render:r1'))
  assert.deepEqual(await seen[0].json(), { id: 'r1' })
  const refused = await performEffect(render(judge), { key: 'render:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_PDF: answering(() => Promise.resolve(new Response('bad definition', { status: 400 }))) }, log: () => {} })
  assert.deepEqual(refused, { target: 'failed', kind: 'failed', data: { status: 400, reason: 'bad definition' }, reconciled: false })
  await assert.rejects(
    performEffect(render(judge), { key: 'render:r1', entered: 1, at: AT }, { id: 'r1' }, { env: { BRIDGE_PDF: answering(() => Promise.reject(new Error('Worker exceeded memory limit'))) }, log: () => {} }),
    /exceeded memory limit/,
  )
  await assert.rejects(
    performEffect(render(judge), { key: 'render:r1', entered: 1, at: AT }, { id: 'r1' }, { env: {}, log: () => {} }),
    /BRIDGE_PDF is not a service binding of this dispatcher/,
  )
})

const quote: EdgeHandler = {
  declaration: {
    table: 'print_order', field: 'status', state: 'quoting', onDone: 'quoted', onError: 'failed',
    row: ['id'], key: ['id'], idempotent: true, attempts: 5, handler: 'effects/quote.js',
    credential: { header: 'X-API-Key', secret: 'VENDOR_KEY' },
  },
  issue: async (_input, sink) => ({ done: (await sink.fetch('/v4.0/quotes', { method: 'POST', body: {} })).body }),
}

// One config.json, as pronto generates it: production names its vendor's
// origin by a Worker secret, its sandbox the vendor's sandbox outright.
const config = {
  deployments: {
    dev: { tier: 'dev', target: 'compose', effects: { quote: { origin: 'https://api.sandbox.vendor.example' }, acquire: { bridge: 'sofascore', url: 'http://sofascore:8080' } } },
    shop: { tier: 'production', target: 'cloudflare', effects: { quote: { origin: '${VENDOR_ORIGIN}' }, acquire: { bridge: 'sofascore', url: '${BRIDGE_SOFASCORE_URL:-http://sofascore:8080}' }, render: { bridge: 'pdf', url: 'http://pdf:8080' }, draw: { ai: 'image', tier: 'heavy', url: '${TSBIFROST_URL:-http://tsbifrost:8090}' } } },
    'shop-staging': { tier: 'sandbox', target: 'cloudflare', effects: { quote: { origin: 'https://api.sandbox.vendor.example' }, acquire: { bridge: 'sofascore', deployed: false }, render: null } },
  },
}
const bridges = { sofascore: { binding: 'BRIDGE_SOFASCORE', isolate: false }, pdf: { binding: 'BRIDGE_PDF', isolate: true } }

// Regression: the origin was compiled into the release, so staging and
// production could not reach a vendor's sandbox and its live API from one
// tree. Each Worker reads the section its PRONTO_DEPLOYMENT names, and an
// origin a reference names is read from its environment at the run.
Deno.test("each deployment calls the sink its section names, a reference read from the Worker's environment at the run", async () => {
  const asked: string[] = []
  const fetcher = ((url: string) => { asked.push(url); return Promise.resolve(new Response('{"ok":true}')) }) as unknown as typeof fetch
  for (const [name, env] of [['shop-staging', { VENDOR_KEY: 'k' }], ['shop', { VENDOR_KEY: 'k', VENDOR_ORIGIN: 'https://api.vendor.example' }]] as const) {
    const deployment = edgeDeployment(config, { PRONTO_DEPLOYMENT: name, ...env })
    const got = await performEffect({ ...quote, target: edgeTarget(deployment, 'quote', bridges, env) }, { key: 'quote:o1', entered: 1, at: AT }, {}, { env, fetcher, log: () => {} })
    assert.deepEqual(got, { target: 'quoted', kind: 'done', data: { ok: true }, reconciled: false })
  }
  assert.deepEqual(asked, ['https://api.sandbox.vendor.example/v4.0/quotes', 'https://api.vendor.example/v4.0/quotes'])
})

// An unset or malformed origin fails the run before the handler calls
// anywhere, and the value is never echoed: a key set in the wrong secret
// would otherwise land in the log.
Deno.test("an origin's reference unset, or expanding to no https origin without a path, is the run's error before any call", () => {
  const shop = edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop' })
  assert.throws(() => edgeTarget(shop, 'quote', bridges, {}), /VENDOR_ORIGIN is not set/)
  for (const bad of ['http://api.vendor.example', 'https://api.vendor.example/', 'https://api.vendor.example/v4.0', 'sk_live_leaked']) {
    assert.throws(() => edgeTarget(shop, 'quote', bridges, { VENDOR_ORIGIN: bad }), (e: Error) => /expands to no https origin without a path/.test(e.message) && !e.message.includes(bad))
  }
})

// A bridge's address is the compose stack's; on cloudflare the dispatcher
// calls the binding the release bound for it, and one it did not bind, or an
// effect the deployment does not reach, is no call.
Deno.test('a bridge is called through the binding the release bound, and an effect the deployment does not reach is never called', () => {
  const shop = edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop' })
  assert.deepEqual(edgeTarget(shop, 'acquire', bridges, {}), { kind: 'container', bridge: 'sofascore', binding: 'BRIDGE_SOFASCORE' })
  assert.deepEqual(edgeTarget(shop, 'render', bridges, {}), { kind: 'isolate', bridge: 'pdf', binding: 'BRIDGE_PDF' })
  assert.deepEqual(edgeTarget(shop, 'draw', bridges, {}), { kind: 'tsbifrost', tier: 'heavy' })
  assert.throws(() => edgeTarget(shop, 'acquire', {}, {}), /the bridge sofascore is not bound to this dispatcher/)
  const staging = edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop-staging' })
  for (const effect of ['acquire', 'render']) assert.throws(() => edgeTarget(staging, effect, bridges, {}), /is not deployed on shop-staging/)
  assert.throws(() => edgeTarget(staging, 'unknown', bridges, {}), /names no sink for effect unknown/)
})

Deno.test('a Worker runs as the cloudflare deployment its PRONTO_DEPLOYMENT names, and no other', () => {
  assert.throws(() => edgeDeployment(config, {}), /PRONTO_DEPLOYMENT is not set: name one of the deployments on cloudflare, shop, shop-staging/)
  assert.throws(() => edgeDeployment(config, { PRONTO_DEPLOYMENT: 'dev' }), /runs on compose, not cloudflare/)
  assert.throws(() => edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop-prod' }), /which config.json does not/)
})

const illustrate: EdgeEffect = {
  declaration: {
    table: 'card', field: 'art', state: 'drawing', onDone: 'drawn', onError: 'failed',
    row: ['id'], key: ['id'], idempotent: true, attempts: 5, handler: 'effects/illustrate.js',
  },
  target: { kind: 'tsbifrost', tier: 'heavy' },
  issue: async (_input, sink) => ({ done: (await sink.fetch('/v1/images/generations', { method: 'POST', body: { tier: 'heavy', prompt: 'a paca' } })).body }),
}
const routedAi = {
  image: ['cheap' as const, 'heavy' as const],
  models: { image: { heavy: { secret: 'AI_IMAGE_HEAVY', routes: { google: { provider: 'google' as const, model: 'gemini-3.1-flash-lite-image' }, cloudflare: { provider: 'cloudflare' as const, model: '@cf/black-forest-labs/flux-1-schnell' } } } } },
}

// Regression: level 3 was compiled to Gemini, so staging called Gemini with
// production's key or not at all. Each deployment's setting picks the route
// at the run: staging draws on Workers AI and holds no Gemini key.
Deno.test("a routed AI tier calls the route this deployment's setting names", async () => {
  const drawn: string[] = []
  const AI = { run: (model: string) => (drawn.push(model), Promise.resolve({ image: 'AQID' })) }
  const fetcher = ((url: string) => { drawn.push(url); return Promise.resolve(new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { data: 'AQID' } }] } }] }))) }) as unknown as typeof fetch
  await performEffect(illustrate, { key: 'illustrate:c1', entered: 1, at: AT }, {}, { ai: routedAi, env: { AI, AI_IMAGE_HEAVY: 'cloudflare' }, fetcher, log: () => {} })
  await performEffect(illustrate, { key: 'illustrate:c1', entered: 1, at: AT }, {}, { ai: routedAi, env: { AI, AI_IMAGE_HEAVY: 'google', GEMINI_API_KEY: 'k' }, fetcher, log: () => {} })
  assert.deepEqual(drawn, ['@cf/black-forest-labs/flux-1-schnell', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-lite-image:generateContent'])
})

// Regression: a layer's AI tier reached config.json and routed nothing: the
// gateway read the tier from the handler's body. Then the deployment's tier
// replaced the handler's, and Snapcards' level-2 sketches, which ask cheap of
// an effect whose sink is heavy, drew on Gemini. A handler's tier stands; a
// body naming none takes the deployment's.
Deno.test("a handler's AI tier routes its call, and the deployment's routes a call naming none", async () => {
  const drawn: string[] = []
  const AI = { run: (model: string) => (drawn.push(model), Promise.resolve({ image: 'AQID' })) }
  const fetcher = (() => { throw new Error('called') }) as unknown as typeof fetch
  const ai = { image: ['cheap' as const, 'heavy' as const], models: { image: { cheap: '@cf/cheap', heavy: '@cf/heavy' } } }
  const asking = (asked: string | undefined, tier: string): EdgeEffect => ({
    ...illustrate,
    target: { kind: 'tsbifrost', tier },
    issue: async (_input, sink) => ({ done: (await sink.fetch('/v1/images/generations', { method: 'POST', body: asked === undefined ? { prompt: 'a paca' } : { tier: asked, prompt: 'a paca' } })).body }),
  })
  await performEffect(asking('cheap', 'heavy'), { key: 'illustrate:c1', entered: 1, at: AT }, {}, { ai, env: { AI }, fetcher, log: () => {} })
  await performEffect(asking(undefined, 'cheap'), { key: 'illustrate:c2', entered: 1, at: AT }, {}, { ai, env: { AI }, fetcher, log: () => {} })
  await performEffect(asking(undefined, 'heavy'), { key: 'illustrate:c3', entered: 1, at: AT }, {}, { ai, env: { AI }, fetcher, log: () => {} })
  assert.deepEqual(drawn, ['@cf/cheap', '@cf/cheap', '@cf/heavy'])
  const listing: EdgeEffect = { ...illustrate, target: { kind: 'tsbifrost', tier: 'cheap' }, issue: async (_input, sink) => ({ done: (await sink.fetch('/v1/images/generations', { method: 'POST', body: 'a paca' })).body }) }
  await assert.rejects(performEffect(listing, { key: 'illustrate:c3', entered: 1, at: AT }, {}, { ai, env: { AI }, fetcher, log: () => {} }), /calls the AI gateway, whose body is a JSON object, not string/)
})

// A deployment with no setting, one naming no route, or a route whose key it
// does not hold fails the run before the handler calls anything, and never
// echoes the value.
Deno.test("an AI setting unset, undeclared, or selecting an unkeyed route is the run's error before any call", async () => {
  const AI = { run: () => { throw new Error('called') } }
  const fetcher = (() => { throw new Error('called') }) as unknown as typeof fetch
  const run = (env: Record<string, string>) => performEffect(illustrate, { key: 'illustrate:c1', entered: 1, at: AT }, {}, { ai: routedAi, env: { AI, ...env }, fetcher, log: () => {} })
  await assert.rejects(run({}), /AI setting AI_IMAGE_HEAVY is not set on this deployment/)
  await assert.rejects(run({ AI_IMAGE_HEAVY: 'AIzaLeaked' }), (e: Error) => /AI_IMAGE_HEAVY is not one of google, cloudflare/.test(e.message) && !e.message.includes('AIzaLeaked'))
  await assert.rejects(run({ AI_IMAGE_HEAVY: 'google' }), /reads GEMINI_API_KEY or GOOGLE_API_KEY, and this deployment holds none/)
})

// Regression: every routed tier was checked before any AI run, so an unkeyed
// level 3 also refused level 2, which calls Workers AI and needs no key.
Deno.test("an unkeyed route refuses only the tier it routes", async () => {
  const drawn: string[] = []
  const AI = { run: (model: string) => (drawn.push(model), Promise.resolve({ image: 'AQID' })) }
  const fetcher = (() => { throw new Error('called') }) as unknown as typeof fetch
  const sketch: EdgeEffect = { ...illustrate, target: { kind: 'tsbifrost', tier: 'cheap' }, issue: async (_input, sink) => ({ done: (await sink.fetch('/v1/images/generations', { method: 'POST', body: { tier: 'cheap', prompt: 'a paca' } })).body }) }
  const env = { AI, AI_IMAGE_HEAVY: 'google' }
  await performEffect(sketch, { key: 'sketch:c1', entered: 1, at: AT }, {}, { ai: routedAi, env, fetcher, log: () => {} })
  assert.equal(drawn.length, 1, 'level 2 ran on Workers AI')
  await assert.rejects(performEffect(illustrate, { key: 'illustrate:c1', entered: 1, at: AT }, {}, { ai: routedAi, env, fetcher, log: () => {} }), /reads GEMINI_API_KEY or GOOGLE_API_KEY, and this deployment holds none/)
})

Deno.test('unkeyed dispatchers retain the legacy claim and keyed claims identify only their configured routes', async () => {
  const received: (string | undefined)[] = []
  const cluster = {
    effectClaim: async (_key: string, _token: string, _claimant: string, routes?: string) => { received.push(routes); return null },
    effectAnswer: async () => assert.fail(),
  }
  const deployment = edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop' })
  const keyed = { ...bridges, sofascore: { ...bridges.sofascore, instanceKey: 'row' } }
  for (const bindings of [bridges, keyed]) {
    await dispatchRun(cluster, {}, { key: 'some-job', token: 'lease' }, deployment, bindings)
  }
  assert.deepEqual(received, [undefined, '[["acquire","sofascore","row"]]'])
  assert.equal(keyedEffectRoutes(edgeDeployment(config, { PRONTO_DEPLOYMENT: 'shop-staging' }), keyed), undefined)
  assert.notEqual(keyedEffectRoutes(deployment, { ...keyed, sofascore: { ...keyed.sofascore, instanceKey: 'changed' } }), received[1])
  assert.deepEqual(edgeTarget(deployment, 'acquire', keyed, {}), { kind: 'container', bridge: 'sofascore', binding: 'BRIDGE_SOFASCORE', instanceKey: 'row' })
})

// The edge encodes a multipart effect's parts as the container airlock does
// (services/airlock/multipart.ts), and sends the bytes as they are.
Deno.test("a multipart effect's parts reach an origin as bytes under the airlock's boundary", async () => {
  const binary = Uint8Array.from({ length: 256 }, (_, i) => i)
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', binary))].map(b => b.toString(16).padStart(2, '0')).join('')
  const blobs = { put: () => Promise.reject(new Error('put')), get: () => Promise.resolve(binary), url: (k: string) => k }
  const seen: Request[] = []
  const fetcher = ((url: string, init: RequestInit) => { seen.push(new Request(url, init)); return Promise.resolve(Response.json({ id: 'att_1' })) }) as unknown as typeof fetch
  const upload: EdgeEffect = {
    declaration: {
      table: 'mail', field: 'status', state: 'attaching', onDone: 'attached', onError: 'failed',
      row: ['id'], key: ['id'], idempotent: true, attempts: 3, handler: 'effects/attach.js', contentType: 'multipart/form-data',
      credential: { header: 'Authorization', scheme: 'Bearer', secret: 'HERMES_KEY' },
    },
    target: { kind: 'origin', url: 'https://hermes.example.com' },
    issue: async (input, sink) => ({
      done: (await sink.fetch('/hermes/message/attachment/upload', { method: 'POST', body: [
        { name: 'subject', value: 'Relatório' },
        { name: 'file', filename: 'r.pdf', type: 'application/pdf', blob: (input as { pdf: string }).pdf },
      ] })).body,
    }),
  }
  const got = await performEffect(upload, { key: 'attach:m1', entered: 1, at: AT }, { pdf: `${hash}.pdf` }, { env: { HERMES_KEY: 'hk' }, blobs, fetcher, log: () => {} })
  assert.deepEqual(got, { target: 'attached', kind: 'done', data: { id: 'att_1' }, reconciled: false })
  const [req] = seen
  assert.equal(req.url, 'https://hermes.example.com/hermes/message/attachment/upload')
  assert.equal(req.headers.get('authorization'), 'Bearer hk')
  assert.equal(req.headers.get('idempotency-key'), encodeURIComponent('attach:m1'))
  assert.match(req.headers.get('content-type')!, /^multipart\/form-data; boundary=\S+$/)
  const form = await req.formData()
  assert.equal(form.get('subject'), 'Relatório')
  assert.deepEqual(new Uint8Array(await (form.get('file') as File).arrayBuffer()), binary)
})

const uploading = (issue: EdgeEffect['issue'], idempotent = true): EdgeEffect => ({
  declaration: {
    table: 'mail', field: 'status', state: 'attaching', onDone: 'attached', onError: 'failed',
    row: ['id'], key: ['id'], idempotent, ...(idempotent ? {} : { reentry: 'repeat' as const }), attempts: 3, handler: 'effects/attach.js', contentType: 'multipart/form-data',
  },
  target: { kind: 'origin', url: 'https://hermes.example.com' },
  issue,
})

// As the container airlock ends a call's cage: an upload still reading its
// blob when the handler's bound passed starts nothing, since the object may
// already run the effect again.
Deno.test('an upload whose blob arrives after its handler call ended is never started', async () => {
  const binary = new Uint8Array([1, 2, 3])
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', binary))].map(b => b.toString(16).padStart(2, '0')).join('')
  const blobs = { put: () => Promise.reject(new Error('put')), get: () => new Promise<Uint8Array>(r => setTimeout(() => r(binary), 150)), url: (k: string) => k }
  const seen: string[] = []
  const fetcher = ((url: string) => { seen.push(url); return Promise.resolve(Response.json({})) }) as unknown as typeof fetch
  let late: Promise<unknown> | undefined
  const effect = uploading((_input, sink) => {
    late = sink.fetch('/upload', { method: 'POST', body: [{ name: 'file', filename: 'a.bin', blob: `${hash}.bin` }] }).catch(e => e)
    return new Promise(() => {})
  }, false)
  await assert.rejects(performEffect(effect, { key: 'attach:m2', entered: 1, at: AT }, {}, { blobs, fetcher, handlerTimeoutMs: 50, log: () => {} }), /gave no answer in 50ms/)
  const ended = await late
  assert.match(String(ended), /after its handler call ended/)
  assert.deepEqual(seen, [])
})

Deno.test('a body goes only with POST, PUT or PATCH, as in the container airlock', async () => {
  const seen: Request[] = []
  const fetcher = ((url: string, init: RequestInit) => { seen.push(new Request(url, init)); return Promise.resolve(Response.json({ ok: true })) }) as unknown as typeof fetch
  const calling = (method: string) => uploading(async (_input, sink) => ({ done: (await sink.fetch('/x', { method, body: [{ name: 'a', value: '1' }] })).body }))
  const got = await performEffect(calling('PATCH'), { key: 'attach:p', entered: 1, at: AT }, {}, { fetcher, log: () => {} })
  assert.deepEqual(got.data, { ok: true })
  assert.equal(seen[0].method, 'PATCH')
  assert.equal((await seen[0].formData()).get('a'), '1')
  for (const method of ['DELETE', 'GET']) {
    await assert.rejects(performEffect(calling(method), { key: 'attach:d', entered: 1, at: AT }, {}, { fetcher, log: () => {} }), /takes no body/)
  }
  assert.equal(seen.length, 1)
  // Body-less, a multipart effect's call names no content type: there is no boundary.
  await performEffect(uploading(async (_input, sink) => ({ done: (await sink.fetch('/x', { method: 'DELETE' })).body })), { key: 'attach:e', entered: 1, at: AT }, {}, { fetcher, log: () => {} })
  assert.equal(seen[1].headers.get('content-type'), null)
})

// The bound closes the sink in its own timer callback: a call begun in the
// very turn the bound fires, before any promise reacts, finds it closed. The
// probe runs right after the bound's callback, in the same macrotask.
Deno.test("a call begun in the same turn the handler's bound fires is never started", async () => {
  const seen: string[] = []
  const fetcher = ((url: string) => { seen.push(url); return Promise.resolve(Response.json({})) }) as unknown as typeof fetch
  let held: EdgeSink | undefined
  let late: Promise<unknown> | undefined
  const real = globalThis.setTimeout
  globalThis.setTimeout = ((cb: () => void, ms?: number) =>
    real(ms === 50 ? () => { cb(); late ??= held!.fetch('/late').catch(e => e) } : cb, ms)) as typeof setTimeout
  try {
    const effect = uploading((_input, sink) => { held = sink; return new Promise(() => {}) }, false)
    await assert.rejects(performEffect(effect, { key: 'attach:m3', entered: 1, at: AT }, {}, { fetcher, handlerTimeoutMs: 50, log: () => {} }), /gave no answer in 50ms/)
  } finally {
    globalThis.setTimeout = real
  }
  assert.match(String(await late), /after its handler call ended/)
  assert.deepEqual(seen, [])
})

// A call the handler started and did not await, its handler having answered
// already, starts nothing: the sink waits a turn after encoding, by when the
// handler's own settling has closed it.
Deno.test('a call the handler did not await starts nothing once it has answered', async () => {
  for (const multipart of [true, false]) {
    const seen: string[] = []
    const fetcher = ((url: string) => { seen.push(url); return Promise.resolve(Response.json({})) }) as unknown as typeof fetch
    let late: Promise<unknown> | undefined
    const effect = uploading((_input, sink) => {
      late = sink.fetch('/upload', { method: 'POST', body: multipart ? [{ name: 'a', value: '1' }] : 'x' }).catch(e => e)
      return { failed: 'cancelled' }
    }, false)
    if (!multipart) effect.declaration = { ...effect.declaration, contentType: 'text/plain' }
    const got = await performEffect(effect, { key: 'attach:c', entered: 1, at: AT }, {}, { fetcher, log: () => {} })
    assert.equal(got.kind, 'failed')
    assert.match(String(await late), /after its handler call ended/)
    assert.deepEqual(seen, [], `multipart ${multipart}`)
  }
})

Deno.test('a call the handler awaits reaches the sink', async () => {
  const seen: string[] = []
  const fetcher = ((url: string) => { seen.push(url); return Promise.resolve(Response.json({ id: 1 })) }) as unknown as typeof fetch
  const effect = uploading(async (_input, sink) => ({ done: (await sink.fetch('/upload', { method: 'POST', body: [{ name: 'a', value: '1' }] })).body }))
  assert.deepEqual((await performEffect(effect, { key: 'attach:w', entered: 1, at: AT }, {}, { fetcher, log: () => {} })).data, { id: 1 })
  assert.equal(seen.length, 1)
})

Deno.test('a part the airlock refuses reaches the handler as a TypeError, as in the container airlock', async () => {
  const fetcher = (() => Promise.reject(new Error('called'))) as unknown as typeof fetch
  const effect = uploading(async (_input, sink) => {
    const seen: unknown[] = []
    for (const body of [[{ name: 'a' }], [{ name: 'f', filename: 'x', bytes: 'AB==' }]]) {
      try { await sink.fetch('/upload', { method: 'POST', body }) } catch (e) { seen.push([e instanceof TypeError, (e as Error).name]) }
    }
    return { done: seen }
  })
  assert.deepEqual((await performEffect(effect, { key: 'attach:t', entered: 1, at: AT }, {}, { fetcher, log: () => {} })).data, [[true, 'TypeError'], [true, 'TypeError']])
})

Deno.test("a call's headers are taken as it is asked, before its body is encoded", async () => {
  const binary = new Uint8Array([1, 2, 3])
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', binary))].map(b => b.toString(16).padStart(2, '0')).join('')
  const blobs = { put: () => Promise.reject(new Error('put')), get: () => new Promise<Uint8Array>(r => setTimeout(() => r(binary), 20)), url: (k: string) => k }
  const sent: [string, string | null][] = []
  const fetcher = ((url: string, init: RequestInit) => { sent.push([new URL(url).pathname, new Headers(init.headers).get('x-part')]); return Promise.resolve(Response.json({})) }) as unknown as typeof fetch
  const effect = uploading(async (_input, sink) => {
    const headers = { 'X-Part': 'one' }
    const first = sink.fetch('/a', { method: 'POST', body: [{ name: 'f', filename: 'a.bin', blob: `${hash}.bin` }], headers })
    headers['X-Part'] = 'two'
    const second = sink.fetch('/b', { method: 'POST', body: [{ name: 'a', value: '1' }], headers })
    await Promise.all([first, second])
    return { done: null }
  })
  await performEffect(effect, { key: 'attach:h', entered: 1, at: AT }, {}, { blobs, fetcher, log: () => {} })
  assert.deepEqual(sent.sort(), [['/a', 'one'], ['/b', 'two']])
})

Deno.test('a part holding a function or a header holding a symbol is a TypeError, rejected, as in the container airlock', async () => {
  const fetcher = (() => Promise.reject(new Error('called'))) as unknown as typeof fetch
  const effect = uploading(async (_input, sink) => {
    const seen: unknown[] = []
    for (const init of [{ body: [{ name: 'note', value: () => '' }] }, { body: [{ name: 'a', value: '1' }], headers: { 'X-A': Symbol('x') } }]) {
      let pending: Promise<unknown>
      try { pending = sink.fetch('/upload', { method: 'POST', ...init }) } catch { seen.push('thrown synchronously'); continue }
      try { await pending; seen.push('sent') } catch (e) { seen.push([e instanceof TypeError, (e as Error).name]) }
    }
    return { done: seen }
  })
  assert.deepEqual((await performEffect(effect, { key: 'attach:f', entered: 1, at: AT }, {}, { fetcher, log: () => {} })).data, [[true, 'TypeError'], [true, 'TypeError']])
})
