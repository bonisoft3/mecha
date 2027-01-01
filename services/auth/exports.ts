// Producer export contract authorization for /auth/shape (cross-service IVM).
// Pure and injectable so tests run offline without Postgres or env globals.
import { parseTrustedJwks, verifyDevRoleJwt, verifyTrustedJwt } from "./jwt.ts";
import { isSubsetWhere } from "./where.ts";

export const EXPORT_SHAPE_TTL_S = 900;

export type ExportTableSpec = {
  columns: string[];
  where: string;
};

export type ExportsMap = Record<string, Record<string, ExportTableSpec>>;

export type ExportAuthConfig = {
  exports: ExportsMap;
  trustedJwks?: string;
  trustedIssuer?: string;
  devSecret?: string;
  shapeAudience: string;
  isDeclaredRole: (role: string) => Promise<boolean>;
  signShapeToken: (claims: Record<string, unknown>) => Promise<string>;
  now?: () => number;
};

export function resolveExportAuthConfig(exportsMap: ExportsMap | undefined, opts: {
  origin: string;
  devDoor?: string;
  trustedJwks?: string;
  trustedIssuer?: string;
  shapeAudience?: string;
  devSecret?: string;
  allowDevTokens?: boolean;
  deployment?: string;
  isDeclaredRole: (role: string) => Promise<boolean>;
  signShapeToken: (claims: Record<string, unknown>) => Promise<string>;
}): ExportAuthConfig | null {
  if (!exportsMap || Object.keys(exportsMap).length === 0) return null;
  const trustedJwks = opts.trustedJwks?.trim() || undefined;
  const trustedIssuer = opts.trustedIssuer?.trim() || undefined;
  if ((trustedJwks && !trustedIssuer) || (!trustedJwks && trustedIssuer)) {
    throw new Error("TRUSTED_JWKS and TRUSTED_ISSUER must both be set for cross-service export auth");
  }
  if (trustedJwks) parseTrustedJwks(trustedJwks);
  const allowDev = Boolean(opts.allowDevTokens || opts.deployment === "dev");
  if (!trustedJwks && !allowDev) {
    throw new Error("cross-service exports require TRUSTED_JWKS and TRUSTED_ISSUER outside explicit dev mode (ALLOW_DEV_TOKENS=true)");
  }
  const defaultAud = opts.origin === opts.devDoor ? "https://localhost/electric" : `${opts.origin}/electric`;
  return {
    exports: exportsMap,
    trustedJwks,
    trustedIssuer,
    devSecret: !trustedJwks ? opts.devSecret : undefined,
    shapeAudience: opts.shapeAudience || defaultAud,
    isDeclaredRole: opts.isDeclaredRole,
    signShapeToken: opts.signShapeToken,
  };
}

export class ExportRequestError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export function parseExportsMap(raw: unknown): ExportsMap {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("exports manifest must be a role-keyed object");
  }
  const out: ExportsMap = {};
  for (const [role, tables] of Object.entries(raw)) {
    if (tables === null || typeof tables !== "object" || Array.isArray(tables)) {
      throw new Error(`exports.${role} must be a table-keyed object`);
    }
    const roleMap: Record<string, ExportTableSpec> = {};
    for (const [table, spec] of Object.entries(tables)) {
      const s = spec as Record<string, unknown>;
      if (!s || typeof s !== "object" || !Array.isArray(s.columns) || s.columns.length === 0 || !s.columns.every((c) => typeof c === "string" && c.length > 0)) {
        throw new Error(`exports.${role}.${table}.columns must be a non-empty string array`);
      }
      if (typeof s.where !== "string" || s.where.length === 0) {
        throw new Error(`exports.${role}.${table}.where must be a non-empty string`);
      }
      roleMap[table] = { columns: [...s.columns], where: s.where };
    }
    out[role] = roleMap;
  }
  return out;
}

const SQL_KEYWORDS = new Set([
  "AND", "OR", "NOT", "IS", "NULL", "TRUE", "FALSE", "ANY", "IN", "LIKE", "ILIKE", "ESCAPE", "BETWEEN",
]);

/** Extract column identifiers referenced by a narrowing `where` predicate,
 * rejecting any column outside `allowedColumns` so hidden columns cannot be
 * probed as a membership oracle. */
