import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { and, BTreeIndex, createCollection, createLiveQueryCollection, eq, or } from "@tanstack/db"
import { electricCollectionOptions } from "@tanstack/electric-db-collection"
import { WebLocksLeader } from "@tanstack/offline-transactions"
import { createMechaClient } from '../test/client.js'
import { type MechaClient, pageLeader, runsAlone, soleLeader } from './mecha-client.js'
import { fakeElectric } from "./fake-electric.js"
import { PUBLIC_WHERE } from "./public-where.js"

// Transport and delivery are exercised E2E against a live cluster (todo's
// verify walk); these cover the config-level contracts only.
describe("createMechaClient", () => {
  // Node's navigator has no onLine, which the outbox reads as offline: it
  // would hold every remote mutation and never send one.
  beforeEach(() => {
    Object.defineProperty(navigator, "onLine", { value: true, configurable: true })
  })
  afterEach(() => {
    delete (navigator as { onLine?: boolean }).onLine
  })
  const client = createMechaClient({
    tables: [{ id: "tasks", table: "task" }],
    electricUrl: "http://localhost:0/electric",
    crudUrl: "http://localhost:0/crud",
    authUrl: "http://localhost:0/auth",
  })

  it("delegates every shape and keeps a local table its own", async () => {
    const ids: string[] = []
    const owned = createMechaClient({
      tables: [
        { id: "plain", table: "plain" },
        { id: "local", table: "local", durability: "tab" },
        { id: "note", table: "note", access: { scope: "private", owner: "owner", shared: { via: "grant", on: "note_id", user: "user_id" } } },
        { id: "grant", table: "grant", access: { scope: "folder", parent: "note", on: "note_id" } },
      ],
      authUrl: "http://localhost:0/auth",
      createShapeCollection: ((options: any) => {
        ids.push(options.id)
        return createCollection(options)
      }) as typeof createCollection,
    })
    // A shared table is one shape like any other: the gate mints its reach.
    expect(ids).toEqual(["mecha:plain", "mecha:note", "mecha:grant"])
    expect(Object.keys(owned.collections)).toEqual(["plain", "local", "note", "grant"])
    await owned.ready
    await Promise.all(Object.values(owned.collections).map(c => c.cleanup()))
  })

  it("creates one collection per table", () => {
    expect(Object.keys(client.collections)).toEqual(["tasks"])
  })

  it("rejects writes to unknown table ids", () => {
    expect(() => client.insert("nope", [{ id: "x" }])).toThrow(/unknown table id/)
  })

  it("refuses inserts without a client-minted key — retries depend on it", () => {
    expect(() => client.insert("tasks", [{ title: "no id" }])).toThrow(/must mint 'id'/)
  })

  it("tracks a queued sync phase per key", () => {
    expect(client.syncPhase("tasks", "absent")).toBeUndefined()
  })

  // Shapes are the scarce resource: each open one holds a browser connection,
  // and HTTP/1.1 grants about six per origin. Constructing the client must
  // therefore open nothing — a collection stays idle until a region subscribes.
  it("opens no shape until something subscribes", () => {
    expect(client.collections.tasks.status).toBe("idle")
  })

  // And it must let go promptly: a shape held for the library's default idle
  // window (5 minutes) outlives the screen that opened it by long enough to
  // starve the next two screens.
  it("closes an idle shape within one navigation, not five minutes", () => {
    expect((client.collections.tasks as any).config.gcTime).toBe(5_000)
  })

  it("keeps a changes-only shape alive until every remote mutation is acknowledged", async () => {
    const electric = fakeElectric({
      schema: {
        task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } },
        blocker: { id: { type: "text" }, txid: { type: "int8" } },
      },
    })
    let txid = 0
    let blockerTxid = 0
    let refuse = false
    const changefeedReady = new Map<string, boolean>()
    let mutationBeforeChangefeed = false
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [
        { id: "task", table: "task", sync: "on-demand" },
        { id: "blocker", table: "blocker", sync: "on-demand" },
      ],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 200,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (!url.pathname.startsWith("/crud/")) {
          const response = await electric.fetcher(input, init)
          const table = url.searchParams.get("table")
          if (table && url.searchParams.get("live") !== "true") changefeedReady.set(table, true)
          return response
        }
        const table = url.pathname.split("/").at(-1)!
        mutationBeforeChangefeed ||= !changefeedReady.get(table)
        const method = init?.method ?? "GET"
        methods.push(`${table}:${method}`)
        if (refuse && table === "blocker") return Response.json({ message: "refused" }, { status: 409 })
        txid += 1
        const named = { headers: { "x-txid": String(txid) } }
        if (method === "DELETE") {
          const row = { id: "t1", title: "after", txid: String(txid) }
          electric.push("task", { operation: "delete", value: row, txid })
          return Response.json([row], named)
        }
        const body = JSON.parse(String(init?.body))
        if (table === "blocker") {
          blockerTxid = txid
          return Response.json([{ id: "b1", txid: String(txid) }], { status: 201, ...named })
        }
        const row = { id: "t1", title: body.title ?? "after", txid: String(txid) }
        electric.push("task", { operation: method === "POST" ? "insert" : "update", value: row, txid })
        return Response.json([row], { status: method === "POST" ? 201 : 200, ...named })
      }) as typeof fetch,
    })

    await remote.insert("task", [{ id: "t1", title: "before" }])
    await remote.update("task", [{ key: "t1", changes: { title: "after" } }])
    const blocked = remote.insert("blocker", [{ id: "b1" }])
    await vi.waitFor(() => expect(blockerTxid).toBeGreaterThan(0))
    const removed = remote.remove("task", ["t1"])
    await vi.waitFor(() => expect(remote.collections.task.status).toBe("cleaned-up"))
    changefeedReady.set("task", false)
    refuse = true
    // Observed as it is made: it is refused while the test still waits on
    // the rest, and a rejection nothing has handled yet is reported as one.
    const refused = expect(remote.insert("blocker", [{ id: "b2" }])).rejects.toThrow(/409/)
    electric.push("blocker", { operation: "insert", value: { id: "b1", txid: String(blockerTxid) }, txid: blockerTxid })
    await vi.waitFor(() => expect(methods).toContain("task:DELETE"))
    await blocked
    await removed
    await vi.waitFor(() => expect(remote.collections.task.status).toBe("cleaned-up"))
    await refused
    await vi.waitFor(() => expect(remote.collections.blocker.status).toBe("cleaned-up"))

    expect(methods).toEqual(["task:POST", "task:PATCH", "blocker:POST", "task:DELETE", "blocker:POST"])
    expect(mutationBeforeChangefeed).toBe(false)
    expect(electric.subsets).toEqual([])
    const requests = electric.requests.filter((url) => url.searchParams.get("table") === "task")
    expect(requests.length).toBeGreaterThan(0)
    expect(requests.every((url) => url.searchParams.get("log") === "changes_only")).toBe(true)
  }, 10_000)

  it("writes to a never-loaded on-demand table when Electric answers 204 or suppresses up-to-date", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const makeClient = (
      electric: ReturnType<typeof fakeElectric>,
      onInitial: (table: string) => Response | undefined,
      onChangefeedReady: (table: string) => void,
      onCrud: (table: string, method: string, init?: RequestInit) => Response | Promise<Response>,
    ) => createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 50,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (!url.pathname.startsWith("/crud/")) {
          const table = url.searchParams.get("table")
          if (table && url.searchParams.get("live") !== "true") {
            const custom = onInitial(table)
            onChangefeedReady(table)
            if (custom) return custom
          }
          return electric.fetcher(input, init)
        }
        return onCrud(url.pathname.split("/").at(-1)!, init?.method ?? "GET", init)
      }) as typeof fetch,
    })

    // 1. Electric answers 204 No Content: shape moves to live without ever calling markReady.
    {
      const electric = fakeElectric({ schema })
      let handshook = false
      let mutationBeforeChangefeed = false
      let readyAtCrud: boolean | undefined
      let txid = 0
      const remote = makeClient(
        electric,
        (table) => new Response(null, {
          status: 204,
          headers: {
            "electric-handle": `h-${table}`,
            "electric-offset": "0_0",
            "electric-schema": JSON.stringify(schema.task),
            "electric-cursor": "cursor-204",
          },
        }),
        () => { handshook = true },
        (_table, _method, init) => {
          mutationBeforeChangefeed ||= !handshook
          readyAtCrud = remote.collections.task.isReady()
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        },
      )
      expect(remote.collections.task.isReady()).toBe(false)
      await remote.insert("task", [{ id: "t-204", title: "first" }])
      expect(mutationBeforeChangefeed).toBe(false)
      expect(readyAtCrud).toBe(false)
      expect(electric.subsets).toEqual([])
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("cleaned-up"))
    }

    // 2. Electric replays an up-to-date cursor already recorded by UpToDateTracker, suppressing markReady.
    {
      const electric = fakeElectric({ schema })
      const replayHeaders = (table: string) => ({
        "content-type": "application/json",
        "electric-handle": `h-${table}`,
        "electric-offset": "0_0",
        "electric-schema": JSON.stringify(schema.task),
        "electric-cursor": "replay-1",
      })
      const upToDateBody = JSON.stringify([{ headers: { control: "up-to-date", global_last_seen_lsn: "0" } }])
      // Warm UpToDateTracker with cursor "replay-1".
      const primer = makeClient(
        electric,
        (table) => new Response(upToDateBody, { status: 200, headers: replayHeaders(table) }),
        () => {},
        () => Response.json([], { status: 201, headers: { "x-txid": "0" } }),
      )
      const stopPrimer = primer.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
      await vi.waitFor(() => expect(primer.collections.task.isReady()).toBe(true))
      stopPrimer.unsubscribe()
      await primer.collections.task.cleanup()

      let handshook = false
      let mutationBeforeChangefeed = false
      let readyAtCrud: boolean | undefined
      let txid = 0
      const remote = makeClient(
        electric,
        (table) => new Response(upToDateBody, { status: 200, headers: replayHeaders(table) }),
        () => { handshook = true },
        (_table, _method, init) => {
          mutationBeforeChangefeed ||= !handshook
          readyAtCrud = remote.collections.task.isReady()
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        },
      )
      expect(remote.collections.task.isReady()).toBe(false)
      await remote.insert("task", [{ id: "t-replay", title: "second" }])
      expect(mutationBeforeChangefeed).toBe(false)
      expect(readyAtCrud).toBe(false)
      expect(electric.subsets).toEqual([])
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("cleaned-up"))
    }
  }, 10_000)

  it("rejects loudly when the initial shape handshake fails fatally", async () => {
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 50,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          return Response.json([], { status: 201, headers: { "x-txid": "1" } })
        }
        return Response.json({ message: "forbidden" }, { status: 403 })
      }) as typeof fetch,
    })

    await expect(remote.insert("task", [{ id: "t1", title: "blocked" }])).rejects.toThrow()
    expect(methods).toEqual([])
  }, 10_000)

  it("does not release on-demand writes on a 200 HTML page or missing Electric headers", async () => {
    for (const answer of [
      () => new Response("<html>proxy error</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => new Response("[]", { status: 200, headers: { "content-type": "application/json" } }),
    ]) {
      const methods: string[] = []
      const remote = createMechaClient({
        tables: [{ id: "task", table: "task", sync: "on-demand" }],
        electricUrl: "http://fake/electric",
        crudUrl: "http://fake/crud",
        authUrl: "http://fake/auth",
        shapeIdleMs: 50,
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          if (url.pathname.endsWith("/auth/shape")) {
            return Response.json({ token: "t", where: "table task", expires_in: 900 })
          }
          if (url.pathname.startsWith("/crud/")) {
            methods.push(init?.method ?? "GET")
            return Response.json([], { status: 201, headers: { "x-txid": "1" } })
          }
          return answer()
        }) as typeof fetch,
      })
      await expect(remote.insert("task", [{ id: "t1", title: "blocked" }])).rejects.toThrow()
      expect(methods).toEqual([])
    }
  }, 10_000)

  it("waits for the main on-demand handshake even after loadSubset marks the collection ready", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema, rows: { task: [{ id: "seed", title: "seeded", txid: "1" }] } })
    let releaseHandshake!: () => void
    const handshakeGate = new Promise<void>((resolve) => { releaseHandshake = resolve })
    let handshakeReleased = false
    let txid = 1
    const posts: string[] = []
    let postBeforeHandshake = false
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 500,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          posts.push(init?.method ?? "GET")
          postBeforeHandshake ||= !handshakeReleased
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        const isSubset = [...url.searchParams.keys()].some((k) => k.startsWith("subset__"))
        if (!isSubset && url.searchParams.get("live") !== "true") {
          await handshakeGate
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const view = createLiveQueryCollection({
      query: (q) => q.from({ row: remote.collections.task }).where(({ row }) => eq(row.id, "seed")),
    })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
    try {
      await vi.waitFor(() => expect(remote.collections.task.isReady()).toBe(true))

      const insert = remote.insert("task", [{ id: "t-after-subset", title: "queued" }])
      await new Promise((r) => setTimeout(r, 50))
      expect(posts).toEqual([])

      handshakeReleased = true
      releaseHandshake()
      await insert
      expect(posts).toEqual(["POST"])
      expect(postBeforeHandshake).toBe(false)
    } finally {
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  // Electric 1.8.1 tags the rows of a subset asked at `now` without the shape's
  // handle, so no move-out finds them: a reader who lost a row, by its deletion
  // or by losing its reach, went on seeing it until something wrote to it.
  it.each(["a first load", "a shape dropped before its first rows"])("a move-out takes away a row loaded by %s", async (start) => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" } } }
    const electric = fakeElectric({ schema, reached: ["task"], rows: { task: [{ id: "a", title: "due" }, { id: "b", title: "due" }] } })
    let drop = start === "a shape dropped before its first rows"
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        // A network's delay: the subset is asked before the stream has a position.
        await new Promise((resolve) => setTimeout(resolve, 20))
        init?.signal?.throwIfAborted()
        if (drop && String(input).includes("subset__")) {
          drop = false
          electric.rotate("task")
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })
    const view = createLiveQueryCollection({
      query: (q) => q.from({ row: remote.collections.task }).where(({ row }) => eq(row.title, "due")),
    })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
    const shown = () => view.toArray.map((row: any) => row.id).sort()
    try {
      await vi.waitFor(() => expect(shown()).toEqual(["a", "b"]))
      electric.moveOut("task", "b", 7)
      await vi.waitFor(() => expect(shown()).toEqual(["a"]))
    } finally {
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  })

  it("asks no subset without a position while a dropped shape starts again", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" } } }
    const electric = fakeElectric({ schema, reached: ["task"], rows: { task: [{ id: "a", title: "due" }, { id: "b", title: "late" }] } })
    const asked: { offset: string | null; live: string | null; subset: boolean }[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const { searchParams: p } = new URL(String(input))
        asked.push({ offset: p.get("offset"), live: p.get("live"), subset: p.has("subset__where") })
        await new Promise((resolve) => setTimeout(resolve, 20))
        init?.signal?.throwIfAborted()
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })
    const open = (title: string) => {
      const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }).where(({ row }) => eq(row.title, title)) })
      const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
      return { ids: () => view.toArray.map((row: any) => row.id), close: () => { sub.unsubscribe(); return view.cleanup() } }
    }
    const due = open("due")
    let late: ReturnType<typeof open> | undefined
    try {
      await vi.waitFor(() => expect(due.ids()).toEqual(["a"]))
      await vi.waitFor(() => expect(asked.at(-1)).toEqual({ offset: "0_0", live: "true", subset: false }))
      electric.rotate("task")
      await vi.waitFor(() => expect(asked.at(-1)!.offset).toBe("-1"), { interval: 1 })
      late = open("late")
      await vi.waitFor(() => expect(late!.ids()).toEqual(["b"]))
      expect(electric.subsets.map(({ url }) => url.searchParams.get("offset"))).not.toContain("-1")
    } finally {
      await late?.close()
      await due.close()
      await remote.collections.task.cleanup()
    }
  })

  it("asks a table's position before its first subset only where a move-out can name its rows", async () => {
    const schema = { task: { id: { type: "text" } }, plain: { id: { type: "text" } } }
    const electric = fakeElectric({ schema, reached: ["task"], rows: { task: [{ id: "a" }], plain: [{ id: "a" }] } })
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }, { id: "plain", table: "plain", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        await new Promise((resolve) => setTimeout(resolve, 20))
        init?.signal?.throwIfAborted()
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })
    for (const table of ["task", "plain"]) {
      const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections[table] }).where(({ row }) => eq(row.id, "a")) })
      const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
      await vi.waitFor(() => expect(view.toArray).toHaveLength(1))
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections[table].cleanup()
    }
    const first = (table: string) => electric.requests.find((url) => url.searchParams.get("table") === table)!
    expect(first("task").searchParams.has("subset__where")).toBe(false)
    expect(first("plain").searchParams.has("subset__where")).toBe(true)
    expect(electric.subsets.map(({ table, url }) => [table, url.searchParams.get("offset")])).toEqual([["task", "0_0"], ["plain", "now"]])
  })

  it("does not settle an on-demand handshake on a must-refetch control response", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let initialCalls = 0
    let txid = 0
    const posts: number[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 50,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          posts.push(initialCalls)
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") !== "true") {
          initialCalls += 1
          if (initialCalls === 1) {
            return new Response(JSON.stringify([{ headers: { control: "must-refetch" } }]), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "electric-handle": "h-task",
                "electric-offset": "0_0",
                "electric-schema": JSON.stringify(schema.task),
              },
            })
          }
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    await remote.insert("task", [{ id: "t-refetch", title: "after refetch" }])
    expect(initialCalls).toBeGreaterThanOrEqual(2)
    expect(posts).toEqual([2])
  }, 10_000)

  it("rejects eager writes loudly when /auth/shape fails before fetchClient runs", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ error: "bad gateway" }, { status: 502 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          return Response.json([], { status: 201, headers: { "x-txid": "1" } })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    await expect(remote.insert("task", [{ id: "t-auth-fail", title: "blocked" }])).rejects.toThrow()
    expect(methods).toEqual([])
    await remote.collections.task.cleanup()
  }, 10_000)

  it("restarts a failed stream on the next write without wedging (idle before gcTime, active subscriber, and post-settlement death)", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    for (const withSubscriber of [false, true]) {
      const electric = fakeElectric({ schema })
      let failShape = true
      let txid = 0
      const methods: string[] = []
      const remote = createMechaClient({
        tables: [{ id: "task", table: "task", sync: "on-demand" }],
        electricUrl: "http://fake/electric",
        crudUrl: "http://fake/crud",
        authUrl: "http://fake/auth",
        shapeIdleMs: 5000,
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          if (url.pathname.endsWith("/auth/shape")) {
            return Response.json({ token: "t", where: "table task", expires_in: 900 })
          }
          if (url.pathname.startsWith("/crud/")) {
            methods.push(init?.method ?? "GET")
            txid += 1
            const body = JSON.parse(String(init?.body))
            const row = { id: body.id, title: body.title, txid: String(txid) }
            electric.push("task", { operation: "insert", value: row, txid })
            return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
          }
          if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
          return electric.fetcher(input, init)
        }) as typeof fetch,
      })

      const sub = withSubscriber ? remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false }) : undefined
      try {
        await expect(remote.insert("task", [{ id: "t-fail", title: "nope" }])).rejects.toThrow()
        expect(methods).toEqual([])
        expect(remote.collections.task.status).toBe("error")

        failShape = false
        await remote.insert("task", [{ id: "t-recover", title: "ok" }])
        expect(methods).toEqual(["POST"])
      } finally {
        sub?.unsubscribe()
        await remote.collections.task.cleanup()
      }
    }

    // Active live query dependent while status === "error": recover via reload().
    {
      const electric = fakeElectric({ schema })
      let failShape = true
      let txid = 0
      const methods: string[] = []
      const remote = createMechaClient({
        tables: [{ id: "task", table: "task", sync: "on-demand" }],
        electricUrl: "http://fake/electric",
        crudUrl: "http://fake/crud",
        authUrl: "http://fake/auth",
        shapeIdleMs: 5000,
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          if (url.pathname.endsWith("/auth/shape")) {
            return Response.json({ token: "t", where: "table task", expires_in: 900 })
          }
          if (url.pathname.startsWith("/crud/")) {
            methods.push(init?.method ?? "GET")
            txid += 1
            const body = JSON.parse(String(init?.body))
            const row = { id: body.id, title: body.title, txid: String(txid) }
            electric.push("task", { operation: "insert", value: row, txid })
            return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
          }
          if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
          return electric.fetcher(input, init)
        }) as typeof fetch,
      })

      const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }) })
      const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
      try {
        await vi.waitFor(() => expect(remote.collections.task.status).toBe("error"))
        await expect(remote.insert("task", [{ id: "t-fail", title: "nope" }])).rejects.toThrow()
        expect(methods).toEqual([])

        failShape = false
        await remote.insert("task", [{ id: "t-recover-lq", title: "ok" }])
        expect(methods).toEqual(["POST"])
        expect(remote.collections.task.status).toBe("ready")
        expect(remote.collections.task.get("t-recover-lq")).toMatchObject({ id: "t-recover-lq", title: "ok" })
        await (view as any).reload()
        expect(view.toArray.some((r: any) => r.id === "t-recover-lq")).toBe(true)
      } finally {
        sub.unsubscribe()
        await view.cleanup()
        await remote.collections.task.cleanup()
      }
    }

    // Post-settlement stream death: first write succeeds, live poll dies with 403, next write restarts and succeeds.
    {
      const electric = fakeElectric({ schema })
      let failLiveOnce = true
      let txid = 0
      const methods: string[] = []
      const remote = createMechaClient({
        tables: [{ id: "task", table: "task", sync: "on-demand" }],
        electricUrl: "http://fake/electric",
        crudUrl: "http://fake/crud",
        authUrl: "http://fake/auth",
        shapeIdleMs: 5000,
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          if (url.pathname.endsWith("/auth/shape")) {
            return Response.json({ token: "t", where: "table task", expires_in: 900 })
          }
          if (url.pathname.startsWith("/crud/")) {
            methods.push(init?.method ?? "GET")
            txid += 1
            const body = JSON.parse(String(init?.body))
            const row = { id: body.id, title: body.title, txid: String(txid) }
            electric.push("task", { operation: "insert", value: row, txid })
            return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
          }
          if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
            failLiveOnce = false
            return Response.json({ message: "forbidden" }, { status: 403 })
          }
          return electric.fetcher(input, init)
        }) as typeof fetch,
      })

      const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
      try {
        await remote.insert("task", [{ id: "t-before-die", title: "first" }])
        expect(methods).toEqual(["POST"])
        // Wait briefly for the live poll 403 to trip onError and mark the feed failed.
        await new Promise((r) => setTimeout(r, 50))
        expect(remote.collections.task.status).toBe("ready")
        await remote.insert("task", [{ id: "t-after-die", title: "second" }])
        expect(methods).toEqual(["POST", "POST"])
      } finally {
        sub.unsubscribe()
        await remote.collections.task.cleanup()
      }
    }
  }, 10_000)

  it("does not deadlock an eager offline write when Electric responds before snapshotStore.load finishes", async () => {
    const schema = { supplier_bank_account: { id: { type: "text" }, label: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    const methods: string[] = []
    let txid = 0
    const remote = createMechaClient({
      tables: [{ id: "supplier_bank_account", table: "supplier_bank_account" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      snapshots: {
        load: async () => {
          await new Promise((r) => setTimeout(r, 30))
          return { rows: [], ready: false }
        },
        applyBatch: async () => {},
        truncate: async () => {},
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table supplier_bank_account", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, label: body.label, txid: String(txid) }
          electric.push("supplier_bank_account", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    try {
      await remote.insert("supplier_bank_account", [{ id: "acc-1", label: "Main" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(remote.collections.supplier_bank_account.status).toBe("ready"))
      expect(remote.collections.supplier_bank_account.get("acc-1")).toMatchObject({ id: "acc-1", label: "Main", $hasPendingWrites: false })
    } finally {
      await remote.collections.supplier_bank_account.cleanup()
    }
  }, 10_000)

  it("does not deadlock an eager checkpointed write when an optimistic transaction is persisting during initial sync", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    const methods: string[] = []
    let txid = 0
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", checkpoint: true, access: { scope: "public" } }],
      onPublicChange: () => {},
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    try {
      await remote.insert("task", [{ id: "t-ckpt", title: "ok" }])
      expect(methods).toEqual(["POST"])
      expect(remote.collections.task.status).toBe("ready")
      expect(remote.collections.task.get("t-ckpt")).toMatchObject({ id: "t-ckpt", title: "ok", $hasPendingWrites: false })
    } finally {
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("does not deadlock an eager write when Electric suppresses up-to-date in replay mode", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const makeClient = (
      electric: ReturnType<typeof fakeElectric>,
      onCrud: (init?: RequestInit) => Response,
    ) => createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          return onCrud(init)
        }
        if (url.searchParams.get("live") !== "true") {
          return new Response(JSON.stringify([{ headers: { control: "up-to-date", global_last_seen_lsn: "0" } }]), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "electric-handle": "h-task",
              "electric-offset": "0_0",
              "electric-schema": JSON.stringify(schema.task),
              "electric-cursor": "replay-eager-1",
            },
          })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const primerElectric = fakeElectric({ schema })
    const primer = makeClient(primerElectric, () => Response.json([], { status: 201, headers: { "x-txid": "0" } }))
    const stopPrimer = primer.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    await vi.waitFor(() => expect(primer.collections.task.isReady()).toBe(true))
    stopPrimer.unsubscribe()
    await primer.collections.task.cleanup()

    const electric = fakeElectric({ schema })
    const methods: string[] = []
    let txid = 0
    const remote = makeClient(electric, (init) => {
      methods.push(init?.method ?? "GET")
      txid += 1
      const body = JSON.parse(String(init?.body))
      const row = { id: body.id, title: body.title, txid: String(txid) }
      electric.push("task", { operation: "insert", value: row, txid })
      return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
    })

    try {
      await remote.insert("task", [{ id: "t-eager-replay", title: "ok" }])
      expect(methods).toEqual(["POST"])
    } finally {
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("rejects a write if the account changes while recovering an errored collection", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let activeSubject = "user-a"
    let failShape = true
    let gateStarted!: () => void
    const recoveryStarted = new Promise<void>((resolve) => { gateStarted = resolve })
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => { releaseGate = resolve })
    let gated = false
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      subject: () => activeSubject,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          return Response.json([], { status: 201, headers: { "x-txid": "1" } })
        }
        if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
        if (!gated) {
          gated = true
          gateStarted()
          await gate
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }) })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
    try {
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("error"))
      failShape = false
      const pending = remote.insert("task", [{ id: "t-switch", title: "old-user" }])
      await recoveryStarted
      activeSubject = "user-b"
      releaseGate()
      await expect(pending).rejects.toThrow(/account changed while recovering/)
      expect(methods).toEqual([])
    } finally {
      releaseGate()
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("propagates collection.reload() rejection to mutationLease when restarting a failed stream", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failLiveOnce = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-before-reload-err", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      expect(remote.collections.task.status).toBe("ready")
      ;(remote.collections.task as any).reload = () => Promise.reject(new Error("reload refused"))
      await expect(remote.insert("task", [{ id: "t-reload-err", title: "nope" }])).rejects.toThrow(/reload refused/)
      expect(methods).toEqual(["POST"])
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("recovers an errored eager collection with an active live query even when replay mode suppresses up-to-date", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const upToDateResponse = () => new Response(JSON.stringify([{ headers: { control: "up-to-date", global_last_seen_lsn: "0" } }]), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "electric-handle": "h-task",
        "electric-offset": "0_0",
        "electric-schema": JSON.stringify(schema.task),
        "electric-cursor": "replay-reload-1",
      },
    })
    const primerElectric = fakeElectric({ schema })
    const primer = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.searchParams.get("live") !== "true") return upToDateResponse()
        return primerElectric.fetcher(input, init)
      }) as typeof fetch,
    })
    const stopPrimer = primer.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    await vi.waitFor(() => expect(primer.collections.task.isReady()).toBe(true))
    stopPrimer.unsubscribe()
    await primer.collections.task.cleanup()

    const electric = fakeElectric({ schema })
    let failShape = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
        if (url.searchParams.get("live") !== "true") return upToDateResponse()
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }) })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
    try {
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("error"))
      failShape = false
      await remote.insert("task", [{ id: "t-replay-recover", title: "ok" }])
      expect(methods).toEqual(["POST"])
      expect(remote.collections.task.status).toBe("ready")
    } finally {
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("marks the stream failed and recovers when a fetcher aborts a live poll independently of teardown", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let abortOnce = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && abortOnce) {
          abortOnce = false
          throw new DOMException("request deadline", "AbortError")
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-before-abort", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(abortOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      await remote.insert("task", [{ id: "t-after-abort", title: "second" }])
      expect(methods).toEqual(["POST", "POST"])
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("does not dispatch a CRUD write if the account changes while mutationLease restarts a dead stream", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let activeSubject = "user-a"
    let failLiveOnce = true
    let gateStarted!: () => void
    const restartStarted = new Promise<void>((resolve) => { gateStarted = resolve })
    let releaseGate!: () => void
    const gate = new Promise<void>((resolve) => { releaseGate = resolve })
    let gated = false
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      subject: () => activeSubject,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        if (!failLiveOnce && url.searchParams.get("live") !== "true" && !gated) {
          gated = true
          gateStarted()
          await gate
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-before-switch", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      expect(remote.collections.task.status).toBe("ready")

      const second = remote.insert("task", [{ id: "t-after-switch", title: "old" }])
      await restartStarted
      activeSubject = "user-b"
      releaseGate()
      await expect(second).rejects.toThrow(/account changed while preparing mutation acknowledgement/)
      expect(methods).toEqual(["POST"])
    } finally {
      releaseGate()
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  // Regression: the outbox doubles its wait at every failure and only the
  // browser's own `online` woke it, so a server gone for minutes got its
  // queued writes up to 78 s after it was back.
  describe("a server back after an outage", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] })
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms)
    /** The clock runs until `done`, for `within` at most. */
    const until = async (done: () => boolean, within = 60_000) => {
      for (const end = Date.now() + within; !done(); await pass(10)) {
        if (Date.now() >= end) throw new Error(`not within ${within} ms`)
      }
    }
    const settled = async (work: Promise<unknown>) => {
      let over = false
      const seen = work.finally(() => { over = true })
      // The clock may give up on it first, and then nobody awaits it.
      seen.catch(() => {})
      await until(() => over)
      await seen
    }

    /** A client whose tables' first live reads failed and whose next are held,
     * unless they stay down, and whose writes `answer` decides, by their
     * number from 1. The `slow` table's first read fails only at `timeout`. */
    const outage = async (answer: (n: number) => Promise<boolean> | boolean, tables = ["task"], liveStaysDown = false, slow?: string, hangs = false) => {
      let timeout!: () => void
      const timedOut = new Promise<void>((resolve) => { timeout = resolve })
      const columns = { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } }
      const electric = fakeElectric({ schema: Object.fromEntries(tables.map((t) => [t, columns])) })
      let limit = 0
      const kept = new Map<string, string>()
      const posts: number[] = []
      const failed = new Set<string>()
      const remote = createMechaClient({
        tables: tables.map((t) => ({ id: t, table: t, sync: "on-demand" as const })),
        electricUrl: "http://fake/electric",
        crudUrl: "http://fake/crud",
        authUrl: "http://fake/auth",
        shapeIdleMs: 60_000,
        // Without storage the client sends its writes directly, with no outbox.
        storage: {
          get: (key) => Promise.resolve(kept.get(key) ?? null),
          set: (key, value) => Promise.resolve(void kept.set(key, value)),
          delete: (key) => Promise.resolve(void kept.delete(key)),
          keys: () => Promise.resolve([...kept.keys()]),
          clear: () => Promise.resolve(kept.clear()),
        },
        // A client with a snapshot store sends its own: the others here hold the lock.
        snapshots: { load: async () => ({ ready: false, rows: [] }), applyBatch: async () => {}, truncate: async () => {} },
        fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          if (url.pathname.endsWith("/auth/shape")) {
            return Response.json({ token: "t", where: "true", expires_in: 900 })
          }
          if (url.pathname.startsWith("/crud/")) {
            const n = posts.push(Date.now())
            if (!await answer(n)) throw new TypeError("Failed to fetch")
            const body = JSON.parse(String(init?.body))
            const row = { id: body.id, title: body.title, txid: "100" }
            electric.push("task", { operation: "insert", value: row, txid: 100 })
            return Response.json([row], { status: 201, headers: { "x-txid": "100" } })
          }
          const table = url.searchParams.get("table")!
          if (url.searchParams.get("live") === "true" && !failed.has(table) || (liveStaysDown && url.searchParams.get("live") === "true" && posts.length < 4)) {
            failed.add(table)
            if (table === slow) await timedOut
            if (hangs) await new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))))
            throw new TypeError("Failed to fetch")
          }
          return electric.fetcher(input, init)
        }) as typeof fetch,
      })
      const subs = tables.map((t) => remote.collections[t].subscribeChanges(() => {}, { includeInitialState: false }))
      await until(() => failed.size === tables.length)
      return {
        posts,
        insert: (id = "queued") => remote.insert("task", [{ id, title: id }]),
        timeout,
        /** The table's next live read fails. */
        drop: (table: string) => failed.delete(table),
        /** Another read of the table, which is answered. */
        read: () => (remote.collections.task as any)._sync.loadSubset({ limit: ++limit }),
        /** The table's held read answers: the server is heard from again. */
        back: (table = "task") => electric.push(table, { operation: "insert", value: { id: "other", title: "other", txid: "1" }, txid: 1 }),
        close: async () => {
          for (const sub of subs) sub.unsubscribe()
          await Promise.all(tables.map((t) => remote.collections[t].cleanup()))
          remote.dispose()
        },
      }
    }

    it("is sent the queued writes at once, and soon again if it was not ready", async () => {
      const t = await outage((n) => n > 4)
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        const heard = Date.now()
        t.back()
        await settled(written)
        expect(t.posts.length).toBe(5)
        expect(t.posts[3] - heard).toBeLessThan(1000)
        expect(t.posts[4] - t.posts[3]).toBeLessThan(2000)
      } finally {
        await t.close()
      }
    })

    // Regression: each table's return sent the queue again, so a page of many
    // met a write service still starting with a burst.
    it("is sent the queue once, however many tables hear from it", async () => {
      const tables = ["task", "note", "list", "member"]
      const t = await outage((n) => n > 5, tables)
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        for (const table of tables.slice(0, 3)) {
          t.back(table)
          await pass(100)
        }
        expect(t.posts.length).toBe(4)
        // The last is heard from after the first retry failed as well.
        await until(() => t.posts.length === 5, 3000)
        t.back("member")
        await settled(written)
        expect(t.posts[4] - t.posts[3]).toBeGreaterThan(900)
        expect(t.posts[5] - t.posts[4]).toBeGreaterThan(1900)
      } finally {
        await t.close()
      }
    })

    // Regression: a return heard late in a long wait left the count of failures
    // as it was, so one more failure waited longer still.
    it("is tried again soon when it was heard from just before a try that failed", async () => {
      const t = await outage((n) => n > 4)
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        await pass(3300)
        t.back()
        await settled(written)
        expect(t.posts.length).toBe(5)
        expect(t.posts[4] - t.posts[3]).toBeLessThan(2000)
      } finally {
        await t.close()
      }
    })

    // Regression: a server that takes requests and answers none fails no read;
    // Electric gives up on a live one itself, which looked like our cancelling.
    it("is back from an outage in which its live reads were only given up on", async () => {
      let up = false
      const t = await outage(() => up, ["task"], false, undefined, true)
      try {
        const written = t.insert()
        await pass(46_000)
        up = true
        const heard = Date.now()
        t.back()
        await settled(written)
        expect(t.posts.at(-1)! - heard).toBeLessThan(1000)
      } finally {
        await t.close()
      }
    })

    // Regression: a read asked during the outage and failing after its end
    // began another, whose end sent the queue again.
    it("is not gone again when a read from before its return fails late", async () => {
      const t = await outage((n) => n > 5, ["task", "note"], false, "note")
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        t.back()
        await until(() => t.posts.length === 4, 1000)
        t.timeout()
        await until(() => t.posts.length === 5, 3000)
        t.back("note")
        await settled(written)
        expect(t.posts[5] - t.posts[4]).toBeGreaterThan(1900)
      } finally {
        await t.close()
      }
    })

    // Regression: that late failure still counted as an outage of its stream,
    // whose end sent the queue once any other stream had failed anew.
    it("is not back by a stream that failed before its return, while another is down", async () => {
      const t = await outage((n) => n > 5, ["task", "note"], false, "note")
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        t.back()
        await until(() => t.posts.length === 4, 1000)
        t.timeout()
        t.drop("task")
        t.back()
        await until(() => t.posts.length === 5, 3000)
        t.back("note")
        await settled(written)
        expect(t.posts[5] - t.posts[4]).toBeGreaterThan(1900)
      } finally {
        await t.close()
      }
    })

    // Regression: the wait for the write in flight took in the ones after it,
    // and one of those failing on its own account was sent again at once.
    it("hurries the write in flight at its return, not the one after it", async () => {
      let land!: () => void
      const landed = new Promise<boolean>((resolve) => { land = () => resolve(true) })
      const t = await outage((n) => n === 3 ? landed : n > 4)
      try {
        const written = Promise.all([t.insert(), t.insert("second")])
        await until(() => t.posts.length === 3, 8000)
        t.back()
        await pass(200)
        land()
        await settled(written)
        expect(t.posts.length).toBe(5)
        expect(t.posts[4] - t.posts[3]).toBeGreaterThan(900)
      } finally {
        await t.close()
      }
    })

    // Regression: a page's other reads answering between the failures of its
    // live ones looked like a return each time.
    it("is not taken for back while live reads still fail beside others that answer", async () => {
      const t = await outage((n) => n > 3, ["task"], true)
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        const failedAt = Date.now()
        const reads = setInterval(() => void t.read(), 250)
        await settled(written)
        clearInterval(reads)
        expect(t.posts.length).toBe(4)
        expect(t.posts[3] - failedAt).toBeGreaterThan(3500)
      } finally {
        await t.close()
      }
    })

    it("is sent again the write that was still failing as it came back", async () => {
      let fail!: () => void
      const hung = new Promise<boolean>((resolve) => { fail = () => resolve(false) })
      const t = await outage((n) => n === 3 ? hung : n > 3)
      try {
        const written = t.insert()
        await until(() => t.posts.length === 3, 8000)
        t.back()
        await pass(200)
        const failedAt = Date.now()
        fail()
        await settled(written)
        expect(t.posts.length).toBe(4)
        expect(t.posts[3] - failedAt).toBeLessThan(1000)
      } finally {
        await t.close()
      }
    })
  })

  it("routes replay-suppressed eager recovery readiness through snapshotStore hydration", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const replayHeaders = {
      "content-type": "application/json",
      "electric-handle": "h-task",
      "electric-offset": "0_0",
      "electric-schema": JSON.stringify(schema.task),
      "electric-cursor": "replay-snap-reload-1",
    }
    const primerElectric = fakeElectric({ schema })
    const primer = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.searchParams.get("live") !== "true") {
          return new Response(JSON.stringify([{ headers: { control: "up-to-date", global_last_seen_lsn: "0" } }]), {
            status: 200,
            headers: replayHeaders,
          })
        }
        return primerElectric.fetcher(input, init)
      }) as typeof fetch,
    })
    const stopPrimer = primer.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    await vi.waitFor(() => expect(primer.collections.task.isReady()).toBe(true))
    stopPrimer.unsubscribe()
    await primer.collections.task.cleanup()

    const electric = fakeElectric({ schema })
    let failShape = true
    let loadCount = 0
    let snapshotLoadFinished = false
    let snapshotReadyBeforeLoad = false
    let markedReady = false
    let txid = 1
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      snapshots: {
        load: async () => {
          loadCount += 1
          if (loadCount >= 2) {
            snapshotLoadFinished = false
            await new Promise((r) => setTimeout(r, 40))
            snapshotLoadFinished = true
          }
          return { rows: [], ready: false }
        },
        applyBatch: async (_shapeId, _subject, _ops, ready) => {
          if (ready) markedReady = true
        },
        truncate: async () => {},
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
        if (url.searchParams.get("live") !== "true") {
          return new Response(JSON.stringify([
            {
              key: '"public"."task"/"existing"',
              value: { id: "existing", title: "from-server", txid: "1" },
              headers: { operation: "insert", relation: ["public", "task"], txids: [1] },
            },
            { headers: { control: "up-to-date", global_last_seen_lsn: "1" } },
          ]), { status: 200, headers: replayHeaders })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }) })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: true })
    const stopReady = remote.collections.task.once("status:ready", () => {
      if (!snapshotLoadFinished) snapshotReadyBeforeLoad = true
    })
    try {
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("error"))
      failShape = false
      await remote.insert("task", [{ id: "t-snap-replay", title: "new" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(markedReady).toBe(true))
      expect(remote.collections.task.status).toBe("ready")
      expect(snapshotReadyBeforeLoad).toBe(false)
    } finally {
      stopReady()
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("recovers an errored on-demand collection with an active dependent when Electric answers 204", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failShape = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
        if (url.searchParams.get("live") !== "true") {
          return new Response(null, {
            status: 204,
            headers: {
              "electric-handle": "h-task",
              "electric-offset": "0_0",
              "electric-schema": JSON.stringify(schema.task),
              "electric-cursor": "cursor-204-recover",
            },
          })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const view = createLiveQueryCollection({ query: (q) => q.from({ row: remote.collections.task }) })
    const sub = view.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await vi.waitFor(() => expect(remote.collections.task.status).toBe("error"))
      failShape = false
      await remote.insert("task", [{ id: "t-204-recover", title: "ok" }])
      expect(methods).toEqual(["POST"])
      expect(remote.collections.task.status).toBe("ready")
    } finally {
      sub.unsubscribe()
      await view.cleanup()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("serializes concurrent writes behind an in-flight collection cleanup recovery", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failShape = true
    let txid = 0
    const postedIds: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          txid += 1
          const body = JSON.parse(String(init?.body))
          postedIds.push(body.id)
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (failShape) return Response.json({ message: "forbidden" }, { status: 403 })
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    try {
      await expect(remote.insert("task", [{ id: "t-fail", title: "nope" }])).rejects.toThrow()
      expect(remote.collections.task.status).toBe("error")

      failShape = false
      const first = remote.insert("task", [{ id: "t-first", title: "1" }])
      const second = remote.insert("task", [{ id: "t-second", title: "2" }])
      await Promise.all([first, second])
      expect(postedIds).toEqual(["t-first", "t-second"])
      expect(remote.collections.task.get("t-first")).toMatchObject({ id: "t-first", title: "1" })
      expect(remote.collections.task.get("t-second")).toMatchObject({ id: "t-second", title: "2" })
    } finally {
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("completes reload and clears problems when a previously ready on-demand stream recovers via 204", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failLiveOnce = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        if (!failLiveOnce && url.searchParams.get("live") !== "true") {
          return new Response(null, {
            status: 204,
            headers: {
              "electric-handle": "h-task",
              "electric-offset": "0_1",
              "electric-schema": JSON.stringify(schema.task),
              "electric-cursor": "cursor-204-ready-reload",
            },
          })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-ready-first", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      expect(remote.collections.task.status).toBe("ready")

      await remote.insert("task", [{ id: "t-ready-204", title: "second" }])
      expect(methods).toEqual(["POST", "POST"])
      await vi.waitFor(() => expect((remote.collections.task as any)._lifecycle.reloading).toBe(false))
      expect((remote.collections.task as any)._lifecycle.problems.error).toBeNull()
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("waits for an asynchronously completed collection.reload() and its replacement handshake", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failLiveOnce = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-async-first", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      expect(remote.collections.task.status).toBe("ready")

      const origReload = (remote.collections.task as any).reload.bind(remote.collections.task)
      ;(remote.collections.task as any).reload = async () => {
        await new Promise((r) => setTimeout(r, 25))
        return origReload()
      }
      await remote.insert("task", [{ id: "t-async-reload", title: "second" }])
      expect(methods).toEqual(["POST", "POST"])
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("rejects loudly when an asynchronous collection.reload() resolves without replacing a failed changefeed", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    let failLiveOnce = true
    let txid = 0
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && url.searchParams.get("offset") === "0_1" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await remote.insert("task", [{ id: "t-still-first", title: "first" }])
      expect(methods).toEqual(["POST"])
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))
      expect(remote.collections.task.status).toBe("ready")

      ;(remote.collections.task as any).reload = async () => {
        await new Promise((r) => setTimeout(r, 10))
      }
      await expect(remote.insert("task", [{ id: "t-still-failed", title: "nope" }])).rejects.toThrow(/403|forbidden/i)
      expect(methods).toEqual(["POST"])
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("settles an on-demand publicCheckpoint feed without waiting for an Electric handshake", async () => {
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task", sync: "on-demand", checkpoint: true, access: { scope: "public" } }],
      publicCheckpoint: { task: { rows: [], generation: 0, receipts: [] } },
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          return Response.json([], { status: 201, headers: { "x-txid": "1" } })
        }
        throw new Error(`unexpected fetch: ${url}`)
      }) as typeof fetch,
    })

    try {
      await remote.insert("task", [{ id: "t-ckpt-od", title: "replay" }])
      expect(methods).toEqual(["POST"])
    } finally {
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("skips stale cold-boot snapshot rehydration when reloading a retained eager collection", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema, rows: { task: [{ id: "r1", title: "fresh", txid: "2" }] } })
    let loadCalls = 0
    let failLiveOnce = true
    let txid = 2
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      snapshots: {
        load: async () => {
          loadCalls += 1
          if (loadCalls === 1) return { ready: false, rows: [] }
          return {
            ready: true,
            rows: [
              { id: "r1", title: "stale", txid: "1" },
              { id: "deleted-row", title: "gone", txid: "1" },
            ],
          }
        },
        applyBatch: async () => {},
        truncate: async () => {},
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          txid += 1
          const body = JSON.parse(String(init?.body))
          const row = { id: body.id, title: body.title, txid: String(txid) }
          electric.push("task", { operation: "insert", value: row, txid })
          return Response.json([row], { status: 201, headers: { "x-txid": String(txid) } })
        }
        if (url.searchParams.get("live") === "true" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await vi.waitFor(() => {
        expect(remote.collections.task.isReady()).toBe(true)
        expect((remote.collections.task.get("r1") as any)?.title).toBe("fresh")
        expect(remote.collections.task.get("deleted-row")).toBeUndefined()
      })
      expect(loadCalls).toBe(1)
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))

      await remote.insert("task", [{ id: "r2", title: "new" }])
      expect(methods).toEqual(["POST"])
      expect(loadCalls).toBe(1)
      expect((remote.collections.task.get("r1") as any)?.title).toBe("fresh")
      expect(remote.collections.task.get("deleted-row")).toBeUndefined()
      expect((remote.collections.task.get("r2") as any)?.title).toBe("new")
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("does not truncate snapshotStore when an eager recovery transaction is aborted before commit", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema, rows: { task: [{ id: "r1", title: "kept", txid: "1" }] } })
    let truncateCalls = 0
    let failLiveOnce = true
    let reloadPhase = 0
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      snapshots: {
        load: async () => ({ ready: false, rows: [] }),
        applyBatch: async () => {},
        truncate: async () => { truncateCalls += 1 },
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.searchParams.get("live") === "true" && failLiveOnce) {
          failLiveOnce = false
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        if (!failLiveOnce && url.searchParams.get("live") !== "true") {
          reloadPhase += 1
          if (reloadPhase === 1) {
            return new Response(JSON.stringify([
              {
                key: '"public"."task"/"r1"',
                value: { id: "r1", title: "partial", txid: "2" },
                headers: { operation: "insert", relation: ["public", "task"], txids: [2] },
              },
            ]), {
              status: 200,
              headers: {
                "content-type": "application/json",
                "electric-handle": "h-task",
                "electric-offset": "0_1",
                "electric-schema": JSON.stringify(schema.task),
              },
            })
          }
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    const sub = remote.collections.task.subscribeChanges(() => {}, { includeInitialState: false })
    try {
      await vi.waitFor(() => expect(remote.collections.task.isReady()).toBe(true))
      expect(truncateCalls).toBe(0)
      await vi.waitFor(() => expect(failLiveOnce).toBe(false))
      await new Promise((r) => setTimeout(r, 50))

      await expect((remote.collections.task as any).reload()).rejects.toThrow()
      await new Promise((r) => setTimeout(r, 50))
      expect(reloadPhase).toBeGreaterThanOrEqual(2)
      expect(truncateCalls).toBe(0)
    } finally {
      sub.unsubscribe()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("does not dispatch an eager write on fast snapshot hydration before Electric authorization succeeds", async () => {
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      snapshots: {
        load: async () => ({ ready: true, rows: [{ id: "r1", title: "cached", txid: "1" }] }),
        applyBatch: async () => {},
        truncate: async () => {},
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (url.pathname.startsWith("/crud/")) {
          methods.push(init?.method ?? "GET")
          return Response.json([], { status: 201, headers: { "x-txid": "2" } })
        }
        if (url.pathname.endsWith("/auth/shape")) {
          return Response.json({ token: "t", where: "table task", expires_in: 900 })
        }
        if (url.pathname.endsWith("/v1/shape")) {
          await new Promise((r) => setTimeout(r, 30))
          return Response.json({ message: "forbidden" }, { status: 403 })
        }
        return Response.json({ message: "unexpected" }, { status: 500 })
      }) as typeof fetch,
    })

    try {
      await expect(remote.insert("task", [{ id: "r2", title: "blocked" }])).rejects.toThrow()
      expect(methods).toEqual([])
    } finally {
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  it("allows an in-flight provisional write to complete after adoptProvisionalSubject while mutationLease waits", async () => {
    const schema = { task: { id: { type: "text" }, title: { type: "text" }, owner: { type: "text" }, txid: { type: "int8" } } }
    const electric = fakeElectric({ schema })
    const provisionalId = "019a0000-0000-7000-8000-000000000001"
    const adoptedId = "019a0000-0000-7000-8000-000000000099"
    let subject = provisionalId
    let isProvisional = true
    let online = false
    let attemptedShape = false
    const posted: any[] = []
    const store = new Map<string, string>()
    const remote = createMechaClient({
      tables: [{
        id: "task",
        table: "task",
        access: { scope: "private", owner: "owner" },
      }],
      storage: {
        get: async (k) => store.get(k) ?? null,
        set: async (k, v) => { store.set(k, v) },
        delete: async (k) => { store.delete(k) },
        keys: async () => [...store.keys()],
        clear: async () => { store.clear() },
      },
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      shapeIdleMs: 5000,
      subject: () => subject,
      token: () => subject,
      provisional: () => isProvisional,
      snapshots: {
        load: async () => ({ ready: false, rows: [] }),
        applyBatch: async () => {},
        truncate: async () => {},
      },
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (!online) {
          if (url.pathname.endsWith("/auth/shape") || url.pathname.endsWith("/v1/shape")) {
            attemptedShape = true
          }
          throw new TypeError("Failed to fetch: offline")
        }
        if (url.pathname.startsWith("/crud/")) {
          const row = JSON.parse(String(init?.body ?? "{}"))
          posted.push(row)
          electric.push("task", { operation: "insert", value: { ...row, txid: "2" }, txid: 2 })
          return Response.json([{ ...row, txid: "2" }], { status: 201, headers: { "x-txid": "2" } })
        }
        return electric.fetcher(input, init)
      }) as typeof fetch,
    })

    await remote.ready
    const write = remote.insert("task", [{ id: "r-prov", title: "offline", owner: provisionalId }])
    write.catch(() => {})
    try {
      await vi.waitFor(() => expect(attemptedShape && store.size === 1).toBe(true))
      subject = adoptedId
      isProvisional = false
      online = true
      expect(await remote.adoptProvisionalSubject(provisionalId, adoptedId)).toBe(1)
      await write
      expect(posted).toHaveLength(1)
      expect(posted[0].owner).toBe(adoptedId)
    } finally {
      remote.dispose?.()
      await remote.collections.task.cleanup()
    }
  }, 10_000)

  // A write that changed nothing is quiet only when its row is gone; a row this
  // reader still holds that the server would not change is a refusal (a row
  // policy that shows it but forbids the change), and must say so rather than
  // let the optimistic state stand until the stream contradicts it. Replays
  // of rows already gone, which resolve, are replay.test.ts.
  it("refuses an update or a delete that changed no rows of a row the reader still holds", async () => {
    const electric = fakeElectric({
      schema: { task: { id: { type: "text" }, title: { type: "text" }, txid: { type: "int8" } } },
      rows: { task: [{ id: "t1", title: "kept", txid: "1" }] },
    })
    const methods: string[] = []
    const remote = createMechaClient({
      tables: [{ id: "task", table: "task" }],
      electricUrl: "http://fake/electric",
      crudUrl: "http://fake/crud",
      authUrl: "http://fake/auth",
      fetcher: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        if (!url.pathname.startsWith("/crud/")) return electric.fetcher(input, init)
        const method = init?.method ?? "GET"
        methods.push(method)
        if (method !== "POST") return Response.json([], { headers: { "x-txid": "9" } })
        const row = { id: "t2", title: "next", txid: "2" }
        electric.push("task", { operation: "insert", value: row, txid: 2 })
        return Response.json([row], { status: 201, headers: { "x-txid": "2" } })
      }) as typeof fetch,
    })
    const task = remote.collections.task
    await task.toArrayWhenReady()

    await expect(remote.remove("task", ["t1"])).rejects.toThrow(/delete task changed no rows/)
    expect(task.get("t1")).toMatchObject({ title: "kept" })
    await expect(remote.update("task", [{ key: "t1", changes: { title: "changed" } }])).rejects.toThrow(/update task changed no rows/)
    expect(task.get("t1")).toMatchObject({ title: "kept" })
    await remote.insert("task", [{ id: "t2", title: "next" }])

    expect(methods).toEqual(["DELETE", "PATCH", "POST"])
    await task.cleanup()
  }, 10_000)
})

