import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createMechaClient } from "../test/client.js"
import { fakeElectric } from "./fake-electric.js"
import { liveMux } from "./live-mux.js"

type Sent = { ids: string[]; polls: { id: string; query: string; authorization: string }[]; answer: (answers: unknown[]) => void; aborted: boolean }

/** A gate that records each batch and answers when the test says. */
function gate() {
  const sent: Sent[] = []
  const fetcher = ((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
    const polls = JSON.parse(String(init.body)).polls
    const batch: Sent = {
      polls,
      ids: polls.map((p: { id: string }) => p.id),
      aborted: false,
      answer: (answers) => resolve(new Response(JSON.stringify({ answers }), { status: 200 })),
    }
    sent.push(batch)
    init.signal!.addEventListener("abort", () => {
      batch.aborted = true
      reject(new DOMException("aborted", "AbortError"))
    })
  })) as unknown as typeof fetch
  return { sent, fetcher }
}
const gathered = () => new Promise((r) => setTimeout(r, 20))
const poll = (table: string) => `http://x/electric/v1/shape?table=${table}&offset=0_0&live=true`

describe("liveMux", () => {
  it("sends the polls of one moment as one request, each with its own token", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const a = mux(poll("a"), { headers: { Authorization: "Bearer ta" } })
    const b = mux(poll("b"), { headers: { Authorization: "Bearer tb" } })
    await gathered()
    expect(g.sent).toHaveLength(1)
    expect(g.sent[0].polls.map((p) => [p.query, p.authorization])).toEqual([
      ["table=a&offset=0_0&live=true", "Bearer ta"],
      ["table=b&offset=0_0&live=true", "Bearer tb"],
    ])
    g.sent[0].answer([{ id: g.sent[0].ids[0], status: 200, headers: { "electric-offset": "0_1" }, body: "[1]" }])
    const res = await a
    expect([res.status, res.headers.get("electric-offset"), await res.text()]).toEqual([200, "0_1", "[1]"])
    // What was not answered is still waited on, and goes out again.
    await gathered()
    expect(g.sent).toHaveLength(2)
    expect(g.sent[1].ids).toEqual([g.sent[0].ids[1]])
    g.sent[1].answer([{ id: g.sent[1].ids[0], status: 200, headers: {}, body: "[2]" }])
    expect(await (await b).text()).toBe("[2]")
  })

  // A request added would hold another of the connections the tabs share.
  it("replaces the request in flight when a poll joins, and leaves it be when one leaves", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const leaving = new AbortController()
    const a = mux(poll("a"), { signal: leaving.signal })
    a.catch(() => {})
    await gathered()
    const b = mux(poll("b"))
    await gathered()
    expect(g.sent.map((s) => [s.ids.length, s.aborted])).toEqual([[1, true], [2, false]])
    leaving.abort()
    await expect(a).rejects.toMatchObject({ name: "AbortError" })
    await gathered()
    expect(g.sent.map((s) => [s.ids.length, s.aborted])).toEqual([[1, true], [2, false]])
    // An answer for the poll that left has no one to take it, and the one
    // still waited on is answered as ever.
    g.sent[1].answer(g.sent[1].ids.map((id) => ({ id, status: 200, headers: {}, body: "[1]" })))
    expect(await (await b).text()).toBe("[1]")
  })

  // The gate reads so many polls of one request and refuses the rest whole,
  // which every stream of the page would read as its own refusal.
  it("sends a page's polls in requests the gate reads", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    for (let i = 0; i < 1025; i++) mux(poll(`t${i}`)).catch(() => {})
    await gathered()
    expect(g.sent.map((s) => s.ids.length)).toEqual([1024, 1])
  })

  // Replaced with the rest, a quiet request of a page past the gate's bound
  // was cut short by every answer a busy one had.
  it("leaves a request with no room in flight when another's poll asks again", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const left = new AbortController()
    const asked = Array.from({ length: 1025 }, (_, i) => mux(poll(`t${i}`), i === 0 ? { signal: left.signal } : undefined))
    for (const p of asked) p.catch(() => {})
    await gathered()
    g.sent[1].answer([{ id: g.sent[1].ids[0], status: 200, headers: {}, body: "[]" }])
    await asked[1024]
    mux(poll("t1024")).catch(() => {})
    await gathered()
    expect(g.sent.map((s) => [s.ids.length, s.aborted])).toEqual([[1024, false], [1, false], [1, false]])
    // One a poll has left has room, and is packed with what joins.
    left.abort()
    mux(poll("t1025")).catch(() => {})
    await gathered()
    expect(g.sent.map((s) => [s.ids.length, s.aborted])).toEqual([[1024, true], [1, false], [1, true], [1024, false], [1, false]])
  })

  it("sends no request heavier than the gate reads", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const token = `Bearer ${"t".repeat(1024 * 1024)}`
    for (let i = 0; i < 5; i++) mux(poll(`t${i}`), { headers: { Authorization: token } }).catch(() => {})
    await gathered()
    expect(g.sent.map((s) => s.ids.length)).toEqual([2, 2, 1])
  })

  it("leaves a request in flight alone while nothing changed, and sends none for no polls", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const only = new AbortController()
    mux(poll("a"), { signal: only.signal }).catch(() => {})
    await gathered()
    await gathered()
    expect(g.sent).toHaveLength(1)
    only.abort()
    await gathered()
    expect(g.sent.map((s) => s.aborted)).toEqual([true])
  })

  // Each stream retries or stops by the status of its own request.
  it("hands a refusal of the whole request, or its failure, to every poll in it", async () => {
    const refusing = liveMux("/auth/shape/live", (async () => new Response("down", { status: 503, headers: { "retry-after": "1" } })) as unknown as typeof fetch)
    const [a, b] = await Promise.all([refusing(poll("a")), refusing(poll("b"))])
    expect([a.status, b.status, a.headers.get("retry-after")]).toEqual([503, 503, "1"])
    const failing = liveMux("/auth/shape/live", (async () => { throw new TypeError("network") }) as unknown as typeof fetch)
    await expect(failing(poll("a"))).rejects.toThrow("network")
  })

  // The page's fetcher renews a session behind a 401 it is handed, and a
  // batch answered 200 hands it none.
  it("asks a poll again alone when the gate refuses its token", async () => {
    const direct: string[] = []
    const fetcher = (async (input: string, init: RequestInit) => {
      if (init.method !== "POST") {
        direct.push(`${input} ${new Headers(init.headers).get("authorization")}`)
        return new Response("[9]", { status: 200 })
      }
      const [p] = JSON.parse(String(init.body)).polls
      return new Response(JSON.stringify({ answers: [{ id: p.id, status: 401, headers: {}, body: "{}", refused: true }] }))
    }) as unknown as typeof fetch
    const mux = liveMux("/auth/shape/live", fetcher)
    const res = await mux(poll("a"), { headers: { Authorization: "Bearer stale" } })
    expect([res.status, await res.text()]).toEqual([200, "[9]"])
    expect(direct).toEqual([`${poll("a")} Bearer stale`])
  })

  // Asked again whatever refused it, a route that cannot reach Electric would
  // go unnoticed behind a page that works, each poll a request of its own.
  it("hands a stream a 401 the gate did not give", async () => {
    let direct = 0
    const fetcher = (async (_input: string, init: RequestInit) => {
      if (init.method !== "POST") direct++
      const [p] = JSON.parse(String(init.body)).polls
      return new Response(JSON.stringify({ answers: [{ id: p.id, status: 401, headers: {}, body: "{}" }] }))
    }) as unknown as typeof fetch
    const res = await liveMux("/auth/shape/live", fetcher)(poll("a"))
    expect([res.status, direct]).toEqual([401, 0])
  })

  // Regression: a rejection inside the response's reading settled no poll,
  // and the request stayed the one in flight for a set that never changed.
  it("fails every poll of a response cut off in its body", async () => {
    const cut = new Response(new ReadableStream({ start: (c) => c.error(new TypeError("cut")) }), { status: 200 })
    const mux = liveMux("/auth/shape/live", (async () => cut) as unknown as typeof fetch)
    await expect(mux(poll("a"))).rejects.toThrow("cut")
  })

  it("answers a status that carries no body", async () => {
    const g = gate()
    const mux = liveMux("/auth/shape/live", g.fetcher)
    const a = mux(poll("a"))
    await gathered()
    g.sent[0].answer([{ id: g.sent[0].ids[0], status: 204, headers: { "electric-offset": "0_1" }, body: "" }])
    expect((await a).status).toBe(204)
  })

  // Regression: every shape that began to listen sent the page's whole request
  // again, so one load of 120 had the gate judge 7,260 polls.
  describe("while a page opens its shapes", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
    const sizes = (g: ReturnType<typeof gate>) => g.sent.map((s) => s.ids.length)
    const reply = (s: Sent, table: string) =>
      s.answer([{ id: s.polls.find((p) => p.query.startsWith(`table=${table}&`))!.id, status: 200, headers: {}, body: "[]" }])

    it.each([
      { shapes: 40, gap: 0, requests: 1, polls: 40 },
      { shapes: 40, gap: 10, requests: 3, polls: 43 },
      { shapes: 120, gap: 10, requests: 5, polls: 277 },
      { shapes: 120, gap: 50, requests: 14, polls: 805 },
    ])("sends few requests for $shapes shapes $gap ms apart", async ({ shapes, gap, requests, polls }) => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      let settled = 0
      for (let i = 0; i < shapes; i++) {
        mux(poll(`t${i}`)).finally(() => settled++).catch(() => {})
        await pass(gap)
      }
      await pass(1000)
      expect(g.sent.at(-1)!.ids).toHaveLength(shapes)
      expect(g.sent.filter((s) => !s.aborted)).toHaveLength(1)
      expect({ requests: g.sent.length, polls: sizes(g).reduce((a, b) => a + b) }).toEqual({ requests, polls })
      // A request replaced is neither a poll's failure nor its answer.
      expect(settled).toBe(0)
    })

    it("holds no shape back more than half a second, though others keep coming", async () => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      const waiting = new Map<string, number>()
      for (let i = 0; i < 300; i++) {
        waiting.set(String(i + 1), performance.now())
        mux(poll(`t${i}`)).catch(() => {})
        await pass(20)
        for (const id of g.sent.at(-1)!.ids) waiting.delete(id)
        for (const asked of waiting.values()) expect(performance.now() - asked).toBeLessThanOrEqual(500)
      }
      expect(g.sent.length).toBeLessThan(15)
    })

    it("sends a shape opened on a quiet page at once", async () => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      for (const n of [1, 2, 3]) {
        mux(poll(`t${n}`)).catch(() => {})
        await pass(5)
        expect(g.sent.at(-1)!.ids).toHaveLength(n)
        await pass(1000)
      }
    })

    it("sends an answered shape's next poll at once, late or among shapes still opening", async () => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      const a = mux(poll("a"))
      for (const table of ["b", "c", "d"]) mux(poll(table)).catch(() => {})
      await pass(5)
      reply(g.sent[0], "a")
      await a
      mux(`${poll("a").replace("0_0", "5_0")}&handle=h&cursor=1`).catch(() => {})
      await pass(5)
      expect(sizes(g)).toEqual([4, 4])
      // A stream that took its time finds the others already sent.
      reply(g.sent[1], "b")
      await pass(50)
      expect(sizes(g)).toEqual([4, 4, 3])
      for (const table of ["e", "f"]) {
        mux(poll(table)).catch(() => {})
        await pass(10)
      }
      expect(sizes(g)).toEqual([4, 4, 3, 4])
      mux(`${poll("b").replace("0_0", "6_0")}&handle=h&cursor=2`).catch(() => {})
      await pass(5)
      expect(sizes(g)).toEqual([4, 4, 3, 4, 6])
    })

    // Regression: a shape answered and never polled again was remembered for
    // the page's life, its query with it.
    it("takes a shape answered long ago for a newcomer", async () => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      const a = mux(poll("a"))
      mux(poll("b")).catch(() => {})
      await pass(5)
      reply(g.sent[0], "a")
      await a
      await pass(2000)
      expect(vi.getTimerCount()).toBe(0)
      mux(poll("c")).catch(() => {})
      await pass(10)
      mux(poll("a")).catch(() => {})
      await pass(10)
      expect(sizes(g)).toEqual([2, 1, 2])
      await pass(100)
      expect(sizes(g)).toEqual([2, 1, 2, 3])
    })

    // The streams of a request that failed come back one by one, each at its
    // own backoff, while the server is least able to take them.
    it("gathers the retries of a request that failed", async () => {
      const g = gate()
      const mux = liveMux("/auth/shape/live", g.fetcher)
      const ask = (i: number) => mux(poll(`t${i}`)).catch(() => {})
      for (let i = 0; i < 40; i++) ask(i)
      await pass(5)
      g.sent[0].answer(g.sent[0].ids.map((id) => ({ id, status: 503, headers: {}, body: "" })))
      await pass(100)
      for (let i = 0; i < 40; i++) {
        ask(i)
        await pass(10)
      }
      await pass(1000)
      expect(sizes(g)).toEqual([40, 1, 2, 40])
    })
  })
})

