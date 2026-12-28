/**
 * Every shape's live poll as one request.
 *
 * Electric's client holds a request open per shape, and a door caps the
 * streams of a connection that every tab of the origin shares: a hundred
 * shapes fill it, and a write waits behind them. This stands where each
 * stream's `fetch` would: the polls a page is waiting on travel together to
 * the gate (`/v1/live` beside `/v1/shape`), which holds them against Electric and
 * answers with those that have something to say. Each stream gets its own
 * response back and asks again as it always did; what is still waiting goes
 * out with the next request.
 *
 * The gate judges every poll of every request, most by a question of Postgres,
 * and the page sends them all again to replace one. A page's shapes open one
 * after another, so they wait for each other rather than replace the request
 * once each. A second request for the newcomers would hold another of the six
 * connections an HTTP/1 origin gives all its tabs, and still need merging.
 *
 * A poll the gate refuses for its token is asked again alone, as the request
 * it was: the page's fetcher renews a session behind a refused request, and
 * sees none inside a batch that was itself answered. Any other answer is the
 * stream's to read, a failure of the route among them.
 */
type Poll = {
  input: RequestInfo | URL
  init: RequestInit | undefined
  query: string
  authorization: string
  /** Its shape: the query without what moves as the shape is read. */
  shape: string
  /** What it adds to a request's body, in bytes. */
  weight: number
  resolve: (res: Response) => void
  reject: (error: unknown) => void
}
type Answer = { id: string; status: number; headers: Record<string, string>; body: string; refused?: true }
type Flight = { controller: AbortController; ids: Set<string>; full: boolean }

// A shape's next poll follows its answer within a task, and the shapes of one
// answer ask together: waiting this long sends them as one request, not one
// each that the next supersedes.
const GATHER_MS = 5
// The shapes of a page still opening go out once none has joined for SETTLE_MS,
// which a gap within one load should not outlast, and after SETTLE_MAX_MS
// though they keep coming. One send too many costs the gate some 10 ms for a
// hundred polls; what a reader can lose to the wait is that much time on a
// change to a shape whose rows are already shown.
const SETTLE_MS = 100
const SETTLE_MAX_MS = 500
// How long an answered shape's next poll is told from a newcomer's. It follows
// at once, and a page visits more shapes than it is worth remembering.
const FOLLOW_MS = 1000
// What the gate reads of one request (services/auth/live.ts LIVE_MAX_POLLS
// and LIVE_MAX_BYTES, with room for the envelope): a page waiting on more
// sends them as several.
const MAX_POLLS = 1024
const MAX_BYTES = 3 * 1024 * 1024
const utf8 = new TextEncoder()

const shapeOf = (url: URL) => {
  const params = new URLSearchParams(url.search)
  for (const moving of ["offset", "handle", "cursor"]) params.delete(moving)
  return params.toString()
}
const aborted = (signal?: AbortSignal | null) => signal?.reason ?? new DOMException("Aborted", "AbortError")
// A response of these statuses carries no body, and `Response` refuses one.
const bodiless = (status: number) => status === 204 || status === 205 || status === 304

