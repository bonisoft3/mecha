// mecha's cluster for many subjects on one PGlite connection: guests minted
// with HS256 tokens, each request's role, scopes and claims set inside its own
// transaction (postgrest-js), and Electric's shape protocol answered for the
// subject a shape token names (mecha-browser's shapes.ts), and the app's
// drains called as their tables change (mecha-browser's drains.ts).
// Routes: /auth/guest, /auth/refresh, /auth/account, /auth/rename, /auth/whoami,
// /auth/shape, /auth/register/start, /auth/register/verify, /auth/login/start,
// /auth/login/verify, /auth/oidc/*, /auth/session*, /auth/signout, /crud/*,
// /electric/v1/shape, /electric/v1/live.
import type { PGlite } from '@electric-sql/pglite'
import { createRestHandler, scopeSql, planRead, ReadQueryError, type ReadSchema } from '@mecha/postgrest-js'
import { type Exchange } from '../../../services/auth/exchange.ts'
import { type AdminPolicy, type AuthDb, authCore, type Passkeys, type RecoveryConfig, type Row } from '../../../services/auth/core.ts'
import {
  androidOrigins,
  STACK_ISSUER,
  isSession,
  nativeSchemesFrom,
  signJwt,
  verifyJwt,
} from '../../../services/auth/jwt.ts'
import { ANON_PUBLIC_SHAPE_SQL, PUBLIC_WHERE, shapeWhere } from '../../../services/auth/where.ts'
import type { Provider } from '../../../services/auth/oidc.ts'
import { AUTH_TABLES, EVOLVE_AUTH_TABLES, prepareAuthTables, LINK_PER_PROVIDER, sealAuthTables, STAMP_EFFECTS } from '../../../services/auth/schema.ts'
import type { Time } from '../../mecha-browser/cluster.ts'
import { createDrains, type Drain, type Drains } from '../../mecha-browser/drains.ts'
import { createShapes, type LivePollResolver, type ShapeRead } from '../../mecha-browser/shapes.ts'
import { parseTraceparent, SPAN_KIND, startTrace, type Telemetry, type TraceContext } from '../../mecha-browser/telemetry.ts'
import { installWalCapture, removeWalCapture, type WalSink, type WalSource } from '../../mecha-browser/wal.ts'
import { publicSnapshot, PublicSnapshotCapacity, PUBLIC_SNAPSHOT_LIMIT, type PublicSnapshot } from './public-snapshot.ts'
import { createSnapshotCoordinator, NOTIFY_CHANNEL, type BatchMachine, type Computation, type Output, type Snapshot, type SnapshotCoordinator, type SnapshotIdentity } from '../../compute-snapshot/src/index.ts'
import { lanes } from './lanes.ts'

export interface EdgeClusterConfig {
  armFlagAudit?: () => Promise<void>
  publishFlagEvent?: (event: Row) => Promise<void>
  admission?: boolean
  /** Admission decides guests too (services/auth/core.ts). */
  admissionGuests?: boolean
  passkeys?: Passkeys
  accountsOnly?: boolean
  admin?: AdminPolicy
  db: PGlite
  /** Server tables that carry shapes. */
  tables: string[]
  schema?: ReadSchema & Record<string, { durability?: string }>
  /** The HS256 secret every token is signed with. */
  secret: string
  /** Where a request's failure is written before it is answered as a 500. */
  log: (line: string) => void
  /** A change whose row could not be read back: the shape log has a hole. */
  fail: (error: Error) => void
  drains?: Drain[]
  /** The earliest retry of a failed drain moved (drains.ts). */
  retry?: () => void
  compute?: { computations: Computation[]; machine: BatchMachine; retainSnapshot?(identity: SnapshotIdentity): Promise<void>; execute?(snapshot: Snapshot): Promise<Output>; changed(): void }
  rpId?: string
  origin?: string
  androidApkKeyHashes?: string | readonly string[]
  nativeSchemes?: string | readonly string[]
  providers?: Record<string, Provider>
  /** Sign-in by another service's token (services/auth/exchange.ts). */
  exchanges?: Record<string, Exchange>
  fetcher?: typeof fetch
  recovery?: RecoveryConfig
  time?: Time
  telemetry?: Telemetry
  wal?: WalSink
}

