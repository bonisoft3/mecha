// Electric-to-Postgres read-only shape mirror ingestor (cross-service IVM).
// Uses a direct pg.Client session advisory lock per entity, commits rows +
// (shape_hash, contract_hash, handle, offset) atomically, stages mutable 409
// snapshots in bounded batches before diffing (never TRUNCATE), and refuses
// provenance changes in place on appendOnly mirrors.
import pg from "npm:pg@8.16.3";
import { isStackService, verifyJwt } from "../auth/jwt.ts";

export type MirrorFieldSchema = {
  name: string;
  type: string;
  pk: boolean;
  required: boolean;
  ordinal?: number;
  precision?: number;
  scale?: number;
};

export type MirrorSpec = {
  entity: string;
  table: string;
  peer: string;
  role: string;
  remoteTable: string;
  sync: "stream";
  appendOnly: boolean;
  noDelete?: boolean;
  lifecycle: "demand" | "unattended";
  columns: string[];
  exportWhere: string;
  where?: string;
  pk: string[];
  fields?: MirrorFieldSchema[];
};

export type PeerEndpoint = {
  origin: string;
  bearerToken: string;
};

export class ProvenanceChangeError extends Error {
  constructor(table: string, detail: string) {
    super(`mirror ${table}: provenance changed on appendOnly table (${detail})`);
    this.name = "ProvenanceChangeError";
  }
}

export class MirrorAuthError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "MirrorAuthError";
  }
}

export class WakeTargetError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "WakeTargetError";
  }
}

export type CursorRow = {
  table_name: string;
  shape_hash: string;
  contract_hash: string;
  handle: string;
  offset: string;
};

export type ElectricMessage = {
  key?: string;
  value?: Record<string, unknown>;
  headers: {
    operation?: "insert" | "update" | "delete";
    control?: "up-to-date" | "must-refetch";
    [k: string]: unknown;
  };
};

const IDENT_RE = /^[a-z_][a-z0-9_]{0,62}$/;
function quoteIdent(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`invalid SQL identifier: ${name}`);
  return `"${name}"`;
}

async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function shapeHash(
  spec: MirrorSpec,
  authScope = "",
  provenance?: { peerOrigin: string; where: string; columns: string },
): Promise<string> {
  return await sha256Hex(JSON.stringify({
    peer: spec.peer,
    peerOrigin: provenance ? provenance.peerOrigin.replace(/\/$/, "") : "",
    remoteTable: spec.remoteTable,
    exportWhere: spec.exportWhere,
    where: spec.where ?? "",
    mintedWhere: provenance?.where ?? "",
    columns: [...spec.columns].sort(),
    mintedColumns: provenance?.columns ?? "",
    authScope,
  }));
}

export const DEFAULT_CATCHUP_POLL_TIMEOUT_MS = 30_000;
export const DEFAULT_LIVE_POLL_TIMEOUT_MS = 45_000;

export async function contractHash(spec: MirrorSpec): Promise<string> {
  const fields = spec.fields
    ? [...spec.fields]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((f) => ({
        name: f.name,
        type: f.type,
        pk: f.pk,
        // Consumer DDL keeps PKs NOT NULL and relaxes non-PK columns to nullable,
        // so relaxing `required` upstream never changes mirror contract provenance.
        required: f.pk,
        ordinal: f.ordinal ?? null,
        precision: f.precision ?? null,
        scale: f.scale ?? null,
      }))
    : null;
  return await sha256Hex(JSON.stringify({
    remoteTable: spec.remoteTable,
    appendOnly: spec.appendOnly,
    noDelete: Boolean(spec.noDelete),
    columns: [...spec.columns].sort(),
    pk: [...spec.pk].sort(),
    fields,
  }));
}

type CachedToken = {
  token: string;
  where: string;
  columns: string;
  expiresAtMs: number;
};

export type SyncMirrorOptions = {
  spec: MirrorSpec;
  endpoint: PeerEndpoint;
  connectionString: string;
  fetcher?: typeof fetch;
  batchSize?: number;
  live?: boolean;
  signal?: AbortSignal;
  authScope?: string;
  tokenRefreshSkewMs?: number;
  pollTimeoutMs?: number;
  livePollTimeoutMs?: number;
  forceHandle?: string;
  onBatchCommitted?: (info: { phase: "incremental" | "staging" | "diff"; offset: string; count: number }) => void | Promise<void>;
  onLockAcquired?: () => void | Promise<void>;
  onStatus?: (status: { state: string; handle?: string; offset?: string }) => void;
};

export type SyncResult = {
  table: string;
  handle: string;
  offset: string;
  rowsApplied: number;
  stagedRefetch: boolean;
};

