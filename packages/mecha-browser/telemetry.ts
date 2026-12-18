// Enriched OpenTelemetry (OTLP/JSON v1) control-plane ledger for mecha-browser.
// Browser-safe (zero Deno/Node APIs, zero external dependencies).
// OTLP spans carry W3C trace context, async causality links, monotonic `pronto.seq`,
// held/virtual `pronto.clock_ms`, and `pronto.txid` joining to `mecha.txn_trace` & WAL.

export type AttrValue = string | number | boolean | readonly string[] | readonly number[]

export type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean }
  | { arrayValue: { values: OtlpAnyValue[] } }

export interface OtlpKeyValue {
  key: string
  value: OtlpAnyValue
}

export interface OtlpSpanEvent {
  timeUnixNano: string
  name: string
  attributes?: OtlpKeyValue[]
}

export interface OtlpSpanLink {
  traceId: string
  spanId: string
  attributes?: OtlpKeyValue[]
}

export const SPAN_KIND = {
  UNSPECIFIED: 0,
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
} as const

export const STATUS_CODE = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
} as const

export type OtlpSpanKind = typeof SPAN_KIND[keyof typeof SPAN_KIND]
export type OtlpStatusCode = typeof STATUS_CODE[keyof typeof STATUS_CODE]

export interface OtlpSpan {
  traceId: string
  spanId: string
  parentSpanId?: string
  name: string
  kind: OtlpSpanKind
  startTimeUnixNano: string
  endTimeUnixNano: string
  attributes: OtlpKeyValue[]
  events?: OtlpSpanEvent[]
  links?: OtlpSpanLink[]
  status?: { code: OtlpStatusCode; message?: string }
}

export interface ExportTraceServiceRequest {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] }
    scopeSpans: Array<{
      scope: { name: string; version: string }
      spans: OtlpSpan[]
    }>
  }>
}

export interface TraceContext {
  traceId: string
  spanId: string
  parentSpanId?: string
  flags: string
  traceparent: string
}

export interface OtlpSink {
  emit: (span: OtlpSpan) => void
  flush: () => Promise<void>
  close: () => Promise<void>
}

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/
const ZERO_TRACE = '00000000000000000000000000000000'
const ZERO_SPAN = '0000000000000000'

function randomHex(bytes: number): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  let out = ''
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, '0')
  return out
}

function nonZeroHex(bytes: number, zero: string): string {
  for (;;) {
    const h = randomHex(bytes)
    if (h !== zero) return h
  }
}

export function formatTraceparent(traceId: string, spanId: string, flags = '01'): string {
  return `00-${traceId}-${spanId}-${flags}`
}

export function parseTraceparent(header: string | null | undefined): TraceContext | null {
  if (!header) return null
  const m = TRACEPARENT_RE.exec(header.trim())
  if (!m) return null
  const [, version, traceId, spanId, flags] = m
  if (version === 'ff' || traceId === ZERO_TRACE || spanId === ZERO_SPAN) return null
  return { traceId, spanId, flags, traceparent: m[0] }
}

export function startTrace(incoming?: string | null): TraceContext {
  const parsed = parseTraceparent(incoming)
  if (parsed) {
    const spanId = nonZeroHex(8, ZERO_SPAN)
    return {
      traceId: parsed.traceId,
      spanId,
      parentSpanId: parsed.spanId,
      flags: parsed.flags,
      traceparent: formatTraceparent(parsed.traceId, spanId, parsed.flags),
    }
  }
  const traceId = nonZeroHex(16, ZERO_TRACE)
  const spanId = nonZeroHex(8, ZERO_SPAN)
  return { traceId, spanId, flags: '01', traceparent: formatTraceparent(traceId, spanId, '01') }
}

export function childSpan(parent: TraceContext): TraceContext {
  const spanId = nonZeroHex(8, ZERO_SPAN)
  return {
    traceId: parent.traceId,
    spanId,
    parentSpanId: parent.spanId,
    flags: parent.flags,
    traceparent: formatTraceparent(parent.traceId, spanId, parent.flags),
  }
}

export function toOtlpValue(v: AttrValue | string | number | boolean): OtlpAnyValue {
  if (typeof v === 'string') return { stringValue: v }
  if (typeof v === 'boolean') return { boolValue: v }
  if (typeof v === 'number') {
    return Number.isSafeInteger(v) ? { intValue: String(v) } : { doubleValue: v }
  }
  return { arrayValue: { values: v.map((item) => toOtlpValue(item)) } }
}

