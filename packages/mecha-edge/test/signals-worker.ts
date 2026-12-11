import { edgeObject, type EdgeEnv } from '../src/object.ts'
import { config } from './deployment.ts'
import { edgeWorker } from '../src/worker.ts'
import pgliteWasm from '../../mecha-pglite/dist/pglite.wasm'
import initdbWasm from '../../mecha-pglite/dist/initdb.wasm'
import pgliteData from '../../mecha-pglite/dist/pglite.data'
import icu from '../../mecha-pglite/dist/icu-root.tgz'

export const Cluster = edgeObject({ config, assets: { pgliteWasm, initdbWasm, pgliteData, icu }, tables: ['note', 'board'] })
export default {
  fetch(req: Request, env: EdgeEnv, ctx: ExecutionContext) {
    return edgeWorker.fetch(req, env, ctx)
  },
}