async function mintShapeToken(
  spec: MirrorSpec,
  endpoint: PeerEndpoint,
  fetcher: typeof fetch,
  signal?: AbortSignal,
): Promise<CachedToken> {
  const url = `${endpoint.origin.replace(/\/$/, "")}/auth/shape`;
  const timeoutSignal = AbortSignal.timeout(15_000);
  const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetcher(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${endpoint.bearerToken}`,
    },
    body: JSON.stringify({
      table: spec.remoteTable,
      role: spec.role,
      columns: spec.columns,
      ...(spec.where ? { where: spec.where } : {}),
    }),
    signal: reqSignal,
  });
  if (res.status === 401 || res.status === 403) {
    const text = await res.text();
    throw new MirrorAuthError(res.status, `shape token refused for ${spec.table} (${res.status}): ${text}`);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`shape token mint failed for ${spec.table} (${res.status}): ${text}`);
  }
  const body = await res.json() as Record<string, unknown>;
  if (typeof body?.token !== "string" || body.token.length === 0) {
    throw new Error(`mirror ${spec.table}: shape mint response missing token`);
  }
  if (body.table !== spec.remoteTable) {
    throw new Error(`mirror ${spec.table}: shape mint response table mismatch (got ${String(body.table)})`);
  }
  if (body.role !== spec.role) {
    throw new MirrorAuthError(403, `mirror ${spec.table}: shape mint response role mismatch (expected ${spec.role}, got ${String(body.role)})`);
  }
  if (typeof body.where !== "string" || body.where.length === 0) {
    throw new Error(`mirror ${spec.table}: shape mint response missing where`);
  }
  if (typeof body.columns !== "string" || body.columns.length === 0) {
    throw new Error(`mirror ${spec.table}: shape mint response missing columns`);
  }
  if (typeof body.expires_in !== "number" || !Number.isFinite(body.expires_in) || body.expires_in <= 0) {
    throw new Error(`mirror ${spec.table}: shape mint response missing valid expires_in`);
  }
  return {
    token: body.token,
    where: body.where,
    columns: body.columns,
    expiresAtMs: Date.now() + body.expires_in * 1000,
  };
}

function encodeValue(v: unknown): unknown {
  if (v === undefined) return null;
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return v;
}

async function applyUpsertRow(
  client: pg.Client,
  tableRef: string,
  spec: MirrorSpec,
  row: Record<string, unknown>,
  appendOnly: boolean,
): Promise<void> {
  const cols = spec.columns.map(quoteIdent);
  const placeholders = spec.columns.map((_, i) => `$${i + 1}`);
  const values = spec.columns.map((c) => encodeValue(row[c]));
  const pkCols = spec.pk.map(quoteIdent);
  if (appendOnly) {
    await client.query(
      `INSERT INTO ${tableRef} (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (${pkCols.join(", ")}) DO NOTHING`,
      values,
    );
    return;
  }
  const nonPk = spec.columns.filter((c) => !spec.pk.includes(c)).map(quoteIdent);
  if (nonPk.length === 0) {
    await client.query(
      `INSERT INTO ${tableRef} (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (${pkCols.join(", ")}) DO NOTHING`,
      values,
    );
    return;
  }
  const setSql = nonPk.map((c) => `${c} = EXCLUDED.${c}`).join(", ");
  const distinctSql = `(${nonPk.map((c) => `${tableRef}.${c}`).join(", ")}) IS DISTINCT FROM (${nonPk.map((c) => `EXCLUDED.${c}`).join(", ")})`;
  await client.query(
    `INSERT INTO ${tableRef} (${cols.join(", ")}) VALUES (${placeholders.join(", ")}) ON CONFLICT (${pkCols.join(", ")}) DO UPDATE SET ${setSql} WHERE ${distinctSql}`,
    values,
  );
}

async function applyUpdateRow(
  client: pg.Client,
  tableRef: string,
  spec: MirrorSpec,
  row: Record<string, unknown>,
): Promise<void> {
  const presentNonPk = spec.columns.filter((c) => !spec.pk.includes(c) && Object.hasOwn(row, c));
  if (presentNonPk.length === 0) return;
  const setClauses = presentNonPk.map((c, i) => `${quoteIdent(c)} = $${i + 1}`);
  const values = presentNonPk.map((c) => encodeValue(row[c]));
  const conds = spec.pk.map((c, i) => `${quoteIdent(c)} = $${presentNonPk.length + i + 1}`);
  for (const pk of spec.pk) values.push(encodeValue(row[pk]));
  const distinctSql = `(${presentNonPk.map((c) => `${tableRef}.${quoteIdent(c)}`).join(", ")}) IS DISTINCT FROM (${presentNonPk.map((_, i) => `$${i + 1}`).join(", ")})`;
  await client.query(
    `UPDATE ${tableRef} SET ${setClauses.join(", ")} WHERE ${conds.join(" AND ")} AND ${distinctSql}`,
    values,
  );
}

function validateDataMessage(table: string, msg: ElectricMessage, spec: MirrorSpec): "insert" | "update" | "delete" {
  const op = msg.headers?.operation;
  if (op !== "insert" && op !== "update" && op !== "delete") {
    throw new Error(`mirror ${table}: invalid Electric operation ${String(op)}`);
  }
  if (!msg.value || typeof msg.value !== "object" || Array.isArray(msg.value)) {
    throw new Error(`mirror ${table}: Electric ${op} message missing object value`);
  }
  for (const pk of spec.pk) {
    if (!Object.hasOwn(msg.value, pk) || msg.value[pk] === undefined || msg.value[pk] === null) {
      throw new Error(`mirror ${table}: Electric ${op} message missing primary key column ${pk}`);
    }
  }
  return op;
}

async function applyDeleteRow(
  client: pg.Client,
  tableRef: string,
  spec: MirrorSpec,
  row: Record<string, unknown>,
): Promise<void> {
  const conds = spec.pk.map((c, i) => `${quoteIdent(c)} = $${i + 1}`);
  const values = spec.pk.map((c) => encodeValue(row[c]));
  await client.query(`DELETE FROM ${tableRef} WHERE ${conds.join(" AND ")}`, values);
}

async function upsertCursor(
  client: pg.Client,
  tableName: string,
  sHash: string,
  cHash: string,
  handle: string,
  offset: string,
): Promise<void> {
  await client.query(
    `INSERT INTO mecha.foreign_cursor (table_name, shape_hash, contract_hash, handle, "offset", updated_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (table_name) DO UPDATE SET
       shape_hash = EXCLUDED.shape_hash,
       contract_hash = EXCLUDED.contract_hash,
       handle = EXCLUDED.handle,
       "offset" = EXCLUDED."offset",
       updated_at = now()`,
    [tableName, sHash, cHash, handle, offset],
  );
}

async function readCursor(client: pg.Client, tableName: string): Promise<CursorRow | null> {
  const res = await client.query<CursorRow>(
    `SELECT table_name, shape_hash, contract_hash, handle, "offset" FROM mecha.foreign_cursor WHERE table_name = $1`,
    [tableName],
  );
  return res.rows[0] ?? null;
}

async function stagePrefix(table: string): Promise<string> {
  const digest = (await sha256Hex(table)).slice(0, 12);
  return `_stage_${digest}_`;
}

async function dropOrphanStages(client: pg.Client, table: string): Promise<void> {
  const prefix = await stagePrefix(table);
  const escaped = prefix.replaceAll("_", "\\_");
  const res = await client.query<{ tablename: string }>(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'mecha' AND tablename LIKE $1 ESCAPE '\\'`,
    [`${escaped}%`],
  );
  for (const row of res.rows) {
    await client.query(`DROP TABLE IF EXISTS mecha.${quoteIdent(row.tablename)}`);
  }
}

type PollResponse =
  | { kind: "data"; messages: ElectricMessage[]; handle: string; offset: string; upToDate: boolean }
  | { kind: "refetch"; handle: string };

async function pollElectric(
  spec: MirrorSpec,
  endpoint: PeerEndpoint,
  token: CachedToken,
  handle: string | null,
  offset: string,
  live: boolean,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  timeoutMs = live ? DEFAULT_LIVE_POLL_TIMEOUT_MS : DEFAULT_CATCHUP_POLL_TIMEOUT_MS,
): Promise<PollResponse> {
  const base = `${endpoint.origin.replace(/\/$/, "")}/electric/v1/shape`;
  const params = new URLSearchParams({
    table: spec.remoteTable,
    where: token.where,
    columns: token.columns,
    replica: "full",
    offset,
  });
  if (handle) params.set("handle", handle);
  if (live) params.set("live", "true");
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const res = await fetcher(`${base}?${params.toString()}`, {
    method: "GET",
    headers: { authorization: `Bearer ${token.token}` },
    signal: reqSignal,
  });
  const respHandle = res.headers.get("electric-handle") ?? handle ?? "";
  if (res.status === 409) {
    await res.body?.cancel();
    return { kind: "refetch", handle: respHandle };
  }
  if (res.status === 401 || res.status === 403) {
    const text = await res.text();
    throw new MirrorAuthError(res.status, `electric shape refused for ${spec.table} (${res.status}): ${text}`);
  }
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`electric shape failed for ${spec.table} (${res.status}): ${text}`);
  }
  const respOffset = res.headers.get("electric-offset");
  const headerHandle = res.headers.get("electric-handle");
  const headerUpToDate = res.headers.get("electric-up-to-date") === "true";
  const messages = await res.json();
  if (!Array.isArray(messages)) {
    throw new Error(`mirror ${spec.table}: expected JSON array from Electric`);
  }
  const CONTROL_MESSAGES = new Set(["up-to-date", "must-refetch", "snapshot-end"]);
  let hasMustRefetch = false;
  let msgUpToDate = false;
  for (const raw of messages) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`mirror ${spec.table}: Electric message must be an object`);
    }
    const m = raw as ElectricMessage;
    const h = m.headers;
    if (h === null || h === undefined || typeof h !== "object" || Array.isArray(h)) {
      throw new Error(`mirror ${spec.table}: Electric message missing headers object`);
    }
    if (h.control !== undefined) {
      if (typeof h.control !== "string" || !CONTROL_MESSAGES.has(h.control)) {
        throw new Error(`mirror ${spec.table}: unrecognized Electric control message ${String(h.control)}`);
      }
      if (h.control === "must-refetch") hasMustRefetch = true;
      if (h.control === "up-to-date") msgUpToDate = true;
      continue;
    }
    if (h.operation === undefined) {
      throw new Error(`mirror ${spec.table}: Electric message has neither control nor operation header`);
    }
    validateDataMessage(spec.table, m, spec);
  }
  if (hasMustRefetch) return { kind: "refetch", handle: headerHandle ?? handle ?? "" };
  if (!headerHandle || !respOffset) {
    throw new Error(`mirror ${spec.table}: Electric response missing electric-handle or electric-offset header`);
  }
  return {
    kind: "data",
    messages: messages as ElectricMessage[],
    handle: headerHandle,
    offset: respOffset,
    upToDate: headerUpToDate || msgUpToDate,
  };
}

