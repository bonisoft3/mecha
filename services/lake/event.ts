/** An event as the lake writer takes it, and the one judgement of it: the
 * writer runs fault() on each event Vector delivers, pronto's door runs
 * validate() with its bound, and pronto renders Vector's VRL from these
 * patterns and messages. No imports, so a reader outside this service's
 * import map, or a Worker's bundle, can load it. */

export const KEYS = ["message_id", "type", "name", "anonymous_id", "user_id", "at", "properties", "flags"] as const;
export const TYPES = ["page", "track"] as const;

/** The columns of lake.events, which the writer creates and every reader
 * binds against (pronto's lint EXPLAINs its Rill models over them). */
export const EVENTS_COLUMNS = `message_id VARCHAR NOT NULL,
  type VARCHAR NOT NULL,
  name VARCHAR NOT NULL,
  anonymous_id VARCHAR NOT NULL,
  user_id VARCHAR,
  "at" TIMESTAMPTZ NOT NULL,
  properties JSON NOT NULL,
  received_at TIMESTAMPTZ NOT NULL,
  flags JSON`;

export type Event = {
  message_id: string;
  type: typeof TYPES[number];
  name: string;
  anonymous_id: string;
  user_id: string | null;
  at: string;
  properties: Record<string, unknown>;
  flags?: Record<string, string>;
};

/** Pattern sources, for a RegExp here and a VRL `r'...'` literal alike. */
export const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
/** The year from 1000, the second below 60 and the offset within ±15:59,
 * which every layer takes alike: DuckDB refuses a leap second, JavaScript's
 * Date.UTC reads a two-digit year as 19xx, and Postgres refuses a wider
 * offset. At most nine fraction digits, a nanosecond. */
export const RFC3339 =
  "^([1-9]\\d{3})-(\\d{2})-(\\d{2})T(\\d{2}):(\\d{2}):([0-5]\\d)(\\.\\d{1,9})?(Z|[+-](0\\d|1[0-5]):([0-5]\\d))$";
/** A non-empty string without NUL, which Postgres text cannot hold. */
export const TEXT = "^[^\\x00]+$";

export const BODY = "body must be {batch: [event, ...]} with at least one event";
export const count = (max: number) => `a batch holds at most ${max} events`;
export const MUST = {
  message_id: "a UUID",
  type: TYPES.map((t) => `"${t}"`).join(" or "),
  name: "a non-empty string without NUL",
  anonymous_id: "a non-empty string without NUL",
  user_id: "a non-empty string without NUL or null",
  at: "RFC 3339 with an offset",
  properties: "an object",
  flags: "an object of variant names",
} satisfies Record<typeof KEYS[number], string>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown) => typeof v === "string" && new RegExp(TEXT).test(v);

/** RFC3339 alone takes February 31 and 24:00; DuckDB refuses both. */
function instant(v: unknown): boolean {
  const m = typeof v === "string" ? new RegExp(RFC3339).exec(v) : null;
  if (!m) return false;
  const [y, mo, d, h, mi] = m.slice(1);
  const day = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d)));
  return day.getUTCMonth() === Number(mo) - 1 && day.getUTCDate() === Number(d) &&
    Number(h) < 24 && Number(mi) < 60;
}

const OK: Record<typeof KEYS[number], (v: unknown) => boolean> = {
  message_id: (v) => typeof v === "string" && new RegExp(UUID).test(v),
  type: (v) => (TYPES as readonly unknown[]).includes(v),
  name: text,
  anonymous_id: text,
  user_id: (v) => v === null || text(v),
  at: instant,
  properties: isObject,
  flags: (v) => isObject(v) && Object.values(v).every((name) => typeof name === "string" && name.length > 0),
};

/** What is wrong with the body around the events, or undefined. */
export function batchFault(body: unknown, max = Infinity): string | undefined {
  if (!isObject(body) || Object.keys(body).length !== 1 || !Array.isArray(body.batch) || body.batch.length === 0) {
    return BODY;
  }
  if (body.batch.length > max) return count(max);
}

/** The first thing wrong with one event, named from `at` (`batch[3]`), or
 * undefined. */
export function fault(raw: unknown, at: string, audit = false): string | undefined {
  if (!isObject(raw)) return `${at} must be an object`;
  const extra = Object.keys(raw).find((k) => !(KEYS as readonly string[]).includes(k));
  if (extra !== undefined) return `${at}.${extra} is not a field of an event`;
  const bad = KEYS.find((key) => key === "flags" && !(key in raw) ? false : !OK[key](raw[key]));
  if (bad !== undefined) return `${at}.${bad} must be ${MUST[bad]}`;
  if (!audit && raw.type === "track" && raw.name === "flag_override") return `${at}.name is reserved for operator changes`;
}

/** The batch's events, or an Error naming the first thing wrong with it. */
export function validate(body: unknown, max = Infinity): Event[] {
  const wrong = batchFault(body, max);
  if (wrong !== undefined) throw new Error(wrong);
  return ((body as { batch: unknown[] }).batch).map((raw, i) => {
    const bad = fault(raw, `batch[${i}]`);
    if (bad !== undefined) throw new Error(bad);
    return raw as Event;
  });
}