export interface EdgeCluster {
  drainFlagEvents(): Promise<void>
  handle: (req: Request) => Promise<Response>
  /** A /crud/* request as the service role, for the object's own clock:
   * what the ticker writes on the container tier. Never routed. */
  service: (req: Request, source?: WalSource) => Promise<Response>
  /** Runs `fn` on the cluster's serialized PGlite queue after shape triggers
   * are installed. */
  serialize: <T>(fn: () => Promise<T>, priority?: 'high' | 'low') => Promise<T>
  publicSnapshot<T>(generation: string, use: (snapshot: PublicSnapshot) => Promise<T>, priority?: 'high' | 'low'): Promise<T>
  /** The drains, installed and called once on first use: never by a boot
   * that only migrates, whose drains may name tables the migration makes. */
  drains: () => Promise<Drains>
  /** The drains once installed, or null. */
  installed: () => Drains | null
  compute(): Promise<SnapshotCoordinator | null>
  read<T>(use: () => Promise<T>): Promise<T>
  stop: () => Promise<void>
}

// The auth service's lifetimes (services/auth/main.ts).
const USER_TOKEN_TTL_S = 7 * 24 * 3600
const REFRESH_TOKEN_TTL_S = 90 * 24 * 3600
const SHAPE_TOKEN_TTL_S = 900
const STATE_TTL_S = 300

const enc = new TextEncoder()
type Claims = Record<string, unknown>

function json(status: number, body: unknown, cookies: string[] = []): Response {
  const headers = new Headers({ 'content-type': 'application/json' })
  for (const c of cookies) headers.append('set-cookie', c)
  return new Response(JSON.stringify(body), { status, headers })
}

const now = () => Math.floor(Date.now() / 1000)