/** Sync one mirror table under a per-entity session advisory lock on a direct connection. */
export async function syncMirror(opts: SyncMirrorOptions): Promise<SyncResult> {
  const { spec, endpoint, connectionString } = opts;
  const fetcher = opts.fetcher ?? fetch;
  const batchSize = opts.batchSize ?? 1000;
  const skewMs = opts.tokenRefreshSkewMs ?? 60_000;
  const tableRef = `public.${quoteIdent(spec.table)}`;
  const authScope = opts.authScope ?? spec.role;
  const cHash = await contractHash(spec);

  const client = new pg.Client({ connectionString });
  await client.connect();
  let lockHeld = false;
  try {
    while (true) {
      if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
      const lockRes = await client.query<{ locked: boolean }>(
        `SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked`,
        [`mecha:mirror:${spec.table}`],
      );
      if (lockRes.rows[0]?.locked === true) {
        lockHeld = true;
        break;
      }
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          opts.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, 50);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        };
        opts.signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
    await opts.onLockAcquired?.();
    await dropOrphanStages(client, spec.table);

    let token = await mintShapeToken(spec, endpoint, fetcher, opts.signal);
    let sHash = await shapeHash(spec, authScope, {
      peerOrigin: endpoint.origin,
      where: token.where,
      columns: token.columns,
    });
    const existing = await readCursor(client, spec.table);
    let handle: string | null = existing?.handle ?? null;
    let offset = existing?.offset ?? "-1";
    let totalApplied = 0;
    let stagedRefetch = false;

    const assertAppendOnlyProvenance = (cur: CursorRow | null, nextShape: string) => {
      if (cur !== null && (cur.shape_hash !== nextShape || cur.contract_hash !== cHash)) {
        throw new ProvenanceChangeError(
          spec.table,
          `expected shape=${cur.shape_hash.slice(0, 8)} contract=${cur.contract_hash.slice(0, 8)}, got shape=${nextShape.slice(0, 8)} contract=${cHash.slice(0, 8)}`,
        );
      }
    };

    const ensureFreshToken = async (force = false): Promise<boolean> => {
      if (!force && Date.now() + skewMs < token.expiresAtMs) return false;
      const refreshed = await mintShapeToken(spec, endpoint, fetcher, opts.signal);
      const nextHash = await shapeHash(spec, authScope, {
        peerOrigin: endpoint.origin,
        where: refreshed.where,
        columns: refreshed.columns,
      });
      const changed = nextHash !== sHash;
      if (changed && spec.appendOnly) {
        throw new ProvenanceChangeError(spec.table, `minted shape changed during refresh (${sHash.slice(0, 8)} -> ${nextHash.slice(0, 8)})`);
      }
      token = refreshed;
      sHash = nextHash;
      return changed;
    };

    let provenanceChanged = existing !== null && (existing.shape_hash !== sHash || existing.contract_hash !== cHash);
    if (existing === null) {
      const hasRows = (await client.query<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM ${tableRef}) AS ok`)).rows[0]?.ok === true;
      if (hasRows) {
        if (spec.appendOnly) {
          throw new ProvenanceChangeError(spec.table, "appendOnly mirror table already contains rows without a cursor");
        }
        provenanceChanged = true;
      }
    }
    if (provenanceChanged && spec.appendOnly) {
      assertAppendOnlyProvenance(existing, sHash);
    }

    const runMutableStageAndDiff = async (forcedHandle?: string): Promise<{ handle: string; offset: string; rows: number }> => {
      const stageName = `${await stagePrefix(spec.table)}${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const stageRef = `mecha.${quoteIdent(stageName)}`;
      const cols = spec.columns.map(quoteIdent);
      const pkCols = spec.pk.map(quoteIdent);
      const nonPk = spec.columns.filter((c) => !spec.pk.includes(c)).map(quoteIdent);
      await client.query(`CREATE TABLE ${stageRef} AS SELECT ${cols.join(", ")} FROM ${tableRef} WITH NO DATA`);
      await client.query(`ALTER TABLE ${stageRef} ADD PRIMARY KEY (${pkCols.join(", ")})`);
      let stageHandle = forcedHandle ?? null;
      let stageOffset = "-1";
      let stagedRows = 0;
      try {
        while (true) {
          if (opts.signal?.aborted) throw new DOMException("aborted", "AbortError");
          if (await ensureFreshToken()) {
            // Producer predicate or columns changed mid-stage: restart cleanly.
            stageHandle = null;
            stageOffset = "-1";
            await client.query(`DELETE FROM ${stageRef}`);
            stagedRows = 0;
            continue;
          }
          const poll = await pollElectric(spec, endpoint, token, stageHandle, stageOffset, false, fetcher, opts.signal, opts.pollTimeoutMs);
          if (poll.kind === "refetch") {
            stageHandle = poll.handle || null;
            stageOffset = "-1";
            await client.query(`DELETE FROM ${stageRef}`);
            stagedRows = 0;
            continue;
          }
          stageHandle = poll.handle;
          stageOffset = poll.offset;
          const dataMsgs = poll.messages.filter((m) => m.headers?.operation !== undefined);
          for (let i = 0; i < dataMsgs.length; i += batchSize) {
            const slice = dataMsgs.slice(i, i + batchSize);
            await client.query("BEGIN");
            try {
              for (const m of slice) {
                const op = validateDataMessage(spec.table, m, spec);
                if (op === "delete") {
                  await applyDeleteRow(client, stageRef, spec, m.value!);
                } else if (op === "update") {
                  await applyUpdateRow(client, stageRef, spec, m.value!);
                } else {
                  await applyUpsertRow(client, stageRef, spec, m.value!, false);
                  stagedRows++;
                }
              }
              await client.query("COMMIT");
            } catch (e) {
              await client.query("ROLLBACK");
              throw e;
            }
            await opts.onBatchCommitted?.({ phase: "staging", offset: stageOffset, count: slice.length });
          }
          if (poll.upToDate) break;
        }

        // Single atomic diff transaction — never TRUNCATE.
        await client.query("BEGIN");
        try {
          if (nonPk.length === 0) {
            await client.query(
              `INSERT INTO ${tableRef} (${cols.join(", ")}) SELECT ${cols.join(", ")} FROM ${stageRef} ON CONFLICT (${pkCols.join(", ")}) DO NOTHING`,
            );
          } else {
            const setSql = nonPk.map((c) => `${c} = EXCLUDED.${c}`).join(", ");
            const distinctSql = `(${nonPk.map((c) => `${tableRef}.${c}`).join(", ")}) IS DISTINCT FROM (${nonPk.map((c) => `EXCLUDED.${c}`).join(", ")})`;
            await client.query(
              `INSERT INTO ${tableRef} (${cols.join(", ")}) SELECT ${cols.join(", ")} FROM ${stageRef} ON CONFLICT (${pkCols.join(", ")}) DO UPDATE SET ${setSql} WHERE ${distinctSql}`,
            );
          }
          const pkMatch = spec.pk.map((c) => `s.${quoteIdent(c)} = t.${quoteIdent(c)}`).join(" AND ");
          if (spec.noDelete) {
            const missing = await client.query<{ has_missing: boolean }>(
              `SELECT EXISTS (SELECT 1 FROM ${tableRef} t WHERE NOT EXISTS (SELECT 1 FROM ${stageRef} s WHERE ${pkMatch})) AS has_missing`,
            );
            if (missing.rows[0]?.has_missing === true) {
              throw new ProvenanceChangeError(spec.table, "409 stage-and-diff would delete existing rows on unfiltered pbtable mirror");
            }
          } else {
            await client.query(`DELETE FROM ${tableRef} t WHERE NOT EXISTS (SELECT 1 FROM ${stageRef} s WHERE ${pkMatch})`);
          }
          await upsertCursor(client, spec.table, sHash, cHash, stageHandle ?? "", stageOffset);
          await client.query(`DROP TABLE ${stageRef}`);
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        }
        await opts.onBatchCommitted?.({ phase: "diff", offset: stageOffset, count: stagedRows });
        return { handle: stageHandle ?? "", offset: stageOffset, rows: stagedRows };
      } catch (e) {
        try {
          await client.query(`DROP TABLE IF EXISTS ${stageRef}`);
        } catch (cleanupErr) {
          console.error(`mirror ${spec.table}: failed to drop staging table ${stageRef}:`, cleanupErr);
          throw new AggregateError([e, cleanupErr], `mirror ${spec.table}: staging failed and cleanup failed`);
        }
        throw e;
      }
    };

    if (provenanceChanged && !spec.appendOnly) {
      opts.onStatus?.({ state: "staging" });
      const res = await runMutableStageAndDiff(opts.forceHandle);
      handle = res.handle;
      offset = res.offset;
      totalApplied += res.rows;
      stagedRefetch = true;
      opts.onStatus?.({ state: "up-to-date", handle, offset });
      if (!opts.live) return { table: spec.table, handle, offset, rowsApplied: totalApplied, stagedRefetch };
    }

    let caughtUp = false;
    while (!opts.signal?.aborted) {
      if (await ensureFreshToken() && !spec.appendOnly) {
        opts.onStatus?.({ state: "staging" });
        const res = await runMutableStageAndDiff();
        handle = res.handle;
        offset = res.offset;
        totalApplied += res.rows;
        stagedRefetch = true;
        caughtUp = true;
        opts.onStatus?.({ state: "up-to-date", handle, offset });
        if (!opts.live) break;
        continue;
      }
      const useLive = Boolean(opts.live && caughtUp);
      opts.onStatus?.({ state: useLive ? "streaming" : "catching-up", handle: handle ?? undefined, offset });
      let poll: PollResponse;
      try {
        poll = await pollElectric(spec, endpoint, token, handle, offset, useLive, fetcher, opts.signal, useLive ? opts.livePollTimeoutMs : opts.pollTimeoutMs);
      } catch (e) {
        if (opts.signal?.aborted) break;
        if (e instanceof MirrorAuthError) {
          // Force refresh through ensureFreshToken so sHash and appendOnly provenance are re-checked.
          if (Date.now() + skewMs >= token.expiresAtMs) {
            const changed = await ensureFreshToken(true);
            if (changed && !spec.appendOnly) {
              opts.onStatus?.({ state: "staging" });
              const res = await runMutableStageAndDiff();
              handle = res.handle;
              offset = res.offset;
              totalApplied += res.rows;
              stagedRefetch = true;
              caughtUp = true;
              opts.onStatus?.({ state: "up-to-date", handle, offset });
              if (!opts.live) break;
              continue;
            }
            poll = await pollElectric(spec, endpoint, token, handle, offset, useLive, fetcher, opts.signal, useLive ? opts.livePollTimeoutMs : opts.pollTimeoutMs);
          } else {
            throw e;
          }
        } else {
          throw e;
        }
      }

      if (poll.kind === "refetch") {
        if (spec.appendOnly) {
          // Plain 409 on unchanged contract: insert missed rows only.
          handle = poll.handle || null;
          offset = "-1";
          caughtUp = false;
          continue;
        }
        opts.onStatus?.({ state: "staging" });
        const res = await runMutableStageAndDiff(poll.handle || undefined);
        handle = res.handle;
        offset = res.offset;
        totalApplied += res.rows;
        stagedRefetch = true;
        caughtUp = true;
        opts.onStatus?.({ state: "up-to-date", handle, offset });
        if (!opts.live) break;
        continue;
      }

      handle = poll.handle;
      offset = poll.offset;
      const dataMsgs = poll.messages.filter((m) => m.headers?.operation !== undefined);
      if (dataMsgs.length > 0) {
        // Commit the entire Electric response and its cursor in one atomic transaction
        // so a mid-response crash can never leave rows without their provenance cursor.
        await client.query("BEGIN");
        try {
          for (const m of dataMsgs) {
            const op = validateDataMessage(spec.table, m, spec);
            if (op === "delete") {
              if (spec.appendOnly) throw new Error(`mirror ${spec.table}: received delete on appendOnly table`);
              if (spec.noDelete) throw new ProvenanceChangeError(spec.table, "unexpected delete on unfiltered pbtable mirror");
              await applyDeleteRow(client, tableRef, spec, m.value!);
            } else if (op === "update") {
              if (spec.appendOnly) throw new Error(`mirror ${spec.table}: received update on appendOnly table`);
              await applyUpdateRow(client, tableRef, spec, m.value!);
            } else {
              await applyUpsertRow(client, tableRef, spec, m.value!, spec.appendOnly);
            }
          }
          await upsertCursor(client, spec.table, sHash, cHash, handle, offset);
          await client.query("COMMIT");
        } catch (e) {
          await client.query("ROLLBACK");
          throw e;
        }
        totalApplied += dataMsgs.length;
        await opts.onBatchCommitted?.({ phase: "incremental", offset, count: dataMsgs.length });
      } else if (poll.upToDate) {
        await upsertCursor(client, spec.table, sHash, cHash, handle, offset);
      }

      if (poll.upToDate) {
        caughtUp = true;
        opts.onStatus?.({ state: "up-to-date", handle, offset });
        if (!opts.live) break;
      }
    }

    return { table: spec.table, handle: handle ?? "", offset, rowsApplied: totalApplied, stagedRefetch };
  } finally {
    if (lockHeld) {
      try {
        await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [`mecha:mirror:${spec.table}`]);
      } catch {
        // Closing connection releases session advisory locks.
      }
    }
    await client.end();
  }
}

