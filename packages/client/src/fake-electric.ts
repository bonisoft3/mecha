/**
 * Electric's HTTP protocol, answered in process, for tests that drive a real
 * ShapeStream through a fetcher. It speaks what @electric-sql/client 1.5.27
 * asks of a server: a full log or `log=changes_only` from `offset=now`, a
 * subset snapshot answered as `{metadata, data}` from the rows its predicate
 * admits, and live long-polls that resolve when the test pushes a change. Row
 * values are Postgres's text spellings, as Electric sends them; `schema` names
 * each column's SQL type, per table.
 */
export type FakeRow = Record<string, string | null>
export type FakeChange = { operation: "insert" | "update" | "delete"; value: FakeRow; txid: number }
export type FakeSubset = { table: string; where: string; params: Record<string, string>; url: URL }

export interface FakeElectricOptions {
  schema: Record<string, Record<string, { type: string }>>
  /** Each table's rows, which a full shape and a subset read, and a push changes. */
  rows?: Record<string, FakeRow[]>
  key?: string
  /** The snapshot's visibility: a change whose txid is below `xmin` is in it. */
  xmin?: number
  /** Tables read through a subquery, whose rows carry the tag a move-out names. */
  reached?: string[]
}

function compare(type: string | undefined, left: string, right: string): number {
  let a: string | number | bigint = left, b: string | number | bigint = right
  if (/^int[248]$/.test(type ?? "")) {
    if (!/^[+-]?\d+$/.test(left) || !/^[+-]?\d+$/.test(right)) throw new Error("unsupported fake integer")
    a = BigInt(left); b = BigInt(right)
  } else if (type === "numeric") {
    const decimal = (value: string) => {
      if (!/^[+-]?\d+(\.\d+)?$/.test(value)) throw new Error(`unsupported fake numeric ${value}`)
      const [integer, fraction = ""] = value.split(".")
      return { coefficient: BigInt(integer + fraction), scale: fraction.length }
    }
    const x = decimal(left), y = decimal(right)
    const scale = Math.max(x.scale, y.scale)
    a = x.coefficient * 10n ** BigInt(scale - x.scale)
    b = y.coefficient * 10n ** BigInt(scale - y.scale)
  } else if (/^float[48]$/.test(type ?? "")) {
    a = Number(left); b = Number(right)
    if (!Number.isFinite(a) || !Number.isFinite(b)) throw new Error("unsupported fake float")
  }
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * A subset's predicate as the client compiles a view's: quoted columns
 * compared with `$n` or `= ANY($n)`, `IS [NOT] NULL`, AND, OR, NOT and
 * parentheses. Anything else is a predicate this fake cannot answer, and
 * throws.
 */
function predicate(where: string, params: Record<string, string>, schema: Record<string, { type: string }>): (row: FakeRow) => boolean {
  const tokens = where.match(/"[^"]+"|\$\d+|>=|<=|<>|[()=<>]|[A-Za-z]+/g) ?? []
  let at = 0
  const take = (want?: string) => {
    const token = tokens[at++]
    if (token === undefined || (want !== undefined && token.toUpperCase() !== want)) {
      throw new Error(`the fake Electric cannot read: ${where}`)
    }
    return token
  }
  const peek = () => tokens[at]?.toUpperCase()
  const param = () => params[take().slice(1)]
  type Test = (row: FakeRow) => boolean
  const or = (): Test => {
    const terms = [and()]
    while (peek() === "OR") {
      take()
      terms.push(and())
    }
    return (row) => terms.some((t) => t(row))
  }
  const and = (): Test => {
    const terms = [unary()]
    while (peek() === "AND") {
      take()
      terms.push(unary())
    }
    return (row) => terms.every((t) => t(row))
  }
  const unary = (): Test => {
    if (peek() === "NOT") {
      take()
      const inner = unary()
      return (row) => !inner(row)
    }
    if (peek() === "(") {
      take()
      const inner = or()
      take(")")
      return inner
    }
    const col = take().slice(1, -1)
    if (peek() === "IS") {
      take()
      const negated = peek() === "NOT"
      if (negated) take()
      take("NULL")
      return (row) => (row[col] == null) !== negated
    }
    const op = take()
    if (peek() === "ANY") {
      if (op !== "=") throw new Error(`unsupported fake ANY comparison ${op}`)
      take()
      take("(")
      const values = param().slice(1, -1).split(",").map((v) => v.replace(/^"|"$/g, ""))
      take(")")
      return (row) => row[col] != null && values.some(value => compare(schema[col]?.type, row[col]!, value) === 0)
    }
    const value = param()
    return (row) => {
      if (row[col] == null) return false
      const cmp = compare(schema[col]?.type, row[col]!, value)
      if (op === "=") return cmp === 0
      if (op === ">") return cmp > 0
      if (op === "<") return cmp < 0
      if (op === ">=") return cmp >= 0
      if (op === "<=") return cmp <= 0
      if (op === "<>") return cmp !== 0
      throw new Error(`unsupported fake comparison ${op}`)
    }
  }
  const test = or()
  if (at !== tokens.length) throw new Error(`the fake Electric cannot read: ${where}`)
  return test
}

// One cursor for every fake in the process, moving on every response, as
// Electric's moves with time. Electric's client remembers per shape URL, for
// 60 s, the cursor it last saw up to date, and holds back up-to-date from a
// response at that same cursor as a cached replay: a shape reopened — by a
// collection restarted, or a second client standing in for a reloaded page —
// against a cursor that never moves would never be ready.
let cursor = 0

export function fakeElectric(options: FakeElectricOptions) {
  const key = options.key ?? "id"
  const server: Record<string, FakeRow[]> = Object.fromEntries(Object.entries(options.rows ?? {}).map(([t, rows]) => [t, [...rows]]))
  const requests: URL[] = []
  const subsets: FakeSubset[] = []
  const failing = new Map<string, { status: number; body: unknown }[]>()
  const live = new Map<string, { offset: number; batches: unknown[][]; wake: (() => void) | null }>()
  const stream = (table: string) => {
    let s = live.get(table)
    if (s === undefined) live.set(table, (s = { offset: 0, batches: [], wake: null }))
    return s
  }
  const rotations = new Map<string, number>()
  const handleOf = (table: string) => `h-${table}${rotations.has(table) ? `-${rotations.get(table)}` : ""}`
  const headers = (table: string) => ({
    "content-type": "application/json",
    "electric-handle": handleOf(table),
    "electric-offset": `0_${stream(table).offset}`,
    "electric-schema": JSON.stringify(options.schema[table]),
    "electric-cursor": String(++cursor),
  })
  const tag = (handle: string, row: string | null) => `${handle}/${row}`.replaceAll("/", "_")
  const message = (table: string, operation: string, value: FakeRow, txid?: number, handle = handleOf(table)) => ({
    key: `"public"."${table}"/"${value[key]}"`,
    value,
    headers: {
      operation, relation: ["public", table], ...(txid === undefined ? {} : { txids: [txid] }),
      ...(options.reached?.includes(table) ? { tags: [tag(handle, value[key])], active_conditions: [true] } : {}),
    },
  })
  const upToDate = (table: string) => ({ headers: { control: "up-to-date", global_last_seen_lsn: String(stream(table).offset) } })
  const json = (table: string, body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: headers(table) })

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    if (url.pathname.endsWith("/auth/shape")) {
      const body = JSON.parse(String(init?.body ?? "{}"))
      const where = options.reached?.includes(body.table) ? `id IN (SELECT row_id FROM ${body.table}_reach)` : `table ${body.table}`
      return new Response(JSON.stringify({ token: "t", where, expires_in: 900 }), { status: 200 })
    }
    requests.push(url)
    const p = url.searchParams
    const table = p.get("table") ?? ""
    const unplaced = ["now", "-1"].includes(p.get("offset") ?? "-1")
    const stale = () => !unplaced && p.get("handle") !== handleOf(table)
    const refetch = () => json(table, [{ headers: { control: "must-refetch" } }], 409)
    if (stale()) return refetch()
    if (p.has("subset__where")) {
      const where = p.get("subset__where")!
      const params = JSON.parse(p.get("subset__params") ?? "{}")
      subsets.push({ table, where, params, url })
      const failure = failing.get(table)?.shift()
      if (failure !== undefined) return json(table, failure.body, failure.status)
      const order = p.get("subset__order_by")
      if ((p.has("subset__limit") || p.has("subset__offset")) && !order?.trim()) {
        return json(table, { message: "Invalid request", errors: { subset: { order_by: ["order_by is required when limit or offset is present"] } } }, 400)
      }
      let rows = (server[table] ?? []).filter(predicate(where, params, options.schema[table]))
      if (order) {
        const keys = order.split(",").map(term => {
          const match = /^\s*"(\w+)"(?: (ASC|DESC))?(?: NULLS (FIRST|LAST))?\s*$/i.exec(term)
          if (!match) throw new Error(`unsupported fake order ${order}`)
          return match
        })
        rows.sort((a, b) => {
          for (const [, col, dir, nulls] of keys) {
            let cmp
            if (a[col] == null || b[col] == null) cmp = a[col] === b[col] ? 0 : (a[col] == null ? -1 : 1) * ((nulls ?? (dir === "DESC" ? "FIRST" : "LAST")) === "FIRST" ? 1 : -1)
            else {
              cmp = compare(options.schema[table][col].type, a[col]!, b[col]!) * (dir === "DESC" ? -1 : 1)
            }
            if (cmp) return cmp
          }
          return 0
        })
      }
      const offset = Number(p.get("subset__offset") ?? 0)
      rows = rows.slice(offset, p.has("subset__limit") ? offset + Number(p.get("subset__limit")) : undefined)
      const xmin = String(options.xmin ?? 1)
      return json(table, {
        metadata: { xmin, xmax: xmin, xip_list: [], snapshot_mark: subsets.length, database_lsn: String(stream(table).offset) },
        // Electric 1.8.1 hashes a subset's tags with the handle the request
        // states, and reads none from one asked at `now` or `-1`.
        data: rows.map((row) => message(table, "insert", row, undefined, unplaced ? "" : handleOf(table))),
      })
    }
    if (p.get("live") !== "true") {
      if (p.get("log") === "changes_only" || p.get("offset") === "now") return json(table, [upToDate(table)])
      return json(table, [...(server[table] ?? []).map((row) => message(table, "insert", row)), upToDate(table)])
    }
    const s = stream(table)
    if (s.batches.length === 0) {
      await new Promise<void>((resolve, reject) => {
        s.wake = resolve
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))
      })
    }
    if (stale()) return refetch()
    const batch = s.batches.shift()!
    s.offset += 1
    return json(table, [...batch, upToDate(table)])
  }
  const deliver = (table: string, batch: unknown[]) => {
    const s = stream(table)
    s.batches.push(batch)
    const wake = s.wake
    s.wake = null
    wake?.()
  }

  return {
    fetcher: fetcher as typeof fetch,
    requests,
    subsets,
    /** Delivers the changes as one batch of the table's live stream, and
     * applies them to the rows a later subset reads. */
    push(table: string, ...changes: FakeChange[]) {
      const rows = (server[table] ??= [])
      for (const c of changes) {
        const at = rows.findIndex((r) => r[key] === c.value[key])
        if (c.operation === "delete") {
          if (at >= 0) rows.splice(at, 1)
        } else if (at >= 0) rows[at] = c.value
        else rows.push(c.value)
      }
      deliver(table, changes.map((c) => message(table, c.operation, c.value, c.txid)))
    },
    /** Takes a row out of the reader's reach, deleted or no longer theirs:
     * Electric says both by the row's tag, and nothing of the row. */
    moveOut(table: string, id: string, txid: number) {
      server[table] = (server[table] ?? []).filter((r) => r[key] !== id)
      deliver(table, [{ headers: { event: "move-out", patterns: [{ pos: 0, value: tag(handleOf(table), id) }], txids: [txid] } }])
    },
    /** Drops the shape for a new one, as Electric does when it restarts or
     * loses it: whoever holds the old handle is told to fetch again. */
    rotate(table: string) {
      rotations.set(table, (rotations.get(table) ?? 0) + 1)
      const s = stream(table)
      s.batches = []
      s.wake?.()
      s.wake = null
    },
    /** Answers the next subsets of `table` with each `status` and `body` in
     * turn, one per subset. */
    fail(table: string, ...answers: [number, unknown][]) {
      failing.set(table, [...(failing.get(table) ?? []), ...answers.map(([status, body]) => ({ status, body }))])
    },
  }
}
