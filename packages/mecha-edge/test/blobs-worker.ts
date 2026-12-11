import { edgeObject, type EdgeEnv } from '../src/object.ts'
import { config } from './deployment.ts'
import { edgeWorker } from '../src/worker.ts'
import pgliteWasm from '../../mecha-pglite/dist/pglite.wasm'
import initdbWasm from '../../mecha-pglite/dist/initdb.wasm'
import pgliteData from '../../mecha-pglite/dist/pglite.data'
import icu from '../../mecha-pglite/dist/icu-root.tgz'

export const Cluster = edgeObject({ config, assets: { pgliteWasm, initdbWasm, pgliteData, icu }, tables: ['note', 'board'] })
export default {
  async fetch(req: Request, env: EdgeEnv & { BLOB_OBJECTS: { get(key: string): Promise<{ body: ReadableStream } | null> } }, ctx: ExecutionContext) {
    const url = new URL(req.url)
    if (req.method === 'GET' && url.pathname.startsWith('/read/')) {
      const object = await env.BLOB_OBJECTS.get(url.pathname.slice('/read/'.length))
      return object ? new Response(object.body) : new Response(null, { status: 404 })
    }
    return edgeWorker.fetch(req, env, ctx)
  },
}
