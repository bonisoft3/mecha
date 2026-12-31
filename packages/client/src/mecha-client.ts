import { coalescedLoad, type AcquisitionEvent } from './acquisition.js'
import { collectionCovers, receiptCovers, type Receipt } from './receipt-coverage.js'
export type { AcquisitionEvent } from './acquisition.js'
import { subsetScheduler } from './subset-scheduler.js'
import { createCollection, getLoadSubsetDemandKey, whenSyncAccepted, withAcceptedReceipt } from "@tanstack/db"
import { ShapeStream } from "@electric-sql/client"
import type { Collection, LoadSubsetOptions } from "@tanstack/db"
import { electricCollectionOptions } from "@tanstack/electric-db-collection"
import { BroadcastChannelLeader, NonRetriableError, startOfflineExecutor, WebLocksLeader, WebOnlineDetector } from "@tanstack/offline-transactions"
import type { LeaderElection } from "@tanstack/offline-transactions"
import { localOnlyCollectionOptions } from "@tanstack/db"
import { idempotentSink } from "./sync-sink.js"
import { carriers, types } from "./types.js"
import type { CarrierField, Carriers, CarrierTable, TypeField, Types, TypeTable } from "./types.js"
import { createStorageAdapter } from "./storage.js"
import type { SqlBridge, StorageAdapter } from "./storage.js"
import { SqliteShapeSnapshotStore } from "./shape-snapshot.js"
import type { ShapeSnapshotOp, ShapeSnapshotStore } from "./shape-snapshot.js"
import { PUBLIC_WHERE } from "./public-where.js"
import { liveMux } from "./live-mux.js"

/**
 * Mecha client v2 — the platform's at-least-once data plane for one app.
 *
 * Reads: one Electric-synced TanStack DB collection per table (shape stream,
 * offset-resumable, at-least-once by construction).
 *
 * Writes: durable offline transactions (IndexedDB outbox, leader election,
 * retry-until-delivered) whose mutation functions POST/PATCH/DELETE against
 * PostgREST and then confirm against the shape stream before completing:
 * every write awaits the transaction that made it (see confirmWrite).
 *
 * Retries are idempotent end to end: keys are client-minted, mecha's proxy
 * injects `resolution=ignore-duplicates` on POST, PATCH/DELETE are naturally
 * idempotent by key.
 */

export interface MechaTable {
  /** Collection id (stable across reloads — outbox replay depends on it). */
  id: string
  /** Postgres table name. */
  table: string
  /** Primary key column. */
  key?: string
  /** Field types emitted in shell.schema for this table. */
  fields?: TypeField[]
  /**
   * Where the rows live. "crud" (the default) is an Electric shape over a
   * Postgres table; "tab" is an in-memory collection that survives navigation
   * and nothing else; "device" survives a restart. A local tier has no shape
   * to subscribe and no server to write to, so its mutations never enter the
   * outbox — there is nothing for at-least-once delivery to deliver to.
   */
  durability?: "crud" | "tab" | "device"
  /**
   * The table's row visibility as the app declared it. Whatever it is, the
   * table is one shape: the gate mints the predicate that carries its reach.
   */
  access?: TableAccess
  /**
   * How the rows arrive. "eager" (the default) syncs the whole shape before
   * the collection is ready; "on-demand" syncs only changes from the moment
   * it opens, and loads the rows each live query asks for as a subset
   * snapshot of the same shape. Only a "crud" table can be on demand: a
   * local tier has no shape.
   */
  sync?: "eager" | "on-demand"
  checkpoint?: boolean
}

/**
 * A group a row is shared with: the group `<row[of]>:<group>`, read against
 * the membership list `members`. `column` is the column a shape over the
 * table is keyed on, present where `of` is not the row's key.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type GroupGrant = {
  group: string
  of: string
  role: "reader" | "writer"
  column?: string
  /** The type of the row's key, where the group is named over it. */
  key?: "uuid" | "string"
  members: { table: string; group: string; user: string }
}

/**
 * A table's grant table: each row names the row it grants (`on`) and its
 * grantee, a user (`user`) or, where the table has the column, a group
 * (`group`), the group id as the membership list `members` writes it.
 */
export type GrantTable = {
  via: string
  on: string
  user: string
  role?: string
  group?: string
  members?: { table: string; group: string; user: string }
}

export type TableAccess =
  | { scope: "private"; owner: string; shared?: GrantTable; groups?: GroupGrant[] }
  | { scope: "folder"; parent: string; on: string }
  | { scope: "public"; owner?: string }
  | { scope: "internal" }
  | { scope: "group"; group: string; user: string }

export interface CollectionCheckpoint {
  rows: Record<string, unknown>[]
  generation: number
  receipts: (Receipt & { demand: string })[]
}

export interface MechaClientConfig {
  tables: MechaTable[]
  /**
   * Collections last acquired by this release, for a disconnected boot: the
   * public ones, and while `checkpointPrivate()` answers true as a collection
   * starts syncing, the subject's own as well, which the caller keeps under
   * that subject.
   */
  publicCheckpoint?: Record<string, CollectionCheckpoint>
  onPublicChange?: () => void
  checkpointPrivate?: () => boolean
  /** Owns standalone shape collections; grant-family members retain their scoped lifecycle. */
  createShapeCollection?: typeof createCollection
  /**
   * The type table the caller was handed. It decides what a canonical value
   * is; this client converts transport spellings into it and holds no
   * definition of its own, so there is nothing to fall back to when it is
   * missing. Absent only where no table declares a field: with
   * no type in play there is nothing to be canonical about.
   */
  types?: TypeTable
  /** Backwards compatibility alias for `types`. */
  carriers?: CarrierTable
  /** Electric endpoint; relative values resolve against the page origin. */
  electricUrl?: string
  /** PostgREST endpoint (mecha's /crud gateway). */
  crudUrl?: string
  /** Bearer token supplier for authed clusters; omit for pre-auth stacks. */
  token?: () => string | null
  /** Injected fetch for tests. */
  onShapeConnection?: (table: string, online: boolean) => void
  fetcher?: typeof fetch
  /** Drop queued transactions older than this many ms (default 7 days). */
  maxTransactionAgeMs?: number
  /** Grace before an unsubscribed collection closes its shape, or an
   * invalidation stream with no listener stops (default 5s). */
  shapeIdleMs?: number
  /**
   * Gatekeeper route prefix, e.g. `/auth` -- endpoints hang off it as
   * `/auth/shape`, because the auth service mounts its routes with that prefix
   * and Caddy does not strip it. Every shape carries a token minted there, and
   * the predicate the mint answers: the proxy admits nothing else.
   */
  authUrl: string
  /**
   * Sends every shape's live poll as one request, `/v1/live` beside
   * `/v1/shape` (live-mux.ts), for a cluster that serves it.
   */
  batchLive?: boolean
  /** The signed-in subject, which is what a grant is addressed to. */
  subject?: () => string | null
  /** Native SQLite bridge backing both the offline outbox and Electric cold-boot snapshots. */
  sql?: SqlBridge
  /** Explicit outbox storage adapter override. */
  storage?: StorageAdapter
  /** Explicit Electric shape snapshot store override for offline cold boot. */
  snapshots?: ShapeSnapshotStore
  /** Key-value store for `device` durability collections when `localStorage` is absent. */
  deviceStorage?: Pick<Storage, "getItem" | "setItem">
  /** True while the current subject is a locally minted offline-first-boot provisional UUID awaiting `/auth/guest`. */
  provisional?: () => boolean
  allowProvisionalAdoption?: boolean
}

// A shape token is re-minted before it dies, not after. Electric holds a live
// request open for 300s, so a token that expires mid-poll costs a reconnect and
// a re-sync; refreshing with more than that left means the swap always lands
// between requests.
const SHAPE_TOKEN_SKEW_MS = 400_000

/**
 * Mints and holds one shape token per shape, and answers the two things a
 * shape request carries from it: the header and the predicate.
 *
 * Both are lazy: Electric resolves a function param per request, so nothing
 * is minted for a shape no region ever subscribes, and a refresh is a new
 * header on the next poll rather than a new shape. The predicate is the
 * mint's own string, which is what the gate compares.
 */
function shapeAuthority(
  authUrl: string,
  token: (() => string | null) | undefined,
  fetcher: typeof fetch,
  publicTables: ReadonlySet<string>,
) {
  type Held = { token: string; where: string; expiresAt: number }
  const held = new Map<string, Held>()
  const inflight = new Map<string, Promise<Held>>()
  async function mint(table: string, session: string | null | undefined, name: string): Promise<Held> {
    const res = await fetcher(`${authUrl}/shape`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
      },
      body: JSON.stringify({ table }),
    })
    if (!res.ok) {
      throw new Error(`shape token refused for ${table}: ${res.status}`)
    }
    const body = await res.json()
    const rec: Held = {
      token: body.token,
      where: body.where,
      expiresAt: Date.now() + body.expires_in * 1000,
    }
    held.set(name, rec)
    return rec
  }

  // One mint per shape in flight. Without this the `where` and the header --
  // two lazy values resolved for the same request -- each start their own.
  function current(table: string): Promise<Held> {
    const session = token?.()
    const name = JSON.stringify([session, table])
    const rec = held.get(name)
    if (rec && rec.expiresAt - Date.now() > SHAPE_TOKEN_SKEW_MS) return Promise.resolve(rec)
    let p = inflight.get(name)
    if (!p) {
      p = mint(table, session, name).finally(() => inflight.delete(name))
      inflight.set(name, p)
    }
    return p
  }

  // A public table's shape uses the session when one exists and omits
  // Authorization otherwise: its `where` (`PUBLIC_WHERE`) is identical for
  // every subject, and the server gate still refuses non-public or
  // auth-required tables when unauthenticated.
  const open = (table: string) => publicTables.has(table)

  return {
    authorization: (table: string) => async () => {
      if (open(table)) {
        const session = token?.()
        return session ? `Bearer ${session}` : ""
      }
      return `Bearer ${(await current(table)).token}`
    },
    where: (table: string) => async () => open(table) ? PUBLIC_WHERE : (await current(table)).where,
    /** Drops a held token, so the next request mints; false when the shape
     * carries the session, which a refusal leaves nothing to re-mint for. */
    forget: (table: string) => {
      if (open(table)) return false
      held.delete(JSON.stringify([token?.(), table]))
      return true
    },
  }
}