export function toOtlpAttributes(attrs?: Record<string, AttrValue | undefined>): OtlpKeyValue[] {
  if (!attrs) return []
  const out: OtlpKeyValue[] = []
  for (const [key, value] of Object.entries(attrs)) {
    if (value !== undefined) out.push({ key, value: toOtlpValue(value) })
  }
  return out
}

export function msToUnixNano(ms: number): string {
  const wholeMs = Math.trunc(ms)
  const fracNs = Math.round((ms - wholeMs) * 1_000_000)
  return String(BigInt(wholeMs) * 1_000_000n + BigInt(fracNs))
}

export function exportTraceRequest(serviceName: string, spans: OtlpSpan[]): ExportTraceServiceRequest {
  return {
    resourceSpans: [{
      resource: { attributes: toOtlpAttributes({ 'service.name': serviceName }) },
      scopeSpans: [{
        scope: { name: 'mecha-browser', version: '1.0.0' },
        spans,
      }],
    }],
  }
}

export function createOtlpMemorySink(): OtlpSink & { spans: OtlpSpan[] } {
  const spans: OtlpSpan[] = []
  return {
    spans,
    emit: (span) => { spans.push(span) },
    flush: async () => {},
    close: async () => {},
  }
}

export interface HttpSinkOptions {
  serviceName?: string
  maxQueue?: number
  batchSize?: number
  flushMs?: number
  fetch?: typeof fetch
  onError?: (err: Error) => void
  headers?: Record<string, string>
  timeoutMs?: number
}

class OtlpPartialSuccessError extends Error {
  constructor(readonly rejected: number, message: string) {
    super(message)
  }
}

export function normalizeOtlpTraceUrl(endpoint: string): string {
  const u = new URL(endpoint)
  if (!u.pathname.endsWith('/v1/traces')) {
    u.pathname = `${u.pathname.replace(/\/+$/, '')}/v1/traces`
  }
  return u.toString()
}

function spanSeq(span: OtlpSpan): number | null {
  const kv = span.attributes.find((a) => a.key === 'pronto.seq')
  if (!kv || !('intValue' in kv.value)) return null
  const n = Number(kv.value.intValue)
  return Number.isFinite(n) ? n : null
}

/** Async bounded OTLP/HTTP sink: drops under backpressure rather than stalling requests,
 * emitting a `ledger.gap` span summarizing any lost `pronto.seq` range once space returns. */