function assertWhereColumnsAllowed(filterWhere: string, allowedColumns: string[]): void {
  const allowed = new Set(allowedColumns);
  // Strip single-quoted string literals before scanning identifiers.
  const withoutStrings = filterWhere.replace(/'(?:[^']|'')*'/g, " ");
  // Check double-quoted identifiers first.
  for (const m of withoutStrings.matchAll(/"([^"]+)"/g)) {
    const col = m[1];
    if (!allowed.has(col)) {
      throw new ExportRequestError(403, `where references unexported column ${col}`);
    }
  }
  // Check unquoted identifiers (ignoring parameters like $1, numbers, and SQL keywords).
  const withoutQuoted = withoutStrings.replace(/"[^"]+"/g, " ");
  for (const m of withoutQuoted.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const ident = m[1];
    if (SQL_KEYWORDS.has(ident.toUpperCase())) continue;
    if (!allowed.has(ident)) {
      throw new ExportRequestError(403, `where references unexported column ${ident}`);
    }
  }
}

export function combineExportWhere(baseWhere: string, filterWhere?: unknown, allowedColumns?: string[]): string {
  if (filterWhere === undefined || filterWhere === null || filterWhere === "") return baseWhere;
  if (typeof filterWhere !== "string") throw new ExportRequestError(400, "where must be a string");
  if (!isSubsetWhere(filterWhere)) throw new ExportRequestError(400, "where is not a valid narrowing predicate");
  const withoutStrings = filterWhere.replace(/'(?:[^']|'')*'/g, " ");
  if (/\$\d+/.test(withoutStrings)) {
    throw new ExportRequestError(400, "where cannot contain positional parameters");
  }
  if (allowedColumns) assertWhereColumnsAllowed(filterWhere, allowedColumns);
  return `(${baseWhere}) AND (${filterWhere})`;
}

export function verifyExportColumns(allowedColumns: string[], requested?: unknown): string[] {
  if (requested === undefined || requested === null) return [...allowedColumns];
  const rawList = Array.isArray(requested)
    ? requested
    : typeof requested === "string"
    ? requested.split(",").map((c) => c.trim())
    : null;
  if (!rawList || rawList.length === 0) {
    throw new ExportRequestError(400, "columns must be a non-empty list of column names");
  }
  const allowed = new Set(allowedColumns);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const col of rawList) {
    if (typeof col !== "string" || col.length === 0) {
      throw new ExportRequestError(400, "columns contains an empty or non-string entry");
    }
    if (!allowed.has(col)) {
      throw new ExportRequestError(403, `column ${col} is not exported`);
    }
    if (seen.has(col)) {
      throw new ExportRequestError(400, `column ${col} repeated`);
    }
    seen.add(col);
    out.push(col);
  }
  return out;
}

export type ShapeColumnsCheck = { ok: true } | { ok: false; status: number; error: string };

/** Enforce the `columns` parameter on GET /v1/shape verbatim against signed
 * export shape claims. Ordinary (non-export) shapes refuse `columns`. */
export function checkExportColumnsParam(
  columnsParam: string | null,
  claims: Record<string, unknown> | null,
): ShapeColumnsCheck {
  const claimedColumns = claims?.typ === "shape" && typeof claims.columns === "string" ? claims.columns : null;
  if (claimedColumns === null) {
    if (columnsParam !== null) return { ok: false, status: 403, error: "columns is not a shape parameter" };
    return { ok: true };
  }
  if (columnsParam !== claimedColumns) {
    return { ok: false, status: 403, error: "columns not authorized" };
  }
  return { ok: true };
}

/** Reject Electric subset__* parameters on export shapes in v1 so callers
 * cannot probe unexported columns via subset__where or subset__order_by. */
export function checkExportSubsetParams(
  paramKeys: Iterable<string>,
  claims: Record<string, unknown> | null,
): ShapeColumnsCheck {
  const isExportRole = claims?.typ === "shape" && claims?.export_role === true;
  if (!isExportRole) return { ok: true };
  for (const key of paramKeys) {
    if (key.startsWith("subset__")) {
      return { ok: false, status: 403, error: "subset parameters are not supported on export shapes" };
    }
  }
  return { ok: true };
}

export class DemandLeaseError extends Error {
  constructor(public readonly table: string, message: string, options?: ErrorOptions) {
    super(`mirror demand lease renewal failed for ${table}: ${message}`, options);
    this.name = "DemandLeaseError";
  }
}

export type DemandLeaseOptions = {
  mirrorUrl?: string;
  demandTables: ReadonlySet<string>;
  serviceJwt?: string;
  fetcher?: typeof fetch;
  throttleMs?: number;
  now?: () => number;
};

/** Renewable demand-mirror lease notifier with per-table coalescing and
 * post-success throttling. Fails loudly if MIRROR_URL is configured with
 * demand tables without a SERVICE_JWT, or when renewal fails. */
