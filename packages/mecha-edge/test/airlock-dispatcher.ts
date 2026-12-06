import { edgeDispatcher, type ClusterRuns, type DispatchedRun } from '../src/dispatch.ts'
import { bridges, config, effects, STUB_ORIGIN, STUB_PORT } from './airlock-effects.ts'

// The stub answers on loopback: a call to its origin goes there over HTTP.
const fetching = globalThis.fetch
globalThis.fetch = ((url: string, init?: RequestInit) =>
  fetching(url.startsWith(STUB_ORIGIN) ? `http://127.0.0.1:${STUB_PORT}${url.slice(STUB_ORIGIN.length)}` : url, init)) as typeof fetch
const dispatcher = edgeDispatcher({ effects, bridges, config })
export default {
  async queue(...[batch, env]: Parameters<typeof dispatcher.queue>) {
    const cluster = env.CLUSTER.get(env.CLUSTER.idFromName('cluster')) as unknown as ClusterRuns
    for (const message of batch.messages) {
      const run = message.body as DispatchedRun
      if (!run.key.startsWith('keyed:')) continue
      for (const routes of [undefined, '[]']) {
        const claimed = routes === undefined
          ? await cluster.effectClaim(run.key, run.token, 'legacy')
          : await cluster.effectClaim(run.key, run.token, 'stale', routes)
        if (claimed) await cluster.effectAnswer(run.key, claimed.entered, { error: 'an incompatible dispatcher entered the job' })
      }
    }
    return dispatcher.queue(batch, env)
  },
}
