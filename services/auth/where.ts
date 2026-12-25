// The `where` a shape may carry and the subset grammar the browser cluster
// shares: one derivation of a `where`, so the CRUD path and the shape path
// cannot disagree about a subject's reach, and one statement of what a subset
// may say, so the gate and the page's cluster admit the same ones.

/** The `where` a shape may carry, canonical so the gate compares by equality.
 * Built from `subject_scopes`, the same function `app_pre_request` uses for
 * the CRUD path: one derivation, two deliveries, so the paths cannot disagree
 * about a subject's reach without disagreeing here first. */
export function shapeWhere(scopes: string[]): string {
  // `IN ()` is no SQL; a subject with no scope reaches no row.
  if (scopes.length === 0) return "false";
  return `scope_id IN (${scopes.map((s) => `'${s.replaceAll("'", "''")}'`).join(",")})`;
}

/** The public rows of a table, which every session reaches: `subject_scopes`
 * opens every subject's scopes with `public:`. A gate admits a session's own
 * token for this `where` with no shape token minted, which reaches no row a
 * minted token would not, and spares a round trip per public table before a
 * screen can mount. The client states the same string (packages/client/src/public-where.ts). */
export const PUBLIC_WHERE = shapeWhere(["public:"]);

/** The parameters a client of a shape synced on demand sends for a subset. */
export const SUBSET_PARAMS = new Set(["subset__where", "subset__params", "subset__order_by", "subset__limit"]);

/** A parameter a shape request carries at one value only. `replica=full`
 * sends an update's unchanged columns too, of a row the token already
 * reaches; an on-demand collection needs it, because a partial update of a
 * row it never loaded would otherwise land as a row missing columns. Any
 * other value is a mode nothing here has weighed. */
export const SHAPE_FIXED_PARAMS: Record<string, string> = { replica: "full" };

/** A subset's `subset__params`, by the position each binds: a JSON object of
 * decimal positions to strings, the compiler's serialization. A position it
 * leaves out is a null it compiled. Undefined where the text is no such
 * object. */
export function subsetParams(text: string | null): Map<number, string> | undefined {
  if (text === null) return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const params = new Map<number, string>();
  for (const [k, v] of Object.entries(parsed)) {
    if (!/^[1-9][0-9]*$/.test(k) || typeof v !== "string") return undefined;
    params.set(Number(k), v);
  }
  return params;
}

// A guard over SQL a machine wrote, not a language anyone writes: an author
// writes PostgREST's filters in markup, and a subset's `where` is what its
// client compiles a view's predicate to from them (electric-db-collection
// 0.4.0's sql-compiler, fed by data-sync.js's
// `clause`, a join's key and a capped view's cursor) and nothing else:
// comparisons of a quoted column with a $n parameter or a literal (a number,
// a string, TRUE or FALSE) and of two such values (the compiler's
// `true = true`), `"col" = ANY($n)`, `"col" IS [NOT] NULL`, TRUE and FALSE,
// under AND, OR, NOT and parentheses. A pattern or a function is no
// view the store maintains (fragment.js routeOf), so it never reaches a
// subset.
//
// Postgres evaluates a subset's predicate in whatever order its planner costs
// it, so on rows the shape's `where` excludes too, and an error the predicate
// raises comes back to the client. So what the grammar admits raises no error
// a row's value decides: a column meets only a value, whose type Postgres
// infers from the column, so it casts the value once or the column to a type
// that holds all of the column's values. Where the request picks the type
// instead, the column is cast to it on every row and raises on a value beyond
// its range: two columns of different numeric types, and a typed literal
// (`"amount" = "float8" '1'` raises on a numeric beyond float8's range).
// Neither parses, nor does arithmetic, a function or a pattern.
const SUBSET_TOKEN = /\s+|"[^"]+"|'(?:[^']|'')*'|\$[1-9][0-9]*|[0-9]+(?:\.[0-9]+)?|<=|>=|<>|!=|[=<>(),]|[A-Za-z_]+/y;
const SUBSET_COMPARE = new Set(["=", "<>", "!=", "<", "<=", ">", ">="]);