// A table stating only the carriers these rows use. It is an input and not a
// definition: what canonical IS belongs to the generator that emits the table a
// client is served, and what is proved here is that this client applies the
// one it was handed — its int64 admits three digits and no more, which no
// program would emit and this client obeys.
const CARRIERS = {
  types: {
    decimal: {
      pg: "numeric",
      column: "domain" as const,
      subset: false,
      base: ["numeric"],
      json: "string" as const,
      pattern: "^(0|-?[1-9][0-9]*|-?(0|[1-9][0-9]*)\\.[0-9]*[1-9])$",
      order: "decimal" as const,
      beyond: ["decimal-profile" as const],
    },
    int64: {
      pg: "bigint",
      column: "domain" as const,
      subset: false,
      sql: "portable_int64",
      base: ["int8"],
      json: "string" as const,
      pattern: "^[0-9]{1,3}$",
      order: "integer" as const,
      beyond: ["int64-range" as const],
    },
  },
  aliases: { bigint: "int64" },
}

describe("carrier rows", () => {
  it("canonicalizes declared writes before an optimistic local collection stores them", async () => {
    const client = createMechaClient({
      carriers: CARRIERS,
      tables: [{
        id: "ledger",
        table: "ledger",
        durability: "tab",
        fields: [
          { name: "amount", type: "decimal", precision: 8, scale: 2 },
          { name: "sequence", type: "int64" },
        ],
      }],
      authUrl: "http://localhost:0/auth",
    })

    await client.insert("ledger", [{ id: "entry", amount: "001.20", sequence: "00042" }])
    expect(client.collections.ledger.toArray[0]).toMatchObject({ id: "entry", amount: "1.2", sequence: "42" })
  })

  it("refuses a value the served table's spelling refuses", async () => {
    const client = createMechaClient({
      carriers: CARRIERS,
      tables: [{ id: "narrow", table: "narrow", durability: "tab", fields: [{ name: "sequence", type: "int64" }] }],
      authUrl: "http://localhost:0/auth",
    })

    await client.insert("narrow", [{ id: "entry", sequence: "42" }])
    expect(client.collections.narrow.toArray[0]).toMatchObject({ id: "entry", sequence: "42" })
    // Refused where the row is read, before anything is optimistic about it.
    expect(() => client.insert("narrow", [{ id: "wide", sequence: "4200" }])).toThrow(/not canonical/)
  })

  it("does not reinterpret an existing physical bigint field", async () => {
    const client = createMechaClient({
      carriers: CARRIERS,
      tables: [{ id: "legacy", table: "legacy", durability: "tab", fields: [{ name: "counter", type: "bigint" }] }],
      authUrl: "http://localhost:0/auth",
    })

    await client.insert("legacy", [{ id: "entry", counter: "00042" }])
    expect(client.collections.legacy.toArray[0]).toMatchObject({ id: "entry", counter: "00042" })
  })
})