export type SyncPhase = "queued" | "delivered"

/** One row's worth of an update batch: which row, and what changes about it. */
export interface Edit {
  key: string
  changes: Record<string, unknown>
}

export interface MechaClient {
  collections: Record<string, Collection<any, any, any>>
  /** Resolves after storage probe, leader election, and outbox replay. */
  ready: Promise<void>
  /**
   * Every mutation takes a batch, and a single write is a batch of one.
   *
   * The collection behind a table maintains the live queries every region
   * reads it through, and it does that work per CALL, not per row. Offering a
   * singular form invites the loop that makes building a table quadratic in
   * its own size, so there is no singular form to reach for.
   *
   * UPGRADE (@tanstack/db 0.6.17 → 0.8.7): batching fixes the write side of a
   * large table; the read side is still every row of it in the DOM. 0.8.7 ships
   * `live-query-window-controller` and virtual row props, which is the seam for
   * windowing a collection a region draws.
   */
  insert(tableId: string, rows: Record<string, unknown>[]): Promise<void>
  update(tableId: string, edits: Edit[]): Promise<void>
  remove(tableId: string, keys: string[]): Promise<void>
  /** `${tableId}:${key}` → phase while a write is in flight; cleared on delivery. */
  syncPhase(tableId: string, key: string): SyncPhase | undefined
  subscribeSyncPhases(listener: () => void): () => void
  /**
   * Authorized dependency changes, without retaining a table snapshot. A
   * listener is handed the changed rows, normalized as a collection holds
   * them, so a read can tell whether a change could move it; it is handed
   * nothing when which rows moved is unknown: the first caught-up position,
   * every shape reset, a late subscriber catching up. Local tables watch
   * their local collection. Dispose subscriptions before changing accounts.
   */
  subscribeInvalidation(tableId: string, listener: InvalidationListener): () => void
  /**
   * Where the table's invalidation stream stands: a value that moves whenever
   * the stream reports anything (rows, an unknown change, a reset) or stops,
   * and never repeats. `null` while no stream is caught up, so nothing it
   * would carry is known to have been seen. Equal values bracket a span in
   * which the server's rows for the table cannot have moved unseen.
   */
  invalidationEpoch(tableId: string): number | null
  /**
   * Re-binds queued offline-first-boot outbox transactions and optimistic private
   * rows from `fromSubject` (or `null`) to `toSubject` once `/auth/guest` resolves.
   */
  adoptProvisionalSubject(fromSubject: string | null, toSubject?: string): Promise<number>
  publicCheckpoint(): Record<string, CollectionCheckpoint>
  dispose(): void
}

/** A row a dependency change named: its value after the change, before it, or
 * both, in the shape a collection's change set carries. */
export interface InvalidationChange {
  type: "insert" | "update" | "delete"
  key: string
  value?: Record<string, unknown>
  previousValue?: Record<string, unknown>
}
/** Changed rows, or undefined when which rows changed is not known. */
export type InvalidationListener = (changes?: readonly InvalidationChange[]) => void

const CONFIRM_TIMEOUT_MS = 30_000

/**
 * A collection opens its Electric shape on its first subscriber and closes it
 * this long after the last one leaves. The window need only outlast one
 * navigation's teardown-then-hydrate gap, so a table both screens show is not
 * resynced from scratch; the connection-scarcity ceiling that caps it is
 * documented with the client tests.
 */
const SHAPE_IDLE_MS = 5_000

function resolveUrl(raw: string): string {
  if (raw.startsWith("/") && typeof window !== "undefined") {
    return window.location.origin + raw
  }
  return raw
}

/**
 * Whether this runtime holds the outbox by itself.
 *
 * Web Locks is secure-context-only, so its absence alone says nothing: a
 * browser on plain http has tabs, has no `navigator.locks`, and arbitrates
 * them over BroadcastChannel perfectly well. It takes the absence of `window`
 * too before a runtime is one the outbox belongs to alone.
 */
export function runsAlone(): boolean {
  const hasWebLocks = typeof navigator !== "undefined" && "locks" in navigator
  return typeof window === "undefined" && !hasWebLocks
}

/**
 * The election a lone process wins by being the only candidate.
 *
 * Leadership is answered once, by `requestLeadership`, and never changes
 * hands.
 */
export function soleLeader(): LeaderElection {
  return {
    requestLeadership: () => Promise.resolve(true),
    releaseLeadership: () => {},
    isLeader: () => true,
    onLeadershipChange: () => () => {},
  }
}

/**
 * The outbox's election, chosen as the executor would choose it, but held
 * here so the page can give it up: a Web Lock held for the page's life keeps
 * the page out of the back/forward cache.
 */
export function electLeader(): LeaderElection {
  if (runsAlone()) return soleLeader()
  if (WebLocksLeader.isSupported()) return new WebLocksLeader()
  if (BroadcastChannelLeader.isSupported()) return new BroadcastChannelLeader()
  return soleLeader()
}

/**
 * An election the page gives up as it is hidden and asks for again when it is
 * restored from the back/forward cache. A restored page's executor replays its
 * outbox once this says it leads again; a page discarded instead has released
 * a lock it would have dropped anyway.
 *
 * It keeps its own state rather than the inner election's: WebLocksLeader
 * marks itself leader before it announces it, so a second acquisition is never
 * announced, and the executor, told it lost on pagehide, would never hear it
 * won back.
 */