export type MirrorCoordinatorOptions = {
  mirrors: MirrorSpec[];
  resolveEndpoint: (peer: string) => PeerEndpoint;
  connectionString: string;
  fetcher?: typeof fetch;
  shapeIdleMs?: number;
  batchSize?: number;
  pollTimeoutMs?: number;
  livePollTimeoutMs?: number;
  onFatalError?: (table: string, error: unknown) => void;
};

type MirrorState = {
  spec: MirrorSpec;
  status: string;
  handle?: string;
  offset?: string;
  lastError?: string;
  streamAbort?: AbortController;
  streamDone?: Promise<void>;
  streamClosing?: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};

/** Coordinates unattended and demand-driven stream mirror lifecycles with
 * renewable TTL leases and serialized shutdown/restart. */
export class MirrorCoordinator {
  private readonly states = new Map<string, MirrorState>();
  private readonly idleMs: number;

  constructor(private readonly opts: MirrorCoordinatorOptions) {
    this.idleMs = opts.shapeIdleMs ?? 30_000;
    for (const spec of opts.mirrors) {
      this.states.set(spec.table, { spec, status: "idle" });
    }
  }

  private startStream(st: MirrorState): void {
    if (st.streamAbort && !st.streamClosing) return;
    if (st.streamClosing && st.streamDone) {
      const wait = st.streamDone;
      void wait.then(() => {
        if (!st.streamAbort && (st.idleTimer !== undefined || st.spec.lifecycle === "unattended")) {
          this.startStream(st);
        }
      });
      return;
    }
    const endpoint = this.opts.resolveEndpoint(st.spec.peer);
    const abort = new AbortController();
    st.streamAbort = abort;
    st.streamClosing = false;
    st.streamDone = syncMirror({
      spec: st.spec,
      endpoint,
      connectionString: this.opts.connectionString,
      fetcher: this.opts.fetcher,
      batchSize: this.opts.batchSize,
      pollTimeoutMs: this.opts.pollTimeoutMs,
      livePollTimeoutMs: this.opts.livePollTimeoutMs,
      live: true,
      signal: abort.signal,
      onStatus: (u) => {
        st.status = u.state;
        if (u.handle !== undefined) st.handle = u.handle;
        if (u.offset !== undefined) st.offset = u.offset;
      },
    }).catch((e) => {
      if (!abort.signal.aborted) {
        st.status = "error";
        st.lastError = (e as Error).message;
        console.error(`mirror ${st.spec.table}: stream failed:`, e);
        this.opts.onFatalError?.(st.spec.table, e);
      }
    }).finally(() => {
      if (st.streamAbort === abort) {
        st.streamAbort = undefined;
        st.streamClosing = false;
        st.streamDone = undefined;
        if (st.status !== "error") st.status = "idle";
      }
    }) as Promise<void>;
  }

