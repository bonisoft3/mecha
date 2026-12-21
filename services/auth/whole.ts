// A shape over every row of one key, which the app's own rule admits a subject
// to: Pronto emits `<table>_whole_<column>()`, the keys its subject may read
// whole, and the read policy reads them before any per-row reach. The gate
// serves the key's shape only while that rule still admits it, asked again on
// every poll, so a revoked admission ends the stream at its next renewal.
// The function's comment names its one table and column: the name alone is
// shared by every split of it at a `_whole_`.
import type postgres from "postgres";

const NAME = /^[a-z_][a-z0-9_]*$/;

/** A requested whole: the key column and the one value of it. */
export type Whole = { column: string; value: string };

/** The request's whole, or undefined where it states none, or null where it
 * states one the gate cannot read. */
export function requestedWhole(body: Record<string, unknown>): Whole | null | undefined {
  const whole = body.whole;
  if (whole === undefined) return undefined;
  if (whole === null || typeof whole !== "object" || Array.isArray(whole)) return null;
  const { column, value, ...rest } = whole as Record<string, unknown>;
  if (Object.keys(rest).length > 0 || typeof column !== "string" || !NAME.test(column) || typeof value !== "string" || value === "") return null;
  return { column, value };
}

/** The shape's `where` for a whole, canonical so a poll compares by equality. */
export function wholeWhere(whole: Whole): string {
  return `"${whole.column}" = '${whole.value.replaceAll("'", "''")}'`;
}

/** The comment binding a whole's function to its table and column. */
function wholeBinding(table: string, column: string): string {
  return `public.${table}.${column}`;
}

/** Whether the app's rule admits the subject to the key, asked as the subject:
 * false where the table states no whole by that column. */
export async function admitsWhole(sql: postgres.Sql, table: string, whole: Whole, sub: string): Promise<boolean> {
  if (!NAME.test(table)) return false;
  const fn = `public.${table}_whole_${whole.column}`;
  const [stated] = await sql`SELECT obj_description(to_regprocedure(${fn + "()"}), 'pg_proc') IS NOT DISTINCT FROM ${wholeBinding(table, whole.column)} AS stated`;
  if (!stated.stated) return false;
  return await sql.begin(async (tx) => {
    await tx`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub, role: "app_user" })}, true)`;
    const [row] = await tx.unsafe(`SELECT $1 IN (SELECT k::text FROM ${fn}() k) AS admitted`, [whole.value]);
    return row.admitted === true;
  });
}
