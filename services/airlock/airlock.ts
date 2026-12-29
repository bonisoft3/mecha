// The airlock's worker: Graphile's long-lived pool, woken by the `jobs:insert`
// a guard's enqueue notifies at its commit, running every external effect to
// an outcome.
//
// The order is the protocol. A run first commits `entered + 1`, then calls the
// sink, then commits the ledger's outcome, then moves the machine. A process
// dying anywhere leaves a ledger that says what to do next (reentry.ts):
// before the counter, nothing happened; after it, the call may have happened;
// after the outcome, only the move is repeated, and a row already moved is
// left where it is. The ledger's `entered`, not
// Graphile's attempts, decides when an effect runs out of attempts: Graphile
// counts a run when it locks the job and keeps the count across a crash.
//
// A crashed process leaves its jobs locked under its pool. Each process holds
// a session advisory lock under a key of its own for its whole life, and
// records its pool against that key before any run begins. Postgres frees the
// key the moment the process's connection ends, so a sweep that can take a
// pool's key knows the pool is gone and unlocks its jobs through Graphile.

import { run, type Runner, type Task } from "graphile-worker";
import { EventEmitter } from "node:events";
import pg from "pg";
import { type Answer, DEFAULT_MOVES, type Effect, LANDED_SQL, LEDGER_OPS_SQL, LEDGER_RUN_SQL, ledgerKeySql, moveLimit, outcome, type Outcome, RECORD_SWEEP_FAILURE_SQL, refusal, refusedSql, skipped, step } from "./reentry.ts";
import { concurrencyOf, type Deployment, notDeployed } from "./config.ts";
import { BreakerOpen, type Handler, type Transport } from "./handler.ts";
import { type BlobStore, stowed } from "./blobs.ts";
import { expand, get, journalIndexed, journalIndexes, type Read, READ_JOURNAL_SQL, ReadCache, readOutcome, Unparsable, Unsendable } from "./read.ts";
import { openFields, type Opened, type SealKeys } from "./seal.ts";
import { PUBLISH_SEAL_SQL, SEAL_TABLES_SQL } from "./seal-tables.ts";

export type Airlock = {
  connectionString: string;
  db: pg.Pool;
  effects: Record<string, Effect>;
  handlers: Record<string, Handler>;
  transport: Transport;
  /** The values of each effect's declared secrets, read once at startup. */
  secrets: Record<string, Record<string, string>>;
  /** The header each effect's credential adds to its sink calls, read once;
   * the handler never holds it. */
  headers: Record<string, Record<string, string>>;
  /** The cluster's blob plane, where an answer's bytes go and a handler's
   * content keys are read; absent without one. */
  blobs?: BlobStore;
  /** The door's origin, a handler's sink.origin. */
  origin?: string;
  /** The deployment this airlock runs as, whose sinks say which effects it
   * reaches (config.ts). */
  deployment: Deployment;
  /** The reads (read.ts) and the cache they share. */
  reads?: Record<string, Read>;
  cache?: ReadCache;
  /** Replay: a read is answered from the journal alone, never asked of its
   * sink, and a request the journal holds no answer to, or holds one to
   * other input, stops it. */
  replay?: boolean;
  /** The airlock's daprd, which a read calls through got. */
  mesh?: string;
  /** Where each read's journal sweep stopped (pruneJournal). */
  journalSwept?: Record<string, { at: string; key: string }>;
  /** The key a secret field's value is sealed to (seal.ts), and the one a
   * rotation replaced; absent where no effect reads a secret field. */
  seal?: SealKeys;
};

const q = (name: string) => `"${name}"`;

/** This process's liveness: a session advisory lock under a random key, on a
 * connection the process dies with, since a sweep elsewhere reads the key free
 * the moment that connection ends. The process exits on the spot rather than
 * finish a call another process may now take; what remains is the moment
 * between Postgres ending the session and this process hearing of it. */
export async function hold(connectionString: string): Promise<{ key: string; release: () => Promise<void> }> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const key = crypto.getRandomValues(new BigInt64Array(1))[0].toString();
  const { rows: [r] } = await client.query("SELECT pg_try_advisory_lock($1::bigint) AS held", [key]);
  if (!r.held) throw new Error(`advisory key ${key} is already held`);
  const lost = (e?: Error) => {
    console.error("the connection holding the airlock's liveness is gone", e);
    Deno.exit(1);
  };
  client.on("error", lost);
  client.on("end", lost);
  return {
    key,
    release: async () => {
      client.removeAllListeners("error");
      client.removeAllListeners("end");
      await client.end();
    },
  };
}