  private scheduleIdleClose(st: MirrorState): void {
    if (st.idleTimer !== undefined) clearTimeout(st.idleTimer);
    st.idleTimer = setTimeout(() => {
      st.idleTimer = undefined;
      if (st.streamAbort && !st.streamClosing) {
        st.streamClosing = true;
        st.streamAbort.abort();
      }
    }, this.idleMs);
  }

  startUnattended(): void {
    for (const st of this.states.values()) {
      if (st.spec.lifecycle === "unattended") {
        this.startStream(st);
      }
    }
  }

  /** Renewable TTL lease hint for demand-driven stream mirrors. */
  hint(table: string): { streaming: true; leased: true } {
    const st = this.states.get(table);
    if (!st) throw new WakeTargetError(404, `unknown mirror table: ${table}`);
    this.startStream(st);
    if (st.spec.lifecycle === "demand") this.scheduleIdleClose(st);
    return { streaming: true, leased: true };
  }

  stopAll(): void {
    for (const st of this.states.values()) {
      if (st.idleTimer !== undefined) {
        clearTimeout(st.idleTimer);
        st.idleTimer = undefined;
      }
      if (st.streamAbort) {
        st.streamClosing = true;
        st.streamAbort.abort();
      }
    }
  }

  health(): { ok: boolean; mirrors: Record<string, { status: string; handle?: string; offset?: string; lastError?: string }> } {
    let ok = true;
    const mirrors: Record<string, { status: string; handle?: string; offset?: string; lastError?: string }> = {};
    for (const [table, st] of this.states) {
      if (st.status === "error") ok = false;
      mirrors[table] = {
        status: st.status,
        handle: st.handle,
        offset: st.offset,
        lastError: st.lastError,
      };
    }
    return { ok, mirrors };
  }
}