// Leader election decides which tab drains the outbox. The library takes Web
// Locks where it exists and otherwise falls back to a BroadcastChannel
// implementation that times its election with `window`, so a runtime with
// BroadcastChannel and neither of the other two rejects `ready` — and, since
// nothing here awaits it, does so as an unhandled rejection that fails the
// file rather than a test.
//
// Reaching that fallback takes two things this suite's runtime denies it: an
// executor only elects anyone once a storage probe finds somewhere to keep the
// outbox, and Node offers `navigator.locks` in any case. Deno offers storage
// when asked and no Web Locks ever, which is why a Deno consumer met this and
// these tests did not. Both halves are staged below.
// A type with no domain reaches Electric as its base column, and Electric
// names the column by that type in the schema it sends. The row converts the
// same as when every column was a portable_* domain: each value arrives as
// Postgres's text and normalizeRow, which knows the column, converts it once.
describe("rows synced from base-typed columns", () => {
  const BASE = {
    types: {
      string: { pg: "text", column: "plain" as const, subset: true, base: ["text"], json: "string" as const, order: "text" as const, beyond: [] },
      bool: { pg: "boolean", column: "plain" as const, subset: true, base: ["bool"], json: "boolean" as const, order: "boolean" as const, beyond: [] },
      int32: { pg: "integer", column: "plain" as const, subset: true, base: ["int4"], json: "number" as const, min: -2147483648, max: 2147483647, order: "number" as const, beyond: [] },
      double: { pg: "double precision", column: "checked" as const, subset: true, base: ["float8"], json: "number" as const, order: "number" as const, beyond: [] },
      uuid: { pg: "uuid", column: "plain" as const, subset: true, base: ["uuid"], json: "string" as const, order: "text" as const, beyond: [] },
      date: { pg: "date", column: "checked" as const, subset: true, base: ["date"], json: "string" as const, order: "text" as const, beyond: [] },
      timestamp: { pg: "timestamptz", column: "domain" as const, subset: false, sql: "portable_timestamp", base: ["timestamptz"], json: "string" as const, order: "text" as const, beyond: [] },
    },
    aliases: {},
  }

  it("normalizes each value by its field, whatever SQL type Electric names", async () => {
    const electric = fakeElectric({
      schema: {
        game: {
          id: { type: "uuid" }, name: { type: "text" }, done: { type: "bool" }, score: { type: "int4" },
          ratio: { type: "float8" }, day: { type: "date" }, at: { type: "portable_timestamp" }, txid: { type: "int8" },
        },
      },
      rows: {
        game: [{
          id: "8c1f3a56-7e0b-4e3d-9c62-6a6fcb7b4a5e", name: "x", done: "t", score: "-7", ratio: "1.5",
          day: "2026-09-21", at: "2026-09-21 11:00:00.123456+00", txid: "9007199254740993",
        }],
      },
    })
    const client = createMechaClient({
      types: BASE,
      tables: [{
        id: "game", table: "game",
        fields: [
          { name: "id", type: "uuid" }, { name: "name", type: "string" }, { name: "done", type: "bool" },
          { name: "score", type: "int32" }, { name: "ratio", type: "double" }, { name: "day", type: "date" },
          { name: "at", type: "timestamp" },
        ],
      }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      fetcher: electric.fetcher,
    })
    const game = client.collections.game
    await game.toArrayWhenReady()
    expect(game.toArray[0]).toMatchObject({
      id: "8c1f3a56-7e0b-4e3d-9c62-6a6fcb7b4a5e", name: "x", done: true, score: -7, ratio: 1.5,
      day: "2026-09-21", at: "2026-09-21T11:00:00.123456Z", txid: "9007199254740993",
    })
    await game.cleanup()
  })
})

describe("a runtime with no Web Locks", () => {
  function withStorageAndNoWebLocks() {
    const kv = new Map<string, string>()
    vi.stubGlobal("navigator", { userAgent: "test" })
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
      removeItem: (k: string) => void kv.delete(k),
      key: (i: number) => [...kv.keys()][i] ?? null,
      clear: () => kv.clear(),
      get length() {
        return kv.size
      },
    })
  }

  it("elects nobody and is ready anyway", async () => {
    withStorageAndNoWebLocks()
    try {
      const client = createMechaClient({
        tables: [{ id: "tasks", table: "task" }],
        electricUrl: "http://localhost:0/electric",
        crudUrl: "http://localhost:0/crud",
        authUrl: "http://localhost:0/auth",
      })
      await expect(client.ready).resolves.toBeUndefined()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // Web Locks needs a secure context, so a browser served over plain http —
  // a phone on the LAN, a file:// page — has tabs and no `navigator.locks`.
  // Handing that a leader who always wins puts every open tab on the same
  // outbox at once. It has `window`, and BroadcastChannel arbitrates it.
  it("is not a browser that merely lacks a secure context", () => {
    withStorageAndNoWebLocks()
    try {
      vi.stubGlobal("window", { location: { origin: "http://192.168.1.9" } })
      expect(runsAlone()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("is a runtime with neither", () => {
    withStorageAndNoWebLocks()
    try {
      expect(runsAlone()).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("is not an ordinary browser either", () => {
    try {
      vi.stubGlobal("navigator", { userAgent: "test", locks: {} })
      vi.stubGlobal("window", { location: { origin: "https://app.example" } })
      expect(runsAlone()).toBe(false)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // The executor replays the outbox on the answer to requestLeadership, and
  // again for anyone its leadership subscriber notifies. A sole leader that
  // announces itself to that subscriber is therefore replayed twice, and the
  // scheduler does not dedupe by id: every queued write is sent a second time.
  it("announces its leadership to nobody", () => {
    let told = 0
    const stop = soleLeader().onLeadershipChange(() => (told += 1))
    expect(told).toBe(0)
    expect(stop).toBeTypeOf("function")
  })
})

// A region reads the device tier through a live query. @tanstack/db 0.8.1
// through 0.8.7 throw `Query contributors with the same row key are not
// congruent` when such a row is updated — the engine sees the old and new row
// as two positive contributors for one key. It is why the workspace pins 0.8.0,
// and this is what says so: it passes on 0.8.0 and on everything before it,
// and fails on the rest.
describe("a device tier under a live query", () => {
  it("carries an update through to the query", async () => {
    const kv = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
      removeItem: (k: string) => void kv.delete(k),
      key: (i: number) => [...kv.keys()][i] ?? null,
      clear: () => kv.clear(),
      get length() {
        return kv.size
      },
    })
    try {
      const client = createMechaClient({
        tables: [{ id: "match", table: "match", durability: "device" }],
        electricUrl: "http://localhost:0/electric",
        crudUrl: "http://localhost:0/crud",
        authUrl: "http://localhost:0/auth",
      })
      const view = createLiveQueryCollection({ query: (q) => q.from({ row: client.collections.match }) })
      view.subscribeChanges(() => {}, { includeInitialState: true })

      await client.insert("match", [{ id: "m1", variant: "mineiro" }])
      await new Promise((r) => setTimeout(r, 60))
      await client.update("match", [{ key: "m1", changes: { variant: "paulista" } }])
      await new Promise((r) => setTimeout(r, 60))

      expect([...view.values()].map((r: any) => r.variant)).toEqual(["paulista"])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// The device tier was TanStack's localStorage collection, which never cleared the
// optimistic row of a write it confirmed itself: every device row stayed
// `$hasPendingWrites: true`, so a region bound to one was pending forever and its screen
// never settled.
describe("a device row", () => {
  it("is confirmed once written and outlives its client", async () => {
    const kv = new Map<string, string>()
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
      removeItem: (k: string) => void kv.delete(k),
      key: (i: number) => [...kv.keys()][i] ?? null,
      clear: () => kv.clear(),
      get length() {
        return kv.size
      },
    })
    const open = () => createMechaClient({
      tables: [{ id: "form", table: "form", durability: "device" }],
      electricUrl: "http://localhost:0/electric",
      crudUrl: "http://localhost:0/crud",
      authUrl: "http://localhost:0/auth",
    })
    try {
      const first = open()
      first.collections.form.subscribeChanges(() => {}, { includeInitialState: true })
      await first.insert("form", [{ id: "draft", topic: "Moedas" }])
      await first.update("form", [{ key: "draft", changes: { topic: "Selos" } }])
      expect((first.collections.form.get("draft") as any).$hasPendingWrites).toBe(false)
      const second = open()
      second.collections.form.subscribeChanges(() => {}, { includeInitialState: true })
      await new Promise((r) => setTimeout(r, 0))
      expect(second.collections.form.get("draft")).toMatchObject({ id: "draft", topic: "Selos", $hasPendingWrites: false })
      // TanStack's own format and key, so rows stored before this client stay.
      expect(JSON.parse(kv.get("mecha:form")!)).toEqual({ "s:draft": { versionKey: "mecha", data: { id: "draft", topic: "Selos" } } })
    } finally {
      vi.unstubAllGlobals()
    }
  })

  // A release added the form's audience columns, and a reader's form saved before it
  // came back without them: a screen binding {audience} threw on the missing column.
  it("stored before a column was declared, takes the column's default", async () => {
    const kv = new Map<string, string>([["mecha:form", JSON.stringify({ "s:draft": { versionKey: "mecha", data: { id: "draft", topic: "Moedas" } } })]])
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => kv.get(k) ?? null,
      setItem: (k: string, v: string) => void kv.set(k, v),
      removeItem: (k: string) => void kv.delete(k),
      key: (i: number) => [...kv.keys()][i] ?? null,
      clear: () => kv.clear(),
      get length() {
        return kv.size
      },
    })
    try {
      const client = createMechaClient({
        tables: [{
          id: "form", table: "form", durability: "device",
          fields: [
            { name: "id", type: "string", required: true },
            { name: "topic", type: "string", required: true },
            { name: "audience_key", type: "string", required: true, default: "diff_kids" },
            { name: "audience", type: "string", required: true, default: "" },
          ],
        }],
        electricUrl: "http://localhost:0/electric",
        crudUrl: "http://localhost:0/crud",
        authUrl: "http://localhost:0/auth",
      })
      client.collections.form.subscribeChanges(() => {}, { includeInitialState: true })
      expect(client.collections.form.get("draft")).toMatchObject({ id: "draft", topic: "Moedas", audience_key: "diff_kids", audience: "" })
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

// A collection on demand loads each live query's rows as a subset of its one
// shape. What reaches Electric, and what the collection does with the answer,
// is driven here through a real ShapeStream against fakeElectric.
describe("a table synced on demand", () => {
  const schema = { id: { type: "uuid" }, game_id: { type: "uuid" }, a: { type: "int4" }, b: { type: "int4" }, txid: { type: "int8" } }
  const fields = [{ name: "id", type: "int32" }]
  const TYPES = {
    types: {
      int32: { pg: "integer", column: "plain" as const, subset: true, base: ["int4"], json: "number" as const, min: -2147483648, max: 2147483647, order: "number" as const, beyond: [] },
    },
    aliases: {},
  }
  const where = (row: any) => and(eq(row.game_id, "g1"), or(eq(row.a, 1), eq(row.b, 2)))
  const until = async (cond: () => boolean, what: string) => {
    for (let i = 0; i < 100; i++) {
      if (cond()) return
      await new Promise((r) => setTimeout(r, 5))
    }
    throw new Error(`never ${what}`)
  }
  const settledLoad = async (view: any) => {
    view.subscribeChanges(() => {}, { includeInitialState: false })
    await until(() => view.isReady() && !view.isLoadingSubset, "settled")
  }
  const viewOf = (c: MechaClient, game: string) =>
    createLiveQueryCollection({ query: (q) => q.from({ row: c.collections.player_game }).where(({ row }) => eq(row.game_id, game)) })

  it("preserves OR precedence through the upstream adapter", async () => {
    const electric = fakeElectric({ schema: { player_game: schema } })
    const collection = createCollection(electricCollectionOptions({
      id: "pinned", getKey: (r: any) => r.id, syncMode: "on-demand",
      shapeOptions: { url: "http://fake/electric/v1/shape", params: { table: "player_game" }, fetchClient: electric.fetcher },
    }) as any)
    const view = createLiveQueryCollection({ query: (q) => q.from({ row: collection }).where(({ row }) => where(row)) })
    await settledLoad(view)
    expect(new Set(electric.subsets.map((s) => s.where))).toEqual(new Set([`"game_id" = $1 AND ("a" = $2 OR "b" = $3)`]))
    await view.cleanup()
    await collection.cleanup()
  })

  const client = (electric: ReturnType<typeof fakeElectric>) => createMechaClient({
    types: TYPES,
    tables: [{ id: "player_game", table: "player_game", sync: "on-demand", fields: [] }],
    electricUrl: "http://fake/electric",
    authUrl: "http://fake/auth",
    fetcher: electric.fetcher,
  })

  it("sends every `or` as a group, and asks for whole rows", async () => {
    const electric = fakeElectric({ schema: { player_game: schema } })
    const c = client(electric)
    const view = createLiveQueryCollection({ query: (q) => q.from({ row: c.collections.player_game }).where(({ row }) => where(row)) })
    await settledLoad(view)
    const [subset] = electric.subsets
    expect(subset.where).toBe(`"game_id" = $1 AND ("a" = $2 OR "b" = $3)`)
    expect(subset.url.searchParams.get("replica")).toBe("full")
    expect(subset.url.searchParams.get("log")).toBe("changes_only")
    await view.cleanup()
  })

  // A screen drawing a region per row asks the same shape for one subset per
  // row, all at once. Each was its own snapshot, each pausing the stream until
  // its rows arrived: twenty on golaberto's chances page, and under load the
  // last of them past 30 s (Electric's "held the pause lock for 30s"), which
  // the server renderer waited out before answering.
  it("loads the subsets asked for together as one snapshot", async () => {
    const rows = Array.from({ length: 20 }, (_, i) => ({ id: `p${i}`, game_id: `g${i}`, a: "0", b: "0", txid: "5" }))
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: rows }, xmin: 1 })
    const c = client(electric)
    // Ordered, as a region's read is: without a limit the order selects nothing.
    const views = rows.map((r) => createLiveQueryCollection({
      query: (q) => q.from({ row: c.collections.player_game }).where(({ row }) => eq(row.game_id, r.game_id)).orderBy(({ row }) => row.a),
    }))
    for (const view of views) view.subscribeChanges(() => {}, { includeInitialState: false })
    for (const view of views) await until(() => view.isReady() && !view.isLoadingSubset, "settled")
    // One snapshot of all twenty, whatever the stream asks of it beside.
    expect(new Set(electric.subsets.map((x) => x.where)).size).toBe(1)
    expect(electric.subsets.map((x) => Object.keys(x.params).length)).not.toContain(1)
    expect(views.map((v) => v.toArray.map((r: any) => r.id))).toEqual(rows.map((r) => [r.id]))
    for (const view of views) await view.cleanup()
  })

  it("shares bounded acquisition while each view keeps its own ordered cap", async () => {
    const rows = Array.from({ length: 32 }, (_, game) =>
      Array.from({ length: game === 0 ? 55 : game === 1 ? 0 : 2 }, (_, n) => ({
        id: `g${game}-p${n}`, game_id: `g${game}`, a: String(n), b: "1", txid: "5",
      }))).flat()
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: rows }, xmin: 1 })
    const c = client(electric)
    c.collections.player_game.createIndex((row: any) => row.a, { indexType: BTreeIndex })
    const views = Array.from({ length: 32 }, (_, game) => createLiveQueryCollection({
      query: q => q.from({ row: c.collections.player_game })
        .where(({ row }) => and(eq(row.game_id, `g${game}`), eq(row.b, 1)))
        .orderBy(({ row }) => row.a).limit(40),
    }))
    try {
      for (const view of views) view.subscribeChanges(() => {}, { includeInitialState: false })
      for (const view of views) await until(() => view.isReady() && !view.isLoadingSubset, "settled nested cap")
      expect(electric.subsets.length).toBeGreaterThan(0)
      expect(electric.subsets.length).toBeLessThanOrEqual(2)
      expect(new Set(electric.subsets.map(s => JSON.stringify([s.where, s.params]))).size).toBe(1)
      expect(Number(electric.subsets[0].url.searchParams.get("subset__limit"))).toBe(32 * 40)
      expect(views.map(view => view.toArray.map((row: any) => row.id))).toEqual(Array.from({ length: 32 }, (_, game) => rows.filter(row => row.game_id === `g${game}`).slice(0, 40).map(row => row.id)))
      electric.push("player_game", { operation: "delete", value: rows[0], txid: 10 },
        { operation: "insert", value: { id: "new", game_id: "g1", a: "0", b: "1", txid: "10" }, txid: 10 })
      await until(() => views[0].toArray.some((row: any) => row.id === "g0-p40") && views[1].toArray.length === 1, "live top-k replacement and empty region insert")
      expect(views[0].toArray).toHaveLength(40)
      expect(views[0].toArray[0].id).toBe("g0-p1")
      expect(views[1].toArray[0].id).toBe("new")
    } finally {
      for (const view of views) await view.cleanup()
      await c.collections.player_game.cleanup()
    }
  })

  it("limits simultaneous ordered, limited subsets and retains their rows", async () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, game_id: `g${i}`, a: "0", b: "0", txid: "5" }))
    const tables = rows.map((_, i) => `player_game_${i}`)
    const electric = fakeElectric({ schema: { ...Object.fromEntries(tables.map(t => [t, schema])), other: schema }, rows: Object.fromEntries(tables.map((t, i) => [t, [rows[i]]])), xmin: 1 })
    const pending: (() => void)[] = []
    let active = 0, maximum = 0, started = 0, longPolls = 0
    const priorities: { subset: boolean; live: boolean; priority?: RequestPriority }[] = []
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      priorities.push({ subset: [...url.searchParams.keys()].some(key => key.startsWith('subset__')), live: url.searchParams.get('live') === 'true', priority: init?.priority })
      if ([...url.searchParams.keys()].some(key => key.startsWith('subset__'))) {
        started++; active++; maximum = Math.max(maximum, active)
        try { await new Promise<void>(resolve => pending.push(resolve)); return await electric.fetcher(input, init) }
        finally { active-- }
      }
      if (url.searchParams.get('table') === 'other' && url.searchParams.get('live') === 'true') {
        longPolls++
        try { return await electric.fetcher(input, init) } finally { longPolls-- }
      }
      return await electric.fetcher(input, init)
    }
    const c = createMechaClient({ types: TYPES, tables: [...tables.map(t => ({ id: t, table: t, sync: 'on-demand' as const, fields: [] })), { id: 'other', table: 'other', fields: [] }],
      electricUrl: 'http://fake/electric', authUrl: 'http://fake/auth', fetcher })
    for (const t of tables) c.collections[t].createIndex((row: any) => row.a, { indexType: BTreeIndex })
    const subscription = c.collections.other.subscribeChanges(() => {})
    await until(() => longPolls > 0, 'active long poll')
    const views = rows.map((row, i) => createLiveQueryCollection({ query: q => q.from({ row: c.collections[tables[i]] })
      .where(({ row: player }) => eq(player.game_id, row.game_id)).orderBy(({ row: player }) => player.a).limit(1) }))
    try {
      for (const view of views) view.subscribeChanges(() => {}, { includeInitialState: false })
      await until(() => pending.length === 4, 'four active subsets')
      expect(started).toBe(4)
      expect(longPolls).toBeGreaterThan(0)
      expect(priorities.filter(p => p.live && !p.subset).every(p => p.priority === 'low')).toBe(true)
      expect(priorities.filter(p => p.subset || !p.live).every(p => p.priority !== 'low')).toBe(true)
      for (let i = 0; i < 400 && (views.some(view => !view.isReady() || view.isLoadingSubset) || pending.length || active); i++) {
        if (pending.length) pending.shift()!()
        await new Promise(resolve => setTimeout(resolve, 5))
      }
      expect(started).toBeGreaterThanOrEqual(rows.length)
      for (const view of views) await until(() => view.isReady() && !view.isLoadingSubset, 'settled limited subset')
      // The adapter may serialize a shape; the client bounds work across shapes.
      expect(maximum).toBeGreaterThan(0)
      expect(maximum).toBe(4)
      expect(views.map(view => view.toArray.map((row: any) => row.id))).toEqual(rows.map(row => [row.id]))
    } finally {
      pending.forEach(resolve => resolve())
      for (const view of views) await view.cleanup()
      await Promise.all(tables.map(t => c.collections[t].cleanup()))
      subscription.unsubscribe()
      await c.collections.other.cleanup()
    }
  })

  it("cancels queued and in-flight subsets when their shape is cleaned up", async () => {
    const tables = Array.from({ length: 12 }, (_, i) => `player_game_${i}`)
    const electric = fakeElectric({ schema: Object.fromEntries(tables.map(t => [t, schema])) })
    let started = 0, canceled = 0
    const fetcher: typeof fetch = (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      if (![...url.searchParams.keys()].some(key => key.startsWith('subset__'))) return electric.fetcher(input, init)
      started++
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (!signal) throw new Error('subset has no cancellation signal')
        const cancel = () => { canceled++; reject(signal.reason) }
        if (signal.aborted) cancel()
        else signal.addEventListener('abort', cancel, { once: true })
      })
    }
    const c = createMechaClient({ types: TYPES, tables: tables.map(t => ({ id: t, table: t, sync: 'on-demand' as const, fields: [] })),
      electricUrl: 'http://fake/electric', authUrl: 'http://fake/auth', fetcher })
    const failures: unknown[] = []
    for (const t of tables) {
      c.collections[t].createIndex((row: any) => row.a, { indexType: BTreeIndex })
      ;(c.collections[t].utils as any).onSubsetFailure((error: unknown) => failures.push(error))
    }
    const views = Array.from({ length: 12 }, (_, i) => createLiveQueryCollection({ query: q => q.from({ row: c.collections[tables[i]] })
      .where(({ row }) => eq(row.game_id, `g${i}`)).orderBy(({ row }) => row.a).limit(1) }))
    for (const view of views) view.subscribeChanges(() => {}, { includeInitialState: false })
    await until(() => started === 4, 'four active subsets')
    const inFlight = started
    expect(inFlight).toBe(4)
    for (const view of views) await view.cleanup()
    await Promise.all(tables.map(t => c.collections[t].cleanup()))
    await until(() => canceled === inFlight, 'active subsets canceled')
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(started).toBe(inFlight)
    expect(failures).toEqual([])
  })

  // A subset is a snapshot of the shape at one moment, and the live stream
  // carries every change to the shape from the moment the collection opened.
  // The two must merge without a row going back in time or arriving partial:
  // a change to a row no subset loaded comes whole (replica=full), and a
  // subset loaded after it carries that row at least as new.
  it("merges a late subset with the live stream monotonically", async () => {
    const server = new Map<string, Record<string, string>>()
    const put = (row: Record<string, string>) => server.set(row.id, row)
    for (const [id, game] of [["p1", "g1"], ["p2", "g1"], ["p3", "g2"], ["p4", "g3"], ["p5", "g2"]]) {
      put({ id, game_id: game, a: "0", b: "0", txid: "5" })
    }
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: [...server.values()] }, xmin: 1 })
    const c = client(electric)
    const seen = new Map<string, bigint[]>()
    const partial: string[] = []
    c.collections.player_game.subscribeChanges((changes: any[]) => {
      for (const ch of changes) {
        if (ch.type === "delete") continue
        const v = ch.value
        if (["id", "game_id", "a", "b", "txid"].some((k) => !(k in v))) partial.push(JSON.stringify(v))
        seen.set(v.id, [...(seen.get(v.id) ?? []), BigInt(v.txid)])
      }
      // Observing, not reading: an initial state would load the whole shape.
    }, { includeInitialState: false })
    const a = viewOf(c, "g1")
    await settledLoad(a)
    expect(a.toArray.map((r: any) => r.id).sort()).toEqual(["p1", "p2"])

    const change = (row: Record<string, string>, txid: number) => {
      const next = { ...row, txid: String(txid) }
      put(next)
      electric.push("player_game", { operation: "update", value: next, txid })
    }
    change({ ...server.get("p1")!, a: "1" }, 10)
    change({ ...server.get("p3")!, a: "1" }, 11)
    change({ ...server.get("p4")!, game_id: "g1" }, 12)
    await until(() => a.toArray.length === 3, "took the moved row in")
    expect(a.toArray.map((r: any) => r.id).sort()).toEqual(["p1", "p2", "p4"])

    const b = viewOf(c, "g2")
    await settledLoad(b)
    change({ ...server.get("p3")!, b: "2" }, 13)
    await until(() => (c.collections.player_game.get("p3") as any)?.txid === "13", "took the last change")

    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      const held = c.collections.player_game.get(id) as any
      expect(Object.fromEntries(["id", "game_id", "a", "b", "txid"].map((k) => [k, String(held[k])])), id).toEqual(server.get(id))
      const txids = seen.get(id)!
      expect(txids.every((t, i) => i === 0 || t >= txids[i - 1]), `${id}: ${txids}`).toBe(true)
    }
    expect(b.toArray.map((r: any) => r.id).sort()).toEqual(["p3", "p5"])
    expect(partial).toEqual([])
    await a.cleanup()
    await b.cleanup()
  })

  // Regression: the failure was kept on the collection and never cleared, so
  // one refused subset failed every later view of the table, the same view's
  // retry included, until the page reloaded.
  it("tells a refused subset to its listeners as it happens, and keeps no later load from succeeding", async () => {
    const rows = [{ id: "p1", game_id: "g1", a: "0", b: "0", txid: "5" }, { id: "p3", game_id: "g2", a: "0", b: "0", txid: "5" }]
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: rows } })
    electric.fail("player_game", [400, { message: "Could not select an operator overload" }])
    const c = client(electric)
    const failures: unknown[] = []
    ;(c.collections.player_game.utils as any).onSubsetFailure((e: unknown) => failures.push(e))
    const refused = viewOf(c, "g1")
    refused.subscribeChanges(() => {}, { includeInitialState: false })
    await until(() => failures.length > 0, "told the refusal")
    expect(failures.map(String)).toEqual([expect.stringMatching(/400/)])
    const other = viewOf(c, "g2")
    await settledLoad(other)
    expect(other.toArray.map((r: any) => r.id)).toEqual(["p3"])
    const again = viewOf(c, "g1")
    await settledLoad(again)
    expect(again.toArray.map((r: any) => r.id)).toEqual(["p1"])
    expect(failures).toHaveLength(1)
    await refused.cleanup()
    await other.cleanup()
    await again.cleanup()
  })

  it("forgets the shape's token when a subset is refused it, as the stream does", async () => {
    const electric = fakeElectric({ schema: { player_game: schema } })
    electric.fail("player_game", [401, { message: "expired" }])
    let minted = 0
    const sent: string[] = []
    const c = createMechaClient({
      types: TYPES,
      tables: [{ id: "player_game", table: "player_game", sync: "on-demand", fields: [] }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      fetcher: async (input, init) => {
        if (String(input).endsWith("/auth/shape")) {
          minted += 1
          return new Response(JSON.stringify({ token: `t${minted}`, where: "table player_game", expires_in: 900 }))
        }
        if (new URL(String(input)).searchParams.has("subset__where")) sent.push(new Headers(init?.headers).get("authorization")!)
        return electric.fetcher(input, init)
      },
    })
    const failures: unknown[] = []
    ;(c.collections.player_game.utils as any).onSubsetFailure((e: unknown) => failures.push(e))
    const first = viewOf(c, "g1")
    first.subscribeChanges(() => {}, { includeInitialState: false })
    await until(() => failures.length > 0, "told the refused token")
    const second = viewOf(c, "g2")
    await settledLoad(second)
    expect(sent[0]).toBe("Bearer t1")
    expect(sent.length).toBeGreaterThan(1)
    expect(sent.slice(1).filter((h) => h === "Bearer t1")).toEqual([])
    await first.cleanup()
    await second.cleanup()
  })

  // A screen mounted only once every shape it reads answered, each after a
  // mint, though a public table's `where` is every subject's same one.
  it("syncs a public table on the session, minting nothing", async () => {
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: [{ id: "p1", game_id: "g1", a: "1", b: "2", txid: "1" }] } })
    let minted = 0
    const sent: Array<[string | null, string | null]> = []
    const c = createMechaClient({
      types: TYPES,
      tables: [{ id: "player_game", table: "player_game", fields: [], access: { scope: "public" } }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      token: () => "session",
      fetcher: async (input, init) => {
        if (String(input).endsWith("/auth/shape")) minted += 1
        const url = new URL(String(input))
        if (url.pathname.endsWith("/v1/shape")) sent.push([url.searchParams.get("where"), new Headers(init?.headers).get("authorization")])
        return electric.fetcher(input, init)
      },
    })
    await c.collections.player_game.toArrayWhenReady()
    expect(c.collections.player_game.toArray.map((r: any) => r.id)).toEqual(["p1"])
    expect(minted).toBe(0)
    expect(sent[0]).toEqual([PUBLIC_WHERE, "Bearer session"])
    await c.collections.player_game.cleanup()
  })

  it("syncs a public table subjectlessly without Authorization when no session exists", async () => {
    const electric = fakeElectric({ schema: { player_game: schema }, rows: { player_game: [{ id: "p1", game_id: "g1", a: "1", b: "2", txid: "1" }] } })
    let minted = 0
    const authHeaders: Array<string | null> = []
    const c = createMechaClient({
      types: TYPES,
      tables: [{ id: "player_game", table: "player_game", fields: [], access: { scope: "public" } }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      token: () => null,
      fetcher: async (input, init) => {
        if (String(input).endsWith("/auth/shape")) minted += 1
        const url = new URL(String(input))
        if (url.pathname.endsWith("/v1/shape")) authHeaders.push(new Headers(init?.headers).get("authorization"))
        return electric.fetcher(input, init)
      },
    })
    await c.collections.player_game.toArrayWhenReady()
    expect(c.collections.player_game.toArray.map((r: any) => r.id)).toEqual(["p1"])
    expect(minted).toBe(0)
    expect(authHeaders[0]).toBeNull()
    await c.collections.player_game.cleanup()
  })

  it("stops a public shape the gate refuses, having no token to mint afresh", async () => {
    const electric = fakeElectric({ schema: { player_game: schema } })
    // A gate that keeps refusing: a stream that retried would spend every refusal.
    electric.fail("player_game", ...Array.from({ length: 10 }, () => [401, { message: "invalid shape token" }] as [number, unknown]))
    let shapes = 0
    const c = createMechaClient({
      types: TYPES,
      tables: [{ id: "player_game", table: "player_game", fields: [], access: { scope: "public" } }],
      electricUrl: "http://fake/electric",
      authUrl: "http://fake/auth",
      token: () => "session",
      fetcher: async (input, init) => {
        if (new URL(String(input)).pathname.endsWith("/v1/shape")) shapes += 1
        return electric.fetcher(input, init)
      },
    })
    c.collections.player_game.startSyncImmediate()
    await until(() => shapes > 0, "asked for the shape")
    await new Promise((r) => setTimeout(r, 200))
    const asked = shapes
    await new Promise((r) => setTimeout(r, 300))
    // Each stream over the table asks once and stops.
    expect(shapes).toBe(asked)
    expect(shapes).toBeLessThan(10)
    await c.collections.player_game.cleanup()
  })

  it("is refused for a table with no shape", () => {
    for (const durability of ["tab", "device"] as const) {
      expect(() => createMechaClient({ tables: [{ id: "t", table: "t", durability, sync: "on-demand" }], authUrl: "http://fake/auth" }))
        .toThrow(/cannot sync on demand/)
    }
  })
})

