import pg from "npm:pg@8.16.3";
import {
  type BatchSpec,
  computationGraph,
  DEFERRED_CAPTURE,
  RETRIABLE_CODES,
} from "./batches.ts";
import {
  type BoundedOutput,
  type BoundedRuntime,
  collectBoundedFiles,
} from "./bounded-runtime.ts";
import { type DeltaStep, DeltaStore } from "./deltas.ts";
import { NativeRisingWave } from "./native-risingwave.ts";
import {
  type IncrementalProgram,
  installSources,
  sqlIdentifier,
} from "./native-sources.ts";
import {
  type Delta,
  dropStagedPages,
  type Publication,
  publish,
  publishDelta,
  publishStagedPages,
  stagePages,
} from "./publication.ts";
import { strictJson } from "./workers.ts";

type Row = Record<string, unknown>;
type Relations = Record<string, Row[]>;
type Capture = {
  id: string;
  keys: string[];
  initial: boolean;
  deltaRows: number;
};
type Calculated = {
  capture: Capture;
  outputs: Record<string, Relations>;
  persisted?: boolean;
  published?: boolean;
};
type StepsCalculated = {
  capture: Capture;
  bounded?: BoundedOutput;
};
export type NativeSteps = {
  runtime: BoundedRuntime;
  directory: string;
};
type Computation = Publication & {
  calculate(input: unknown): Promise<unknown>;
  calculateMany?(
    entries: Iterable<readonly [string, unknown]>,
  ): Promise<Record<string, unknown>>;
  normalizeRisingWaveInputs?(
    inputs: Relations,
    program: IncrementalProgram,
  ): Relations;
};

const CHUNK_ROW_THRESHOLD = 5000;
const PARTITION_UPSERT_BATCH = 250;
const OWNER_INSERT_BATCH = 2000;
const CALCULATE_MANY_BATCH = 128;

export class NativeRuntime {
  static validateGraph(runtimes: readonly NativeRuntime[]): NativeRuntime[] {
    const byName = new Map(
      runtimes.map((runtime) => [runtime.computation.name, runtime]),
    );
    const { parents, ordered } = computationGraph(runtimes.map((runtime) => ({
      name: runtime.computation.name,
      reads: Object.values(runtime.program.incremental.inputs).map((input) =>
        input.table
      ),
      to: runtime.computation.to,
    })));
    for (const runtime of runtimes) {
      runtime.parents = [];
      runtime.dependents = [];
    }
    for (const runtime of runtimes) {
      for (const parentName of parents.get(runtime.computation.name) ?? []) {
        const parent = byName.get(parentName)!;
        const parentSinks = new Set(parent.computation.to);
        const inputs = Object.entries(runtime.program.incremental.inputs)
          .filter(([, source]) => parentSinks.has(source.table))
          .map(([name]) => name);
        runtime.parents.push({ runtime: parent, inputs });
        parent.dependents.push(runtime);
      }
    }
    return [...ordered].map((name) => byName.get(name)!);
  }