export type MirrorServerOptions = {
  authorize?: (req: Request) => Promise<Response | null>;
};

export function createMirrorServer(
  coordinator: MirrorCoordinator,
  opts: MirrorServerOptions = {},
): (req: Request) => Promise<Response> {
  return async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (req.method === "GET" && path === "/healthz") {
      const h = coordinator.health();
      return Response.json(h, { status: h.ok ? 200 : 503 });
    }
    if (opts.authorize) {
      const denied = await opts.authorize(req);
      if (denied !== null) return denied;
    }
    if (req.method === "POST" && path.startsWith("/demand/")) {
      const table = path.slice("/demand/".length);
      try {
        return Response.json({ ok: true, ...coordinator.hint(table) });
      } catch (e) {
        const status = e instanceof MirrorAuthError || e instanceof WakeTargetError ? e.status : 500;
        return Response.json({ error: (e as Error).message }, { status });
      }
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

if (import.meta.main) {
  const databaseUrl = Deno.env.get("DATABASE_URL");
  const mirrorsPath = Deno.env.get("MIRRORS_PATH");
  const configPath = Deno.env.get("PRONTO_CONFIG");
  const deployment = Deno.env.get("PRONTO_DEPLOYMENT");
  const jwtSecret = Deno.env.get("PGRST_JWT_SECRET");
  if (!databaseUrl) throw new Error("DATABASE_URL is required");
  if (!mirrorsPath) throw new Error("MIRRORS_PATH is required");
  if (!deployment) throw new Error("PRONTO_DEPLOYMENT is required");
  if (!jwtSecret) throw new Error("PGRST_JWT_SECRET is required");
  const mirrors = JSON.parse(await Deno.readTextFile(mirrorsPath)) as MirrorSpec[];
  const cfg = configPath ? JSON.parse(await Deno.readTextFile(configPath)) : {};
  const peers = (cfg?.deployments?.[deployment]?.peers ?? {}) as Record<string, { origin: string; tokenSecret: string }>;
  const resolveEndpoint = (peer: string): PeerEndpoint => {
    const entry = peers[peer];
    if (!entry) throw new Error(`missing peer config for ${peer} in deployment ${deployment}`);
    const token = Deno.env.get(entry.tokenSecret);
    if (!token) throw new Error(`missing peer token secret ${entry.tokenSecret} for ${peer}`);
    return { origin: entry.origin, bearerToken: token };
  };
  for (const m of mirrors) resolveEndpoint(m.peer);
  const coordinator = new MirrorCoordinator({
    mirrors,
    connectionString: databaseUrl,
    resolveEndpoint,
    shapeIdleMs: Number(Deno.env.get("SHAPE_IDLE_MS") || 30_000),
    onFatalError: (table, err) => {
      console.error(`mirror ${table}: fatal stream failure, exiting for restart:`, err);
      Deno.exit(1);
    },
  });
  await coordinator.startUnattended();
  const port = Number(Deno.env.get("PORT") || 8095);
  const authorize = async (req: Request): Promise<Response | null> => {
    const auth = req.headers.get("authorization");
    if (!auth?.startsWith("Bearer ")) return Response.json({ error: "service token required" }, { status: 401 });
    const claims = await verifyJwt(jwtSecret, auth.slice("Bearer ".length));
    if (!isStackService(claims)) return Response.json({ error: "forbidden" }, { status: 403 });
    return null;
  };
  Deno.serve({ hostname: "0.0.0.0", port }, createMirrorServer(coordinator, { authorize }));
}