export function createDemandLeaseNotifier(opts: DemandLeaseOptions): (table: string) => Promise<void> {
  if (opts.mirrorUrl && opts.demandTables.size > 0 && !opts.serviceJwt) {
    throw new Error("MIRROR_URL with demand mirror tables requires SERVICE_JWT");
  }
  const base = opts.mirrorUrl?.replace(/\/$/, "");
  const fetcher = opts.fetcher ?? fetch;
  const throttleMs = opts.throttleMs ?? 5_000;
  const now = opts.now ?? Date.now;
  const lastSucceeded = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();

  return (table: string): Promise<void> => {
    if (!base || !opts.demandTables.has(table)) return Promise.resolve();
    const ts = now();
    const prev = lastSucceeded.get(table);
    if (prev !== undefined && ts - prev < throttleMs) return Promise.resolve();
    const pending = inFlight.get(table);
    if (pending) return pending;
    const req = (async () => {
      try {
        const res = await fetcher(`${base}/demand/${encodeURIComponent(table)}?lease=1`, {
          method: "POST",
          headers: { authorization: `Bearer ${opts.serviceJwt}` },
          signal: AbortSignal.timeout(2_000),
        });
        if (!res.ok) {
          const text = await res.text();
          throw new DemandLeaseError(table, `HTTP ${res.status}: ${text}`);
        }
        await res.body?.cancel();
        lastSucceeded.set(table, now());
      } catch (err) {
        if (err instanceof DemandLeaseError) throw err;
        throw new DemandLeaseError(table, err instanceof Error ? err.message : String(err), { cause: err });
      } finally {
        inFlight.delete(table);
      }
    })();
    inFlight.set(table, req);
    return req;
  };
}

export type ExportCaller = {
  role: string;
  claims: Record<string, unknown>;
};

export async function resolveExportCaller(
  req: Request,
  cfg: ExportAuthConfig,
): Promise<ExportCaller | null> {
  const auth = req.headers.get("authorization");
  if (!auth || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice("Bearer ".length);
  let claims: Record<string, unknown> | null = null;
  if (cfg.trustedJwks && cfg.trustedIssuer) {
    claims = await verifyTrustedJwt(cfg.trustedJwks, cfg.trustedIssuer, cfg.shapeAudience, token);
  } else if (cfg.devSecret) {
    claims = await verifyDevRoleJwt(cfg.devSecret, cfg.shapeAudience, token);
  } else {
    return null;
  }
  if (!claims || typeof claims.role !== "string") return null;
  const role = claims.role;
  if (!Object.hasOwn(cfg.exports, role)) return null;
  if (!(await cfg.isDeclaredRole(role))) return null;
  return { role, claims };
}

export async function mintExportShapeToken(
  caller: ExportCaller,
  body: Record<string, unknown>,
  cfg: ExportAuthConfig,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const table = body.table;
  if (typeof table !== "string" || table.length === 0) {
    return { status: 400, body: { error: "table required" } };
  }
  if (body.key !== undefined) {
    return { status: 400, body: { error: "a shape is named by its table" } };
  }
  if (typeof body.role !== "string" || body.role.length === 0) {
    return { status: 400, body: { error: "role required" } };
  }
  if (body.role !== caller.role) {
    return { status: 403, body: { error: "role does not match caller token" } };
  }
  const roleExports = cfg.exports[caller.role];
  const spec = roleExports && Object.hasOwn(roleExports, table) ? roleExports[table] : undefined;
  if (!spec) {
    return { status: 403, body: { error: "table not exported to role" } };
  }
  let where: string;
  let columns: string[];
  try {
    where = combineExportWhere(spec.where, body.where, spec.columns);
    columns = verifyExportColumns(spec.columns, body.columns);
  } catch (e) {
    if (e instanceof ExportRequestError) return { status: e.status, body: { error: e.message } };
    throw e;
  }
  const nowS = Math.floor((cfg.now ?? Date.now)() / 1000);
  const callerExp = typeof caller.claims.exp === "number" ? caller.claims.exp : nowS + EXPORT_SHAPE_TTL_S;
  const exp = Math.min(callerExp, nowS + EXPORT_SHAPE_TTL_S);
  const columnsParam = columns.join(",");
  const token = await cfg.signShapeToken({
    typ: "shape",
    aud: cfg.shapeAudience,
    table,
    where,
    columns: columnsParam,
    export_role_name: caller.role,
    export_role: true,
    exp,
  });
  return {
    status: 200,
    body: {
      token,
      table,
      role: caller.role,
      where,
      columns: columnsParam,
      expires_in: Math.max(0, exp - nowS),
    },
  };
}
