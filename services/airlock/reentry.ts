// What a handler run does, decided from the ledger alone: no clock, no
// network, no database. The shell (airlock.ts) reads the row, asks here, and
// writes what this answers.
//
// The ledger counts handler runs begun, the counter committing before the
// call. A count of one is the first run, which never reached the sink before.
// Past one, an earlier run may have reached it and died before the outcome was
// written, so the effect's declaration decides: an idempotent sink is called
// again with the same key; otherwise its `reentry` says reconcile, give up as
// unknown, or repeat, the program's note saying why a duplicate is acceptable.

import { endowable } from "../compute/language.ts";

/** The instant each run began, recorded as the ledger counts it and handed to
 * the handler as `sink.at`, along with refusal, dead-letter, and operator-end
 * columns. Brought at the airlock's start, as read.ts's journal is, so a
 * retained edge database's recorded airlock.sql is unchanged. */
export const LEDGER_RUN_SQL =
  "ALTER TABLE airlock.external_effect_ledger ADD COLUMN IF NOT EXISTS entered_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS refused JSONB, ADD COLUMN IF NOT EXISTS moves INT NOT NULL DEFAULT 0, ADD COLUMN IF NOT EXISTS dead_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS last_error TEXT, ADD COLUMN IF NOT EXISTS ended JSONB";

export const DEFAULT_MOVES = 10;

export const moveLimit = (effect: Pick<Effect, "moves">): number => effect.moves ?? DEFAULT_MOVES;

export const RECORD_SWEEP_FAILURE_SQL =
  "UPDATE airlock.external_effect_ledger SET moves = moves + 1, last_error = $2, dead_at = CASE WHEN moves + 1 >= $3 THEN clock_timestamp() ELSE dead_at END WHERE key = $1 AND ended IS NULL AND dead_at IS NULL RETURNING moves, dead_at IS NOT NULL AS dead";

/** Dead-letter view and operator recovery routines, brought idempotently at
 * the airlock's start and edge boot after LEDGER_RUN_SQL. `service` reads
 * `airlock.dead_letter` without seeing `input`; `redrive` and
 * `end_invocation` remain owner-only. */