// The election holds a Web Lock for as long as it leads, and a page holding
// one is not put in the back/forward cache. Navigator.locks is answered here
// by a lock manager in process, which keeps what the real one would report.
describe("the outbox's leadership across the back/forward cache", () => {
  function locks() {
    const held = new Map<string, () => void>()
    return {
      held,
      async request(name: string, options: any, fn: (lock: unknown) => any) {
        if (options.ifAvailable && held.has(name)) return fn(null)
        if (options.ifAvailable) return fn({ name })
        let release!: () => void
        const done = new Promise<void>((resolve) => { release = resolve })
        held.set(name, release)
        await fn({ name })
        held.delete(name)
        return done
      },
      async query() {
        return { held: [...held.keys()].map((name) => ({ name, mode: "exclusive" })), pending: [] }
      },
    }
  }

  it("releases the lock on pagehide and leads again on a restored pageshow", async () => {
    const manager = locks()
    vi.stubGlobal("navigator", { locks: manager })
    try {
      const page = new EventTarget()
      const leader = pageLeader(page, new WebLocksLeader())
      expect(await leader.requestLeadership()).toBe(true)
      // The executor subscribes once its first request has answered.
      const changes: boolean[] = []
      leader.onLeadershipChange((isLeader) => changes.push(isLeader))
      await new Promise((r) => setTimeout(r, 0))
      expect((await manager.query()).held.length).toBe(1)

      page.dispatchEvent(Object.assign(new Event("pagehide"), { persisted: true }))
      await new Promise((r) => setTimeout(r, 0))
      expect((await manager.query()).held).toEqual([])
      expect(leader.isLeader()).toBe(false)

      // A page loaded afresh is a new client; only a restored one asks back.
      page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: false }))
      await new Promise((r) => setTimeout(r, 0))
      expect((await manager.query()).held).toEqual([])
      page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }))
      await new Promise((r) => setTimeout(r, 0))
      expect((await manager.query()).held.length).toBe(1)
      expect(leader.isLeader()).toBe(true)
      // The executor replays its outbox on the change to leading.
      expect(changes).toEqual([false, true])
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