  initialization: { mode: "attached" | "rebuilt"; reason?: string; object?: string } | undefined;
  readonly engine: NativeRisingWave;
  readonly spec: BatchSpec;
  onReady: (() => void) | undefined;
  private readonly ready = Promise.withResolvers<void>();
  private busy = false;
  private failure: { error: unknown } | undefined;
  private first = true;
  private closed = false;
  private initialized = false;
  private parents: { runtime: NativeRuntime; inputs: string[] }[] = [];
  private dependents: NativeRuntime[] = [];
  private caughtUpKey: string | null = null;
  private parentSettledKey = "";
  private parentRetryTimer: ReturnType<typeof setTimeout> | undefined;
  private maxParentObservedBytes: bigint | null = null;
  private parentCatchupDeadline = 0;
  private readonly closeWaiters = new Set<() => void>();
  private readonly names: string[];
  private readonly pendingDeltas = new Map<string, DeltaStep>();
  private readonly pendingInputs = new Map<string, Map<string, Relations>>();
  constructor(
    private readonly db: pg.Pool,
    endpoint: string,
    private readonly computation: Computation,
    private readonly program: IncrementalProgram,
    private readonly version: string,
    uri: string,
    private readonly claims: Parameters<typeof publish>[3],
    private readonly steps?: NativeSteps,
  ) {
    this.names = Object.keys(program.outputs);
    this.engine = new NativeRisingWave(
      endpoint,
      computation.name,
      program,
      version,
      uri,
    );
    const finishPublish = async (
      tx: pg.PoolClient,
      afterCommit?: () => void,
    ) => {
      const { rows: [nowState] } = await tx.query<{ initialized: boolean }>(
        `UPDATE compute.stream_state s
            SET initialized = (s.initialized OR NOT EXISTS (
                  SELECT 1 FROM compute.stream_partition p WHERE p.name = $1 AND p.dirty
                )),
                publishing_txid = NULL,
                publishing_all_dirty = false
          WHERE s.name = $1
          RETURNING s.initialized`,
        [computation.name],
      );
      if (!nowState?.initialized && !afterCommit) return;
      return () => {
        afterCommit?.();
        if (nowState?.initialized) this.recordPublication();
      };
    };
    this.spec = {
      name: computation.name,
      reads: [],
      to: [],
      version,

      initialize: async (client) => {
        await client.query(
          `CREATE TABLE IF NOT EXISTS compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL);
          CREATE TABLE IF NOT EXISTS compute.stream_state(name text PRIMARY KEY,initialized boolean NOT NULL DEFAULT false);
          CREATE TABLE IF NOT EXISTS compute.stream_partition(name text NOT NULL,key text NOT NULL,input_version text NOT NULL,inputs jsonb NOT NULL,outputs jsonb NOT NULL,capture_id text NOT NULL,PRIMARY KEY(name,key));
          CREATE TABLE IF NOT EXISTS compute.stream_partition_chunk(name text NOT NULL,key text NOT NULL,rel text NOT NULL,seq integer NOT NULL,rows jsonb NOT NULL,PRIMARY KEY(name,key,rel,seq),FOREIGN KEY(name,key) REFERENCES compute.stream_partition(name,key) ON DELETE CASCADE);
          CREATE TABLE IF NOT EXISTS compute.stream_owner(name text NOT NULL,sink text NOT NULL,id text NOT NULL,partition text NOT NULL,PRIMARY KEY(name,sink,id));
          CREATE INDEX IF NOT EXISTS stream_owner_partition ON compute.stream_owner(name,partition);
          ALTER TABLE compute.stream_partition ADD COLUMN IF NOT EXISTS dirty boolean NOT NULL DEFAULT true;
          CREATE INDEX IF NOT EXISTS stream_partition_dirty ON compute.stream_partition(name,key) WHERE dirty;
          ALTER TABLE compute.stream_state ADD COLUMN IF NOT EXISTS version text NOT NULL DEFAULT '';
          ALTER TABLE compute.stream_state ADD COLUMN IF NOT EXISTS last_capture_id text NOT NULL DEFAULT '';
          ALTER TABLE compute.stream_state ADD COLUMN IF NOT EXISTS compartment_isolated boolean NOT NULL DEFAULT false;
          ALTER TABLE compute.stream_state ADD COLUMN IF NOT EXISTS publishing_txid xid8;
          ALTER TABLE compute.stream_state ADD COLUMN IF NOT EXISTS publishing_all_dirty boolean NOT NULL DEFAULT false;
          ALTER TABLE compute.stream_partition ADD COLUMN IF NOT EXISTS published_capture text;
          ALTER TABLE compute.stream_partition ADD COLUMN IF NOT EXISTS dirty_txid xid8;
          CREATE TABLE IF NOT EXISTS compute.stream_released(name text NOT NULL,sink text NOT NULL,id text NOT NULL,PRIMARY KEY(name,sink,id))`,
        );
        await client.query(
          "INSERT INTO compute.stream_state(name) VALUES($1) ON CONFLICT DO NOTHING",
          [computation.name],
        );
        const changed = await client.query(
          "UPDATE compute.stream_state SET version=$2,initialized=false,last_capture_id='',compartment_isolated=true WHERE name=$1 AND version<>$2",
          [computation.name, version],
        );
        if (changed.rowCount) {
          await client.query(
            "UPDATE compute.stream_partition SET dirty=true WHERE name=$1",
            [computation.name],
          );
          await client.query(
            "DELETE FROM compute.stream_released WHERE name=$1",
            [computation.name],
          );
        } else {
          const isolated = await client.query(
            "UPDATE compute.stream_state SET compartment_isolated=true WHERE name=$1 AND NOT compartment_isolated",
            [computation.name],
          );
          if (isolated.rowCount && !this.steps) {
            const dirtied = await client.query(
              "UPDATE compute.stream_partition SET dirty=true WHERE name=$1",
              [computation.name],
            );
            if (dirtied.rowCount) {
              await client.query(
                "UPDATE compute.stream_state SET initialized=false WHERE name=$1",
                [computation.name],
              );
              await client.query(
                `UPDATE compute.capture c SET inputs=NULL,claimed_coverage=NULL
                   FROM compute.definition d WHERE d.name=$1 AND c.instance_id=d.instance_id`,
                [computation.name],
              );
            }
          }
        }
        await client.query(
          `CREATE OR REPLACE FUNCTION compute.repair_sink() RETURNS trigger
          LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $repair$
          DECLARE
            affected boolean := false;
            cur_txid xid8 := pg_current_xact_id();
            self_publishing boolean := false;
            skip_clean_scan boolean := false;
          BEGIN
            IF TG_OP='UPDATE' THEN
              IF OLD.id IS DISTINCT FROM NEW.id AND (EXISTS(SELECT FROM compute.stream_owner
                WHERE name=TG_ARGV[0] AND sink=TG_TABLE_NAME AND id=OLD.id::text)
                OR EXISTS(SELECT FROM compute.stream_released
                WHERE name=TG_ARGV[0] AND sink=TG_TABLE_NAME AND id=OLD.id::text)) THEN
                RAISE EXCEPTION 'derived sink identities are immutable';
              END IF;
            END IF;
            SELECT COALESCE(publishing_txid = cur_txid, false), publishing_all_dirty
              INTO self_publishing, skip_clean_scan
              FROM compute.stream_state
             WHERE name=TG_ARGV[0];
            IF COALESCE(self_publishing AND skip_clean_scan, false) THEN
              RETURN NULL;
            END IF;
            IF TG_OP='TRUNCATE' THEN
              UPDATE compute.stream_partition p SET dirty=true,dirty_txid=cur_txid FROM compute.stream_owner o
                WHERE o.name=TG_ARGV[0] AND o.sink=TG_TABLE_NAME AND p.name=o.name AND p.key=o.partition
                  AND (NOT p.dirty OR (NOT COALESCE(self_publishing, false) AND p.dirty_txid IS DISTINCT FROM cur_txid));
              affected := FOUND;
            ELSE
              IF TG_OP<>'INSERT' THEN
                UPDATE compute.stream_partition p SET dirty=true,dirty_txid=cur_txid FROM compute.stream_owner o
                  WHERE o.name=TG_ARGV[0] AND o.sink=TG_TABLE_NAME AND o.id=OLD.id::text AND p.name=o.name AND p.key=o.partition
                    AND (NOT p.dirty OR (NOT COALESCE(self_publishing, false) AND p.dirty_txid IS DISTINCT FROM cur_txid));
                affected := FOUND;
              END IF;
              IF TG_OP='INSERT' OR (TG_OP='UPDATE' AND OLD.id IS DISTINCT FROM NEW.id) THEN
                UPDATE compute.stream_partition p SET dirty=true,dirty_txid=cur_txid FROM compute.stream_owner o
                  WHERE o.name=TG_ARGV[0] AND o.sink=TG_TABLE_NAME AND o.id=NEW.id::text AND p.name=o.name AND p.key=o.partition
                    AND (NOT p.dirty OR (NOT COALESCE(self_publishing, false) AND p.dirty_txid IS DISTINCT FROM cur_txid));
                affected := affected OR FOUND;
              END IF;
            END IF;
            IF affected THEN
              PERFORM pg_notify('compute_native_ready', TG_ARGV[0]);
            END IF;
            RETURN NULL;
          END $repair$;
          REVOKE ALL ON FUNCTION compute.repair_sink() FROM PUBLIC`,
        );
        for (const sink of computation.to) {
          const table = `public.${sqlIdentifier(sink)}`;
          const owner = computation.name.replaceAll("'", "''");
          const sinkCols = computation.sinkTypes?.[sink];
          await client.query(
            `DROP TRIGGER IF EXISTS duckstream_repair ON ${table};
            DROP TRIGGER IF EXISTS duckstream_repair_update ON ${table};
            DROP TRIGGER IF EXISTS duckstream_repair_truncate ON ${table}`,
          );
          if (sinkCols?.length) {
            const rest = [
              ...new Set(
                sinkCols.map((c) => c.name).filter((name) => name !== "id"),
              ),
            ];
            const row = (alias: string) =>
              `to_jsonb(ROW(${
                rest.map((name) => `${alias}.${sqlIdentifier(name)}`).join(",")
              }))`;
            const when = rest.length
              ? `OLD."id" IS DISTINCT FROM NEW."id" OR ${
                row("OLD")
              } IS DISTINCT FROM ${row("NEW")}`
              : `OLD."id" IS DISTINCT FROM NEW."id"`;
            await client.query(
              `CREATE TRIGGER duckstream_repair AFTER INSERT OR DELETE ON ${table}
                FOR EACH ROW EXECUTE FUNCTION compute.repair_sink('${owner}');
              CREATE TRIGGER duckstream_repair_update AFTER UPDATE ON ${table}
                FOR EACH ROW WHEN (${when}) EXECUTE FUNCTION compute.repair_sink('${owner}')`,
            );
          } else {
            await client.query(
              `CREATE TRIGGER duckstream_repair AFTER INSERT OR UPDATE OR DELETE ON ${table}
                FOR EACH ROW EXECUTE FUNCTION compute.repair_sink('${owner}')`,
            );
          }
          await client.query(
            `CREATE TRIGGER duckstream_repair_truncate AFTER TRUNCATE ON ${table}
              FOR EACH STATEMENT EXECUTE FUNCTION compute.repair_sink('${owner}')`,
          );
        }
        await installSources(client, program, version, computation.name);
      },
      hasCapture: async (inputs) => {
        const id = (inputs as { id?: unknown } | null)?.id;
        if (typeof id !== "string" || id.length === 0) return false;
        const keys = (inputs as { keys?: unknown } | null)?.keys;
        if (!Array.isArray(keys)) return false;
        const { rows: [state] } = await this.db.query<{
          last_capture_id: string;
          initialized: boolean;
          missing_dirty: boolean;
        }>(
          `SELECT s.last_capture_id,
                  s.initialized,
                  EXISTS (
                    SELECT 1 FROM compute.stream_partition p
                     WHERE p.name = $1 AND p.dirty AND NOT (p.key = ANY($2::text[]))
                  ) AS missing_dirty
             FROM compute.stream_state s
            WHERE s.name = $1`,
          [computation.name, keys],
        );
        if (!state || state.last_capture_id !== id) return false;
        if (!state.initialized && state.missing_dirty) return false;
        return true;
      },
      writesCapture: true,
      defer: async () => {
        await this.ready.promise;
        if (this.initialized || this.parents.length === 0) {
          return false;
        }
        try {
          const status = await this.checkParents();
          if (!status.ready && !status.waitingOnParent) {
            this.advanceCatchupDeadline(status.observedBytes);
          }
          return !status.ready;
        } catch (error) {
          this.failure = { error };
          this.onReady?.();
          throw error;
        }
      },
      prepareCapture: async () => {
        await this.ready.promise;
        this.busy = true;
        try {
          const parentSettledKey = await this.waitForParents({
            deferOnUnsettled: true,
          });
          if (parentSettledKey === DEFERRED_CAPTURE) {
            this.busy = false;
            return DEFERRED_CAPTURE;
          }
          const delta = await this.engine.capture();
          this.failure = undefined;
          return { delta, parentSettledKey };
        } catch (error) {
          this.busy = false;
          this.failure = { error };
          this.onReady?.();
          throw error;
        }
      },
      validatePrepared: async (client, prepared) => {
        const { rows: [state] } = await client.query<{ initialized: boolean }>(
          "SELECT initialized FROM compute.stream_state WHERE name=$1",
          [computation.name],
        );
        if (state?.initialized || this.parents.length === 0) return true;
        const expected = (
          prepared as { parentSettledKey: string | null } | undefined
        )?.parentSettledKey ?? null;
        const settlement = await this.queryParentSettlement(client);
        if (settlement.settled && settlement.key === expected) return true;
        this.parentSettledKey = settlement.settled ? settlement.key : "";
        this.caughtUpKey = null;
        this.resetParentCatchup();
        return false;
      },
      abortCapture: () => {
        this.busy = false;
        this.onReady?.();
      },
      capture: async (client, prepared) => {
        if (!client) {
          throw new Error("native capture requires coordinator transaction");
        }
        await this.ready.promise;
        this.busy = true;
        if (prepared === undefined) await this.waitForParents();
        const delta = (
          prepared as { delta: DeltaStep } | undefined
        )?.delta ?? await this.engine.capture();
        const keys = new Set(
          Object.values(delta).flatMap((rows) =>
            rows.map(({ row }) => {
              if (typeof row.__partition !== "string") {
                throw new Error("missing native partition");
              }
              return row.__partition;
            })
          ),
        );
        const { rows: obsolete } = await client.query(
          "SELECT key FROM compute.stream_partition WHERE name=$1 AND dirty",
          [computation.name],
        );
        for (const row of obsolete) keys.add(row.key);
        const { rows: [state] } = await client.query(
          "SELECT initialized FROM compute.stream_state WHERE name=$1",
          [computation.name],
        );
        if (!state.initialized && keys.size === 0) keys.add("");
        const prior = await this.loadPartitions(client, [...keys]);
        const store = new DeltaStore(
          Object.fromEntries(this.names.map((name) => [name, "__partition"])),
        );
        store.bootstrap(
          Object.fromEntries(this.names.map((name) => [
            name,
            prior.filter((r) => r.input_version === version).flatMap((r) =>
              r.inputs[name] ?? []
            ),
          ])),
        );
        const changed = store.apply(delta);
        keys.clear();
        for (const key of changed.keys) keys.add(key);
        for (const row of obsolete) keys.add(row.key);
        if (!state.initialized && keys.size === 0) keys.add("");
        const id = crypto.randomUUID();
        // A reader's own edit changes several of a partition's relations; a
        // global dependency (ratings) usually reaches the rest through one.
        // Published first, the edited partition stops waiting on the others.
        const touched = new Map<string, Set<string>>();
        for (const [name, rows] of Object.entries(delta)) {
          for (const { row } of rows) {
            const key = row.__partition as string;
            if (!touched.has(key)) touched.set(key, new Set());
            touched.get(key)!.add(name);
          }
        }
        const sortedKeys = [...keys].sort((a, b) =>
          (touched.get(b)?.size ?? 0) - (touched.get(a)?.size ?? 0) ||
          (a < b ? -1 : a > b ? 1 : 0)
        );
        if (this.steps && sortedKeys.some((key) => key !== "")) {
          throw new Error(
            "bounded step computations require global partitioning",
          );
        }
        const partInputs = new Map<string, Relations>();
        const serializedPayloads: string[] = [];
        const chunkedKeys: string[] = [];
        let totalCapturedRows = 0;
        for (const key of sortedKeys) {
          const inputs = store.capture(key) as Relations;
          if (computation.normalizeRisingWaveInputs) {
            const empty = Object.fromEntries(
              this.names.map((name) => [name, [] as Row[]]),
            );
            for (const [name, rows] of Object.entries(inputs)) {
              for (
                let offset = 0;
                offset < rows.length;
                offset += CHUNK_ROW_THRESHOLD
              ) {
                const slice = rows.slice(offset, offset + CHUNK_ROW_THRESHOLD)
                  .map(({ __partition: _, ...row }) => row);
                computation.normalizeRisingWaveInputs(
                  { ...empty, [name]: slice },
                  program,
                );
              }
            }
          }
          partInputs.set(key, inputs);
          const rowCount = Object.values(inputs).reduce(
            (sum, rows) => sum + rows.length,
            0,
          );
          totalCapturedRows += rowCount;
          if (rowCount > CHUNK_ROW_THRESHOLD) {
            serializedPayloads.push('{"__chunked":true}');
            chunkedKeys.push(key);
          } else {
            serializedPayloads.push(JSON.stringify(inputs));
          }
        }
        if (sortedKeys.length > 0) {
          await client.query(
            "DELETE FROM compute.stream_partition_chunk WHERE name=$1 AND key=ANY($2::text[])",
            [computation.name, sortedKeys],
          );
          for (
            let offset = 0;
            offset < sortedKeys.length;
            offset += PARTITION_UPSERT_BATCH
          ) {
            await client.query(
              `INSERT INTO compute.stream_partition(name,key,input_version,inputs,outputs,capture_id)
              SELECT $1,u.k,$3,u.i::jsonb,'{}'::jsonb,$5
              FROM unnest($2::text[],$4::text[]) AS u(k,i)
              ON CONFLICT(name,key) DO UPDATE
                SET input_version=EXCLUDED.input_version,inputs=EXCLUDED.inputs,capture_id=EXCLUDED.capture_id,dirty=true`,
              [
                computation.name,
                sortedKeys.slice(offset, offset + PARTITION_UPSERT_BATCH),
                version,
                serializedPayloads.slice(
                  offset,
                  offset + PARTITION_UPSERT_BATCH,
                ),
                id,
              ],
            );
          }
          for (const key of chunkedKeys) {
            const inputs = partInputs.get(key)!;
            for (const [rel, rows] of Object.entries(inputs)) {
              let seq = 0;
              for (
                let offset = 0;
                offset < rows.length;
                offset += CHUNK_ROW_THRESHOLD
              ) {
                await client.query(
                  "INSERT INTO compute.stream_partition_chunk(name,key,rel,seq,rows) VALUES($1,$2,$3,$4,$5::jsonb)",
                  [
                    computation.name,
                    key,
                    rel,
                    seq++,
                    JSON.stringify(rows.slice(offset, offset + CHUNK_ROW_THRESHOLD)),
                  ],
                );
              }
            }
          }
        }
        await client.query(
          "UPDATE compute.stream_state SET last_capture_id=$2 WHERE name=$1",
          [computation.name, id],
        );
        const deltaRows = Object.values(delta).reduce(
          (n, rows) => n + rows.length,
          0,
        );
        this.pendingDeltas.clear();
        this.pendingInputs.clear();
        this.pendingDeltas.set(id, delta);
        if (!this.steps && totalCapturedRows <= 50_000) {
          this.pendingInputs.set(id, partInputs);
        }
        return {
          id,
          keys: sortedKeys,
          initial: !state.initialized,
          deltaRows,
        } satisfies Capture;
      },
      captured: async (value) => {
        await this.ready.promise;
        const capture = value as Capture;
        const emptyDelta = Object.fromEntries(
          this.names.map((name) => [name, []]),
        ) as DeltaStep;
        await this.engine.acknowledge(
          capture.id,
          this.pendingDeltas.get(capture.id) ?? emptyDelta,
        );
        this.pendingDeltas.delete(capture.id);
        this.busy = false;
        this.first = false;
        console.log(
          JSON.stringify({
            computation: computation.name,
            capture: capture.id,
            partitions: capture.keys.length,
            deltaRows: capture.deltaRows,
          }),
        );
      },
      published: async (value) => {
        const capture = value as Capture;
        const { rows: [row] } = await this.db.query<{ published: boolean }>(
          "SELECT EXISTS(SELECT FROM compute.stream_partition WHERE name=$1 AND published_capture=$2) AS published",
          [computation.name, capture.id],
        );
        return row.published;
      },
      calculate: async (value, progress) => {
        const capture = value as Capture;
        if (this.steps) {
          if (capture.keys.length === 0) {
            return { capture } satisfies StepsCalculated;
          }
          if (capture.keys.length !== 1 || capture.keys[0] !== "") {
            throw new Error(
              "bounded step computations require global partitioning",
            );
          }
          const boundedCapture = await this.steps.runtime.materializeCapture(
            capture.id,
            (rel) => this.streamRelationRows("", rel),
          );
          try {
            const bounded = await this.steps.runtime.calculate(boundedCapture);
            return { capture, bounded } satisfies StepsCalculated;
          } catch (error) {
            await this.steps.runtime.discardCapture(boundedCapture);
            throw error;
          }
        }
        const cached = this.pendingInputs.get(capture.id);
        const calculateSlice = async (slice: string[]) => {
          const sliceMap = new Map<string, Relations>();
          const missing: string[] = [];
          for (const key of slice) {
            const hit = cached?.get(key);
            if (hit) {
              sliceMap.set(key, hit);
              cached!.delete(key);
            } else {
              missing.push(key);
            }
          }
          for (
            let i = 0;
            i < missing.length;
            i += PARTITION_UPSERT_BATCH
          ) {
            const loaded = await this.loadPartitions(
              this.db,
              missing.slice(i, i + PARTITION_UPSERT_BATCH),
            );
            for (const row of loaded) sliceMap.set(row.key, row.inputs);
          }
          const prepared: [string, Relations][] = [];
          for (const key of slice) {
            const partInput = sliceMap.get(key);
            if (!partInput) {
              throw new Error(`missing retained native partition ${key}`);
            }
            const rawInputs = Object.fromEntries(
              Object.entries(partInput).map((
                [name, rows],
              ) => [name, rows.map(({ __partition: _, ...row }) => row)]),
            );
            const inputs = computation.normalizeRisingWaveInputs
              ? computation.normalizeRisingWaveInputs(rawInputs, program)
              : rawInputs;
            prepared.push([key, inputs]);
          }
          const batchOut: Record<string, Relations> = computation.calculateMany
            ? await computation.calculateMany(prepared) as Record<
              string,
              Relations
            >
            : {};
          if (!computation.calculateMany) {
            for (const [key, inputs] of prepared) {
              batchOut[key] = await computation.calculate(inputs) as Relations;
            }
          }
          return batchOut;
        };
        // Slices commit apart, so a sink row could reference a row a later
        // slice produces, or a released row could still hold a unique value a
        // later slice needs. Sinks that reference each other or carry a unique
        // key besides id publish the capture as one batch.
        const { rows: [linked] } = await this.db.query<{ linked: boolean }>(
          `SELECT EXISTS(SELECT FROM pg_constraint WHERE contype='f'
              AND conrelid=ANY($1::regclass[]) AND confrelid=ANY($1::regclass[]))
            OR EXISTS(SELECT FROM pg_index WHERE indrelid=ANY($1::regclass[])
              AND indisunique AND NOT indisprimary)
            OR EXISTS(SELECT FROM pg_constraint WHERE contype='x' AND conrelid=ANY($1::regclass[]))
            AS linked`,
          [computation.to.map((sink) => `public.${sqlIdentifier(sink)}`)],
        );
        if (
          progress && !linked.linked && !capture.initial &&
          capture.keys.length > 0
        ) {
          const { rows: done } = await this.db.query<{ key: string }>(
            "SELECT key FROM compute.stream_partition WHERE name=$1 AND published_capture=$2",
            [computation.name, capture.id],
          );
          const published = new Set(done.map((r) => r.key));
          const remaining = capture.keys.filter((key) => !published.has(key));
          // Slices double from one partition, so the first published waits on
          // nothing else while later small partitions still share a call.
          for (
            let offset = 0, size = 1;
            offset < remaining.length;
            offset += size, size = Math.min(size * 2, CALCULATE_MANY_BATCH)
          ) {
            const slice = remaining.slice(offset, offset + size);
            const batchOut = await calculateSlice(slice);
            await progress.publish((client) =>
              this.publishPartitions(client, capture.id, slice, batchOut)
            );
          }
          return { capture, outputs: {}, published: true } satisfies Calculated;
        }
        const persistOutputs = capture.keys.length > CALCULATE_MANY_BATCH;
        const outputs: Record<string, Relations> = {};
        for (
          let offset = 0;
          offset < capture.keys.length;
          offset += CALCULATE_MANY_BATCH
        ) {
          const slice = capture.keys.slice(
            offset,
            offset + CALCULATE_MANY_BATCH,
          );
          const batchOut = await calculateSlice(slice);
          if (persistOutputs) {
            for (
              let i = 0;
              i < slice.length;
              i += PARTITION_UPSERT_BATCH
            ) {
              const keysPart = slice.slice(i, i + PARTITION_UPSERT_BATCH);
              await this.db.query(
                `UPDATE compute.stream_partition AS p
                SET outputs=u.o::jsonb
                FROM unnest($2::text[],$3::text[]) AS u(k,o)
                WHERE p.name=$1 AND p.key=u.k`,
                [
                  computation.name,
                  keysPart,
                  keysPart.map((k) => strictJson(batchOut[k] ?? {})),
                ],
              );
            }
          } else {
            Object.assign(outputs, batchOut);
          }
        }
        return {
          capture,
          outputs,
          ...(persistOutputs ? { persisted: true } : {}),
        } satisfies Calculated;
      },
      ...(this.steps
        ? {
          stage: async (client, value) => {
            const { bounded } = value as StepsCalculated;
            if (!bounded) {
              return {
                publish: (tx) => finishPublish(tx),
                close: () => Promise.resolve(),
              };
            }
            const staged = await stagePages(
              client,
              computation,
              (sink) => this.steps!.runtime.pages(bounded, sink),
            );
            return {
              publish: async (tx) => {
                await this.markPublishing(tx);
                for (const sink of computation.to) {
                  const stage = `pg_temp.${
                    sqlIdentifier(staged.stages.get(sink)!.name)
                  }`;
                  await tx.query(
                    `DELETE FROM compute.stream_owner o
                    WHERE o.name=$1 AND o.sink=$2 AND o.partition=''
                      AND NOT EXISTS (SELECT 1 FROM ${stage} s WHERE s.id::text=o.id)`,
                    [computation.name, sink],
                  );
                  await tx.query(
                    `INSERT INTO compute.stream_owner(name,sink,id,partition)
                    SELECT $1,$2,s.id::text,'' FROM ${stage} s
                    ON CONFLICT(name,sink,id) DO UPDATE SET partition=EXCLUDED.partition`,
                    [computation.name, sink],
                  );
                }
                const sinks = await publishStagedPages(
                  tx,
                  computation,
                  staged,
                  claims,
                );
                await tx.query(
                  "UPDATE compute.stream_partition SET dirty=false,dirty_txid=NULL WHERE name=$1 AND key=''",
                  [computation.name],
                );
                return await finishPublish(tx, () => {
                  console.log(
                    JSON.stringify({ computation: computation.name, sinks }),
                  );
                });
              },
              close: () => dropStagedPages(client, staged),
            };
          },
          release: async (_inputs, value) => {
            const { bounded } = value as StepsCalculated;
            if (bounded) {
              await this.steps!.runtime.release(bounded.capture, bounded);
            }
          },
          discard: async (value) => {
            const { bounded } = value as StepsCalculated;
            if (bounded) {
              await this.steps!.runtime.release(bounded.capture, bounded);
            }
          },
        }
        : {}),
      publish: async (client, value) => {
        const { capture, outputs, persisted, published } = value as Calculated;
        if (capture.keys.length === 0) {
          this.pendingInputs.delete(capture.id);
          return await finishPublish(client);
        }
        if (published) {
          const { rows: [unpublished] } = await client.query(
            "SELECT count(*)::int AS n FROM compute.stream_partition WHERE name=$1 AND key=ANY($2::text[]) AND published_capture IS DISTINCT FROM $3",
            [computation.name, capture.keys, capture.id],
          );
          if (unpublished.n !== 0) {
            throw new Error(
              `${unpublished.n} partitions of ${capture.id} were not published`,
            );
          }
          const { rows: released } = await client.query<
            { sink: string; id: string }
          >(
            `DELETE FROM compute.stream_released r WHERE r.name=$1 RETURNING r.sink,r.id`,
            [computation.name],
          );
          const { rows: claimed } = await client.query<
            { sink: string; id: string }
          >(
            `SELECT sink,id FROM compute.stream_owner
            WHERE name=$1 AND (sink,id) IN (SELECT * FROM unnest($2::text[],$3::text[]))`,
            [
              computation.name,
              released.map((r) => r.sink),
              released.map((r) => r.id),
            ],
          );
          const kept = new Set(claimed.map((r) => `${r.sink}\0${r.id}`));
          await publishDelta(
            client,
            computation,
            Object.fromEntries(
              computation.to.map((sink) => [sink, {
                upserts: [],
                deletes: released.filter((r) =>
                  r.sink === sink && !kept.has(`${r.sink}\0${r.id}`)
                ).map((r) => r.id),
              }]),
            ),
            claims,
          );
          this.pendingInputs.delete(capture.id);
          return await finishPublish(client);
        }
        await this.markPublishing(client);
        if (persisted) {
          const removedTable = `removed_${
            crypto.randomUUID().replaceAll("-", "")
          }`;
          if (capture.initial) {
            await client.query(
              "DELETE FROM compute.stream_owner WHERE name=$1",
              [computation.name],
            );
          } else {
            await client.query(
              `CREATE TEMP TABLE ${
                sqlIdentifier(removedTable)
              }(sink text NOT NULL,id text NOT NULL) ON COMMIT DROP`,
            );
            await client.query(
              `WITH d AS (
                DELETE FROM compute.stream_owner
                WHERE name=$1 AND partition=ANY($2::text[])
                RETURNING sink,id
              ) INSERT INTO pg_temp.${
                sqlIdentifier(removedTable)
              }(sink,id) SELECT sink,id FROM d`,
              [computation.name, capture.keys],
            );
          }
          const slicePublication: Publication = {
            ...computation,
            sinkWrites: Object.fromEntries(
              computation.to.map((sink) => [sink, "upsert" as const]),
            ),
            onComplete: undefined,
          };
          for (const sink of computation.to) {
            for (
              let offset = 0;
              offset < capture.keys.length;
              offset += CALCULATE_MANY_BATCH
            ) {
              const sliceKeys = capture.keys.slice(
                offset,
                offset + CALCULATE_MANY_BATCH,
              );
              const { rows: partRows } = await client.query<{
                key: string;
                rows: Row[] | null;
                present: boolean;
              }>(
                "SELECT key,outputs->$3 AS rows,outputs ? $3 AS present FROM compute.stream_partition WHERE name=$1 AND key=ANY($2::text[])",
                [computation.name, sliceKeys, sink],
              );
              const byKey = new Map(partRows.map((r) => [r.key, r]));
              const upserts: Row[] = [];
              const ownerRecs: string[] = [];
              const ownerParts: string[] = [];
              const seenIds = new Set<unknown>();
              for (const key of sliceKeys) {
                const entry = byKey.get(key);
                if (!entry?.present || !Array.isArray(entry.rows)) {
                  throw new Error(`missing partition sink ${sink}`);
                }
                for (const row of entry.rows) {
                  if (seenIds.has(row.id)) {
                    throw new Error(`overlapping partition ownership: ${sink}`);
                  }
                  seenIds.add(row.id);
                  upserts.push(row);
                  ownerRecs.push(JSON.stringify({ id: row.id }));
                  ownerParts.push(key);
                }
              }
              for (
                let i = 0;
                i < ownerRecs.length;
                i += OWNER_INSERT_BATCH
              ) {
                try {
                  await client.query(
                    `INSERT INTO compute.stream_owner(name,sink,id,partition)
                    SELECT $1,$2,(jsonb_populate_record(NULL::public.${
                      sqlIdentifier(sink)
                    },u.rec::jsonb)).id::text,u.part
                    FROM unnest($3::text[],$4::text[]) AS u(rec,part)`,
                    [
                      computation.name,
                      sink,
                      ownerRecs.slice(i, i + OWNER_INSERT_BATCH),
                      ownerParts.slice(i, i + OWNER_INSERT_BATCH),
                    ],
                  );
                } catch (error) {
                  if (
                    error instanceof pg.DatabaseError && error.code === "23505"
                  ) {
                    throw new Error(`overlapping partition ownership: ${sink}`);
                  }
                  throw error;
                }
              }
              const sliceDelta: Delta = Object.fromEntries(
                computation.to.map((name) => [
                  name,
                  { upserts: name === sink ? upserts : [], deletes: [] },
                ]),
              );
              await publishDelta(client, slicePublication, sliceDelta, claims);
            }
          }
          for (
            let offset = 0;
            offset < capture.keys.length;
            offset += CALCULATE_MANY_BATCH
          ) {
            await client.query(
              "UPDATE compute.stream_partition SET outputs='{}'::jsonb,dirty=false,dirty_txid=NULL WHERE name=$1 AND key=ANY($2::text[])",
              [
                computation.name,
                capture.keys.slice(offset, offset + CALCULATE_MANY_BATCH),
              ],
            );
          }
          await client.query(
            "UPDATE compute.stream_state SET publishing_txid=NULL,publishing_all_dirty=false WHERE name=$1",
            [computation.name],
          );
          const finalDelta: Delta = {};
          for (const sink of computation.to) {
            let deletes: string[] = [];
            if (computation.sinkWrites?.[sink] !== "upsert") {
              const { rows } = capture.initial
                ? await client.query<{ id: string }>(
                  `SELECT s.id::text AS id FROM public.${
                    sqlIdentifier(sink)
                  } s
                  WHERE NOT EXISTS (
                    SELECT 1 FROM compute.stream_owner o
                    WHERE o.name=$1 AND o.sink=$2 AND o.id=s.id::text
                  )`,
                  [computation.name, sink],
                )
                : await client.query<{ id: string }>(
                  `SELECT r.id FROM pg_temp.${
                    sqlIdentifier(removedTable)
                  } r
                  WHERE r.sink=$2 AND NOT EXISTS (
                    SELECT 1 FROM compute.stream_owner o
                    WHERE o.name=$1 AND o.sink=$2 AND o.id=r.id
                  )`,
                  [computation.name, sink],
                );
              deletes = rows.map((r) => r.id);
            }
            finalDelta[sink] = { upserts: [], deletes };
          }
          await publishDelta(client, computation, finalDelta, claims);
          this.pendingInputs.delete(capture.id);
          return await finishPublish(client);
        }
        const next = this.emptySinks();
        const previousIds = Object.fromEntries(
          computation.to.map((sink) => [sink, [] as string[]]),
        );
        const insertedIds = Object.fromEntries(
          computation.to.map((sink) => [sink, new Set<string>()]),
        );
        const { rows: removedOwners } = await client.query<{
          sink: string;
          id: string;
        }>(
          "DELETE FROM compute.stream_owner WHERE name=$1 AND partition=ANY($2::text[]) RETURNING sink,id",
          [computation.name, capture.keys],
        );
        for (const owner of removedOwners) {
          previousIds[owner.sink]?.push(owner.id);
        }
        for (const sink of computation.to) {
          const ownerRecs: string[] = [];
          const ownerParts: string[] = [];
          for (const key of capture.keys) {
            const partOutput = outputs[key];
            const rows = partOutput?.[sink];
            if (!Array.isArray(rows)) {
              throw new Error(`missing partition sink ${sink}`);
            }
            for (const row of rows) {
              next[sink].push(row);
              ownerRecs.push(JSON.stringify({ id: row.id }));
              ownerParts.push(key);
            }
          }
          for (
            let offset = 0;
            offset < ownerRecs.length;
            offset += OWNER_INSERT_BATCH
          ) {
            const { rows: owned } = await client.query<{ id: string }>(
              `INSERT INTO compute.stream_owner(name,sink,id,partition)
              SELECT $1,$2,(jsonb_populate_record(NULL::public.${
                sqlIdentifier(sink)
              },u.rec::jsonb)).id::text,u.part
              FROM unnest($3::text[],$4::text[]) AS u(rec,part)
              RETURNING id`,
              [
                computation.name,
                sink,
                ownerRecs.slice(offset, offset + OWNER_INSERT_BATCH),
                ownerParts.slice(offset, offset + OWNER_INSERT_BATCH),
              ],
            );
            for (const row of owned) insertedIds[sink].add(row.id);
          }
        }
        if (capture.initial) await publish(client, computation, next, claims);
        else {
          const delta: Delta = {};
          for (const sink of computation.to) {
            const current = new Map(next[sink].map((row) => [row.id, row]));
            if (current.size !== next[sink].length) {
              throw new Error(`overlapping partition ownership: ${sink}`);
            }
            delta[sink] = {
              upserts: next[sink],
              deletes: previousIds[sink].filter((id) =>
                !insertedIds[sink].has(id)
              ),
            };
          }
          await publishDelta(client, computation, delta, claims);
        }
        await client.query(
          "UPDATE compute.stream_partition SET dirty=false,dirty_txid=NULL WHERE name=$1 AND key=ANY($2::text[])",
          [computation.name, capture.keys],
        );
        this.pendingInputs.delete(capture.id);
        return await finishPublish(client);
      },
    };
    const release = this.spec.release;
    this.spec.release = async (inputs, output) => {
      try {
        await release?.(inputs, output);
      } finally {
        this.onReady?.();
      }
    };
    const capture = this.spec.capture;
    this.spec.capture = async (client, prepared) => {
      try {
        const result = await capture(client, prepared);
        this.failure = undefined;
        return result;
      } catch (error) {
        if (prepared === undefined) this.busy = false;
        // The coordinator retries capture transactions before releasing their prepared delta.
        if (
          !(error instanceof pg.DatabaseError) ||
          !RETRIABLE_CODES.includes(error.code ?? "")
        ) {
          this.failure = { error };
          this.onReady?.();
        }
        throw error;
      }
    };
    const captured = this.spec.captured!;
    this.spec.captured = async (inputs) => {
      try {
        await captured(inputs);
      } catch (error) {
        this.failure = { error };
        this.onReady?.();
        throw error;
      } finally {
        this.busy = false;
      }
    };
  }
  private emptySinks(): Relations {
    return Object.fromEntries(this.computation.to.map((name) => [name, []]));
  }
  // One slice's partitions with all their sinks, so a reader never sees a
  // partition half published. A row may move from a partition of this capture
  // still unpublished; any other prior owner is an overlap. A row the slice
  // no longer produces may move to a later slice, so it is only released here
  // and deleted at the capture's last commit if nothing claimed it.
  private async markPublishing(tx: pg.PoolClient) {
    await tx.query(
      `UPDATE compute.stream_state
          SET publishing_txid = pg_current_xact_id(),
              publishing_all_dirty = NOT EXISTS (
                SELECT 1 FROM compute.stream_partition WHERE name = $1 AND NOT dirty
              )
        WHERE name = $1`,
      [this.computation.name],
    );
  }