/** A `where`'s tokens, or null where some text is no token of the grammar. */
function subsetTokens(where: string): string[] | null {
  const tokens: string[] = [];
  SUBSET_TOKEN.lastIndex = 0;
  while (SUBSET_TOKEN.lastIndex < where.length) {
    const at = SUBSET_TOKEN.lastIndex;
    const m = SUBSET_TOKEN.exec(where);
    if (m === null || m.index !== at) return null;
    if (!/^\s+$/.test(m[0])) tokens.push(m[0]);
  }
  return tokens;
}

/** Whether a subset's `where` is one its client's compiler states and no
 * row's value can make fail. */
export function isSubsetWhere(where: string): boolean {
  const tokens = subsetTokens(where);
  if (tokens === null) return false;
  let i = 0;
  const take = (word: string) => {
    if (tokens[i]?.toUpperCase() !== word) return false;
    i += 1;
    return true;
  };
  const column = (t: string | undefined) => t?.startsWith('"') === true;
  const bool = (t: string | undefined) => /^(TRUE|FALSE)$/i.test(t ?? "");
  const value = (t: string | undefined) => /^(\$|'|[0-9])/.test(t ?? "") || bool(t);
  const predicate = (): boolean => {
    const lhs = tokens[i++];
    if (column(lhs) && take("IS")) {
      take("NOT");
      return take("NULL");
    }
    if (column(lhs) && tokens[i] === "=" && tokens[i + 1]?.toUpperCase() === "ANY") {
      i += 2;
      return take("(") && tokens[i++]?.startsWith("$") === true && take(")");
    }
    if (!SUBSET_COMPARE.has(tokens[i])) return bool(lhs);
    const rhs = tokens[++i];
    i += 1;
    return (column(lhs) && value(rhs)) || (value(lhs) && (column(rhs) || value(rhs)));
  };
  const negation = (): boolean => take("NOT") ? negation() : take("(") ? disjunction() && take(")") : predicate();
  const conjunction = (): boolean => {
    if (!negation()) return false;
    while (take("AND")) if (!negation()) return false;
    return true;
  };
  const disjunction = (): boolean => {
    if (!conjunction()) return false;
    while (take("OR")) if (!conjunction()) return false;
    return true;
  };
  return disjunction() && i === tokens.length;
}

/** The `$n` positions a subset's `where` binds; a `$` inside a literal or a
 * quoted name is none. */
export function subsetPositions(where: string): number[] {
  return (subsetTokens(where) ?? []).filter((t) => t.startsWith("$")).map((t) => Number(t.slice(1)));
}

/** A subset's `order_by`: quoted columns, each with its direction and nulls. */
export const SUBSET_ORDER = /^"[^"]+"( (ASC|DESC))?( NULLS (FIRST|LAST))?(,"[^"]+"( (ASC|DESC))?( NULLS (FIRST|LAST))?)*$/;
/** A subset's `limit`: a count. */
export const SUBSET_LIMIT = /^[0-9]+$/;

/** A raw query's values by name, each pair decoded strictly, or null where a
 * pair holds a `;` or a `%` that is no escape of UTF-8. */
export function strictQuery(query: string): Map<string, string[]> | null {
  if (query.includes(";")) return null;
  const params = new Map<string, string[]>();
  for (const pair of query.split("&")) {
    if (pair === "") continue;
    const eq = pair.indexOf("=");
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent((eq === -1 ? pair : pair.slice(0, eq)).replaceAll("+", " "));
      value = eq === -1 ? "" : decodeURIComponent(pair.slice(eq + 1).replaceAll("+", " "));
    } catch {
      return null;
    }
    // In place: a batch states queries a request line could not, and a copy
    // per repeat is the square of them.
    const values = params.get(key);
    if (values === undefined) params.set(key, [value]);
    else values.push(value);
  }
  return params;
}

/** Postgres catalog check admitting subjectless `PUBLIC_WHERE` reads only on
 * floored tables where `anon` holds `SELECT` and an unconditional permissive
 * `FOR SELECT TO anon` (or `PUBLIC`) policy `USING (true)`. */
export const ANON_PUBLIC_SHAPE_SQL = `
  SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN
    coalesce(public.has_scope(to_regclass('public.' || $1)), false)
    AND coalesce(has_table_privilege('anon', to_regclass('public.' || $1), 'SELECT'), false)
    AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy p
      WHERE p.polrelid = to_regclass('public.' || $1)
        AND p.polpermissive
        AND p.polcmd IN ('r', '*')
        AND ((SELECT oid FROM pg_catalog.pg_roles WHERE rolname = 'anon') = ANY(p.polroles) OR 0::oid = ANY(p.polroles))
        AND pg_catalog.pg_get_expr(p.polqual, p.polrelid) = 'true'
    )
  ELSE false END AS admitted`;