export const LEDGER_OPS_SQL = `
CREATE OR REPLACE VIEW airlock.dead_letter AS
SELECT key, effect, row, last_error, moves, dead_at, refused
  FROM airlock.external_effect_ledger
 WHERE dead_at IS NOT NULL AND ended IS NULL;

CREATE OR REPLACE FUNCTION airlock.redrive(p_key text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = airlock, pg_catalog AS $$
DECLARE
  v_dead_at timestamptz;
  v_ended jsonb;
BEGIN
  SELECT dead_at, ended INTO v_dead_at, v_ended
    FROM airlock.external_effect_ledger
   WHERE key = p_key
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'airlock.external_effect_ledger holds no %', p_key USING ERRCODE = 'no_data_found';
  END IF;
  IF v_ended IS NOT NULL THEN
    RAISE EXCEPTION 'invocation % was ended and cannot be redriven', p_key USING ERRCODE = 'check_violation';
  END IF;
  IF v_dead_at IS NULL THEN
    RAISE EXCEPTION 'invocation % is not a dead letter', p_key USING ERRCODE = 'check_violation';
  END IF;
  UPDATE airlock.external_effect_ledger
     SET dead_at = NULL, moves = 0, last_error = NULL
   WHERE key = p_key;
END
$$;

CREATE OR REPLACE FUNCTION airlock.end_invocation(p_key text, p_table text, p_field text, p_target text, p_reason text) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = airlock, public, pg_catalog AS $$
DECLARE
  v_row jsonb;
  v_ended jsonb;
  v_where text;
  v_count integer;
BEGIN
  IF p_reason IS NULL OR btrim(p_reason) = '' THEN
    RAISE EXCEPTION 'reason is required to end an invocation' USING ERRCODE = 'check_violation';
  END IF;
  IF p_target IS NULL OR btrim(p_target) = '' THEN
    RAISE EXCEPTION 'target state is required to end an invocation' USING ERRCODE = 'check_violation';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = p_table AND c.relkind IN ('r', 'p')
  ) THEN
    RAISE EXCEPTION 'table % does not exist in public', p_table USING ERRCODE = 'undefined_table';
  END IF;
  SELECT row, ended INTO v_row, v_ended
    FROM airlock.external_effect_ledger
   WHERE key = p_key
   FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'airlock.external_effect_ledger holds no %', p_key USING ERRCODE = 'no_data_found';
  END IF;
  IF v_ended IS NOT NULL THEN
    RAISE EXCEPTION 'invocation % was already ended', p_key USING ERRCODE = 'check_violation';
  END IF;
  UPDATE airlock.external_effect_ledger
     SET ended = jsonb_build_object('at', clock_timestamp(), 'by', session_user, 'target', p_target, 'reason', p_reason),
         dead_at = NULL
   WHERE key = p_key;
  SELECT string_agg(format('%I::text = %L', k, v), ' AND ') INTO v_where
    FROM jsonb_each_text(v_row) AS t(k, v);
  IF v_where IS NULL THEN
    RAISE EXCEPTION 'invocation % holds no row key', p_key USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('airlock.ending', jsonb_build_object('key', p_key, 'target', p_target)::text, true);
  EXECUTE format('UPDATE public.%I SET %I = $1 WHERE %s', p_table, p_field, v_where) USING p_target;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  IF v_count <> 1 THEN
    PERFORM set_config('airlock.ending', '', true);
    RAISE EXCEPTION 'invocation % matched % rows in %', p_key, v_count, p_table USING ERRCODE = 'check_violation';
  END IF;
  IF current_setting('airlock.ending', true) IS DISTINCT FROM 'ended' THEN
    PERFORM set_config('airlock.ending', '', true);
    RAISE EXCEPTION 'invocation % is not in its invoking state', p_key USING ERRCODE = 'check_violation';
  END IF;
  PERFORM set_config('airlock.ending', '', true);
  IF to_regprocedure('graphile_worker.remove_job(text)') IS NOT NULL AND to_regprocedure('airlock.job_key(text)') IS NOT NULL THEN
    PERFORM graphile_worker.remove_job(airlock.job_key(p_key));
  END IF;
END
$$;

REVOKE ALL ON airlock.dead_letter FROM PUBLIC;
REVOKE ALL ON FUNCTION airlock.redrive(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION airlock.end_invocation(text, text, text, text, text) FROM PUBLIC;
DO $$
DECLARE g RECORD;
BEGIN
  FOR g IN
    SELECT DISTINCT 'TABLE' AS kind, 'airlock.' || quote_ident(c.relname) AS name, a.grantee
      FROM pg_class c, aclexplode(c.relacl) a
     WHERE c.oid = 'airlock.dead_letter'::regclass AND a.grantee <> c.relowner
    UNION
    SELECT DISTINCT 'FUNCTION', p.oid::regprocedure::text, a.grantee
      FROM pg_proc p, aclexplode(p.proacl) a
     WHERE p.oid IN ('airlock.redrive(text)'::regprocedure, 'airlock.end_invocation(text, text, text, text, text)'::regprocedure)
       AND a.grantee <> p.proowner
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM %s', g.kind, g.name,
      CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service') THEN
    GRANT USAGE ON SCHEMA airlock TO service;
    GRANT SELECT ON airlock.dead_letter TO service;
  END IF;
END
$$;
`;

/** What the program declared for an effect, as pronto emits it into
 * effects.json. */
export type Effect = {
  table: string;
  field: string;
  state: string;
  onDone: string;
  onError: string;
  row: string[];
  /** The fields the ledger key is made of: the instance's primary key and
   * whatever else names one invocation of it, so a row back in its invoking
   * state for another invocation is that one's. */
  key: string[];
  idempotent: boolean;
  reentry?: "reconcile" | "unknown" | "repeat";
  attempts: number;
  moves?: number;
  handler: string;
  /** The environment variables whose values the handler is handed. */
  secrets?: string[];
  /** The secret fields of the invoking row whose values the handler is
   * handed, read from airlock.secret at each call and kept nowhere else. */
  secretFields?: string[];
  /** A header the airlock adds to every call of the sink, its value the
   * named variable's (prefixed by `scheme`), which the handler never holds. */
  credential?: { header: string; scheme?: string; secret: string };
  /** What the handler may use past the language (compute's language.ts). */
  endowments?: string[];
  /** A query the host runs right before each run, the frozen input as `$1`
   * (jsonb): unless its first row's first column is true, the effect settles
   * done as `{skipped: skip}` and no handler is called. The handler's realm
   * reads no database, so a condition of the send's own moment is the host's. */
  precondition?: { sql: string; skip: string };
  /** The media type of a sink that takes no JSON, whose handler sends its
   * body already encoded, as a string; or multipart/form-data, whose handler
   * sends a list of parts the airlock encodes (multipart.ts). */
  contentType?: string;
};

export type Step = "issue" | "reconcile" | "unknown";