  private async publishPartitions(
    client: pg.PoolClient,
    captureId: string,
    keys: string[],
    outputs: Record<string, Relations>,
  ) {
    const { computation, claims } = this;
    await this.markPublishing(client);
    const { rows: removed } = await client.query<{ sink: string; id: string }>(
      "DELETE FROM compute.stream_owner WHERE name=$1 AND partition=ANY($2::text[]) RETURNING sink,id",
      [computation.name, keys],
    );
    const delta: Delta = {};
    for (const sink of computation.to) {
      const upserts: Row[] = [];
      const ownerRecs: string[] = [];
      const ownerParts: string[] = [];
      for (const key of keys) {
        const rows = outputs[key]?.[sink];
        if (!Array.isArray(rows)) {
          throw new Error(`missing partition sink ${sink}`);
        }
        for (const row of rows) {
          upserts.push(row);
          ownerRecs.push(JSON.stringify({ id: row.id }));
          ownerParts.push(key);
        }
      }
      const owned = new Set<string>();
      for (
        let offset = 0;
        offset < ownerRecs.length;
        offset += OWNER_INSERT_BATCH
      ) {
        let rows: { id: string }[];
        try {
          ({ rows } = await client.query<{ id: string }>(
            `INSERT INTO compute.stream_owner AS o(name,sink,id,partition)
          SELECT $1,$2,(jsonb_populate_record(NULL::public.${
              sqlIdentifier(sink)
            },u.rec::jsonb)).id::text,u.part
          FROM unnest($3::text[],$4::text[]) AS u(rec,part)
          ON CONFLICT(name,sink,id) DO UPDATE SET partition=EXCLUDED.partition
          WHERE NOT o.partition=ANY($6::text[]) AND EXISTS(
            SELECT FROM compute.stream_partition p WHERE p.name=o.name AND p.key=o.partition
              AND p.capture_id=$5 AND p.published_capture IS DISTINCT FROM $5)
          RETURNING id`,
            [
              computation.name,
              sink,
              ownerRecs.slice(offset, offset + OWNER_INSERT_BATCH),
              ownerParts.slice(offset, offset + OWNER_INSERT_BATCH),
              captureId,
              keys,
            ],
          ));
        } catch (error) {
          if (error instanceof pg.DatabaseError && error.code === "21000") {
            throw new Error(`overlapping partition ownership: ${sink}`);
          }
          throw error;
        }
        for (const row of rows) {
          if (owned.has(row.id)) {
            throw new Error(`overlapping partition ownership: ${sink}`);
          }
          owned.add(row.id);
        }
      }
      if (owned.size !== upserts.length) {
        throw new Error(`overlapping partition ownership: ${sink}`);
      }
      const released = removed.filter((r) =>
        r.sink === sink && !owned.has(r.id)
      ).map((r) => r.id);
      if (computation.sinkWrites?.[sink] !== "upsert" && released.length > 0) {
        await client.query(
          `INSERT INTO compute.stream_released(name,sink,id) SELECT $1,$2,unnest($3::text[])
          ON CONFLICT DO NOTHING`,
          [computation.name, sink, released],
        );
      }
      delta[sink] = { upserts, deletes: [] };
    }
    await publishDelta(
      client,
      { ...computation, onComplete: undefined },
      delta,
      claims,
    );
    await client.query(
      "UPDATE compute.stream_partition SET dirty=false,dirty_txid=NULL,published_capture=$3 WHERE name=$1 AND key=ANY($2::text[])",
      [computation.name, keys, captureId],
    );
    await client.query(
      "UPDATE compute.stream_state SET publishing_txid=NULL,publishing_all_dirty=false WHERE name=$1",
      [computation.name],
    );
  }