type ShapeQuery = (parts: TemplateStringsArray, ...args: string[]) => PromiseLike<readonly Record<string, unknown>[]>;

/**
 * Whether the floor reaches this table and proves every row public.
 *
 * A shape's predicate names `scope_id`, so a table without one cannot carry a
 * scoped shape: Electric answers 400 and the app reads it as a sync fault. The
 * refusal belongs here, where the reason is known — the table is exempt from
 * the floor, and until its scope derivation exists it has no business on a sync
 * path that is supposed to be scoped.
 */
async function tableScope(sql: ShapeQuery, table: string): Promise<{ floored: boolean; publicOnly: boolean }> {
  // The floor's own precondition (has_scope in rls.sql); to_regclass is NULL
  // for a table that does not exist, and NULL has no scope.
  const rows = await sql`SELECT public.has_scope(to_regclass(${"public." + table})) AS floored,
    EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a
      JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
      WHERE a.attrelid = to_regclass(${"public." + table}) AND a.attname = 'scope_id'
        AND a.attnotnull AND NOT a.attisdropped AND a.attgenerated = 's'
        AND c.relkind = 'r'
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent = a.attrelid)
        AND pg_catalog.pg_get_expr(d.adbin, d.adrelid) = ${"'public:'::text"}) AS public_only`;
  return { floored: rows[0].floored === true, publicOnly: rows[0].public_only === true };
}

async function subjectScopes(sql: ShapeQuery, uid: string): Promise<string[]> {
  const rows = await sql`SELECT to_jsonb(public.subject_scopes(${uid})) AS scopes`;
  return rows[0].scopes as string[];
}

/** A table name Electric will accept, and nothing that could be a predicate. */
export function validTable(t: unknown): t is string {
  return typeof t === "string" && /^[a-z_][a-z0-9_]{0,62}$/.test(t);
}

/** The predicate of the one shape over a table that states its reach
 * (mecha.reach), or null where the table states none and the floor's scopes
 * are its reach. A database whose program shares no row has no such catalog,
 * and so no table that states one. */
async function reachWhere(sql: ShapeQuery, uid: string, table: string): Promise<string | null> {
  const [catalog] = await sql`SELECT to_regprocedure('mecha.reach_where(text, text)') IS NOT NULL AS stated`;
  if (!catalog.stated) return null;
  const rows = await sql`SELECT mecha.reach_where(${"public." + table}, ${uid}) AS predicate`;
  return rows[0].predicate as string | null;
}

// A program with row permissions narrower than scope_id can name the one
// equality its reader's stream may carry. Missing and denied are different:
// only a schema without the hook uses the ordinary tenancy floor.
export function rowWhere(column: string, value: string): string {
  return `${column} = '${value.replaceAll("'", "''")}'`;
}

export async function restrictedShape(sql: ShapeQuery, table: string, claims: unknown): Promise<string | null | undefined> {
  const [hook] = await sql`SELECT to_regprocedure('public.app_shape_key(text,jsonb)') IS NOT NULL AS installed`;
  if (!hook.installed) return undefined;
  const [result] = await sql`SELECT public.app_shape_key(${table}, ${JSON.stringify(claims ?? {})}::text::jsonb) AS key`;
  const key = result.key as { column?: unknown; value?: unknown } | null;
  return key && validTable(key.column) && typeof key.value === "string" ? rowWhere(key.column, key.value) : null;
}

/** Null denies the shape. Undefined means the table lacks a tenancy floor. */
export async function shapePredicate(sql: ShapeQuery, table: string, sub: string, claims: unknown) {
  const restricted = await restrictedShape(sql, table, claims);
  if (restricted !== undefined) return { where: restricted, restricted: true };
  const reach = await reachWhere(sql, sub, table);
  if (reach !== null) return { where: reach, restricted: false };
  const [scope, scopes] = await Promise.all([tableScope(sql, table), subjectScopes(sql, sub)]);
  const where = scope.floored ? shapeWhere(scope.publicOnly ? scopes.filter((s) => s === "public:") : scopes) : undefined;
  return { where, restricted: false };
}