export function createOtlpHttpSink(endpoint: string, opts: HttpSinkOptions = {}): OtlpSink {
  const url = normalizeOtlpTraceUrl(endpoint)
  const serviceName = opts.serviceName ?? 'pronto-deno'
  const maxQueue = opts.maxQueue ?? 4096
  const batchSize = opts.batchSize ?? 128
  const flushMs = opts.flushMs ?? 250
  const timeoutMs = opts.timeoutMs ?? 10_000
  const post = opts.fetch ?? globalThis.fetch
  const queue: OtlpSpan[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  let inFlight: Promise<void> | null = null
  let closed = false
  let gapStart: number | null = null
  let gapEnd: number | null = null
  let gapCount = 0
  let gapReason = ''

  const markGap = (spans: OtlpSpan[], reason: string) => {
    gapCount += spans.length
    gapReason = reason
    for (const s of spans) {
      const seq = spanSeq(s)
      if (seq === null) continue
      if (gapStart === null || seq < gapStart) gapStart = seq
      if (gapEnd === null || seq > gapEnd) gapEnd = seq
    }
  }

  const markCountGap = (count: number, reason: string) => {
    gapCount += count
    gapReason = reason
    // Partial rejection does not identify which sequence numbers were dropped.
    gapStart = null
    gapEnd = null
  }

  const buildGapSpan = (start: number | null, end: number | null, count: number, reason: string): OtlpSpan => {
    const ctx = startTrace()
    const nowNano = msToUnixNano(Date.now())
    return {
      traceId: ctx.traceId,
      spanId: ctx.spanId,
      name: 'ledger.gap',
      kind: SPAN_KIND.INTERNAL,
      startTimeUnixNano: nowNano,
      endTimeUnixNano: nowNano,
      attributes: toOtlpAttributes({
        'pronto.kind': 'ledger.gap',
        'pronto.gap.count': count,
        'pronto.gap.reason': reason,
        ...(start !== null ? { 'pronto.gap.from_seq': start } : {}),
        ...(end !== null ? { 'pronto.gap.to_seq': end } : {}),
      }),
      status: { code: STATUS_CODE.ERROR, message: reason },
    }
  }

  const sendBatch = async (batch: OtlpSpan[]) => {
    const ac = new AbortController()
    let timeoutId: ReturnType<typeof setTimeout> | null = null
    const reqWork = (async () => {
      const res = await post(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...opts.headers },
        body: JSON.stringify(exportTraceRequest(serviceName, batch)),
        signal: ac.signal,
      })
      const text = await res.text()
      return { res, text }
    })()
    reqWork.catch(() => {})
    const timedOut = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        ac.abort()
        reject(new Error(`OTLP HTTP timeout after ${timeoutMs}ms`))
      }, timeoutMs)
    })
    let res: Response
    let text: string
    try {
      ;({ res, text } = await Promise.race([reqWork, timedOut]))
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId)
    }
    if (!res.ok) {
      throw new Error(`OTLP HTTP ${res.status}: ${text}`.trim())
    }
    const trimmed = text.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch (e) {
      throw new Error(`OTLP HTTP ${res.status} returned invalid JSON: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (parsed !== null && (typeof parsed !== 'object' || Array.isArray(parsed))) {
      throw new Error(`OTLP HTTP ${res.status} returned unexpected JSON payload`)
    }
    const ps = (parsed as { partialSuccess?: unknown } | null)?.partialSuccess
    if (ps !== undefined && ps !== null) {
      if (typeof ps !== 'object' || Array.isArray(ps)) {
        throw new Error(`OTLP HTTP ${res.status} returned malformed partialSuccess`)
      }
      const { rejectedSpans, errorMessage } = ps as { rejectedSpans?: unknown; errorMessage?: unknown }
      const rejected = Number(rejectedSpans ?? 0)
      if (!Number.isFinite(rejected) || rejected < 0) {
        throw new Error(`OTLP HTTP ${res.status} returned invalid partialSuccess.rejectedSpans`)
      }
      if (rejected > 0) {
        const msg = typeof errorMessage === 'string' ? errorMessage : ''
        throw new OtlpPartialSuccessError(rejected, `OTLP partialSuccess rejected ${rejected} span(s)${msg ? `: ${msg}` : ''}`)
      }
    }
  }

  const drain = async () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
    while (queue.length > 0 || gapCount > 0) {
      const snapCount = gapCount
      const snapStart = gapStart
      const snapEnd = gapEnd
      const snapReason = gapReason
      const gapSpan = snapCount > 0 ? buildGapSpan(snapStart, snapEnd, snapCount, snapReason) : null
      const appTake = gapSpan ? Math.max(0, batchSize - 1) : batchSize
      const batch = queue.splice(0, appTake)
      const payload = gapSpan ? [gapSpan, ...batch] : batch
      if (payload.length === 0) break
      try {
        await sendBatch(payload)
        if (gapSpan) {
          if (gapCount === snapCount && gapStart === snapStart && gapEnd === snapEnd) {
            gapStart = gapEnd = null
            gapCount = 0
            gapReason = ''
          } else {
            gapCount = Math.max(0, gapCount - snapCount)
            if (gapStart === snapStart && snapEnd !== null) gapStart = snapEnd + 1
          }
        }
      } catch (e) {
        const err = e instanceof Error ? e : new Error(String(e))
        if (e instanceof OtlpPartialSuccessError) {
          markCountGap(e.rejected, e.message)
        } else {
          markGap(batch, err.message)
        }
        opts.onError?.(err)
        break
      }
    }
  }

  const schedule = () => {
    if (closed || timer !== null || inFlight !== null) return
    timer = setTimeout(() => {
      timer = null
      void flush()
    }, flushMs)
  }

  const flush = (): Promise<void> => {
    if (inFlight) return inFlight
    inFlight = drain().finally(() => {
      inFlight = null
      if (!closed && (queue.length > 0 || gapCount > 0)) schedule()
    })
    return inFlight
  }

  return {
    emit(span) {
      if (closed) return
      if (queue.length >= maxQueue) {
        markGap([span], 'queue_full')
        schedule()
        return
      }
      queue.push(span)
      if (queue.length >= batchSize) void flush()
      else schedule()
    },
    flush,
    async close() {
      closed = true
      if (timer !== null) {
        clearTimeout(timer)
        timer = null
      }
      await flush()
      if (queue.length > 0 || gapCount > 0) {
        throw new Error(`OTLP export incomplete on close (${queue.length} queued, ${gapCount} dropped)`)
      }
    },
  }
}

export interface SpanRecordInput {
  ctx: TraceContext
  name: string
  kind?: OtlpSpanKind
  startClockMs?: number
  endClockMs?: number
  startWallMs?: number
  endWallMs?: number
  attributes?: Record<string, AttrValue | undefined>
  links?: Array<{ traceId: string; spanId: string; rel: string }>
  events?: Array<{
    name: string
    clockMs?: number
    wallMs?: number
    attributes?: Record<string, AttrValue | undefined>
  }>
  error?: string
}

export interface Telemetry {
  now: () => number
  wallNow: () => number
  record: (input: SpanRecordInput) => number
  rememberTx: (txid: number, ctx: TraceContext) => void
  txLink: (txid: number, rel: string) => { traceId: string; spanId: string; rel: string } | null
  txContext: (txid: number) => TraceContext | null
  flush: () => Promise<void>
  close: () => Promise<void>
}

export function createTelemetry(
  sink: OtlpSink,
  opts: { now?: () => number; wallNow?: () => number; txCacheSize?: number } = {},
): Telemetry {
  const clockNow = opts.now ?? (() => Date.now())
  const wallNow = opts.wallNow ?? (() => Date.now())
  const txCacheSize = opts.txCacheSize ?? 4096
  const txSpans = new Map<number, TraceContext>()
  let seq = 0

  return {
    now: clockNow,
    wallNow,
    record(input) {
      const assigned = ++seq
      const endClockMs = input.endClockMs ?? clockNow()
      const startClockMs = input.startClockMs ?? endClockMs
      const endWallMs = input.endWallMs ?? wallNow()
      const startWallMs = input.startWallMs ?? endWallMs
      const span: OtlpSpan = {
        traceId: input.ctx.traceId,
        spanId: input.ctx.spanId,
        ...(input.ctx.parentSpanId ? { parentSpanId: input.ctx.parentSpanId } : {}),
        name: input.name,
        kind: input.kind ?? SPAN_KIND.INTERNAL,
        startTimeUnixNano: msToUnixNano(startWallMs),
        endTimeUnixNano: msToUnixNano(Math.max(startWallMs, endWallMs)),
        attributes: toOtlpAttributes({
          'pronto.seq': assigned,
          'pronto.clock_ms': endClockMs,
          ...(startClockMs !== endClockMs ? { 'pronto.start_clock_ms': startClockMs } : {}),
          ...input.attributes,
        }),
        ...(input.links && input.links.length > 0
          ? {
              links: input.links.map((l) => ({
                traceId: l.traceId,
                spanId: l.spanId,
                attributes: toOtlpAttributes({ 'pronto.link.rel': l.rel }),
              })),
            }
          : {}),
        ...(input.events && input.events.length > 0
          ? {
              events: input.events.map((ev) => ({
                timeUnixNano: msToUnixNano(ev.wallMs ?? endWallMs),
                name: ev.name,
                attributes: toOtlpAttributes({
                  ...(ev.clockMs !== undefined ? { 'pronto.clock_ms': ev.clockMs } : {}),
                  ...ev.attributes,
                }),
              })),
            }
          : {}),
        ...(input.error !== undefined ? { status: { code: STATUS_CODE.ERROR, message: input.error } } : {}),
      }
      sink.emit(span)
      return assigned
    },
    rememberTx(txid, ctx) {
      if (txSpans.has(txid)) txSpans.delete(txid)
      txSpans.set(txid, ctx)
      if (txSpans.size > txCacheSize) {
        const oldest = txSpans.keys().next().value
        if (oldest !== undefined) txSpans.delete(oldest)
      }
    },
    txLink(txid, rel) {
      const ctx = txSpans.get(txid)
      return ctx ? { traceId: ctx.traceId, spanId: ctx.spanId, rel } : null
    },
    txContext(txid) {
      return txSpans.get(txid) ?? null
    },
    flush: () => sink.flush(),
    close: () => sink.close(),
  }
}