export function step(effect: Effect, entered: number): Step {
  if (entered < 1) throw new Error(`entered ${entered}: the counter commits before a run`);
  if (entered === 1 || effect.idempotent) return "issue";
  const reentry = effect.reentry;
  if (reentry === undefined) throw new Error("a sink that is not idempotent declares its reentry");
  if (reentry === "reconcile" || reentry === "unknown") return reentry;
  return "issue";
}

/** A handler's answer: the sink acted (`done`), refused (`failed`), or — from
 * reconcile only — has no record of the key (`absent`). */
export type Answer = { done: unknown } | { failed: unknown } | { absent: true };

/** The ledger's outcome, and the machine's next state with it. `unknown` is no
 * answer at all: the sink may have acted. */
export type Outcome = {
  target: string;
  kind: "done" | "failed" | "unknown";
  data: unknown;
  reconciled: boolean;
};

/** How long one call outside may take: a sink call, or storing one blob. */
export const CALL_TIMEOUT_MS = 45_000;

export function sinkCallTimeout(value: unknown): number {
  if (value === undefined) return CALL_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 90_000) {
    throw new RangeError("sink timeoutMs must be an integer between 1 and 90000");
  }
  return value;
}

export function outcome(effect: Effect, answer: Answer | "unknown", reconciled: boolean): Outcome {
  if (answer === "unknown") return { target: effect.onError, kind: "unknown", data: null, reconciled };
  if ("done" in answer) return { target: effect.onDone, kind: "done", data: answer.done, reconciled };
  if ("failed" in answer) return { target: effect.onError, kind: "failed", data: answer.failed, reconciled };
  throw new Error("an absent answer is no outcome: the sink has no record, so the effect is issued");
}

/** A move the database refused, as the ledger records it beside the outcome:
 * the program's fault, never the effect's, so the outcome stands and the row
 * stays in its invoking state until a delivery lands it (after a release
 * that changes the program) or an operator ends the invocation. Undefined for
 * an error that is no server's answer, a socket's ECONNRESET or EPIPE. */
export function refusal(e: unknown): { sqlstate: string; message: string } | undefined {
  const { code, severity } = (e ?? {}) as { code?: unknown; severity?: unknown };
  if (typeof severity !== "string" || typeof code !== "string") return undefined;
  return { sqlstate: code, message: e instanceof Error ? e.message : String(e) };
}

/** Records a refusal on the ledger row, $1 its key: $2 its SQLSTATE (null
 * where a trigger suppressed the move without an error), $3 its message.
 * Only while `awaiting`, a FROM ... WHERE naming the row still in its
 * invoking state under the key, holds: a delivery that landed the move since
 * cleared the refusal, and a late one never writes it back. */
export const refusedSql = (awaiting: string) =>
  `UPDATE airlock.external_effect_ledger SET refused = jsonb_build_object('at', clock_timestamp(), 'sqlstate', $2::text, 'message', $3::text) WHERE key = $1 AND EXISTS (SELECT 1 FROM ${awaiting})`;
/** Clears it once the outcome's move has landed. */
export const LANDED_SQL = "UPDATE airlock.external_effect_ledger SET refused = NULL WHERE key = $1 AND refused IS NOT NULL AND ended IS NULL";

/** The outcome of a run whose precondition did not hold: done, skipped, and
 * no handler called. */
export const skipped = (effect: Effect): Outcome => outcome(effect, { done: { skipped: effect.precondition!.skip } }, false);

/** A name the shell quotes into SQL: what the manifest may hold, and nothing
 * the quoting would have to escape. */
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** What a secret is named by: an environment variable. */
const TOKEN = /^[A-Za-z][A-Za-z0-9-]*$/;
// Daprd forwards a metadata key as a header only when its first letter is
// uppercase; and a credential never takes a header the host or HTTP sets.
const HEADER = /^[A-Z][A-Za-z0-9-]*$/;
const RESERVED_HEADERS = new Set(["idempotency-key", "content-type", "content-length", "accept", "host", "transfer-encoding", "traceparent", "tracestate", "baggage", "dapr-app-id"]);
const SECRET = /^[A-Z][A-Z0-9_]*$/;
/** An https origin as mecha's cluster.cue spells it (#OriginPattern): a DNS
 * name of two labels or more, a port at most, no path. */
export const ORIGIN = /^https:\/\/([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])?(:[0-9]{1,5})?$/;
const MEDIA_TYPE = /^[a-z]+\/[a-z0-9][a-z0-9.+-]*$/;
const HEADER_VALUE = /^[\x21-\x7e]([\x20-\x7e]*[\x21-\x7e])?$/;

