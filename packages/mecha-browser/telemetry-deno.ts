// Deno file-system OTLP JSONL sink & endpoint factory.
// Kept separate from telemetry.ts so browser bundles never touch Deno.* APIs.
import { createOtlpHttpSink, exportTraceRequest, type HttpSinkOptions, type OtlpSink } from './telemetry.ts'

function parentDir(filePath: string): string | null {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return idx > 0 ? filePath.slice(0, idx) : null
}

/** Synchronous, fail-loud OTLP/JSON-Lines file sink (one ExportTraceServiceRequest per line). */
export function createOtlpFileSink(filePath: string, serviceName = 'pronto-deno'): OtlpSink {
  const dir = parentDir(filePath)
  if (dir) Deno.mkdirSync(dir, { recursive: true })
  Deno.writeTextFileSync(filePath, '')
  let closed = false
  return {
    emit(span) {
      if (closed) throw new Error(`OTLP file sink ${filePath} written after close`)
      const line = JSON.stringify(exportTraceRequest(serviceName, [span])) + '\n'
      Deno.writeTextFileSync(filePath, line, { append: true })
    },
    flush: async () => {},
    close: async () => { closed = true },
  }
}

export function createOtlpSinkFromEndpoint(
  endpoint: string,
  serviceName = 'pronto-deno',
  opts: Omit<HttpSinkOptions, 'serviceName'> = {},
): OtlpSink {
  const url = new URL(endpoint)
  if (url.protocol === 'file:') {
    return createOtlpFileSink(decodeURIComponent(url.pathname), serviceName)
  }
  if (url.protocol === 'http:' || url.protocol === 'https:') {
    return createOtlpHttpSink(endpoint, { ...opts, serviceName })
  }
  throw new Error(`unsupported OTLP endpoint scheme: ${url.protocol}`)
}
