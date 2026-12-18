// Deno file-system WAL NDJSON sink.
// Kept separate from wal.ts so browser bundles never touch Deno.* APIs.
import { serializeWalTransaction, type WalSink } from './wal.ts'

function parentDir(filePath: string): string | null {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : null
}

/** Synchronous, fail-loud NDJSON WAL sink for PGlite. */
export function createWalFileSink(filePath: string): WalSink {
  const dir = parentDir(filePath)
  if (dir) Deno.mkdirSync(dir, { recursive: true })
  Deno.writeTextFileSync(filePath, '')
  let closed = false
  return {
    emit(tx) {
      if (closed) throw new Error(`WAL file sink ${filePath} written after close`)
      Deno.writeTextFileSync(filePath, serializeWalTransaction(tx) + '\n', { append: true })
    },
    flush: async () => {},
    close: async () => { closed = true },
  }
}