export function pageLeader(page: EventTarget, inner: LeaderElection): LeaderElection {
  let leading = false
  const listeners = new Set<(isLeader: boolean) => void>()
  const set = (isLeader: boolean) => {
    if (isLeader === leading) return
    leading = isLeader
    for (const listener of listeners) listener(isLeader)
  }
  inner.onLeadershipChange(set)
  const election: LeaderElection = {
    async requestLeadership() {
      const won = await inner.requestLeadership()
      set(won)
      return won
    },
    releaseLeadership() {
      inner.releaseLeadership()
      set(false)
    },
    isLeader: () => leading,
    onLeadershipChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  page.addEventListener("pagehide", () => election.releaseLeadership())
  page.addEventListener("pageshow", (event) => {
    if ((event as PageTransitionEvent).persisted) void election.requestLeadership()
  })
  return election
}

// A device table's rows, kept across restarts in this browser's localStorage. TanStack's
// localStorage collection (0.8.0) confirms a write inside its own onInsert and never clears
// the optimistic row, so every device row read as an unconfirmed write forever: the table is
// a local-only collection, which is always confirmed, written through to the key in the
// format that collection kept ({"s:<key>": {versionKey, data}}), so rows stored before stay.
// Another tab's write arrives as a storage event. Where no localStorage exists (a server
// render) it is local-only alone, as TanStack's in-memory storage was. A row stored before
// a column was declared takes the column's default when read: a release that added
// columns met readers' saved forms without them, and a binding to one threw.
/** A row with every defaulted column it left out filled in: what a database
 * does for a server table, and nothing does for a local one. */
function withDefaults(fields: readonly TypeField[] | undefined, row: Record<string, unknown>): Record<string, unknown> {
  const filled = { ...row }
  for (const f of fields ?? []) if (f.default !== undefined && !(f.name in filled)) filled[f.name] = f.default
  return filled
}

function deviceCollection(
  t: { id: string; key: string; fields?: readonly TypeField[] },
  customStorage?: Pick<Storage, "getItem" | "setItem">,
): Collection<any, any, any> {
  const storageKey = `mecha:${t.id}`
  const storage = customStorage ?? (globalThis as { localStorage?: Storage }).localStorage
  const read = (): Map<unknown, Record<string, unknown>> => {
    const raw = storage?.getItem(storageKey) ?? null
    const parsed = raw === null ? {} : JSON.parse(raw)
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${storageKey} does not hold a device table`)
    return new Map(Object.entries(parsed).map(([slot, stored]: [string, any]) => {
      if (typeof stored !== "object" || stored === null || typeof stored.data !== "object") throw new Error(`${storageKey}: ${slot} is not a stored row`)
      const row = withDefaults(t.fields, stored.data)
      return [row[t.key], row]
    }))
  }
  const collection = createCollection(localOnlyCollectionOptions({
    id: `mecha:${t.id}`,
    getKey: (item: any) => item[t.key],
    initialData: [...read().values()],
  }))
  if (storage === undefined) return collection
  const own = (row: Record<string, unknown>) => Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith("$")))
  // A constant versionKey: two tabs holding the same rows write the same text, and an
  // unchanged value raises no storage event, so they settle instead of echoing.
  const slot = (key: unknown) => typeof key === "number" ? `n:${key}` : `s:${String(key)}`
  collection.subscribeChanges(() => {
    const text = JSON.stringify(Object.fromEntries([...collection.values()].map((row: any) => [slot(row[t.key]), { versionKey: "mecha", data: own(row) }])))
    if (storage.getItem(storageKey) !== text) storage.setItem(storageKey, text)
  })
  globalThis.addEventListener?.("storage", (event: Event) => {
    const e = event as StorageEvent
    if (e.key !== storageKey || e.storageArea !== storage) return
    const next = read()
    for (const row of collection.toArray as Record<string, unknown>[]) {
      if (!next.has(row[t.key])) collection.delete(row[t.key] as any)
    }
    for (const [key, row] of next) {
      const held = collection.get(key as any) as Record<string, unknown> | undefined
      if (held === undefined) collection.insert(row)
      else if (JSON.stringify(own(held)) !== JSON.stringify(row)) collection.update(key as any, (draft: any) => {
        for (const k of Object.keys(draft)) if (!k.startsWith("$") && !(k in row)) delete draft[k]
        Object.assign(draft, row)
      })
    }
  })
  return collection
}

export function createMechaClient(config: MechaClientConfig): MechaClient {
  let bound: Types | undefined
  const typeTable = (): Types => {
    const table = config.types ?? config.carriers
    if (table === undefined) throw new Error("no type table was given, and a table declaring fields needs one (`types`)")
    return bound ??= (types ?? carriers)(table)
  }
  const canonicalType = (type: string) => typeTable().canonicalType(type)
  // The SQL type names Electric may report a field's column under: its type's
  // base names and domain, and a decimal's per-profile domain. A field still
  // declared by a physical label is not normalized, so Electric's own parser
  // keeps it.
  const transportNames = (fields: readonly TypeField[]): Set<string> => {
    const table = (config.types ?? config.carriers)!
    const names = new Set<string>()
    for (const field of fields) {
      if (table.aliases[field.type] !== undefined) continue
      const entry = table.types[canonicalType(field.type)]
      for (const name of entry.base) names.add(name)
      if (entry.sql !== undefined) names.add(entry.sql)
      if (field.type === "decimal") names.add(`portable_decimal_${field.precision}_${field.scale}`)
    }
    return names
  }
  // One per table, however many shapes a grant opens of it.
  const parsers = new Map<string, Record<string, (value: string) => string>>()
  const parserOf = (t: { id: string; fields: readonly TypeField[] }) => {
    let parser = parsers.get(t.id)
    if (parser === undefined) {
      parser = Object.fromEntries([...transportNames(t.fields), "int8"].map((name) => [name, (value: string) => value]))
      parsers.set(t.id, parser)
    }
    return parser
  }
  // A table declaring no field declares no type, and a row with nothing to
  // canonicalize asks the type table nothing.
  const normalizeRow: Types["normalizeRow"] = (fields, row, source) =>
    fields.length === 0 ? row : typeTable().normalizeRow(fields, row, source)
  const electricUrl = resolveUrl(config.electricUrl ?? "/electric")
  const crudUrl = config.crudUrl ?? "/crud"
  const shapes = shapeAuthority(
    config.authUrl,
    config.token,
    config.fetcher ?? fetch,
    new Set(config.tables.filter((t) => t.access?.scope === "public").map((t) => t.table)),
  )
  const doFetch = config.fetcher ?? fetch
  const maxAge = config.maxTransactionAgeMs ?? 7 * 24 * 60 * 60 * 1000

  type Table = Required<Omit<MechaTable, "access">> & { access?: TableAccess }
  const byId = new Map<string, Table>()
  for (const t of config.tables) {
    const durability = t.durability ?? "crud"
    const sync = t.sync ?? "eager"
    if (sync === "on-demand" && durability !== "crud") {
      throw new Error(`${t.table} is a ${durability} tier, which has no shape to load a subset of; it cannot sync on demand`)
    }
    byId.set(t.id, {
      id: t.id,
      table: t.table,
      key: t.key ?? "id",
      fields: t.fields ?? [],
      durability,
      access: t.access,
      sync,
      checkpoint: t.checkpoint === true,
    })
  }

  const phases = new Map<string, SyncPhase>()
  const phaseListeners = new Set<() => void>()
  function setPhase(k: string, phase: SyncPhase | null) {
    if (phase === null) phases.delete(k)
    else phases.set(k, phase)
    phaseListeners.forEach((fn) => fn())
  }

  // Electric pauses its stream before fetching; limit pause holders as well as HTTP requests.
  const scheduleSubset = subsetScheduler()
  const scheduleSubsetRequest = subsetScheduler()
  const neverAbort = new AbortController().signal
  const withoutEmptyAuth = (input: RequestInfo | URL, init: RequestInit | undefined): [RequestInfo | URL, RequestInit | undefined] => {
    const header = init?.headers !== undefined
      ? new Headers(init.headers).get("authorization")
      : (input instanceof Request ? input.headers.get("authorization") : null)
    if (header !== "") return [input, init]
    if (init?.headers !== undefined) {
      const headers = new Headers(init.headers)
      headers.delete("authorization")
      return [input, { ...init, headers }]
    }
    const headers = new Headers((input as Request).headers)
    headers.delete("authorization")
    return [new Request(input as Request, { headers }), init]
  }
  const batched = config.batchLive ? liveMux(`${electricUrl}/v1/live`, doFetch) : undefined
  // Electric tags the rows of a subset by the handle its request states, which
  // one asked before the stream has a position cannot. A move-out names the
  // shape's own tags, so such a subset is asked from the position it learns
  // first. Only a predicate with a subquery has rows that move out.
  const fetchPlaced = async (input: RequestInfo | URL, url: URL, init: RequestInit): Promise<Response> => {
    const ask = (at: URL) => doFetch(input instanceof Request ? new Request(at, input) : at.href, init)
    if (!["now", "-1"].includes(url.searchParams.get("offset")!) || !/\bselect\b/i.test(url.searchParams.get("where") ?? "")) return doFetch(input, init)
    const start = new URL(url)
    for (const key of [...start.searchParams.keys()]) if (key.startsWith("subset__")) start.searchParams.delete(key)
    start.searchParams.set("offset", "now")
    start.searchParams.delete("handle")
    const position = await ask(start)
    const handle = position.headers.get("electric-handle"), offset = position.headers.get("electric-offset")
    // A refusal is the subset's own; an answer that states no position is no subset, and fails as one.
    if (!position.ok || handle === null || offset === null) return position
    await position.text()
    const placed = new URL(url)
    placed.searchParams.set("handle", handle)
    placed.searchParams.set("offset", offset)
    return ask(placed)
  }
  const subsetFetch = (input: RequestInfo | URL, init: RequestInit | undefined, lifetime: AbortSignal) => {
    [input, init] = withoutEmptyAuth(input, init)
    const url = new URL(input instanceof Request ? input.url : String(input), 'https://mecha.invalid')
    if (![...url.searchParams.keys()].some(key => key.startsWith('subset__'))) {
      // Waiting for future changes must not compete with the reads needed to paint.
      if (url.searchParams.get('live') !== 'true') return doFetch(input, init)
      return batched ? batched(input, init) : doFetch(input, { ...init, priority: 'low' })
    }
    const requestSignal = init?.signal ?? (input instanceof Request ? input.signal : neverAbort)
    const signal = AbortSignal.any([requestSignal, lifetime])
    return scheduleSubsetRequest(() => fetchPlaced(input, url, { ...init, signal }), signal, () => { throw signal.reason ?? new DOMException('Aborted', 'AbortError') })
  }
  const gcTime = config.shapeIdleMs ?? SHAPE_IDLE_MS
  const identity = () => config.subject ? config.subject() : config.token?.()
  const sqlBridge = config.sql ?? (globalThis as { __mechaSql?: SqlBridge }).__mechaSql
  const snapshotStore = config.snapshots ?? (sqlBridge ? new SqliteShapeSnapshotStore(sqlBridge) : undefined)
  const outboxStorage = createStorageAdapter({ storage: config.storage, sql: sqlBridge })
  const publicSources = new Map<string, () => CollectionCheckpoint | undefined>()
  let disposed = false
  const isTransientError = (e: any): boolean => {
    const status = e?.status
    return status === undefined || status === 408 || status === 429 || status >= 500
  }
  // One stream's requests, watched for the server's return: the first answer
  // after a failure. Told apart by stream and by live read or other, which
  // the server answers elsewhere, so one that always fails beside one that
  // never does is no return. The streams of an outage return one by one, and
  // the first speaks for all until a request made since then fails: a failure
  // is of the return its request came after, and only the latest one's counts.
  let returns = 0
  const watchReturn = () => {
    const down = { live: -1, other: -1 }
    return (response: Promise<Response>, input: RequestInfo | URL, init: RequestInit | undefined, lifetime: AbortSignal) => {
      const url = new URL(input instanceof Request ? input.url : String(input), "https://mecha.invalid")
      const kind = url.searchParams.get("live") === "true" ? "live" : "other"
      const asked = returns
      const turn = (failed: boolean) => {
        const back = !failed && down[kind] === returns
        down[kind] = failed ? asked : -1
        if (!back) return
        returns++
        void resend()
      }
      response.then((res) => turn(isTransientError(res)), () => {
        // Electric aborts a live request the server leaves hanging, by this reason.
        const signal = init?.signal
        if (!lifetime.aborted && (!signal?.aborted || signal.reason === "live-request-timeout")) turn(true)
      })
      return response
    }
  }
  type FeedState = {
    settled: boolean
    error: Error | undefined
    waiters: Set<{ resolve: () => void; reject: (err: Error) => void }>
  }
  const resolveFeed = (feed: FeedState) => {
    if (feed.settled) return
    feed.settled = true
    for (const waiter of feed.waiters) waiter.resolve()
    feed.waiters.clear()
  }
  const rejectFeed = (feed: FeedState, error: Error) => {
    if (feed.settled) return
    feed.settled = true
    feed.error = error
    for (const waiter of feed.waiters) waiter.reject(error)
    feed.waiters.clear()
  }
  const failFeed = (feed: FeedState, error: Error) => {
    if (feed.error !== undefined) return
    feed.settled = true
    feed.error = error
    for (const waiter of feed.waiters) waiter.reject(error)
    feed.waiters.clear()
  }
  const changefeeds = new Map<string, {
    wait: (timeoutMs: number) => { promise: Promise<void>; cancel: () => void }
    hasFailed: () => boolean
  }>()

  // One Electric shape as a collection. Its `where` and its header are the
  // authority's, resolved together per request from one token.
  function shape(t: Table) {
    const getKey = (item: any) => item[t.key]
    const onDemand = t.sync === "on-demand"
    const scheduleShape = subsetScheduler(1)
    let currentFeed: FeedState | undefined
    const watched = watchReturn()
    const fetchShape = (input: RequestInfo | URL, init: RequestInit | undefined, signal: AbortSignal) => {
      const response = watched(subsetFetch(input, init, signal), input, init, signal)
      if (!config.onShapeConnection) return response
      return response.then(res => {
        config.onShapeConnection!(t.table, res.ok)
        return res
      }, error => {
        if (!signal.aborted && !init?.signal?.aborted) config.onShapeConnection!(t.table, false)
        throw error
      })
    }
    const shapeId = t.id
    const shapeOptions = {
        url: `${electricUrl}/v1/shape`,
        // Typed as a string upstream, resolved as a supplier at runtime like
        // any other param. An on-demand shape asks for whole rows: a change
        // to a row no subset loaded would otherwise arrive as the columns that
        // changed, and land in the collection as a row missing the rest.
        params: { table: t.table, where: shapes.where(t.table) as any, ...(onDemand ? { replica: "full" as const } : {}) },
        headers: { Authorization: shapes.authorization(t.table) },
        fetchClient: (input: RequestInfo | URL, init?: RequestInit) => fetchShape(input, init, neverAbort),
        // A refused token is re-minted, not retried: the refresh runs ahead
        // of expiry by a margin, but a machine asleep through it resumes
        // into a 401, and the retry resolves the header afresh. Anything
        // else stops the stream, as it would unhandled.
        onError: (e: any): Record<string, never> | void => {
          if (e?.status === 401 && shapes.forget(t.table)) return {}
          if (snapshotStore !== undefined && !onDemand && isTransientError(e)) return {}
          throw e
        },
        // Every column a field declares arrives as Postgres's text and is
        // converted once, by normalizeRow below, which knows the column. A
        // parser is keyed on the SQL type alone: it cannot tell two decimal
        // profiles apart, nor a string from a timezone that are both `text`.
        // An int8 is not necessarily txid, so it stays text too.
        parser: parserOf(t),
    }
    const options = electricCollectionOptions({
      id: `mecha:${shapeId}`,
      getKey,
      syncMode: t.sync,
      shapeOptions,
      // No persistence handlers: writes ride the offline executor below —
      // handlers would tie delivery to the optimistic transaction's
      // lifetime instead of the durable outbox's.
    })
    // The shape writes through the sink sync-sink.ts describes: a row's
    // return is an update.
    const inner = options.sync.sync
    // A subset that failed leaves the live query that asked for it waiting
    // with nothing to say why, and TanStack drops the rejection. It is told to
    // whoever listens as it happens and kept nowhere: the failure belongs to
    // the load, and a collection-wide record would fail every later view of
    // the table for one load's sake.
    const failureListeners = new Set<(error: unknown) => void>()
    const traceListeners = new Set<(event: AcquisitionEvent) => void>()
    let syncEpoch = 0
    const utils = options.utils as typeof options.utils & {
      onSubsetFailure: (fn: (error: unknown) => void) => () => void
      onAcquisition: (fn: (event: AcquisitionEvent) => void) => () => void
    }
    utils.onAcquisition = (fn) => { traceListeners.add(fn); return () => void traceListeners.delete(fn) }
    utils.onSubsetFailure = (fn) => {
      failureListeners.add(fn)
      return () => void failureListeners.delete(fn)
    }
    options.sync.sync = (params) => {
      const epoch = ++syncEpoch
      const controller = new AbortController()
      const feed: FeedState = { settled: false, error: undefined, waiters: new Set() }
      currentFeed = feed
      let syncClosed = false
      let lastFetchError: Error | undefined
      let hasOkResponse = false
      let checkpointOnly = false
      const closeFeed = () => {
        syncClosed = true
        if (!controller.signal.aborted) controller.abort()
        rejectFeed(feed, new Error(`collection ${t.id} closed while preparing mutation acknowledgement`))
        if (currentFeed === feed) currentFeed = undefined
      }
      const wrapCleanup = (result: any, onCleanup: () => void) => {
        if (typeof result === "function") {
          return () => { onCleanup(); result() }
        }
        const stop = result?.cleanup
        return {
          ...(typeof result === "object" && result !== null ? result : {}),
          cleanup: () => {
            onCleanup()
            if (typeof stop === "function") stop()
          },
        }
      }
      const isValidHandshake = async (res: Response): Promise<string | undefined> => {
        if (!res.ok) return `collection ${t.id} shape request failed: ${res.status}`
        if (!res.headers.get("electric-handle") || !res.headers.get("electric-offset")) {
          return `collection ${t.id} shape response is missing Electric handle/offset headers`
        }
        if (res.status === 204) return undefined
        const contentType = (res.headers.get("content-type") ?? "").toLowerCase()
        if (!contentType.includes("application/json")) {
          return `collection ${t.id} shape response is not JSON`
        }
        try {
          const body = await res.clone().json()
          if (!Array.isArray(body)) return `collection ${t.id} shape response body is not an array`
          if (body.some((m: any) => m?.headers?.control === "must-refetch")) {
            return `collection ${t.id} shape requested must-refetch`
          }
          return undefined
        } catch (err) {
          return `collection ${t.id} shape response body is invalid JSON: ${err instanceof Error ? err.message : String(err)}`
        }
      }
      shapeOptions.fetchClient = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), "https://mecha.invalid")
        const isSubset = [...url.searchParams.keys()].some((k) => k.startsWith("subset__"))
        const isLive = url.searchParams.get("live") === "true"
        const response = fetchShape(input, init, controller.signal)
        if (isSubset || feed.settled) return response
        if (isLive && (onDemand || (hasOkResponse && lastFetchError === undefined))) {
          lastFetchError = undefined
          resolveFeed(feed)
          if (isReloading()) {
            markLiveReady()
          }
          return response
        }
        return response.then(async (res) => {
          if (controller.signal.aborted) return res
          if (!onDemand) {
            if (res.ok) {
              hasOkResponse = true
              lastFetchError = undefined
            } else {
              hasOkResponse = false
              lastFetchError = new Error(`collection ${t.id} shape request failed: ${res.status}`)
            }
            return res
          }
          const invalid = await isValidHandshake(res)
          if (invalid === undefined) {
            lastFetchError = undefined
            resolveFeed(feed)
            if (isReloading()) {
              markLiveReady()
            }
          } else {
            lastFetchError = new Error(invalid)
          }
          return res
        }, (err) => {
          if (!controller.signal.aborted) {
            hasOkResponse = false
            lastFetchError = err instanceof Error ? err : new Error(String(err))
          }
          throw err
        })
      }
      shapeOptions.onError = (e: any) => {
        if (syncClosed || controller.signal.aborted) return
        if (e?.status === 401 && shapes.forget(t.table)) return {}
        if (snapshotStore !== undefined && !onDemand && isTransientError(e)) return {}
        throw e
      }
      const checkpointed = t.checkpoint && (t.access?.scope === "public" || config.checkpointPrivate?.() === true)
      const checkpointing = checkpointed && config.onPublicChange
      const sink = idempotentSink({
        ...params,
        markReady() {
          params.markReady()
          // On-demand markReady() can fire from subset-end before the main
          // offset=now handshake starts; eager markReady() can fire from
          // onError when /auth/shape fails before fetchClient runs.
          if ((!onDemand || checkpointOnly) && hasOkResponse && lastFetchError === undefined && !controller.signal.aborted) {
            resolveFeed(feed)
          }
          if (checkpointing) checkpointing()
        },
        fail(error: unknown) {
          params.fail(error)
          if (!controller.signal.aborted) {
            failFeed(feed, error instanceof Error ? error : new Error(String(error)))
          }
        },
        ...(checkpointing ? {
          commit(signal?: AbortSignal) {
            const applied = params.commit(signal)
            if (applied !== true) {
              return withAcceptedReceipt(applied.then(checkpointing), whenSyncAccepted(applied))
            }
            checkpointing()
            return applied
          },
        } : {}),
      }, getKey)
      let markLiveReady = () => { sink.markReady() }
      const isReloading = () =>
        params.collection.status === "error" ||
        Boolean((params.collection as any).isReloading ?? (params.collection as any)._lifecycle?.reloading)
      if (checkpointed) {
        const saved = config.publicCheckpoint?.[t.id]
        if (config.publicCheckpoint) {
          if (!saved && !onDemand) throw new Error(`offline checkpoint has no rows for ${t.id}`)
          checkpointOnly = true
          hasOkResponse = true
          sink.begin()
          for (const value of saved?.rows ?? []) sink.write({ type: "insert", value })
          const applied = whenSyncAccepted(sink.commit())
          const ready = applied === true ? true : applied.then(() => {
            if (!controller.signal.aborted) sink.markReady()
          })
          if (ready === true) sink.markReady()
          return {
            cleanup: closeFeed,
            loadSubset(opts: LoadSubsetOptions) {
              opts.signal?.throwIfAborted()
              if (!onDemand || (saved && receiptCovers(opts, saved.receipts, saved.generation))) return ready
              const demand = getLoadSubsetDemandKey(opts)
              if (saved && demand !== undefined && !opts.refetch && saved.receipts.some(r =>
                r.generation === saved.generation && r.part === "single" && r.demand === demand &&
                r.query && r.query.limit === undefined && !r.query.offset
              )) return ready
              const error = new Error(`offline checkpoint does not cover ${t.id}: ${demand}`)
              for (const fn of failureListeners) fn(error)
              return Promise.reject(error)
            },
          }
        }
        if (checkpointing) publicSources.set(t.id, () => {
          const c = params.collection
          if (controller.signal.aborted || !c.isReady()) return undefined
          return {
            rows: Array.from(c._state.syncedData.values()),
            generation: (params.metadata?.collection.getApplied("electric:subset-generation") ?? 0) as number,
            receipts: (params.metadata?.collection.getApplied("electric:subset-receipts") ?? []) as CollectionCheckpoint["receipts"],
          }
        })
      }

      if (snapshotStore === undefined || onDemand) {
        let resetCoverage = () => {}
        // Electric's parsers run per SQL type, while a carrier belongs to a
        // column. Normalize here, where both the message and its field list are
        // present; this is also before a synced row can become an optimistic
        // mutation original or reach the durable outbox.
        const result = inner({
          ...sink,
          truncate: () => { resetCoverage(); sink.truncate() },
          write: (message: any) =>
            sink.write(
              message.value === undefined
                ? message
                : { ...message, value: normalizeRow(t.fields, message.value, "electric") },
            ),
        })
        const load = (result as any)?.loadSubset as ((opts: LoadSubsetOptions) => true | Promise<void>) | undefined
        if (!onDemand || load === undefined) return wrapCleanup(result, closeFeed)
        const loadSubset = coalescedLoad((opts: LoadSubsetOptions) => {
            return scheduleShape(() => scheduleSubset(async () => {
              await load(opts)
              const key = getLoadSubsetDemandKey(opts)
              const receipts = params.metadata!.collection.getApplied('electric:subset-receipts') as { demand: string; rowCount: number }[] | undefined
              for (let i = (receipts?.length ?? 0) - 1; i >= 0; i--) {
                if (receipts![i].demand === key) return receipts![i].rowCount
              }
            }, controller.signal, () => undefined), controller.signal, () => undefined).catch((error) => {
              // Released acquisitions still reject their callers, but cannot fail other views of the table.
              if (controller.signal.aborted || opts.signal?.aborted) throw error
              // A subset's request carries the stream's header but not its
              // onError, so a refused token is forgotten here as it is there.
              if ((error as { status?: number })?.status === 401) shapes.forget(t.table)
              for (const fn of failureListeners) fn(error)
              throw error
            })
          }, event => { for (const listener of traceListeners) listener({ ...event, epoch }) }, opts => collectionCovers(opts, params.metadata!))
        resetCoverage = loadSubset.reset
        return wrapCleanup({ ...(result as object), loadSubset }, () => { closeFeed(); loadSubset.reset() })
      }

      const activeSubject = t.access?.scope === "public" ? "" : (identity() ?? "")
      let persistChain: Promise<void> = Promise.resolve()
      let batchOps: ShapeSnapshotOp[] = []
      let batchTruncated = false
      // The rows as delivered, whole: an update carries the columns that
      // changed, and the snapshot keeps rows. Not the collection's own, which
      // wait while a write is in flight; those hold what a resumed stream,
      // which sends no snapshot, changes.
      const whole = new Map<string | number, Record<string, unknown>>()
      const skipHydration = Boolean(
        ((params.collection as any).isReloading ?? (params.collection as any)._lifecycle?.reloading) &&
        params.collection.status === "ready",
      )
      let hydrating = !skipHydration
      let liveReady = false
      const queuedCalls: Array<() => void> = []

      const enqueuePersist = (step: () => Promise<void>) => {
        const safeStep = () => (disposed || syncClosed ? Promise.resolve() : step())
        persistChain = persistChain.then(safeStep, safeStep).catch(() => {})
      }

      const applyBegin = (opts?: { snapshot?: boolean }) => {
        batchOps = []
        batchTruncated = opts?.snapshot === true
        if (batchTruncated) whole.clear()
        sink.begin(opts)
      }
      const applyWrite = (message: any) => {
        const normalized = message.value === undefined
          ? message
          : { ...message, value: normalizeRow(t.fields, message.value, "electric") }
        if (normalized.type === "delete") {
          const delKey = normalized.key ?? (normalized.value !== undefined ? getKey(normalized.value) : undefined)
          if (delKey !== undefined) {
            whole.delete(delKey)
            batchOps.push({ type: "delete", key: String(delKey) })
          }
        } else if (normalized.value !== undefined) {
          const key = getKey(normalized.value)
          const value = normalized.type === "update"
            ? { ...(whole.get(key) ?? params.collection._state.syncedData.get(key)), ...normalized.value }
            : normalized.value
          whole.set(key, value)
          batchOps.push({ type: "upsert", key: String(key), value })
        }
        sink.write(normalized)
      }
      const applyCommit = (signal?: AbortSignal) => {
        const ops = batchOps
        const truncated = batchTruncated
        batchOps = []
        batchTruncated = false
        const applied = sink.commit(signal)
        if (!signal?.aborted) {
          if (truncated) {
            enqueuePersist(() => snapshotStore.truncate(shapeId, activeSubject))
          }
          if (ops.length > 0) {
            enqueuePersist(() => snapshotStore.applyBatch(shapeId, activeSubject, ops, false))
          }
        }
        return applied
      }
      const applyMarkReady = () => {
        liveReady = true
        sink.markReady()
        enqueuePersist(() => snapshotStore.applyBatch(shapeId, activeSubject, [], true))
      }
      const applyTruncate = () => {
        batchOps = []
        batchTruncated = true
        whole.clear()
        sink.truncate()
      }

      if (disposed) {
        return closeFeed
      }

      if (!skipHydration) {
        void snapshotStore.load(shapeId, activeSubject).then((snap) => {
          if (disposed || syncClosed) return
          hydrating = false
          const hasRestoredOptimistic = ((collections[t.id] as any)?._state?.transactions?.size ?? 0) > 0
          if ((snap.ready || Boolean(config.provisional?.()) || hasRestoredOptimistic) && !liveReady && queuedCalls.length === 0) {
            sink.begin()
            for (const row of snap.rows) {
              sink.write({ type: "insert", value: row })
            }
            sink.commit()
            sink.markReady()
          }
          for (const call of queuedCalls.splice(0)) call()
        }, (err) => {
          hydrating = false
          for (const call of queuedCalls.splice(0)) call()
          if (disposed || syncClosed) return
          queueMicrotask(() => { throw err })
        })
      }

      const runOrQueue = (fn: () => void | true | Promise<void>, receipt = false): true | Promise<void> => {
        if (disposed || syncClosed) throw new DOMException("shape closed", "AbortError")
        if (!hydrating) return fn() ?? true
        if (!receipt) { queuedCalls.push(fn); return true }
        const signal = controller.signal
        let resolveAccepted!: () => void
        let rejectAccepted!: (error: unknown) => void
        const accepted = new Promise<void>((resolve, reject) => {
          resolveAccepted = resolve
          rejectAccepted = reject
        })
        accepted.catch(() => {})
        const visible = new Promise<void>((resolve, reject) => {
          const abort = () => {
            const err = new DOMException("shape closed", "AbortError")
            rejectAccepted(err)
            reject(err)
          }
          signal.addEventListener("abort", abort, { once: true })
          queuedCalls.push(() => {
            signal.removeEventListener("abort", abort)
            try {
              const res = fn() ?? true
              const acc = whenSyncAccepted(res)
              if (acc === true) resolveAccepted()
              else acc.then(() => resolveAccepted(), rejectAccepted)
              if (res === true) resolve()
              else res.then(() => resolve(), reject)
            } catch (error) {
              rejectAccepted(error)
              reject(error)
            }
          })
        })
        return withAcceptedReceipt(visible, accepted)
      }

      markLiveReady = () => {
        if (!disposed && !syncClosed) void runOrQueue(() => applyMarkReady())
      }

      const metadata = sink.metadata ? {
        ...sink.metadata,
        row: {
          ...sink.metadata.row,
          set: (key: any, value: any) => void runOrQueue(() => sink.metadata!.row.set(key, value)),
          delete: (key: any) => void runOrQueue(() => sink.metadata!.row.delete(key)),
        },
        collection: {
          ...sink.metadata.collection,
          set: (key: string, value: unknown) => void runOrQueue(() => sink.metadata!.collection.set(key, value)),
          delete: (key: string) => void runOrQueue(() => sink.metadata!.collection.delete(key)),
        },
      } : undefined

      const result = inner({
        ...sink,
        ...(metadata ? { metadata } : {}),
        begin: (opts?: { snapshot?: boolean }) => runOrQueue(() => applyBegin(opts)),
        write: (message: any) => runOrQueue(() => applyWrite(message)),
        commit: (signal?: AbortSignal) => runOrQueue(() => applyCommit(signal), true),
        markReady: () => runOrQueue(() => applyMarkReady()),
        truncate: () => runOrQueue(() => applyTruncate()),
      })
      return wrapCleanup(result, closeFeed)
    }
    changefeeds.set(t.id, {
      hasFailed: () => currentFeed?.error !== undefined,
      wait: (timeoutMs: number) => {
        const feed = currentFeed
        if (feed === undefined) {
          return {
            promise: collections[t.id].isReady()
              ? Promise.resolve()
              : Promise.reject(new Error(`collection ${t.id} has no active changefeed`)),
            cancel: () => {},
          }
        }
        if (feed.settled) {
          return {
            promise: feed.error ? Promise.reject(feed.error) : Promise.resolve(),
            cancel: () => {},
          }
        }
        let cancel = () => {}
        const promise = new Promise<void>((resolve, reject) => {
          const waiter = {
            resolve: () => {
              clearTimeout(timer)
              resolve()
            },
            reject: (err: Error) => {
              clearTimeout(timer)
              reject(err)
            },
          }
          const timer = setTimeout(() => {
            feed.waiters.delete(waiter)
            reject(new Error(`collection ${t.id} changefeed did not start within ${timeoutMs}ms`))
          }, timeoutMs)
          cancel = () => {
            clearTimeout(timer)
            feed.waiters.delete(waiter)
          }
          feed.waiters.add(waiter)
        })
        return { promise, cancel }
      },
    })
    const create = config.createShapeCollection ?? createCollection
    return create({
      // Never startSync: true. Sync begins on the first subscriber, so a
      // screen opens only the shapes its regions actually read.
      gcTime,
      ...options,
      utils,
    } as any)
  }

  const collections: Record<string, Collection<any, any, any>> = {}
  const isLocal = (t: Table) => t.durability === "tab" || t.durability === "device"
  for (const t of byId.values()) {
    if (isLocal(t)) {
      collections[t.id] = t.durability === "device"
        ? deviceCollection(t, config.deviceStorage)
        : createCollection(localOnlyCollectionOptions({ id: `mecha:${t.id}`, getKey: (item: any) => item[t.key] }))
      continue
    }
    collections[t.id] = shape(t)
  }

  function headers(extra: Record<string, string> = {}): Record<string, string> {
    const token = config.token?.()
    return {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...extra,
    }
  }

  async function requireOk(res: Response, what: string): Promise<Response> {
    // 4xx = the server rejected the write: retrying cannot help, and the
    // executor must roll back the optimistic state (NonRetriableError is the
    // executor's contract for that). Anything else stays retryable and the
    // outbox keeps trying.
    if (res.ok) return res
    const body = await res.text().catch(() => "")
    const message = `${what} failed: ${res.status} ${body.slice(0, 200)}`
    if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
      throw new NonRetriableError(message)
    }
    throw new Error(message)
  }

  function platformTxid(value: unknown): number {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") {
      throw new Error(`txid is not an integer: ${String(value)}`)
    }
    const parsed = typeof value === "bigint" ? value : BigInt(value)
    if (parsed < 0n || parsed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`txid is outside JavaScript's safe integer range: ${parsed}`)
    }
    return Number(parsed)
  }

  /**
   * Confirms a write by its transaction's visibility, the same way for every
   * write. The server names the transaction in the response (`x-txid`, set by
   * the pre-request hook in the write's own transaction), and the collection
   * resolves once its stream carries a change from that transaction or a
   * snapshot already holding it (electric-db-collection's awaitTxId).
   *
   * A write that changed no rows has no change for any stream to carry, so it
   * has nothing to confirm and resolves at once. That is what makes a replay
   * safe: the outbox replays, after a reload, a write an earlier page applied
   * but left before its stream confirmed, and the replay meets its own effect
   * — an insert its row (ignore-duplicates), a delete its row gone. Awaiting a
   * change there would wait on a stream that opened after the original
   * committed, time out, retry forever, and hold every later write behind it,
   * since the outbox runs one transaction at a time.
   *
   * Except where this reader still holds the row it named: an update or a
   * delete that changed nothing while the synced collection has the key is
   * the server refusing it (a row policy that shows the row but forbids the
   * change), and is refused here too, so the optimistic state rolls back. A
   * key the collection lacks is a row already gone.
   *
   * Which rows changed is the response's representation, so every write asks
   * for one.
   */
  async function confirmWrite(collectionId: string, res: Response, what: string, key?: unknown): Promise<void> {
    const changed = await res.json()
    if (!Array.isArray(changed)) throw new Error(`${what} returned a non-array representation`)
    if (changed.length === 0) {
      // The synced rows, not the optimistic view this write already changed;
      // @tanstack/db 0.8.0 has no public accessor for them.
      if (key !== undefined && (collections[collectionId] as any)._state.syncedData.has(key)) {
        throw new NonRetriableError(`${what} changed no rows: the server refused ${String(key)}, which this reader still holds`)
      }
      return
    }
    const txid = res.headers.get("x-txid")
    if (txid === null) throw new Error(`${what} changed rows but its response names no transaction (x-txid)`)
    await (collections[collectionId] as any).utils.awaitTxId(platformTxid(txid), CONFIRM_TIMEOUT_MS)
  }

  // Static per-table mutation function names: outbox replay after a reload
  // looks handlers up by name, so the registry must be derivable from config
  // alone.
  const mutationFns: Record<string, any> = {}
  // Outbox replay has no screen-owned subscriber; its acknowledgement keeps
  // the changes-only shape alive for the network request and its txid.
  // A write needs the changefeed handshake running, not status:ready —
  // Electric answers offset=now&log=changes_only with 204 or a suppressed
  // up-to-date, neither of which calls markReady().
  const hasActiveDependents = (collection: Collection<any, any, any>): boolean => {
    const subs = (collection as any).subscribers
    return Array.isArray(subs) && subs.some((d: any) => d.kind !== "subscription" && d.active)
  }
  const recoveries = new Map<string, Promise<void>>()
  const recoverErroredCollection = (tableId: string): Promise<void> => {
    const existing = recoveries.get(tableId)
    if (existing) return existing
    const collection = collections[tableId]
    const work = (async () => {
      if (collection.status !== "error") return
      if (hasActiveDependents(collection)) {
        let timer: ReturnType<typeof setTimeout> | undefined
        const reload = Promise.resolve((collection as any).reload())
        reload.catch(() => {})
        try {
          await Promise.race([
            reload,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error(`collection ${tableId} recovery did not finish within ${CONFIRM_TIMEOUT_MS}ms`)),
                CONFIRM_TIMEOUT_MS,
              )
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
      } else {
        await collection.cleanup()
      }
    })().finally(() => {
      if (recoveries.get(tableId) === work) recoveries.delete(tableId)
    })
    recoveries.set(tableId, work)
    return work
  }
  const mutationLease = async (tableId: string) => {
    const collection = collections[tableId]
    if ((collection.status as string) === "crashed") {
      throw new Error(`collection ${tableId} cannot acknowledge a mutation while crashed`)
    }
    if (recoveries.has(tableId) || (collection.status === "error" && !hasActiveDependents(collection))) {
      await recoverErroredCollection(tableId)
    }
    const changefeed = changefeeds.get(tableId)
    let stopReady = () => {}
    let stopError = () => {}
    let cancelWait = () => {}
    let subscription: ReturnType<typeof collection.subscribeChanges> | undefined
    let reloadPromise: Promise<unknown> | undefined
    let reloadTimer: ReturnType<typeof setTimeout> | undefined
    const failed = new Promise<never>((_, reject) => {
      stopError = collection.once("status:error", () => {
        reject(new Error(`collection ${tableId} failed while preparing mutation acknowledgement`))
      })
    })
    failed.catch(() => {})
    try {
      subscription = collection.subscribeChanges(() => {}, { includeInitialState: false })
      if (collection.status === "error" || changefeed?.hasFailed()) {
        reloadPromise = Promise.resolve((collection as any).reload())
        reloadPromise.catch(() => {})
      }
      const waitForFeed = () => {
        if (!changefeed) return Promise.resolve()
        const wait = changefeed.wait(CONFIRM_TIMEOUT_MS)
        cancelWait = wait.cancel
        return wait.promise
      }
      const started = reloadPromise
        ? Promise.race([
          (changefeed && !changefeed.hasFailed()
            ? Promise.all([reloadPromise, waitForFeed()])
            : reloadPromise.then(() => waitForFeed())
          ).then(() => undefined),
          new Promise<never>((_, reject) => {
            reloadTimer = setTimeout(
              () => reject(new Error(`collection ${tableId} changefeed did not restart within ${CONFIRM_TIMEOUT_MS}ms`)),
              CONFIRM_TIMEOUT_MS,
            )
          }),
        ])
        : changefeed
          ? waitForFeed()
          : collection.isReady()
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
              stopReady = collection.once("status:ready", () => resolve())
            })
      started.catch(() => {})
      await Promise.race([started, failed])
      const active = subscription
      return () => active.unsubscribe()
    } catch (error) {
      subscription?.unsubscribe()
      throw error
    } finally {
      if (reloadTimer !== undefined) clearTimeout(reloadTimer)
      cancelWait()
      stopReady()
      stopError()
    }
  }
  const adoptedMetadata = new Map<string, { adoptedFrom: string | null; subject: string; provisional: false }>()
  const effectiveMetadata = (tx: any) => {
    const adopted = typeof tx?.id === "string" ? adoptedMetadata.get(tx.id) : undefined
    return adopted ? { ...tx?.metadata, ...adopted } : tx?.metadata
  }
  const assertMutationAccount = (tableId: string, metadata: any) => {
    if (disposed) {
      throw new Error(`collection ${tableId} client was disposed while preparing mutation acknowledgement`)
    }
    const expected = metadata?.subject
    if (expected !== undefined && (identity() ?? null) !== expected) {
      throw new Error(`collection ${tableId} account changed while preparing mutation acknowledgement`)
    }
  }
  // PostgREST rejects generated and trigger-managed columns on write.
  const cleanRow = (row: any) => {
    if (!row || typeof row !== "object") return row
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(row)) {
      if (!k.startsWith("$") && k !== "txid" && k !== "scope_id") {
        out[k] = v
      }
    }
    return out
  }
  const rebindOwner = (t: Table, row: any, meta: any) => {
    if (!row || typeof row !== "object" || meta?.adoptedFrom === undefined || !meta?.subject) return row
    const ownerCols = ownerColumnsOf(t)
    if (ownerCols.length === 0) return row
    const isPriv = t.access?.scope === "private"
    let next = row
    for (const col of ownerCols) {
      const cur = next[col]
      if (cur === meta.adoptedFrom || (isPriv && (cur === undefined || cur === null || cur === ""))) {
        next = { ...next, [col]: meta.subject }
      }
    }
    return next
  }
  for (const t of byId.values()) {
    // Local tiers take no mutation handlers — see `durability`.
    if (isLocal(t)) continue
    mutationFns[`insert:${t.id}`] = async ({ transaction, idempotencyKey }: any) => {
      const release = await mutationLease(t.id)
      try {
        const meta = effectiveMetadata(transaction)
        assertMutationAccount(t.id, meta)
        const row = rebindOwner(t, transaction.mutations[0].modified, meta)
        const res = await doFetch(`${crudUrl}/${t.table}`, {
          method: "POST",
          headers: headers({ Prefer: "return=representation", "Idempotency-Key": idempotencyKey }),
          body: JSON.stringify(cleanRow(row)),
        })
        await requireOk(res, `insert ${t.table}`)
        await confirmWrite(t.id, res, `insert ${t.table}`)
        if (typeof transaction.id === "string") adoptedMetadata.delete(transaction.id)
        setPhase(`${t.id}:${row[t.key]}`, null)
      } finally {
        release()
      }
    }
    mutationFns[`update:${t.id}`] = async ({ transaction }: any) => {
      const release = await mutationLease(t.id)
      try {
        const meta = effectiveMetadata(transaction)
        assertMutationAccount(t.id, meta)
        const m = transaction.mutations[0]
        const key = m.key ?? m.original?.[t.key]
        const changes = m.changes && t.access?.scope === "private" && meta?.adoptedFrom !== undefined && m.changes[t.access.owner] === meta.adoptedFrom
          ? { ...m.changes, [t.access.owner]: meta.subject }
          : m.changes
        const res = await doFetch(`${crudUrl}/${t.table}?${t.key}=eq.${encodeURIComponent(key)}`, {
          method: "PATCH",
          headers: headers({ Prefer: "return=representation" }),
          body: JSON.stringify(cleanRow(changes)),
        })
        await requireOk(res, `update ${t.table}`)
        await confirmWrite(t.id, res, `update ${t.table}`, key)
        if (typeof transaction.id === "string") adoptedMetadata.delete(transaction.id)
        setPhase(`${t.id}:${key}`, null)
      } finally {
        release()
      }
    }
    mutationFns[`delete:${t.id}`] = async ({ transaction }: any) => {
      const release = await mutationLease(t.id)
      try {
        const meta = effectiveMetadata(transaction)
        assertMutationAccount(t.id, meta)
        const m = transaction.mutations[0]
        const key = m.key ?? m.original?.[t.key]
        const res = await doFetch(`${crudUrl}/${t.table}?${t.key}=eq.${encodeURIComponent(key)}`, {
          method: "DELETE",
          headers: headers({ Prefer: "return=representation" }),
        })
        await requireOk(res, `delete ${t.table}`)
        await confirmWrite(t.id, res, `delete ${t.table}`, key)
        if (typeof transaction.id === "string") adoptedMetadata.delete(transaction.id)
        setPhase(`${t.id}:${key}`, null)
      } finally {
        release()
      }
    }
  }

  const leader = snapshotStore !== undefined
    ? soleLeader()
    : (typeof window === "undefined" ? electLeader() : pageLeader(window, electLeader()))
  const baseOnlineDetector = snapshotStore !== undefined ? new WebOnlineDetector() : undefined
  const onlineDetector = baseOnlineDetector !== undefined
    ? {
      subscribe: (cb: () => void) => baseOnlineDetector.subscribe(cb),
      notifyOnline: () => baseOnlineDetector.notifyOnline(),
      isOnline: () =>
        typeof navigator !== "undefined" && typeof navigator.onLine === "boolean"
          ? navigator.onLine
          : true,
      dispose: () => baseOnlineDetector.dispose(),
    }
    : undefined
  const executor = startOfflineExecutor({
    collections,
    mutationFns,
    storage: outboxStorage,
    jitter: true,
    leaderElection: leader,
    ...(onlineDetector ? { onlineDetector } : {}),
    // A queued write replays only under the subject that made it: another
    // account's, or one made before its database was recreated, is refused by
    // row security, and replaying it as this reader's would be wrong anyway.
    // A write queued before subjects were recorded names none, and is dropped,
    // except one explicitly marked provisional during an offline first boot.
    beforeRetry: (txs: any[]) => {
      const cutoff = Date.now() - maxAge
      const subject = identity() ?? null
      return txs.filter((tx) => {
        if (tx.createdAt.getTime() <= cutoff) return false
        if (tx.metadata?.subject === subject) return true
        if (config.allowProvisionalAdoption !== false && subject !== null && !config.provisional?.() && tx.metadata?.provisional === true) {
          tx.metadata = {
            ...tx.metadata,
            adoptedFrom: tx.metadata.subject ?? null,
            subject,
            provisional: false,
          }
          return true
        }
        return false
      })
    },
  })

  // The outbox doubles its wait at every failure, to 78 s, and the browser's
  // `online` alone would end it, which says nothing of a server. Its count of
  // failures goes too: a write refused by a server still starting is tried
  // again in a second, not after the outage's last wait. Writes go in order,
  // so the first is the only one that waits.
  async function resend(): Promise<void> {
    const { scheduler, executor: runner } = executor as any
    if (!runner) return
    const first = () => scheduler.getAllPendingTransactions()[0]
    const waiting = first()?.id
    // One sent before the return may yet fail into the old wait.
    if (scheduler.getRunningCount() > 0) await runner.executeAll()
    const still = first()
    if (disposed || still === undefined || still.id !== waiting) return
    scheduler.updateTransaction({ ...still, retryCount: 0, nextAttemptAt: Date.now() })
    await runner.executeAll()
  }

  // A remote batch is one offline transaction over the whole set: one commit,
  // one retry, all of it or none. What it does NOT do is pace itself — a fold
  // that states ten thousand rows against a synced table sends them as one
  // commit and hopes.
  //
  // Pacing it here is easy and wrong: splitting the set buys a bounded commit
  // by giving up the all-or-nothing that is the reason to have one. Both at
  // once takes a single request the server applies in a single transaction, so
  // what reopens this is a bulk endpoint on the proxy, not a library.
  //
  // Two costs measured at ten thousand rows in a tab collection, both live on
  // @tanstack/db 0.8.7. A batch deleting in key order splices a shared sorted
  // key array once per row — half the array each time, quadratic in the table,
  // 40 ms of a clear. And a local tier's write mints a UUID and builds a
  // transaction per row for a collection with nothing to be optimistic
  // against: 33 ms of the same clear. The library has the fast path for each —
  // truncate() drops the sorted keys in one assignment, and the sync writer's
  // begin/write/commit skips the optimistic machinery entirely — but both sit
  // inside a SyncConfig.sync belonging to whoever wrote the collection
  // options, and for these rows that is the library: electric's exposes
  // awaitTxId and awaitMatch, local-only's exposes acceptMutations. Either one
  // publishing a truncate or a bulk write reopens this; so would taking over
  // their sync.
  function run(tableId: string, mutationFnName: string, phaseKeys: string[], mutate: () => void): Promise<void> {
    const subject = identity() ?? null
    const isProv = Boolean(config.provisional?.())
    const execute = () => {
      if (disposed) throw new Error(`collection ${tableId} client was disposed while recovering`)
      if ((identity() ?? null) !== subject) {
        throw new Error(`collection ${tableId} account changed while recovering`)
      }
      for (const phaseKey of phaseKeys) setPhase(phaseKey, "queued")
      // autoCommit off: mutate() would otherwise self-commit and race the
      // explicit commit below into "no longer pending".
      const tx = executor.createOfflineTransaction({
        mutationFnName,
        autoCommit: false,
        metadata: { subject, ...(isProv ? { provisional: true } : {}) },
      })
      tx.mutate(mutate)
      return tx.commit().then(() => undefined)
    }
    const pendingRecovery = recoveries.get(tableId)
    if (pendingRecovery) return pendingRecovery.then(execute)
    if (collections[tableId].status !== "error") return execute()
    return recoverErroredCollection(tableId).then(execute)
  }

  function ownerColumnsOf(t: Table | undefined): string[] {
    if (!t) return []
    const cols = new Set<string>()
    if (t.access?.scope === "private") cols.add(t.access.owner)
    if (t.access?.scope === "public" && t.access.owner !== undefined) cols.add(t.access.owner)
    for (const f of t.fields ?? []) {
      const def = (f as { default?: string }).default
      if (def === "auth_uid()" || (f.type === "uuid" && (f.name === "owner" || f.name === "user_id"))) {
        cols.add(f.name)
      }
    }
    return [...cols]
  }

  function rewriteMutationOwners(
    mutations: any[] | undefined,
    ownerCols: string[],
    isPrivate: boolean,
    fromId: string | null,
    toSubject: string,
  ): void {
    if (!Array.isArray(mutations) || ownerCols.length === 0) return
    for (const m of mutations) {
      if (!m || typeof m !== "object") continue
      for (const ownerCol of ownerCols) {
        if (m.modified && typeof m.modified === "object") {
          if (m.modified[ownerCol] === fromId || (isPrivate && !m.modified[ownerCol])) {
            m.modified = { ...m.modified, [ownerCol]: toSubject }
          }
        }
        if (m.changes && typeof m.changes === "object" && m.changes[ownerCol] === fromId) {
          m.changes = { ...m.changes, [ownerCol]: toSubject }
        }
      }
    }
  }

  async function adoptProvisionalSubject(fromSubjectOrNext: string | null, maybeToSubject?: string): Promise<number> {
    if (config.allowProvisionalAdoption === false) return 0
    const fromSubject = maybeToSubject === undefined ? null : fromSubjectOrNext
    const toSubject = maybeToSubject === undefined ? (fromSubjectOrNext ?? "") : maybeToSubject
    if (!toSubject) throw new Error("adoptProvisionalSubject requires a non-empty target subject")
    await executor.waitForInit()
    const keys = await outboxStorage.keys()
    let adopted = 0
    const adoptedFromById = new Map<string, string | null>()
    const adoptedMetaById = new Map<string, { adoptedFrom: string | null; subject: string; provisional: false }>()
    for (const key of keys) {
      const raw = await outboxStorage.get(key)
      if (!raw) continue
      const parsed = JSON.parse(raw)
      const meta = parsed?.metadata
      if (!meta || (meta.provisional !== true && (fromSubject === null || meta.subject !== fromSubject))) continue
      const effectiveFrom: string | null = meta.subject ?? fromSubject
      const nextMeta = {
        adoptedFrom: meta.adoptedFrom !== undefined ? meta.adoptedFrom : effectiveFrom,
        subject: toSubject,
        provisional: false as const,
      }
      parsed.metadata = {
        ...meta,
        ...nextMeta,
      }
      const tableId = typeof parsed.mutationFnName === "string" ? parsed.mutationFnName.replace(/^(insert|update|delete):/, "") : ""
      const t = byId.get(tableId)
      rewriteMutationOwners(parsed.mutations, ownerColumnsOf(t), t?.access?.scope === "private", effectiveFrom, toSubject)
      await outboxStorage.set(key, JSON.stringify(parsed))
      if (typeof parsed.id === "string") {
        adoptedFromById.set(parsed.id, effectiveFrom)
        adoptedMetaById.set(parsed.id, nextMeta)
        adoptedMetadata.set(parsed.id, nextMeta)
      }
      adopted++
    }
    if (adopted > 0) {
      const scheduler = (executor as any).scheduler
      const pending: any[] = scheduler?.getAllPendingTransactions?.() ?? []
      if (pending.length > 0) {
        const touchedCollections = new Set<any>()
        const updated = pending.map((tx) => {
          if (!adoptedFromById.has(tx.id)) return tx
          const effectiveFrom = adoptedFromById.get(tx.id) ?? fromSubject
          const nextMeta = adoptedMetaById.get(tx.id)!
          const tableId = typeof tx.mutationFnName === "string" ? tx.mutationFnName.replace(/^(insert|update|delete):/, "") : ""
          const t = byId.get(tableId)
          const ownerCols = ownerColumnsOf(t)
          const isPriv = t?.access?.scope === "private"
          rewriteMutationOwners(tx.mutations, ownerCols, isPriv, effectiveFrom, toSubject)
          const restTx = (executor as any).restorationTransactions?.get?.(tx.id)
          if (restTx) {
            restTx.metadata = { ...restTx.metadata, ...nextMeta }
            if (restTx.mutations) {
              rewriteMutationOwners(restTx.mutations, ownerCols, isPriv, effectiveFrom, toSubject)
              for (const m of restTx.mutations) {
                if (m?.collection) touchedCollections.add(m.collection)
              }
            }
          }
          tx.metadata = { ...tx.metadata, ...nextMeta }
          return {
            ...tx,
            nextAttemptAt: Date.now(),
            metadata: { ...tx.metadata },
          }
        })
        scheduler.updateTransactions?.(updated)
        for (const col of touchedCollections) {
          col._state?.recomputeOptimisticState?.(true)
        }
      }
      ;(executor.getOnlineDetector?.() as any)?.notifyOnline?.()
      void (executor as any).executor?.executeAll?.()?.catch?.(() => {})
    }
    return adopted
  }

  type Invalidation = {
    listeners: Set<InvalidationListener>; stop: () => void; ready: boolean; checkScope: () => void
    epoch: number; idle: ReturnType<typeof setTimeout> | null; subject: ReturnType<typeof identity>
  }
  const invalidations = new Map<string, Invalidation>()
  let epochs = 0
  const invalidationIdleMs = config.shapeIdleMs ?? SHAPE_IDLE_MS
  function retire(tableId: string, state: Invalidation) {
    if (state.idle !== null) clearTimeout(state.idle)
    state.idle = null
    if (invalidations.get(tableId) === state) invalidations.delete(tableId)
    state.stop()
  }
  function invalidationEpoch(tableId: string): number | null {
    const state = invalidations.get(tableId)
    return state !== undefined && state.ready && state.subject === identity() ? state.epoch : null
  }
  function subscribeInvalidation(tableId: string, listener: InvalidationListener): () => void {
    const t = byId.get(tableId)
    if (t === undefined) throw new Error(`unknown table id: ${tableId}`)
    let state = invalidations.get(tableId)
    // A stream kept through its idle grace belongs to the account that opened
    // it; another account's first listener starts its own.
    if (state !== undefined && state.listeners.size === 0 && state.subject !== identity()) {
      retire(tableId, state)
      state = undefined
    }
    if (state === undefined) {
      const subject = identity()
      const checkScope = () => {
        if (identity() !== subject) throw new Error(`invalidation subscription for ${t.table} outlived its account`)
      }
      const active: Invalidation = { listeners: new Set(), stop: () => {}, ready: false, checkScope, epoch: ++epochs, idle: null, subject }
      invalidations.set(tableId, active)
      state = active
      const publish = (changes?: readonly InvalidationChange[]) => {
        active.epoch = ++epochs
        if (active.listeners.size === 0) return
        checkScope()
        for (const fn of active.listeners) fn(changes)
      }
      if (isLocal(t)) {
        const subscription = collections[tableId].subscribeChanges(
          (changes) => publish(changes as unknown as InvalidationChange[]),
          { includeInitialState: false },
        )
        let stopped = false
        collections[tableId].onFirstReady(() => {
          if (stopped) return
          active.ready = true
          publish()
        })
        active.stop = () => {
          stopped = true
          active.ready = false
          active.epoch = ++epochs
          subscription.unsubscribe()
        }
      } else {
        const controller = new AbortController()
        // An idle stream outliving its account stops instead of asking as it.
        const inScope = () => {
          if (active.listeners.size === 0 && identity() !== subject) {
            retire(tableId, active)
            throw new DOMException("retired with its account", "AbortError")
          }
          checkScope()
        }
        const scoped = (value: () => Promise<string>) => async () => {
          inScope()
          const result = await value()
          inScope()
          return result
        }
        const watched = watchReturn()
        const stream = new ShapeStream({
          url: `${electricUrl}/v1/shape`,
          log: "changes_only",
          offset: "now",
          // Whole rows, so a read's predicate can be tested on any change:
          // without them an update names only the columns it changed and a
          // delete only the key.
          params: { table: t.table, where: scoped(shapes.where(t.table)) as any, replica: "full" },
          headers: { Authorization: scoped(shapes.authorization(t.table)) },
          fetchClient: (input, init) => watched(subsetFetch(input, init, controller.signal), input, init, controller.signal),
          parser: parserOf(t),
          signal: controller.signal,
          onError: (error: any) => {
            if (error?.status === 401 && identity() === subject && shapes.forget(t.table)) return {}
          },
        })
        const unsubscribe = stream.subscribe((messages) => {
          if (controller.signal.aborted) return
          const changes: InvalidationChange[] = []
          let unknown = false
          for (const message of messages) {
            const headers = message.headers as { control?: string; operation?: InvalidationChange["type"] }
            if (headers.control === "must-refetch") {
              active.ready = false
              active.epoch = ++epochs
            }
            // Rows a reader lost reach of go by a move-out, which names a
            // pattern and no row: which rows moved is not known here.
            if ((headers as { event?: string }).event === "move-out") unknown = true
            if (headers.operation !== undefined) {
              const { key, value, old_value } = message as unknown as {
                key: string; value: Record<string, unknown>; old_value?: Record<string, unknown>
              }
              const row = normalizeRow(t.fields, value, "electric")
              changes.push(
                headers.operation === "insert" ? { type: "insert", key, value: row }
                : headers.operation === "delete" ? { type: "delete", key, previousValue: row }
                : { type: "update", key, value: row, previousValue: normalizeRow(t.fields, { ...value, ...old_value }, "electric") },
              )
            }
            if (headers.control === "up-to-date" && !active.ready) {
              active.ready = true
              unknown = true
            }
          }
          if (unknown) publish()
          else if (changes.length > 0) publish(changes)
        }, (error) => {
          if (controller.signal.aborted) return
          retire(tableId, active)
          queueMicrotask(() => { throw error })
        })
        active.stop = () => {
          active.ready = false
          active.epoch = ++epochs
          controller.abort()
          unsubscribe()
        }
      }
    }
    state.checkScope()
    // A listener can be reused by callers; each subscription still owns one
    // reference, so stopping one must not detach another.
    const active: Invalidation = state
    const notify: InvalidationListener = (changes) => listener(changes)
    if (active.idle !== null) {
      clearTimeout(active.idle)
      active.idle = null
    }
    active.listeners.add(notify)
    if (active.ready) queueMicrotask(() => {
      if (active.listeners.has(notify)) {
        active.checkScope()
        notify()
      }
    })
    return () => {
      active.listeners.delete(notify)
      if (active.listeners.size > 0 || invalidations.get(tableId) !== active || active.idle !== null) return
      // Kept through a grace, so the next screen's read finds it caught up
      // instead of paying a fresh catch-up for every dependency.
      if (invalidationIdleMs <= 0) retire(tableId, active)
      else active.idle = setTimeout(() => retire(tableId, active), invalidationIdleMs)
    }
  }

  return {
    collections,
    publicCheckpoint() {
      const result: Record<string, CollectionCheckpoint> = {}
      for (const [id, snapshot] of publicSources) {
        const saved = snapshot()
        if (saved) result[id] = saved
      }
      return result
    },
    subscribeInvalidation,
    invalidationEpoch,
    adoptProvisionalSubject,
    dispose() {
      disposed = true
      for (const [tableId, state] of invalidations) retire(tableId, state)
      ;(executor as any).executor?.clear?.()
      executor.dispose()
    },
    ready: executor.waitForInit().then(() => undefined),
    insert(tableId, rows) {
      const t = byId.get(tableId)
      if (!t) throw new Error(`unknown table id: ${tableId}`)
      const normalizedRows = rows.map((row) => normalizeRow(t.fields, row))
      for (const row of normalizedRows) {
        if (row[t.key] === undefined) {
          throw new Error(`insert ${tableId}: caller must mint '${t.key}' — retries depend on it`)
        }
      }
      if (normalizedRows.length === 0) return Promise.resolve()
      // One call, whatever the batch's size: the collection recomputes the live
      // queries over this table once for it. A local table has no database to
      // fill the columns a row leaves out, so its defaults land here, as they
      // do when a device row is read back (deviceCollection).
      if (isLocal(t)) return Promise.resolve(void collections[tableId].insert(normalizedRows.map((row) => withDefaults(t.fields, row))))
      return run(
        tableId,
        `insert:${tableId}`,
        normalizedRows.map((row) => `${tableId}:${String(row[t.key])}`),
        () => collections[tableId].insert(normalizedRows),
      )
    },
    update(tableId, edits) {
      const t = byId.get(tableId)
      if (!t) throw new Error(`unknown table id: ${tableId}`)
      if (edits.length === 0) return Promise.resolve()
      const normalizedEdits = edits.map((edit) => ({ ...edit, changes: normalizeRow(t.fields, edit.changes) }))
      const keys = normalizedEdits.map((e) => e.key)
      // The collection hands back one draft per key, in the order asked for, so
      // each edit's changes land on its own row.
      const apply = () =>
        collections[tableId].update(keys, (drafts: any) => {
          const list = Array.isArray(drafts) ? drafts : [drafts]
          list.forEach((draft, i) => Object.assign(draft, normalizedEdits[i].changes))
        })
      if (isLocal(t)) return Promise.resolve(void apply())
      return run(tableId, `update:${tableId}`, keys.map((k) => `${tableId}:${k}`), apply)
    },
    remove(tableId, keys) {
      const t = byId.get(tableId)
      if (!t) throw new Error(`unknown table id: ${tableId}`)
      if (keys.length === 0) return Promise.resolve()
      if (isLocal(t)) return Promise.resolve(void collections[tableId].delete(keys))
      return run(
        tableId,
        `delete:${tableId}`,
        keys.map((k) => `${tableId}:${k}`),
        () => collections[tableId].delete(keys),
      )
    },
    syncPhase(tableId, key) {
      return phases.get(`${tableId}:${key}`)
    },
    subscribeSyncPhases(listener) {
      phaseListeners.add(listener)
      return () => phaseListeners.delete(listener)
    },
  }
}