/** The headers a handler sets on one sink call, checked into a frozen copy: names daprd forwards,
 * none HTTP or the host sets (the idempotency key, the effect's credential),
 * and visible ASCII values. Both airlocks take them, so one handler sets them
 * in either. */
export function sinkHeaders(headers: unknown, host: string[] = []): Record<string, string> {
  if (headers === undefined) return {};
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) {
    throw new TypeError(`sink headers must be an object of strings, got ${JSON.stringify(headers)}`);
  }
  // A copy, each value read once and checked as read: what is sent is what
  // was checked, whatever the handler does to its object afterwards.
  const copy: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const taken = RESERVED_HEADERS.has(name.toLowerCase()) || host.some((h) => h.toLowerCase() === name.toLowerCase());
    if (!HEADER.test(name) || taken) {
      throw new TypeError(`sink header ${JSON.stringify(name)}: a name daprd forwards (uppercase first) that neither HTTP nor the host sets`);
    }
    if (typeof value !== "string" || !HEADER_VALUE.test(value)) {
      throw new TypeError(`sink header ${name}: the value is visible ASCII, got ${JSON.stringify(value)}`);
    }
    copy[name] = value;
  }
  return Object.freeze(copy);
}
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
// RFC 9110 gives a body on GET or DELETE no meaning, and some origins and
// proxies refuse one, so neither airlock sends it.
const BODILESS = new Set(["GET", "DELETE"]);

/** The method of one sink call, checked: an HTTP verb a sink is called with,
 * and a body only with POST, PUT or PATCH, whatever its content type. Both
 * airlocks take it, so one handler calls alike in either. */
export function sinkMethod(method: unknown, body: unknown): string {
  if (typeof method !== "string" || !METHODS.has(method)) {
    throw new TypeError(`sink method ${JSON.stringify(method)}: GET, POST, PUT, PATCH or DELETE`);
  }
  if (body !== undefined && BODILESS.has(method)) throw new TypeError(`sink method ${method} takes no body`);
  return method;
}

/** The effect's name is also its Dapr HTTPEndpoint's. */
const ENDPOINT = /^[a-z][a-z0-9-]*$/;

// A path's characters, then optionally a query; no `%` in the path, no empty
// segment and no dot segment, so what daprd appends to the endpoint's declared
// base URL stays beneath it.
const PATH = /^\/[A-Za-z0-9\-._~!$&'()*+,;=:@/]*(\?[A-Za-z0-9\-._~!$&'()*+,;=:@/?%]*)?$/;
const DOT_SEGMENT = /(^|\/)\.\.?(\/|\?|$)/;

/** `path` checked as one the sink may be asked: absolute, in the safe
 * characters, with no dot segment. */
export function sinkPath(path: unknown): string {
  const segments = typeof path === "string" ? path.split("?")[0] : "";
  if (typeof path !== "string" || !PATH.test(path) || DOT_SEGMENT.test(segments) || segments.includes("//")) {
    throw new TypeError(`sink path ${JSON.stringify(path)}: an absolute path in plain characters, with no empty or dot segment`);
  }
  return path;
}

/** The body of one sink call: JSON unless the effect declares otherwise, when
 * only the handler knows the encoding, but for multipart/form-data, which the
 * airlock has encoded (multipart.ts) and sends as bytes under its boundary.
 * Bytes in a JSON body are sent as base64, the only way JSON carries them.
 * Both airlocks ask here. */
export function encodedBody(contentType: undefined, body: unknown): string;
export function encodedBody(contentType: string | undefined, body: unknown): string | Uint8Array<ArrayBuffer>;
export function encodedBody(contentType: string | undefined, body: unknown): string | Uint8Array<ArrayBuffer> {
  if (contentType === undefined) {
    return typeof body === "string" ? body : JSON.stringify(body, (_, v) => v instanceof Uint8Array ? base64Of(v) : v);
  }
  if (contentType.startsWith("multipart/form-data; boundary=")) {
    if (!(body instanceof Uint8Array)) throw new TypeError(`sink body: a multipart body is the airlock's encoding, got ${typeof body}`);
    return body as Uint8Array<ArrayBuffer>;
  }
  if (typeof body !== "string") throw new TypeError(`sink body: a ${contentType} effect sends an encoded string, got ${typeof body}`);
  return body;
}

// In slices: spreading a picture's bytes into one call overflows the stack.
export function base64Of(bytes: Uint8Array): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

/** The ledger key a row's current fields make, as the guard's claim spells it
 * (pronto's emit.cue #ledgerKeySql): one field as it is, several as a JSON
 * array, so a ':' in a value cannot make two instances read as one. A settle
 * moves only the row whose key is still the ledger's, never one that entered
 * the invoking state again for another invocation. */