/** Unlocks the jobs of every recorded pool whose process is gone, forgets the
 * pool, and notifies `jobs:insert` for what it unlocked, as `add_job` does, so
 * a listening worker takes those jobs at the commit. Answers the pools it
 * freed. */
export async function sweep(db: pg.Pool): Promise<string[]> {
  const { rows } = await db.query("SELECT pool, lock::text FROM airlock.pool");
  const freed: string[] = [];
  for (const { pool, lock } of rows) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const { rows: [r] } = await client.query("SELECT pg_try_advisory_xact_lock($1::bigint) AS free", [lock]);
      if (r.free) {
        const { rows: [held] } = await client.query("SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE locked_by = $1", [pool]);
        await client.query("SELECT graphile_worker.force_unlock_workers(ARRAY[$1])", [pool]);
        if (held.n > 0) await client.query("SELECT pg_notify('jobs:insert', json_build_object('count', $1::int)::text)", [held.n]);
        await client.query("DELETE FROM airlock.pool WHERE pool = $1", [pool]);
        freed.push(pool);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  return freed;
}

/** The outcome written, then the machine moved. */
async function settle(a: Airlock, key: string, l: { row: Record<string, unknown> }, effect: Effect, settled: Outcome, consumed: string[] = []): Promise<void> {
  // The outcome first, in its own commit: a crash past it re-delivers the
  // move alone, and no run calls the sink again for an answer it has. The
  // sealed values this run opened go in the same commit, and only those and
  // only by the commit that records the outcome: a value its reader typed
  // since, for the row's next invocation, is that one's. A value another
  // effect naming its field still awaits on this row (claimed, unsettled) is
  // kept for that one, until the last of them settles or it expires.
  if (consumed.length === 0) {
    await a.db.query("UPDATE airlock.external_effect_ledger SET outcome = $2, settled_at = clock_timestamp() WHERE key = $1 AND outcome IS NULL AND ended IS NULL", [key, settled]);
  } else {
    // Which effects name each field of this table, by the field.
    const naming: Record<string, string[]> = {};
    for (const [n, e] of Object.entries(a.effects)) {
      if (e.table === effect.table) for (const f of e.secretFields ?? []) (naming[f] ??= []).push(n);
    }
    const client = await a.db.connect();
    try {
      await client.query("BEGIN");
      // Settles of two effects on one row's value take its lock in turn, so
      // the second reads the first's outcome committed and deletes.
      await client.query("SELECT 1 FROM airlock.secret WHERE tbl = $1 AND row = $2 AND value = ANY($3) FOR UPDATE", [effect.table, l.row, consumed]);
      await client.query(
        `WITH done AS (UPDATE airlock.external_effect_ledger SET outcome = $2, settled_at = clock_timestamp() WHERE key = $1 AND outcome IS NULL AND ended IS NULL RETURNING key)
         DELETE FROM airlock.secret s WHERE EXISTS (SELECT 1 FROM done) AND s.tbl = $3 AND s.row = $4 AND s.value = ANY($5)
           AND NOT EXISTS (SELECT 1 FROM airlock.external_effect_ledger o
                            WHERE o.key <> $1 AND o.outcome IS NULL AND o.ended IS NULL AND o.row = $4
                              AND o.effect IN (SELECT jsonb_array_elements_text($6::jsonb -> s.field)))`,
        [key, settled, effect.table, l.row, consumed, JSON.stringify(naming)],
      );
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK");
      throw e;
    } finally {
      client.release();
    }
  }
  // Another delivery may have recorded first; its outcome is the one that moves.
  const { rows: [recorded] } = await a.db.query("SELECT outcome, ended FROM airlock.external_effect_ledger WHERE key = $1", [key]);
  if (recorded === undefined || recorded.ended !== null || recorded.outcome === null) return;
  await move(a, key, l, effect, recorded.outcome as Outcome);
}

/** The machine moved by the recorded outcome. A move the database refuses is
 * recorded on the ledger (reentry.ts refusal) and thrown; the outcome stands. */
async function move(a: Airlock, key: string, l: { row: Record<string, unknown> }, effect: Effect, settled: Outcome): Promise<void> {
  const match = effect.row.map((c, i) => `${q(c)}::text = $${i + 4}`).join(" AND ");
  const keyed = ledgerKeySql(key.slice(0, key.indexOf(":")), effect);
  const args = [settled.target, effect.state, key, ...effect.row.map((c) => String(l.row[c]))];
  const refuse = async (sqlstate: string | null, message: string) => {
    console.error(`${key}: ${effect.table} ${JSON.stringify(l.row)} refused its move to ${settled.target}: ${message}`);
    const awaiting = `${q(effect.table)} WHERE ${q(effect.field)} = $4 AND ${keyed} = $1 AND ${effect.row.map((c, i) => `${q(c)}::text = $${i + 5}`).join(" AND ")}`;
    await a.db.query(refusedSql(awaiting), [key, sqlstate, message, ...args.slice(1, 2), ...args.slice(3)]);
  };
  let moved: pg.QueryResult;
  try {
    moved = await a.db.query(
      `UPDATE ${q(effect.table)} SET ${q(effect.field)} = $1 WHERE ${q(effect.field)} = $2 AND ${keyed} = $3 AND ${match}`,
      args,
    );
  } catch (e) {
    const refused = refusal(e);
    if (refused !== undefined) await refuse(refused.sqlstate, refused.message);
    throw e;
  }
  if (moved.rowCount !== 1) {
    // The guard holds a row in its invoking state until the outcome lands,
    // so a row still there under this key was not moved by this outcome; one
    // anywhere else, gone, or back in the state for another invocation, was
    // moved by an earlier delivery of it and then by the program.
    const where = effect.row.map((c, i) => `${q(c)}::text = $${i + 2}`).join(" AND ");
    const { rows: [row] } = await a.db.query(
      `SELECT ${q(effect.field)} AS at, ${keyed} = $1 AS ours FROM ${q(effect.table)} WHERE ${where}`, [key, ...args.slice(3)]);
    if (row?.at === effect.state && row.ours) {
      const message = `${key}: ${effect.table} ${JSON.stringify(l.row)} stays in ${effect.state}: its move to ${settled.target} was refused`;
      await refuse(null, message);
      throw new Error(message);
    }
  }
  await a.db.query(LANDED_SQL, [key]);
}

/** The jobs Graphile gave up on: past every retry with no outcome (a delivery
 * that never reached an answer: the ledger unreadable, the database away), or
 * with an outcome whose move never landed. The first settle `unknown`, the
 * queue's last error as the outcome's data; the second are moved again. Each
 * key is its own attempt: one that fails is reported and tried at the next
 * sweep, since one bad row is no reason to run no effect at all. Graphile's
 * row stays as the record. A job Graphile stripped of its key when a lease
 * replaced it is superseded, not the key's. Answers the keys it settled. */
export async function settleDead(a: Airlock): Promise<string[]> {
  const { rows } = await a.db.query(`
    SELECT l.key, j.last_error, l.effect, l.row, l.outcome
      FROM graphile_worker._private_jobs j
      JOIN graphile_worker._private_tasks t ON t.id = j.task_id
      JOIN airlock.external_effect_ledger l ON l.key = j.payload->>'key'
     WHERE t.identifier = 'external_effect' AND j.key IS NOT NULL AND j.attempts >= j.max_attempts AND j.locked_at IS NULL
       AND l.dead_at IS NULL AND l.ended IS NULL`);
  const settled: string[] = [];
  for (const r of rows) {
    let effect: Effect | undefined;
    try {
      effect = a.effects[r.effect] ?? die(`${r.key}: effect ${r.effect} is not in effects.json`);
      if (r.outcome === null) {
        console.error(`${r.key}: the queue gave up with no outcome, so unknown:`, r.last_error);
        await settle(a, r.key, r, effect, { ...outcome(effect, "unknown", false), data: { dead: r.last_error } });
      } else {
        await settle(a, r.key, r, effect, r.outcome);
      }
      settled.push(r.key);
    } catch (e) {
      const limit = effect ? moveLimit(effect) : DEFAULT_MOVES;
      const message = e instanceof Error ? e.message : String(e);
      const { rows: [recorded] } = await a.db.query<{ moves: number; dead: boolean }>(
        RECORD_SWEEP_FAILURE_SQL,
        [r.key, message, limit],
      );
      if (recorded?.dead) {
        console.error(`${r.key}: parked as dead letter after ${recorded.moves} sweep deliveries: ${message}`);
      } else {
        console.error(`${r.key}: not settled at this sweep (${recorded?.moves ?? "?"}/${limit}):`, e);
      }
    }
  }
  return settled;
}

/** What a machine's interpreter enqueues for a read: the effect, the row's
 * primary key, its incarnation (a row made again under its key has another),
 * `n`, the row's count of entries into the invoking state this request was
 * made at, the invocation's key `<effect>:<row's key>:<incarnation>:<n>`, the
 * input, and the digest of the input's text. */
export type ReadJob = { effect: string; row: Record<string, unknown>; incarnation: string; n: number; key: string; input: Record<string, unknown>; digest: string };

/** A read's outcome: where the row goes, and what it carries. */
export type ReadSettled = { target: string; kind: string; data: unknown };

/** A replay that reaches a request the journal holds no answer to, or holds
 * one to other input: the history being re-run is not the one recorded. */
export class ReadDiverged extends Error {}

/** A machine's read, delivered: its outcome set for this transaction alone,
 * where the interpreter reads it, the row moved, and the answer journaled,
 * all in one commit, and only where the row, in the incarnation the request
 * was made in, still waits on its `n`.
 * Only the airlock's own session is believed (emit.cue's outcome check). An
 * answer the row no longer waits on (it was deleted, or the job ran twice)
 * writes nothing. False when no row took it. */
export async function deliverRead(a: Airlock, job: ReadJob, settled: ReadSettled): Promise<boolean> {
  const invoke = a.reads?.[job.effect]?.invoke ?? die(`read ${job.effect} is invoked by no machine in effects.json`);
  const client = await a.db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('airlock.read', $1, true)", [JSON.stringify({ effect: job.effect, row: job.row, incarnation: job.incarnation, n: job.n, ...settled })]);
    const match = invoke.row.map((c, i) => `${q(c)}::text = $${i + 5}`).join(" AND ");
    const moved = await client.query(
      `UPDATE ${q(invoke.table)} SET ${q(invoke.field)} = $1 WHERE ${q(invoke.field)} = $2 AND ${q(invoke.count)} = $3 AND ${q(invoke.incarnation)}::text = $4 AND ${match}`,
      [settled.target, invoke.state, job.n, job.incarnation, ...invoke.row.map((c) => String(job.row[c]))],
    );
    // The key names the row's incarnation, so no other history shares it.
    // An incarnation the row is no longer has no history left to re-run:
    // its entries go here, by the row's index, rather than wait for a sweep.
    if (moved.rowCount === 1 && !a.replay) {
      await client.query(
        `INSERT INTO airlock.read_journal (key, effect, row, incarnation, n, digest, outcome) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (key) DO NOTHING`,
        [job.key, job.effect, JSON.stringify(job.row), job.incarnation, job.n, job.digest, JSON.stringify(settled)],
      );
      await client.query(
        "DELETE FROM airlock.read_journal WHERE effect = $1 AND row = $2::jsonb AND incarnation <> $3",
        [job.effect, JSON.stringify(job.row), job.incarnation],
      );
    }
    await client.query("COMMIT");
    return moved.rowCount === 1;
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** The journal's answer to a job: the outcome recorded under its key. Its
 * digest is a check: the same key over other input is a history that
 * diverged, refused rather than answered. Undefined where none is recorded. */
export async function journaled(a: Airlock, job: ReadJob): Promise<ReadSettled | undefined> {
  const { rows } = await a.db.query("SELECT digest, outcome FROM airlock.read_journal WHERE key = $1", [job.key]);
  if (rows.length === 0) return undefined;
  if (rows[0].digest !== job.digest) throw new ReadDiverged(`read ${job.key}: the journal answered other input, so this history diverged from the recorded one`);
  return rows[0].outcome;
}

/** A machine's read run once: asked of the sink, its answer delivered. A run
 * with no answer is retried on Graphile's backoff; the last one delivers
 * `failed`, since a GET that never answered changed nothing. One that could
 * not be asked (the row's input makes no request, or the deployment does
 * not reach its sink) or whose answer cannot be read (JSON that is not) is
 * failed at once: asking again changes neither, and the unreadable answer
 * leaves the cache. In replay the journal answers instead, and a request it
 * never answered stops the run. */
export async function performRead(a: Airlock, job: ReadJob, last: boolean): Promise<void> {
  const read = a.reads?.[job.effect] ?? die(`read ${job.effect} is invoked by no machine in effects.json`);
  if (a.replay) {
    const recorded = await journaled(a, job);
    if (recorded === undefined) throw new ReadDiverged(`read ${job.key}: the journal holds no answer, so this history diverged from the recorded one`);
    await deliverRead(a, job, recorded);
    return;
  }
  const absent = notDeployed(a.deployment, job.effect, read.invoke.onError);
  if (absent !== null) {
    await deliverRead(a, job, { target: absent.target, kind: absent.kind, data: absent.data });
    return;
  }
  let settled: ReadSettled;
  const cache = a.cache ??= new ReadCache();
  try {
    settled = readOutcome(read.invoke, await get(job.effect, read, job.input, { mesh: a.mesh ?? die("a read needs the airlock's daprd"), headers: a.headers[job.effect] ?? {}, cache }));
  } catch (e) {
    const settledNow = e instanceof Unsendable || e instanceof Unparsable;
    if (e instanceof Unparsable) cache.forget(expand(read.request.path, job.input));
    if (!last && !settledNow) throw e;
    console.error(`read ${job.key}: ${settledNow ? "no request or no readable answer" : "no answer on the last run"}, so failed: ${e instanceof Error ? e.message : e}`);
    settled = { target: read.invoke.onError, kind: "failed", data: { error: e instanceof Error ? e.message : String(e) } };
  }
  await deliverRead(a, job, settled);
}

/** Reads Graphile gave up on, the process having died in the last run or the
 * delivery having failed: each delivered `failed`, the queue's last error as
 * its data, then completed, since a read leaves no claim to keep. A replay
 * settles none: a history that diverged stops where it diverged. Answers how
 * many it settled. */
async function settleDeadReads(a: Airlock): Promise<number> {
  if (a.replay) return 0;
  const { rows } = await a.db.query(`
    SELECT j.id, j.payload, j.last_error
      FROM graphile_worker._private_jobs j
      JOIN graphile_worker._private_tasks t ON t.id = j.task_id
     WHERE t.identifier = 'external_read' AND j.attempts >= j.max_attempts AND j.locked_at IS NULL`);
  let settled = 0;
  for (const r of rows) {
    try {
      const job = r.payload as ReadJob;
      const invoke = a.reads?.[job.effect]?.invoke ?? die(`read ${job.effect} is invoked by no machine in effects.json`);
      await deliverRead(a, job, { target: invoke.onError, kind: "failed", data: { dead: r.last_error } });
      await a.db.query("SELECT graphile_worker.complete_jobs(ARRAY[$1::bigint])", [r.id]);
      settled++;
    } catch (e) {
      console.error(`read job ${r.id}: not settled at this sweep:`, e);
    }
  }
  return settled;
}

/** How long a read's answer stays in the journal: replay re-runs a history
 * this far back at most, and one reaching further diverges where its answer
 * is gone. */
export const JOURNAL_RETENTION_DAYS = 30;
/** The entries a sweep looks at for each read, on from where the last one
 * stopped, so its cost is this many lookups however long the journal. */
export const JOURNAL_SWEEP_BATCH = 500;

/** The journal's entries past their retention, and, a batch at a time, those
 * whose row is gone in the incarnation they were taken in. The journal is
 * replay's record of the answers rows took, so an entry lives as long as its
 * row, and no longer than the retention: a deleted row has no history left
 * to re-run. A delivery drops its row's earlier incarnations (deliverRead);
 * this finds the rows deleted outright. */
export async function pruneJournal(a: Airlock): Promise<void> {
  if (a.replay) return;
  // Without its indexes a sweep scans the whole journal: one another airlock
  // is still building, or a build that failed, waits for the next sweep.
  if (!(await journalIndexed(a.db))) return;
  // A batch past the retention, oldest first, of every read the journal holds
  // answers of, declared now or not: a read removed or renamed leaves its
  // entries behind. Each read's own, by the recorded index, the reads found
  // by skipping along the row index's leading column.
  await a.db.query(
    `WITH RECURSIVE effects AS (
       (SELECT effect FROM airlock.read_journal ORDER BY effect LIMIT 1)
       UNION ALL
       SELECT (SELECT j.effect FROM airlock.read_journal j WHERE j.effect > e.effect ORDER BY j.effect LIMIT 1)
         FROM effects e WHERE e.effect IS NOT NULL
     ), old AS (
       SELECT o.key FROM effects e CROSS JOIN LATERAL (
         SELECT key FROM airlock.read_journal
          WHERE effect = e.effect AND recorded_at < now() - make_interval(days => $1)
          ORDER BY recorded_at, key LIMIT ${JOURNAL_SWEEP_BATCH}) o
        WHERE e.effect IS NOT NULL
        LIMIT ${JOURNAL_SWEEP_BATCH}
     )
     DELETE FROM airlock.read_journal WHERE key IN (SELECT key FROM old)`,
    [JOURNAL_RETENTION_DAYS],
  );
  for (const [name, r] of Object.entries(a.reads ?? {})) {
    const from = a.journalSwept?.[name] ?? { at: "-infinity", key: "" };
    const same = r.invoke.row.map((c) => `t.${q(c)}::text = b.row->>'${c}'`).join(" AND ");
    const { rows: [swept] } = await a.db.query(
      `WITH batch AS (
         SELECT key, row, incarnation, recorded_at FROM airlock.read_journal
          WHERE effect = $1 AND (recorded_at, key) > ($2::timestamptz, $3)
          ORDER BY recorded_at, key LIMIT ${JOURNAL_SWEEP_BATCH}
       ), gone AS (
         DELETE FROM airlock.read_journal j USING batch b
          WHERE j.key = b.key AND NOT EXISTS (SELECT 1 FROM ${q(r.invoke.table)} t WHERE ${same} AND t.${q(r.invoke.incarnation)}::text = b.incarnation)
       )
       SELECT (SELECT count(*) FROM batch)::int AS n, l.recorded_at::text AS at, l.key
         FROM (SELECT recorded_at, key FROM batch ORDER BY recorded_at DESC, key DESC LIMIT 1) l`,
      [name, from.at, from.key],
    );
    // A batch short of full reached the end: the next sweep starts over.
    a.journalSwept = { ...a.journalSwept };
    if (swept === undefined || swept.n < JOURNAL_SWEEP_BATCH) delete a.journalSwept[name];
    else a.journalSwept[name] = { at: swept.at, key: swept.key };
  }
}

/** Wake ticks older than a day: the record of a wake is the job it woke. And
 * secrets past their time, which no run reads: a value typed for an effect
 * that never ran is gone at the next housekeeping after it expires. */
async function prune(a: Airlock): Promise<void> {
  await a.db.query("DELETE FROM public.airlock_wake WHERE tick_at < now() - interval '1 day'");
  if (Object.values(a.effects).some((e) => e.secretFields !== undefined)) {
    await a.db.query("DELETE FROM airlock.secret WHERE expires_at <= clock_timestamp()");
  }
}

/** Runs effects as Graphile delivers them, until the runner stops. `key` is
 * this process's held liveness (hold). What dead pools left locked is freed
 * before the first fetch and whenever a fetch comes back empty; the dead jobs
 * and old wakes, which cost a scan of the queue, at start and once a minute. */
export async function start(a: Airlock, key: string, opts: { noHandleSignals?: boolean; housekeepingMs?: number } = {}): Promise<Runner> {
  if (a.deployment === undefined) throw new Error("the airlock is told no deployment: it settles by its sinks (config.ts)");
  const { rows: [schema] } = await a.db.query(`
    SELECT to_regprocedure('airlock.job_key(text)') IS NOT NULL AND count(*) FILTER (WHERE attname = 'input') = 1 AS supported,
           count(*) FILTER (WHERE attname IN ('entered_at', 'refused', 'moves', 'dead_at', 'last_error', 'ended')) = 6 AS stamped
      FROM pg_attribute WHERE attrelid = 'airlock.external_effect_ledger'::regclass AND NOT attisdropped`);
  if (!schema.supported) throw new Error("Airlock requires the v1.32 ledger schema. Stop the workers and run the v1.32 Airlock upgrade first.");
  if (!schema.stamped) await a.db.query(LEDGER_RUN_SQL);
  await a.db.query(LEDGER_OPS_SQL);
  await a.db.query(READ_JOURNAL_SQL);
  if (Object.values(a.effects).some((e) => e.secretFields?.length)) {
    if (a.seal === undefined) throw new Error("an effect reads a secret field, and the airlock holds no seal key (AIRLOCK_SEAL_KEY)");
    await publishSeal(a.db, a.seal);
  }
  await sweep(a.db);
  await settleDead(a);
  await settleDeadReads(a);
  await prune(a);
  const events = new EventEmitter();
  let recorded: Promise<unknown> | undefined;
  events.on("pool:create", ({ workerPool }) => {
    recorded = a.db.query("INSERT INTO airlock.pool (pool, lock) VALUES ($1, $2::bigint)", [workerPool.id, key]);
  });
  let sweeping: Promise<unknown> | undefined;
  let housekept = Date.now();
  events.on("worker:getJob:empty", () => {
    sweeping ??= sweep(a.db).then(async () => {
      if (Date.now() - housekept < (opts.housekeepingMs ?? 60_000)) return;
      housekept = Date.now();
      await settleDead(a);
      await settleDeadReads(a);
      await prune(a);
      await pruneJournal(a);
    }).finally(() => (sweeping = undefined));
  });

  const task: Task = async (payload) => {
    if (recorded === undefined) throw new Error("graphile ran a job before announcing its pool");
    // No run begins before its pool is recorded, so a crash during one leaves
    // a pool a sweep can free.
    await recorded;
    const { key } = payload as { key: string };
    const { rows: [l] } = await a.db.query(
      "SELECT effect, row, input, outcome, ended FROM airlock.external_effect_ledger WHERE key = $1",
      [key],
    );
    if (l === undefined) throw new Error(`airlock.external_effect_ledger holds no ${key}`);
    if (l.ended !== null) return;
    const effect = a.effects[l.effect] ?? die(`${key}: effect ${l.effect} is not in effects.json`);
    let settled = l.outcome ?? notDeployed(a.deployment, l.effect, effect.onError);
    const consumed: string[] = [];
    if (settled === null) {
      const { rows: [c] } = await a.db.query(
        "UPDATE airlock.external_effect_ledger SET entered = entered + 1, entered_at = clock_timestamp() WHERE key = $1 AND outcome IS NULL AND ended IS NULL RETURNING entered, entered_at",
        [key],
      );
      if (c === undefined) {
        const { rows: [current] } = await a.db.query("SELECT outcome, ended FROM airlock.external_effect_ledger WHERE key = $1", [key]);
        if (current === undefined || current.ended !== null || current.outcome === null) return;
        settled = current.outcome;
      } else {
        settled = await perform(a, l.effect, effect, key, l.input, c.entered, (c.entered_at as Date).toISOString(), l.row, consumed);
      }
    }
    await settle(a, key, l, effect, settled, consumed);
  };

  const runner = await run({
    connectionString: a.connectionString,
    concurrency: concurrencyOf(a.deployment),
    events,
    noHandleSignals: opts.noHandleSignals,
    taskList: {
      external_effect: task,
      external_read: async (payload, helpers) => {
        if (recorded === undefined) throw new Error("graphile ran a job before announcing its pool");
        await recorded;
        await performRead(a, payload as ReadJob, helpers.job.attempts >= helpers.job.max_attempts);
      },
    },
  });
  // The journal's indexes are built, and its first sweep run, once the
  // worker serves: neither holds up a start, however long the journal. Of
  // two airlocks starting together one builds, under an advisory lock, and
  // the other leaves it to that one; until it is built a sweep scans.
  journalIndexes(a.db)
    .catch((e) => console.error("the read journal's indexes are not built yet:", e))
    .then(() => pruneJournal(a))
    .catch((e) => console.error("the read journal's first sweep failed:", e));
  return runner;
}

/** The handler run the ledger's count calls for, as an outcome. A throw is no
 * answer: retried while the ledger counts fewer runs than the effect's
 * attempts, `unknown` on the last, and a run past them calls nothing. An open
 * breaker spends no attempt. */
async function perform(a: Airlock, name: string, effect: Effect, key: string, input: unknown, entered: number, at: string, row: Record<string, unknown>, consumed: string[]) {
  const handler = a.handlers[name] ?? die(`no handler is admitted for ${name}`);
  if (entered > effect.attempts) return outcome(effect, "unknown", false);
  const next = step(effect, entered);
  if (next === "unknown") return outcome(effect, "unknown", false);
  const typed = await secretsOf(a, effect, row, consumed);
  if (typed.missing !== undefined) {
    // Expired, never written, or sealed to no key this airlock holds: a first
    // run asked nothing of the sink, so the effect failed; a later one may
    // have reached it before, so no one knows.
    if (entered > 1) return outcome(effect, "unknown", false);
    return outcome(effect, { failed: typed.missing }, false);
  }
  const secrets = { ...a.secrets[name], ...typed.values };
  // A reconcile that answered reached the sink, so a breaker its issue meets is a throw.
  let reached = false;
  try {
    // A failing query is a failed run, as a handler's throw is.
    if (effect.precondition !== undefined) {
      const { rows: [held] } = await a.db.query({ text: effect.precondition.sql, values: [JSON.stringify(input)], rowMode: "array" });
      if (held?.[0] !== true) return skipped(effect);
    }
    if (next === "reconcile") {
      const known = await handler.call("reconcile", input, key, a.transport, secrets, a.headers[name], { blobs: a.blobs, origin: a.origin, at });
      reached = true;
      if (!("absent" in known)) return outcome(effect, await stowed(known, key, a.blobs), true);
    }
    const flags = a.deployment.section.flags === undefined ? {} :
      (await a.db.query("SELECT pronto_flags.server_values() AS flags")).rows[0].flags;
    const answer = await handler.call("issue", input, key, a.transport, secrets, a.headers[name], { blobs: a.blobs, origin: a.origin, at, flags }) as Answer;
    return outcome(effect, await stowed(answer, key, a.blobs), false);
  } catch (e) {
    if (e instanceof BreakerOpen && !reached) {
      // Nothing was asked of the sink, so the run the ledger counted did not
      // happen; the queue's backoff brings it back.
      await a.db.query("UPDATE airlock.external_effect_ledger SET entered = entered - 1 WHERE key = $1", [key]);
      throw e;
    }
    if (entered < effect.attempts) throw e;
    console.error(`${key}: no answer after ${entered} runs, so unknown:`, e);
    return outcome(effect, "unknown", false);
  }
}

/** The values of the effect's secret fields the row's reader typed, opened
 * in memory while they last; or why one is missing, as the failure an outcome
 * records. */
async function secretsOf(a: Airlock, effect: Effect, row: Record<string, unknown>, consumed: string[]): Promise<Opened> {
  const fields = effect.secretFields ?? [];
  if (fields.length === 0) return { values: {} };
  const { rows } = await a.db.query(
    "SELECT field, value FROM airlock.secret WHERE tbl = $1 AND row = $2 AND field = ANY($3) AND expires_at > clock_timestamp()",
    [effect.table, row, fields],
  );
  const sealed = Object.fromEntries(rows.map((r) => [r.field as string, r.value as string]));
  consumed.push(...Object.values(sealed));
  return await openFields(a.seal ?? die("an effect reads a secret field, and the airlock holds no seal key"), effect.table, String(row[effect.row[0]]), fields, sealed);
}

/** The secret field's tables brought up to date and the public half of the
 * current key published, where the screen reads what to seal to, in one
 * commit (seal-tables.ts). */
async function publishSeal(db: pg.Pool, keys: SealKeys): Promise<void> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(SEAL_TABLES_SQL);
    await client.query(PUBLISH_SEAL_SQL, [keys.current.kid, keys.current.public]);
    // crud started before the table may have been made: it reads its schema
    // again at this commit, or it answers the page's key read 404.
    await client.query("NOTIFY pgrst, 'reload schema'");
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

function die(message: string): never {
  throw new Error(message);
}