  private async loadPartitions(
    db: { query: pg.Pool["query"] },
    keys?: string[],
    matchingVersion?: string,
  ): Promise<{
    key: string;
    input_version: string;
    inputs: Relations;
    capture_id: string;
  }[]> {
    if (keys && keys.length === 0) return [];
    const { rows } = keys
      ? await db.query<{
        key: string;
        input_version: string;
        inputs: Record<string, unknown>;
        capture_id: string;
      }>(
        "SELECT key,input_version,inputs,capture_id FROM compute.stream_partition WHERE name=$1 AND key=ANY($2::text[])",
        [this.computation.name, keys],
      )
      : await db.query<{
        key: string;
        input_version: string;
        inputs: Record<string, unknown>;
        capture_id: string;
      }>(
        "SELECT key,input_version,inputs,capture_id FROM compute.stream_partition WHERE name=$1 AND input_version=$2",
        [this.computation.name, matchingVersion!],
      );
    const chunkedKeys = rows.filter((r) => r.inputs.__chunked === true).map(
      (r) => r.key,
    );
    const byChunkKey = new Map<string, Relations>();
    if (chunkedKeys.length > 0) {
      for (const key of chunkedKeys) {
        byChunkKey.set(
          key,
          Object.fromEntries(this.names.map((name) => [name, [] as Row[]])),
        );
      }
      const { rows: chunks } = await db.query<{
        key: string;
        rel: string;
        rows: Row[];
      }>(
        "SELECT key,rel,rows FROM compute.stream_partition_chunk WHERE name=$1 AND key=ANY($2::text[]) ORDER BY key,rel,seq",
        [this.computation.name, chunkedKeys],
      );
      for (const chunk of chunks) {
        const target = byChunkKey.get(chunk.key)?.[chunk.rel];
        if (target) target.push(...chunk.rows);
      }
    }
    return rows.map((row) => ({
      key: row.key,
      input_version: row.input_version,
      inputs: byChunkKey.get(row.key) ?? (row.inputs as Relations),
      capture_id: row.capture_id,
    }));
  }
  private async *streamRelationRows(
    key: string,
    rel: string,
  ): AsyncGenerator<Row[]> {
    const { rows: [part] } = await this.db.query<{
      inputs: Record<string, unknown>;
    }>(
      "SELECT inputs FROM compute.stream_partition WHERE name=$1 AND key=$2",
      [this.computation.name, key],
    );
    if (!part) throw new Error(`missing retained native partition ${key}`);
    const empty = Object.fromEntries(
      this.names.map((name) => [name, [] as Row[]]),
    );
    const normalizeBatch = (batch: Row[]): Row[] => {
      const stripped = batch.map(({ __partition: _, ...row }) => row);
      if (!this.computation.normalizeRisingWaveInputs) return stripped;
      return this.computation.normalizeRisingWaveInputs(
        { ...empty, [rel]: stripped },
        this.program,
      )[rel];
    };
    if (part.inputs.__chunked !== true) {
      const batch = (part.inputs as Relations)[rel] ?? [];
      if (batch.length > 0) yield normalizeBatch(batch);
      return;
    }
    let afterSeq = -1;
    for (;;) {
      const { rows: chunks } = await this.db.query<{
        seq: number;
        rows: Row[];
      }>(
        "SELECT seq,rows FROM compute.stream_partition_chunk WHERE name=$1 AND key=$2 AND rel=$3 AND seq>$4 ORDER BY seq LIMIT 8",
        [this.computation.name, key, rel, afterSeq],
      );
      if (chunks.length === 0) break;
      for (const chunk of chunks) {
        afterSeq = chunk.seq;
        if (chunk.rows.length > 0) yield normalizeBatch(chunk.rows);
      }
    }
  }
  async initialize() {
    this.initialization = undefined;
    this.closed = false;
    this.clearParentRetry();
    this.maxParentObservedBytes = null;
    this.parentCatchupDeadline = 0;
    this.parentSettledKey = "";
    this.caughtUpKey = null;
    this.engine.resetCatchupFence();
    if (this.steps) await collectBoundedFiles(this.steps.directory, []);
    await this.db.query(
      "UPDATE compute.stream_partition SET dirty=true WHERE name=$1 AND input_version<>$2",
      [this.computation.name, this.version],
    );
    const { rows: [state] } = await this.db.query<{
      initialized: boolean;
      version: string;
      last_capture_id: string;
    }>(
      "SELECT initialized, version, last_capture_id FROM compute.stream_state WHERE name=$1",
      [this.computation.name],
    );
    this.initialized = Boolean(state?.initialized && state.version === this.version);
    const lastCaptureId = state?.version === this.version
      ? (state.last_capture_id ?? "")
      : "";
    const attachment = state?.version === this.version
      ? await this.engine.tryAttach(this.db, lastCaptureId)
      : {
        attached: false as const,
        reason: state ? "computation_version_changed" : "stream_state_missing",
      };
    console.log(
      JSON.stringify({
        event: "native_attachment",
        computation: this.computation.name,
        ...attachment,
      }),
    );
    if (attachment.attached) {
      this.initialization = { mode: "attached" };
      this.ready.resolve();
      return;
    }
    if (attachment.reason === "ddl_in_progress") {
      throw new Error(
        `native pipeline ${this.computation.name} has unfinished DDL; refusing to discard reconstruction in progress`,
      );
    }
    const rows = await this.loadPartitions(this.db, undefined, this.version);
    const baseline = Object.fromEntries(
      this.names.map((name) => [
        name,
        rows.flatMap((row) => row.inputs[name] ?? []),
      ]),
    );
    await this.engine.initialize(
      this.db,
      baseline,
      rows.map((r) => r.capture_id),
      lastCaptureId,
    );
    this.initialization = {
      mode: "rebuilt",
      reason: attachment.reason,
      ...("object" in attachment ? { object: attachment.object } : {}),
    };
    console.log(
      JSON.stringify({
        event: "native_initialized",
        computation: this.computation.name,
        ...this.initialization,
      }),
    );
    this.ready.resolve();
  }
  private recordPublication() {
    this.initialized = true;
    for (const child of this.dependents) {
      for (const wake of child.closeWaiters) wake();
      child.onReady?.();
    }
  }
  private clearParentRetry() {
    if (this.parentRetryTimer !== undefined) {
      clearTimeout(this.parentRetryTimer);
      this.parentRetryTimer = undefined;
    }
  }
  abort() {
    this.closed = true;
    this.clearParentRetry();
    for (const wake of this.closeWaiters) wake();
  }
  async close() {
    this.abort();
    await this.engine.close();
  }
  async check() {
    if (this.failure) throw this.failure.error;
    await this.engine.check();
  }
  private advanceCatchupDeadline(observedBytes: bigint | null) {
    const progressed = observedBytes !== null &&
      (this.maxParentObservedBytes === null ||
        observedBytes > this.maxParentObservedBytes);
    if (progressed) {
      this.maxParentObservedBytes = observedBytes;
    }
    if (progressed || this.parentCatchupDeadline === 0) {
      this.parentCatchupDeadline = Date.now() + 600_000;
      return;
    }
    if (Date.now() > this.parentCatchupDeadline) {
      throw new Error(
        `native parent CDC catchup made no progress for ten minutes: ${this.computation.name}`,
      );
    }
  }
  private resetParentCatchup() {
    this.maxParentObservedBytes = null;
    this.parentCatchupDeadline = 0;
    this.engine.resetCatchupFence();
  }
  private async queryParentSettlement(
    db: { query: pg.Pool["query"] } = this.db,
  ): Promise<{ settled: boolean; settledCount: number; key: string }> {
    const parentNames = this.parents.map((p) => p.runtime.computation.name);
    const { rows } = await db.query<{
      name: string;
      settled: boolean;
      completed: string;
    }>(
      `SELECT s.name,
              s.initialized AND b.claimed IS NULL AND b.requested = b.completed AS settled,
              b.completed::text AS completed
         FROM compute.stream_state s
         JOIN compute.batch b USING (name)
        WHERE s.name = ANY($1::text[])
        ORDER BY s.name`,
      [parentNames],
    );
    const settledCount = rows.filter((row) => row.settled).length;
    if (settledCount !== parentNames.length) {
      return { settled: false, settledCount, key: "" };
    }
    return {
      settled: true,
      settledCount,
      key: rows.map((row) => `${row.name}:${row.completed}`).join(","),
    };
  }
  private async checkParents(): Promise<{
    ready: boolean;
    waitingOnParent: boolean;
    observedBytes: bigint | null;
    progress: string;
    settledKey: string | null;
  }> {
    const settlement = await this.queryParentSettlement(this.db);
    if (!settlement.settled) {
      if (this.parentSettledKey !== "" || this.caughtUpKey !== null) {
        this.parentSettledKey = "";
        this.caughtUpKey = null;
        this.resetParentCatchup();
      }
      return {
        ready: false,
        waitingOnParent: true,
        observedBytes: null,
        progress: `parents:${settlement.settledCount}/${this.parents.length}`,
        settledKey: null,
      };
    }
    if (settlement.key === this.caughtUpKey) {
      return {
        ready: true,
        waitingOnParent: false,
        observedBytes: this.maxParentObservedBytes,
        progress: "caught_up",
        settledKey: settlement.key,
      };
    }
    if (settlement.key !== this.parentSettledKey) {
      this.parentSettledKey = settlement.key;
      this.caughtUpKey = null;
      this.resetParentCatchup();
    }
    const inputs = [
      ...new Set(this.parents.flatMap((parent) => parent.inputs)),
    ];
    const status = await this.engine.caughtUp(this.db, inputs);
    if (!status.ready) {
      return { ...status, waitingOnParent: false, settledKey: null };
    }
    const after = await this.queryParentSettlement(this.db);
    if (!after.settled || after.key !== settlement.key) {
      this.parentSettledKey = after.settled ? after.key : "";
      this.caughtUpKey = null;
      this.resetParentCatchup();
      return {
        ready: false,
        waitingOnParent: !after.settled,
        observedBytes: null,
        progress: "parent_changed",
        settledKey: null,
      };
    }
    this.clearParentRetry();
    this.caughtUpKey = settlement.key;
    return { ...status, waitingOnParent: false, settledKey: settlement.key };
  }
  private async waitForParents(
    options: { deferOnUnsettled?: boolean } = {},
  ): Promise<string | null | typeof DEFERRED_CAPTURE> {
    if (this.initialized || this.parents.length === 0) return null;
    for (;;) {
      if (this.closed) throw new Error("native runtime closed");
      const status = await this.checkParents();
      if (status.ready && status.settledKey !== null) return status.settledKey;
      if (status.waitingOnParent && options.deferOnUnsettled) {
        return DEFERRED_CAPTURE;
      }
      if (!status.waitingOnParent) {
        this.advanceCatchupDeadline(status.observedBytes);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.closeWaiters.delete(wake);
          resolve();
        }, 100);
        const wake = () => {
          clearTimeout(timer);
          this.closeWaiters.delete(wake);
          resolve();
        };
        this.closeWaiters.add(wake);
      });
    }
  }
  async pending() {
    if (this.failure) throw this.failure.error;
    if (this.busy || this.first) await this.engine.check();
    if (this.busy) return false;
    if (!this.initialized && this.parents.length > 0) {
      const status = await this.checkParents();
      if (!status.ready) {
        if (!status.waitingOnParent) {
          this.advanceCatchupDeadline(status.observedBytes);
          this.parentRetryTimer ??= setTimeout(() => {
            this.parentRetryTimer = undefined;
            this.onReady?.();
          }, 100);
        }
        return false;
      }
    }
    if (this.first || await this.engine.pending()) return true;
    const { rows } = await this.db.query(
      `SELECT 1 FROM compute.stream_partition WHERE name=$1 AND dirty
      AND NOT EXISTS(SELECT FROM compute.batch WHERE name=$1 AND claimed IS NOT NULL) LIMIT 1`,
      [this.computation.name],
    );
    return rows.length !== 0;
  }
}