export function ledgerKeySql(name: string, effect: Effect): string {
  if (!ENDPOINT.test(name)) throw new Error(`effect ${JSON.stringify(name)} is not a DNS label`);
  const fields = effect.key.map((f) => `"${f.replaceAll('"', '""')}"::text`);
  return fields.length === 1 ? `('${name}:' || ${fields[0]})` : `('${name}:' || jsonb_build_array(${fields.join(", ")})::text)`;
}

/** effects.json, checked: the airlock dies on a manifest it would misread. */
export function parseManifest(text: string): Record<string, Effect> {
  const doc = JSON.parse(text);
  const effects = doc?.effects;
  if (typeof effects !== "object" || effects === null || Array.isArray(effects)) {
    throw new Error("effects.json: no `effects` map");
  }
  for (const [name, e] of Object.entries(effects as Record<string, Effect>)) {
    const bad = (why: string): never => {
      throw new Error(`effects.json: effect ${name}: ${why}`);
    };
    if (!ENDPOINT.test(name)) bad("the name is not a DNS label");
    for (const k of ["table", "field"] as const) if (!IDENTIFIER.test(e[k])) bad(`${k} ${JSON.stringify(e[k])} is not an identifier`);
    for (const k of ["state", "onDone", "onError", "handler"] as const) if (typeof e[k] !== "string" || e[k] === "") bad(`no ${k}`);
    if (!Array.isArray(e.row) || e.row.length === 0 || !e.row.every((c) => IDENTIFIER.test(c))) bad("row is not a list of identifiers");
    if (!Array.isArray(e.key) || e.key.length === 0 || !e.key.every((c) => IDENTIFIER.test(c))) bad("key is not a list of identifiers");
    if (typeof e.idempotent !== "boolean") bad("idempotent is not a boolean");
    if (e.idempotent && e.reentry !== undefined) bad("an idempotent sink declares no reentry");
    if (!e.idempotent) {
      const r = e.reentry;
      if (r !== "reconcile" && r !== "unknown" && r !== "repeat") bad("reentry is not reconcile, unknown or repeat");
    }
    if (!Number.isInteger(e.attempts) || e.attempts < 1) bad("attempts is not a positive integer");
    if (e.moves !== undefined && (!Number.isInteger(e.moves) || e.moves < 1)) bad("moves is not a positive integer");
    if (e.endowments !== undefined) endowable(e.endowments, `effects.json: effect ${name}`);
    if (e.secrets !== undefined && (!Array.isArray(e.secrets) || !e.secrets.every((s) => typeof s === "string" && SECRET.test(s)))) {
      bad("secrets is not a list of environment variables' names");
    }
    if (e.secretFields !== undefined && (!Array.isArray(e.secretFields) || !e.secretFields.every((f) => IDENTIFIER.test(f)))) {
      bad("secretFields is not a list of identifiers");
    }
    if (
      e.contentType !== undefined && e.contentType !== "multipart/form-data" &&
      (typeof e.contentType !== "string" || !MEDIA_TYPE.test(e.contentType) || e.contentType === "application/json" || e.contentType.startsWith("multipart/"))
    ) {
      bad("contentType is not a media type other than JSON, which is the default, and of the multipart family only multipart/form-data, whose boundary the airlock picks");
    }
    if (e.credential !== undefined && !credentialChecked(e.credential)) bad(CREDENTIAL);
    if (e.precondition !== undefined) {
      const p = e.precondition;
      if (typeof p !== "object" || p === null || Object.keys(p).length !== 2 || typeof p.sql !== "string" || p.sql === "" || typeof p.skip !== "string" || p.skip === "") {
        bad("precondition is not {sql, skip}, two non-empty strings");
      }
    }
  }
  return effects;
}

export const CREDENTIAL = "credential is not {header, scheme?, secret}: a header name daprd forwards (uppercase first) that is neither the host's nor HTTP's own, a scheme word and an environment variable's name";

/** A sink's credential as the manifest spells it, for writes and reads alike. */
export function credentialChecked(c: unknown): c is { header: string; scheme?: string; secret: string } {
  const token = (v: unknown) => typeof v === "string" && TOKEN.test(v);
  const header = (v: unknown) => typeof v === "string" && HEADER.test(v) && !RESERVED_HEADERS.has(v.toLowerCase());
  if (typeof c !== "object" || c === null) return false;
  const { header: h, scheme, secret } = c as Record<string, unknown>;
  return header(h) && typeof secret === "string" && SECRET.test(secret) && (scheme === undefined || token(scheme));
}