export function liveMux(url: string, fetcher: typeof fetch): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
  const waiting = new Map<string, Poll>()
  let next = 0
  const flights = new Set<Flight>()
  type Timer = ReturnType<typeof setTimeout>
  let gathering: Timer | undefined
  let settling: Timer | undefined
  let latest: Timer | undefined
  let joinedAt = -Infinity
  // Shapes just answered whose next poll is yet to come, each until its timer.
  const answered = new Map<string, Timer>()

  const go = () => {
    for (const timer of [gathering, settling, latest]) clearTimeout(timer)
    gathering = settling = latest = undefined
    send()
  }
  const gather = () => {
    gathering ??= setTimeout(go, GATHER_MS)
  }
  // A poll beside a request in flight, which it can only replace. The first
  // after a quiet moment may be the only one, and does so at once.
  const join = () => {
    const quiet = performance.now() - joinedAt > SETTLE_MS
    joinedAt = performance.now()
    if (quiet) gather()
    if (gathering !== undefined) return
    clearTimeout(settling)
    settling = setTimeout(go, SETTLE_MS)
    latest ??= setTimeout(go, SETTLE_MAX_MS)
  }

  // A poll that joined is a request replaced, not one added. One that left is
  // no cause: its answer, should one come, has no one to take it.
  // A request with no room for the poll stays as it is: replaced with the
  // rest, a busy one's answers would each cut short a quiet one's wait.
  function send() {
    const held = new Set<string>()
    for (const f of flights) for (const id of f.ids) held.add(id)
    if (waiting.size > 0 && [...waiting.keys()].every((id) => held.has(id))) return
    held.clear()
    for (const f of flights) {
      // One a poll has left has room again, and is packed with the rest.
      let whole = f.full
      for (const id of f.ids) whole &&= waiting.has(id)
      if (whole) {
        for (const id of f.ids) held.add(id)
        continue
      }
      f.controller.abort()
      flights.delete(f)
    }
    let ids = new Set<string>()
    let bytes = 0
    for (const [id, p] of waiting) {
      if (held.has(id)) continue
      if (ids.size === MAX_POLLS || (ids.size > 0 && bytes + p.weight > MAX_BYTES)) {
        fly(ids, true)
        ids = new Set()
        bytes = 0
      }
      ids.add(id)
      bytes += p.weight
    }
    if (ids.size > 0) fly(ids, ids.size === MAX_POLLS)
  }

  function fly(ids: Set<string>, full: boolean) {
    const mine: Flight = { controller: new AbortController(), ids, full }
    flights.add(mine)
    const polls = [...ids].map((id) => ({ id, query: waiting.get(id)!.query, authorization: waiting.get(id)!.authorization }))
    const settle = (each: (id: string, poll: Poll) => void) => {
      if (!flights.delete(mine)) return
      for (const id of ids) {
        const poll = waiting.get(id)
        if (poll !== undefined) each(id, poll)
      }
      if (waiting.size > 0) gather()
    }
    fetcher(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ polls }),
      signal: mine.controller.signal,
      priority: "low",
    } as RequestInit).then(async (res) => {
      // The route's own refusal is every poll's: each stream reads the status
      // as it would its own request's, and retries or stops by it.
      if (!res.ok) {
        const text = await res.text()
        return settle((id, poll) => {
          waiting.delete(id)
          poll.resolve(new Response(bodiless(res.status) ? null : text, { status: res.status, headers: res.headers }))
        })
      }
      const answers = new Map(((await res.json()).answers as Answer[]).map((a) => [a.id, a]))
      settle((id, poll) => {
        const a = answers.get(id)
        if (a === undefined) return
        waiting.delete(id)
        if (a.status === 401 && a.refused) return void fetcher(poll.input, poll.init).then(poll.resolve, poll.reject)
        if (a.status < 300) {
          clearTimeout(answered.get(poll.shape))
          answered.set(poll.shape, setTimeout(() => answered.delete(poll.shape), FOLLOW_MS))
        }
        poll.resolve(new Response(bodiless(a.status) ? null : a.body, { status: a.status, headers: a.headers }))
      })
      // A response cut off in its body fails as one never begun.
    }).catch((error) => {
      settle((id, poll) => {
        waiting.delete(id)
        poll.reject(error)
      })
    })
  }

  return (input, init) => {
    const request = input instanceof Request ? input : null
    const signal = init?.signal ?? request?.signal
    if (signal?.aborted) return Promise.reject(aborted(signal))
    const headers = init?.headers !== undefined ? new Headers(init.headers) : request?.headers
    const at = new URL(request ? request.url : String(input))
    return new Promise<Response>((resolve, reject) => {
      const id = String(++next)
      const stated = { id, query: at.search.slice(1), authorization: headers?.get("authorization") ?? "" }
      const shape = shapeOf(at)
      waiting.set(id, { input, init, ...stated, shape, weight: utf8.encode(JSON.stringify(stated)).length + 1, resolve, reject })
      signal?.addEventListener("abort", () => {
        if (!waiting.delete(id)) return
        reject(aborted(signal))
        if (waiting.size === 0) gather()
      }, { once: true })
      clearTimeout(answered.get(shape))
      if (answered.delete(shape) || flights.size === 0) gather()
      else join()
    })
  }
}