export async function createEdgeCluster(cfg: EdgeClusterConfig): Promise<EdgeCluster> {
  const accountsOnly = cfg.accountsOnly || cfg.admission
  const { db, secret, log } = cfg
  const allowedAndroidOrigins = androidOrigins(cfg.androidApkKeyHashes)
  const allowedNativeSchemes = nativeSchemesFrom(cfg.nativeSchemes)
  const lane = lanes()
  let halted: Error | null = null
  const halt = (err: Error) => {
    if (halted) return
    halted = err
    cfg.fail(err)
  }
  const shapesFail = (err: Error) => {
    if (!halted) cfg.fail(err)
  }
  const stamp = cfg.time === undefined ? null : async () => {
    await db.query(`SELECT set_config('mecha.clock', $1, false)`, [new Date(cfg.time!.now()).toISOString()])
  }
  // Interactive API work takes the api lane, a shape's reach among it: a screen mounts only once
  // its shapes answer, and in the low lane that waited behind every render and background drain.
  // Subset snapshots and prefetches take the low one.
  const serialize = <T>(fn: () => Promise<T>, priority: 'high' | 'low' = 'high'): Promise<T> =>
    lane(async () => {
      if (halted) throw halted
      if (stamp !== null) await stamp()
      return fn()
    }, priority === 'high' ? 'api' : 'low')
  const serializeLow = <T>(fn: () => Promise<T>): Promise<T> => serialize(fn, 'low')
  let shapes: Awaited<ReturnType<typeof createShapes>>
  let shapesReady: Promise<void> | undefined
  const publicCache = new Map<string, boolean>()
  const anonPublicCache = new Map<string, boolean>()
  const anonPublicShapeCache = new Map<string, boolean>()
  const shapeTableSet = new Set(cfg.tables)
  // services/auth/main.ts's tableScope: every base table the relation reaches
  // has scope_id generated as the literal 'public:' with no inheriting child.
  const warmPublicCache = async (tables: string[]) => {
    if (tables.length === 0) return
    const { rows } = await db.query<{ name: string; p: boolean }>(
      `WITH RECURSIVE input(name, oid) AS (
        SELECT t, to_regclass('public.' || t)::oid
        FROM unnest($1::text[]) AS t
      ),
      deps(name, oid) AS (
        SELECT name, oid FROM input WHERE oid IS NOT NULL
        UNION
        SELECT deps.name, d.refobjid
        FROM deps
        JOIN pg_catalog.pg_rewrite r ON r.ev_class = deps.oid
        JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass
          AND d.objid = r.oid
          AND d.refclassid = 'pg_catalog.pg_class'::regclass
          AND d.refobjid <> deps.oid
      )
      SELECT i.name,
        (i.oid IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM deps
          LEFT JOIN pg_catalog.pg_class c ON c.oid = deps.oid
          WHERE deps.name = i.name AND (
            c.oid IS NULL
            OR c.relkind NOT IN ('r', 'v')
            OR (c.relkind = 'r' AND NOT EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a
              JOIN pg_catalog.pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
              WHERE a.attrelid = c.oid AND a.attname = 'scope_id'
                AND a.attnotnull AND NOT a.attisdropped AND a.attgenerated = 's'
                AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = c.oid)
                AND pg_catalog.pg_get_expr(ad.adbin, ad.adrelid) = $2
            ))
          )
        )) AS p
      FROM input i`,
      [tables, "'public:'::text"],
    )
    for (const row of rows) publicCache.set(row.name, row.p)
  }
  const warmAnonPublicCache = async (table: string): Promise<boolean> => {
    const { rows } = await db.query<{ exists: boolean; admitted: boolean }>(
      `WITH RECURSIVE deps(oid) AS (
        SELECT to_regclass('public.' || $1)::oid
        UNION
        SELECT d.refobjid
        FROM deps
        JOIN pg_catalog.pg_rewrite r ON r.ev_class = deps.oid
        JOIN pg_catalog.pg_depend d ON d.classid = 'pg_catalog.pg_rewrite'::regclass
          AND d.objid = r.oid
          AND d.refclassid = 'pg_catalog.pg_class'::regclass
          AND d.refobjid <> deps.oid
        WHERE deps.oid IS NOT NULL
      )
      SELECT
        to_regclass('public.' || $1) IS NOT NULL AS exists,
        CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN (
          to_regclass('public.' || $1) IS NOT NULL
          AND coalesce(has_table_privilege('anon', to_regclass('public.' || $1), 'SELECT'), false)
          AND NOT EXISTS (
            SELECT 1 FROM deps
            LEFT JOIN pg_catalog.pg_class c ON c.oid = deps.oid
            WHERE c.oid IS NULL
              OR c.relkind NOT IN ('r', 'v')
              OR NOT coalesce(has_table_privilege('anon', c.oid, 'SELECT'), false)
              OR (c.relkind = 'r' AND NOT (
                coalesce(public.has_scope(c.oid), false)
                AND EXISTS (
                  SELECT 1 FROM pg_catalog.pg_policy p
                  WHERE p.polrelid = c.oid
                    AND p.polpermissive
                    AND p.polcmd IN ('r', '*')
                    AND ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'anon') = ANY(p.polroles) OR 0::oid = ANY(p.polroles))
                    AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
                )
              ))
          )
        ) ELSE false END AS admitted`,
      [table],
    )
    const exists = Boolean(rows[0]?.exists)
    const admitted = Boolean(rows[0]?.admitted)
    if (exists) anonPublicCache.set(table, admitted)
    return admitted
  }
  let authTablesReady: Promise<void> | undefined
  // The passkeys and identity links live in mecha_auth, as the host auth
  // service keeps them (services/auth/schema.ts); the REST handler serves
  // public alone.
  const createAuthTables = async () => {
    await db.transaction(async (tx) => {
      await tx.exec(prepareAuthTables(AUTH_TABLES))
      await tx.exec(EVOLVE_AUTH_TABLES)
      await tx.exec(LINK_PER_PROVIDER)
      await tx.exec(STAMP_EFFECTS)
      await tx.exec(sealAuthTables(AUTH_TABLES))
    })
  }
  const ensureAuthTables = () => authTablesReady ??= serialize(createAuthTables).catch((e) => {
    authTablesReady = undefined
    throw e
  })
  // Before the cluster answers anything: an earlier release's table in public
  // moves, and the grants are taken back, where the cluster keeps auth tables.
  // One that has none makes its tables at the first ceremony.
  let hadAuth = false
  {
    const { rows: [held] } = await db.query<{ auth: boolean }>(
      `SELECT to_regclass('public.webauthn_credential') IS NOT NULL OR to_regclass('public.identity_link') IS NOT NULL OR to_regnamespace('mecha_auth') IS NOT NULL AS auth`,
    )
    hadAuth = held.auth
    if (hadAuth) await ensureAuthTables()
  }
  await stamp?.()
  let walCapture: Awaited<ReturnType<typeof installWalCapture>> | null = null
  if (cfg.telemetry || cfg.wal) {
    walCapture = await installWalCapture({
      db,
      captureRows: Boolean(cfg.wal),
      wal: cfg.wal,
      telemetry: cfg.telemetry,
      now: () => cfg.time?.now() ?? Date.now(),
      wallNow: cfg.telemetry?.wallNow,
      fail: halt,
    })
  } else {
    await removeWalCapture(db)
  }

  // Anonymous rendering needs no change stream. Install its triggers before
  // the first API request can write, on the high-priority database lane.
  const ensureShapes = () => shapesReady ??= serialize(async () => {
    shapes = await createShapes({ db, permissioned: accountsOnly, tables: cfg.tables, schema: cfg.schema, serialize, serializeLow, fail: shapesFail, telemetry: cfg.telemetry })
    await warmPublicCache(cfg.tables)
  })
  let drainsReady: Promise<Drains> | undefined
  let installed: Drains | null = null
  // An install that failed is tried again by the next use, not kept. Drains
  // are background work, so they take the low lane.
  const drains = () => drainsReady ??= createDrains({
    db,
    drains: cfg.drains ?? [],
    serialize: serializeLow,
    log,
    retry: cfg.retry,
    time: cfg.time,
    telemetry: cfg.telemetry,
    beforeCommit: walCapture ? () => walCapture.drain('direct') : undefined,
    onCommit: walCapture ? (source, ctx) => walCapture.drain(source, ctx) : undefined,
  })
    .then((d) => installed = d, (e) => {
      drainsReady = undefined
      throw e
    })
  const computeSerialize = walCapture
    ? <T>(fn: () => Promise<T>) => serializeLow(async () => {
        await walCapture.drain('direct')
        const out = await fn()
        await walCapture.drain('compute')
        return out
      })
    : serializeLow
  let computeReady: Promise<SnapshotCoordinator | null> | undefined
  const compute = () => computeReady ??= (async () => {
    if (!cfg.compute?.computations.length) return null
    await ensureShapes()
    const coordinator = await createSnapshotCoordinator({ db, serialize: computeSerialize, ...cfg.compute })
    await serializeLow(() => db.listen(NOTIFY_CHANNEL, () => cfg.compute!.changed()))
    return coordinator
  })().catch(error => { computeReady = undefined; throw error })
  const publicOnly = async (table: string) => {
    const hit = publicCache.get(table)
    if (hit !== undefined) return hit
    await warmPublicCache([table])
    const warmed = publicCache.get(table)
    if (warmed === undefined) throw new Error(`public cache did not warm ${table}`)
    return warmed
  }
  const anonPublicTable = async (table: string): Promise<boolean> => {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table)) return false
    const hit = anonPublicCache.get(table)
    if (hit !== undefined) return hit
    return await warmAnonPublicCache(table)
  }
  const anonPublicShape = async (table: string): Promise<boolean> => {
    if (!/^[a-z_][a-z0-9_]{0,62}$/.test(table) || !shapeTableSet.has(table)) return false
    const hit = anonPublicShapeCache.get(table)
    if (hit !== undefined) return hit
    const { rows } = await db.query<{ admitted: boolean }>(ANON_PUBLIC_SHAPE_SQL, [table])
    const admitted = Boolean(rows[0]?.admitted)
    anonPublicShapeCache.set(table, admitted)
    return admitted
  }
  const scopesOf = async (sub: string) => (await db.query<{ s: string[] }>('SELECT subject_scopes($1) AS s', [sub])).rows[0].s

  async function bearerHeader(authHeader: string | null): Promise<Claims | null> {
    return authHeader?.startsWith('Bearer ') ? await verifyJwt(secret, authHeader.slice('Bearer '.length)) : null
  }
  async function bearer(req: Request): Promise<Claims | null> {
    return bearerHeader(req.headers.get('authorization'))
  }
  /** A session's claims, or null: a shape token is no session. */
  async function session(req: Request): Promise<Claims | null> {
    const claims = await bearer(req)
    return isSession(claims) ? claims : null
  }

  // The auth routes (services/auth/core.ts) on this cluster's PGlite: every
  // statement takes the api lane, and a transaction holds it from BEGIN to its end.
  const authDb: AuthDb = {
    async query(text, params) {
      await ensureAuthTables()
      return await serialize(async () => {
        await walCapture?.drain('direct')
        const res = await db.query<Row>(text, params)
        await walCapture?.drain('direct')
        return res.rows
      })
    },
    async tx(fn) {
      await ensureAuthTables()
      return await serialize(async () => {
        await walCapture?.drain('direct')
        await db.query('BEGIN')
        try {
          const done = await fn(async (text, params) => (await db.query<Row>(text, params)).rows)
          await db.query('COMMIT')
          await walCapture?.drain('direct')
          return done
        } catch (e) {
          await db.query('ROLLBACK')
          throw e
        }
      })
    },
  }
  const door = (req: Request) => cfg.origin ?? new URL(req.url).origin
  const auth = authCore({
    db: authDb,
    admission: cfg.admission,
    admissionGuests: cfg.admissionGuests,
    passkeys: cfg.passkeys,
    accountsOnly,
    admin: cfg.admin,
    publishFlagEvent: cfg.publishFlagEvent,
    armFlagAudit: cfg.armFlagAudit,
    secret,
    rpId: (req) => cfg.rpId ?? new URL(req.url).hostname,
    origin: door,
    ceremonyOrigins: (req) => [door(req), ...allowedAndroidOrigins],
    providers: cfg.providers ?? {},
    exchanges: cfg.exchanges,
    nativeSchemes: allowedNativeSchemes,
    fetcher: cfg.fetcher,
    recovery: cfg.recovery,
    log: cfg.log,
  })

  /** A session's subject while its account is there: a token outlives its
   * account's deletion, and reaches nothing after it. */
  async function live(claims: Claims): Promise<boolean> {
    const { rows } = await serialize(() => db.query('SELECT 1 FROM app_user WHERE id = $1::uuid', [claims.sub]))
    return rows.length === 1
  }

  const canSelect = (table: string) => serialize(async () => (await db.query<{ allowed: boolean }>(
    "SELECT has_table_privilege('app_user', to_regclass(format('public.%I', $1::text)), 'SELECT') AS allowed", [table],
  )).rows[0].allowed)

  function permissionedShapeRead(claims: Claims): ShapeRead {
    return async (sql, params) => {
      const scopes = await scopesOf(claims.sub as string)
      return db.transaction(async tx => {
        await tx.exec(scopeSql(scopes, 'app_user', true, claims))
        return tx.query(sql, params)
      })
    }
  }

  async function shapeToken(req: Request): Promise<Response> {
    const claims = await session(req)
    if (!claims) return json(401, { error: 'invalid token' })
    const body = (await req.json()) as { table?: string; key?: unknown }
    if (!body.table || !shapes.has(body.table)) return json(400, { error: 'table required' })
    if (body.key !== undefined) return json(400, { error: 'keyed shapes are not served here' })
    // As the auth service mints it: a table whose every row is public by
    // construction takes `public:` alone, so every subject sends one `where`
    // and its shapes are one in the Worker's cache.
    const table = body.table
    if (accountsOnly && (!(await auth.account(claims)) || !(await canSelect(table)))) return json(403, { error: 'table not authorized' })
    const scopes = publicCache.get(table) === true
      ? ['public:']
      : await serialize(async () => (await publicOnly(table)) ? ['public:'] : await scopesOf(claims.sub as string))
    // A table that states its reach carries that, and no scope.
    const where = (await shapes.reachWhere(table, claims.sub as string)) ?? shapeWhere(scopes)
    const token = await signJwt(secret, { typ: 'shape', table, where, sub: claims.sub, ...(accountsOnly ? { session: claims } : {}), exp: Math.min(Number(claims.exp), now() + SHAPE_TOKEN_TTL_S) })
    return json(200, { token, table, where, expires_in: SHAPE_TOKEN_TTL_S })
  }

  type ShapeAccess = Awaited<ReturnType<LivePollResolver>>

  async function resolveShapeAccess(p: URLSearchParams, authHeader: string | null): Promise<ShapeAccess> {
    if (accountsOnly) {
      const token = await bearerHeader(authHeader)
      if (!token) return { ok: false, response: json(401, { error: 'sign-in required' }), refused: true }
      const table = p.get('table') ?? ''
      if (!shapes.has(table) || !(await canSelect(table))) return { ok: false, response: json(403, { error: 'table not authorized' }) }
      const claims = isSession(token) ? token : token.session as Claims | undefined
      if (!claims || !(await auth.account(claims))) return { ok: false, response: json(403, { error: 'account required' }) }
      if (isSession(token) ? p.get('where') !== PUBLIC_WHERE :
        token.typ !== 'shape' || token.sub !== claims.sub || token.table !== table || token.where !== p.get('where')) {
        return { ok: false, response: json(403, { error: 'shape not authorized' }) }
      }
      const reach = isSession(token) ? async () => ['public:'] : () => serialize(() => scopesOf(claims.sub as string))
      return { ok: true, reach, subject: claims.sub as string, read: permissionedShapeRead(claims) }
    }
    if (!authHeader) {
      const table = p.get('table')
      if (!table || !shapes.has(table) || p.get('where') !== PUBLIC_WHERE || !(await serialize(() => anonPublicShape(table)))) {
        return { ok: false, response: json(401, { error: 'invalid shape token' }), refused: true }
      }
      return { ok: true, reach: () => Promise.resolve(['public:']) }
    }
    const claims = await bearerHeader(authHeader)
    // A session stands for its own public shapes, as the auth service's gate admits them.
    if (isSession(claims)) {
      const table = p.get('table')
      if (!table || !shapes.has(table)) return { ok: false, response: json(403, { error: 'table not authorized' }) }
      if (p.get('where') !== PUBLIC_WHERE) return { ok: false, response: json(403, { error: 'where not authorized' }) }
      return { ok: true, reach: () => Promise.resolve(['public:']) }
    }
    if (!claims || claims.typ !== 'shape' || typeof claims.sub !== 'string') {
      return { ok: false, response: json(401, { error: 'invalid shape token' }), refused: true }
    }
    if (p.get('table') !== claims.table) return { ok: false, response: json(403, { error: 'table not authorized' }) }
    if (p.get('where') !== claims.where) return { ok: false, response: json(403, { error: 'where not authorized' }) }
    const table = claims.table as string
    const reach = () => publicCache.get(table) === true
      ? Promise.resolve(['public:'])
      : serialize(async () => (await publicOnly(table)) ? ['public:'] : await scopesOf(claims.sub as string))
    return { ok: true, reach, subject: claims.sub }
  }

  // As the stack's gate: the token names the table and the predicate the
  // client must send, compared by equality. What a request reaches is the
  // subject's scopes now, read where the log is filtered.
  async function shape(req: Request, ctx?: TraceContext): Promise<Response> {
    const access = await resolveShapeAccess(new URL(req.url).searchParams, req.headers.get('authorization'))
    if (!access.ok) return access.response
    return shapes.serve(req, access.reach, access.subject, access.read, ctx?.traceparent)
  }

  async function liveBatch(req: Request, ctx?: TraceContext): Promise<Response> {
    if (req.method !== 'POST') return json(405, { error: 'live is a POST' })
    return shapes.serveLive(req, (_req, poll) => resolveShapeAccess(new URLSearchParams(poll.query), poll.authorization || null), ctx?.traceparent)
  }

  async function isPublicReadWith(check: (table: string) => Promise<boolean>, table: string, search: URLSearchParams): Promise<boolean> {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !(await check(table))) return false
    if (!(search.get('select') ?? '').includes('(')) return true
    try {
      const plan = await planRead(db, table, search, cfg.schema)
      return !plan.computed && (await Promise.all(plan.tables.map(check))).every(Boolean)
    } catch (e) {
      if (e instanceof ReadQueryError) return false
      throw e
    }
  }

  async function crud(req: Request, ctx?: TraceContext): Promise<Response> {
    const authHeader = req.headers.get('authorization')
    const claims = authHeader ? await session(req) : null
    if (accountsOnly) {
      const status = await auth.accountStatus(claims)
      if (status !== 204) return json(status, { error: status === 401 ? 'sign-in required' : 'account required' })
    }
    if (authHeader && (!claims || !(await live(claims)))) return json(401, { error: 'invalid token' })
    if (!authHeader && req.method !== 'GET' && req.method !== 'HEAD') return json(401, { error: 'invalid token' })
    const u = new URL(req.url)
    u.pathname = u.pathname.replace(/^\/crud/, '')
    const table = u.pathname.split('/').filter(Boolean)[0] ?? ''
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD'
    const body = isWrite ? await req.arrayBuffer() : undefined
    const headers = new Headers(req.headers)
    if (ctx) headers.set('traceparent', ctx.traceparent)
    // As the container tier's proxy sets it (services/proxy/Caddyfile): a
    // POST repeating a primary key is absorbed, not refused, so at-least-once
    // delivery is safe at this boundary.
    if (req.method === 'POST') headers.set('prefer', 'return=representation,resolution=ignore-duplicates')
    const inner = new Request(u, { method: req.method, headers, body })
    return serialize(async () => {
      if (isWrite) await walCapture?.drain('direct')
      let res: Response
      if (!authHeader) {
        if (!(await anonPublicTable(table))) return json(401, { error: 'invalid token' })
        const shared = await isPublicReadWith(anonPublicTable, table, u.searchParams)
        const rest = createRestHandler(
          db,
          { role: 'anon', scopes: () => ['public:'], claims: () => ({ role: 'anon' }) },
          cfg.schema,
        )
        res = await rest(inner)
        if (shared && res.status === 200) res.headers.set('x-mecha-scope', 'public')
      } else {
        const sub = claims!.sub as string
        const shared = !accountsOnly && !isWrite && await isPublicReadWith(publicOnly, table, u.searchParams)
        const rest = createRestHandler(
          db,
          shared
            ? { role: 'app_user', scopes: () => ['public:'], claims: () => ({ role: 'app_user' }) }
            : { role: 'app_user', scopes: () => scopesOf(sub), claims: () => claims! },
          cfg.schema,
        )
        res = await rest(inner)
        if (shared && res.status === 200) res.headers.set('x-mecha-scope', 'public')
      }
      if (isWrite) await walCapture?.drain('crud', ctx)
      return res
    })
  }

  async function service(req: Request, source: WalSource = 'direct'): Promise<Response> {
    if (halted) throw halted
    await ensureShapes()
    await compute()
    await drains()
    const u = new URL(req.url)
    u.pathname = u.pathname.replace(/^\/crud/, '')
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD'
    const body = isWrite ? await req.arrayBuffer() : undefined
    const inner = new Request(u, { method: req.method, headers: req.headers, body })
    const parsed = parseTraceparent(req.headers.get('traceparent'))
    return serialize(async () => {
      if (isWrite) await walCapture?.drain('direct')
      const out = await createRestHandler(db, { role: 'service', scopes: () => [], claims: () => ({ role: 'service' }) }, cfg.schema)(inner)
      if (isWrite) await walCapture?.drain(source, parsed ?? undefined)
      return out
    })
  }

  async function handle(req: Request): Promise<Response> {
    if (halted) throw halted
    const path = new URL(req.url).pathname
    const ctx = cfg.telemetry ? startTrace(req.headers.get('traceparent')) : undefined
    const startClockMs = cfg.telemetry?.now()
    const startWallMs = cfg.telemetry?.wallNow()
    let res: Response
    let errMsg: string | undefined
    try {
      await ensureShapes()
      await compute()
      await drains()
      if (accountsOnly && !auth.admittedGuests && path === '/auth/guest') res = json(403, { error: 'account required' })
      else {
        const answered = auth.route(req)
        if (answered !== null) res = await answered
        else if (req.method === 'POST' && path === '/auth/shape') res = await shapeToken(req)
        else if (path.startsWith('/crud/')) res = await crud(req, ctx)
        else if (path === '/electric/v1/shape') res = await shape(req, ctx)
        else if (path === '/electric/v1/live') res = await liveBatch(req, ctx)
        else res = json(404, { error: `no route for ${path}` })
      }
    } catch (e) {
      if (halted) throw halted
      const msg = e instanceof Error ? e.message : String(e)
      errMsg = msg
      log(`cluster error on ${req.method} ${path}: ${e instanceof Error ? e.stack ?? msg : msg}`)
      res = json(500, { error: msg })
    }
    if (cfg.telemetry && ctx) {
      const xTxid = res.headers.get('x-txid')
      cfg.telemetry.record({
        ctx,
        name: `${req.method} ${path}`,
        kind: SPAN_KIND.SERVER,
        startClockMs,
        startWallMs,
        attributes: {
          'pronto.kind': 'http',
          'http.request.method': req.method,
          'url.path': path,
          'http.response.status_code': res.status,
          ...(xTxid && Number.isFinite(Number(xTxid)) ? { 'pronto.txid': Number(xTxid) } : {}),
        },
        ...(errMsg !== undefined || res.status >= 500 ? { error: errMsg ?? `HTTP ${res.status}` } : {}),
      })
      try {
        res.headers.set('traceparent', ctx.traceparent)
      } catch {
        // Ignore immutable response headers if any caller constructs one.
      }
    }
    return res
  }

  const pendingSnapshots = { high: 0, low: 0 }
  return {
    handle,
    drainFlagEvents: auth.drainFlagEvents,
    service,
    async serialize<T>(fn: () => Promise<T>, priority: 'high' | 'low' = 'high'): Promise<T> {
      await ensureShapes()
      return await serialize(async () => {
        await walCapture?.drain('direct')
        const out = await fn()
        await walCapture?.drain('direct')
        return out
      }, priority)
    },
    drains,
    installed: () => installed,
    compute,
    read: serializeLow,
    async publicSnapshot(generation, use, priority = 'high') {
      // Admit per lane before joining the database queue so queued low-priority
      // prefetches cannot starve interactive renders, and each lane stays bounded.
      if (pendingSnapshots[priority] >= PUBLIC_SNAPSHOT_LIMIT) throw new PublicSnapshotCapacity('public snapshot queue full')
      pendingSnapshots[priority]++
      try {
        await drains()
        return await lane(() => publicSnapshot(db, generation, use, cfg.schema, priority), priority === 'high' ? 'render' : 'background-render')
      }
      finally { pendingSnapshots[priority]-- }
    },
    async stop() {
      await installed?.stop()
      await shapes?.close()
      if (walCapture) {
        await serialize(() => walCapture.drain('direct'))
        await walCapture.close()
      }
      await cfg.telemetry?.flush()
      await cfg.telemetry?.close()
    },
  }
}
