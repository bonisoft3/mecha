import { edgeDispatcher } from '../src/dispatch.ts'
import { config, effects, STUB_ORIGIN, STUB_PORT } from './airlock-effects.ts'

// The stub answers on loopback: a call to its origin goes there over HTTP.
const fetching = globalThis.fetch
globalThis.fetch = ((url: string, init?: RequestInit) =>
  fetching(url.startsWith(STUB_ORIGIN) ? `http://127.0.0.1:${STUB_PORT}${url.slice(STUB_ORIGIN.length)}` : url, init)) as typeof fetch
export default edgeDispatcher({ effects, config })