describe("a client that batches its live polls", () => {
  it("syncs every shape through one request in flight, and delivers a change", async () => {
    const text = { type: "text" }
    const electric = fakeElectric({ schema: { note: { id: text }, item: { id: text }, tag: { id: text } }, rows: { note: [{ id: "n1" }] } })
    let direct = 0
    let flying = 0
    let most = 0
    const fetcher = (async (input: any, init: any) => {
      const url = String(input instanceof Request ? input.url : input)
      if (!url.endsWith("/electric/v1/live")) {
        if (url.includes("live=true")) direct++
        return electric.fetcher(input, init)
      }
      // The gate's route, as services/auth/live.ts answers it: the first
      // poll with data, the rest closed.
      most = Math.max(most, ++flying)
      const closing = new AbortController()
      init.signal.addEventListener("abort", () => { flying--; closing.abort() })
      const polls = JSON.parse(init.body).polls as { id: string; query: string }[]
      const first = await Promise.race(polls.map(async (p) => {
        const res = await electric.fetcher(`http://fake/electric/v1/shape?${p.query}`, { signal: closing.signal })
        return { id: p.id, status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() }
      }).map((answer) => answer.catch(() => new Promise<never>(() => {}))))
      closing.abort()
      flying--
      return new Response(JSON.stringify({ answers: [first] }))
    }) as typeof fetch
    const client = createMechaClient({
      tables: [{ id: "note", table: "note" }, { id: "item", table: "item" }, { id: "tag", table: "tag" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      batchLive: true,
      fetcher,
    })
    const readers = ["note", "item", "tag"].map((id) => client.collections[id].subscribeChanges(() => {}))
    await new Promise((r) => setTimeout(r, 100))
    expect(client.collections.note.get("n1")).toMatchObject({ id: "n1" })
    electric.push("item", { operation: "insert", value: { id: "i1" }, txid: 7 })
    await new Promise((r) => setTimeout(r, 100))
    expect(client.collections.item.get("i1")).toMatchObject({ id: "i1" })
    electric.push("note", { operation: "insert", value: { id: "n2" }, txid: 8 })
    await new Promise((r) => setTimeout(r, 100))
    expect(client.collections.note.get("n2")).toMatchObject({ id: "n2" })
    expect([direct, most]).toEqual([0, 1])
    for (const reader of readers) reader.unsubscribe()
  })
})
