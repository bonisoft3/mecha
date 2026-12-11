import { computeReader } from '../src/compute-reader.ts'
import { computations, machine } from './compute-replica-source-program.ts'
import pgliteWasm from '../../mecha-pglite/dist/pglite.wasm'
import initdbWasm from '../../mecha-pglite/dist/initdb.wasm'
import pgliteData from '../../mecha-pglite/dist/pglite.data'
import icu from '../../mecha-pglite/dist/icu-root.tgz'

export class Reader extends computeReader({ pgliteWasm, initdbWasm, pgliteData, icu }, computations, machine) {}
export default { fetch() { return new Response('reader') } }
