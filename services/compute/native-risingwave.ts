import type pg from "npm:pg@8.16.3";
import {
  CURRENT_OWNER_ID_SQL,
  dropCarrierInPostgres,
  dropOwnedSlots,
  endpointFromPipelineUrl,
  pipelineSchemaName,
  retirePipeline,
  verifyNativeLedgerOwnership,
} from "./native-cleanup.ts";
import {
  configureRisingWaveStorage,
  defaultRisingWaveConnect,
  type RisingWaveConnect,
  type RisingWaveSqlSession,
  rows as normalizeRows,
  splitStatements,
  sqlLiteral,
} from "./risingwave.ts";
import type { Row } from "./main.ts";
import type { DeltaStep } from "./deltas.ts";
import {
  assertOwnedSharedRwSchema,
  CARRIER_SCHEMA,
  type CarrierSpec,
  type IncrementalProgram,
  nativeSql,
  programCarriers,
  SHARED_RW_SOURCE,
  sharedCarrierTableSql,
  sharedReadinessViewSql,
  sharedRwSchema,
  sharedSourceSql,
  sqlIdentifier,
} from "./native-sources.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
}

export type NativeAttachment =
  | { attached: true }
  | { attached: false; reason: string; object?: string };

function rejectAttachment(reason: string, object?: string): NativeAttachment {
  return {
    attached: false,
    reason,
    ...(object === undefined ? {} : { object }),
  };
}

/** A RisingWave streaming pipeline backed by a database-scoped shared PostgreSQL CDC source. */
export class NativeRisingWave {
  private readonly endpoint: string;
  private readonly pipelineUrl: string;
  private readonly rwSchema: string;
  readonly sharedSchema: string;
  private session?: RisingWaveSqlSession;
  private sql = "";
  private poisoned = false;
  private sharedSlot?: string;
  private catchupFenceBytes: bigint | null = null;
  private lastCatchupNudgeAt = 0;
  private catchupEpoch = 0;
  private catchupInFlight?: Promise<{
    ready: boolean;
    observedBytes: bigint | null;
    progress: string;
  }>;
  private acknowledged = new Set<string>();
  private capturedNonEmpty = new Set<string>();
  readonly metrics = { deltaRows: 0, captures: 0, baselineRows: 0 };

  constructor(
    endpoint: string,
    readonly name: string,
    readonly program: IncrementalProgram,
    readonly version: string,
    private uri: string,
    private readonly connect: RisingWaveConnect = defaultRisingWaveConnect,
  ) {
    this.rwSchema = pipelineSchemaName(name);
    this.sharedSchema = sharedRwSchema(uri);
    this.endpoint = endpoint.replace(/\/$/, "");
    this.pipelineUrl = `${this.endpoint}/pipelines/${name}`;
  }

  private uniqueCarriers(): CarrierSpec[] {
    const byInput = programCarriers(this.program);
    const map = new Map<string, CarrierSpec>();
    for (const spec of Object.values(byInput)) {
      map.set(spec.carrier, spec);
    }
    return [...map.values()].sort((a, b) => a.carrier.localeCompare(b.carrier));
  }

  private async rwQuery<
    R extends Record<string, unknown> = Record<string, unknown>,
  >(
    sql: string,
    values?: unknown[],
  ): Promise<R[]> {
    if (this.poisoned || !this.session) {
      throw new Error("native pipeline requires reconstruction");
    }
    return (await this.session.query<R>(sql, values)).rows;
  }

  // Reattach to persisted ${COMPUTE_STATE_DIR}/risingwave state when PostgreSQL
  // shared slot, publication, carriers, SQL hash, and acknowledged capture match.
  async tryAttach(
    db: pg.Pool,
    expectedCaptureId: string,
  ): Promise<NativeAttachment> {
    if (this.session) {
      await this.session.end();
      this.session = undefined;
    }
    const inputNames = Object.keys(this.program.inputs);
    const carriers = inputNames.length > 0 ? this.uniqueCarriers() : [];
    const { rows: [epochTbl] } = await db.query<{ present: boolean }>(
      "SELECT to_regclass('compute.native_epoch') IS NOT NULL AS present",
    );
    if (!epochTbl?.present) return rejectAttachment("epoch_table_missing");
    await db.query(
      "ALTER TABLE compute.native_epoch ADD COLUMN IF NOT EXISTS source_schema text, ADD COLUMN IF NOT EXISTS pipeline_url text, ADD COLUMN IF NOT EXISTS sql_hash text, ADD COLUMN IF NOT EXISTS rw_schema text, ADD COLUMN IF NOT EXISTS owner_id text",
    );
    const { rows: [epoch] } = await db.query<{
      publications: string[];
      slots: string[];
      source_schema: string | null;
      pipeline_url: string | null;
      sql_hash: string | null;
      rw_schema: string | null;
      owner_id?: string | null;
      current_owner_id?: string | null;
    }>(
      `SELECT publications, slots, source_schema, pipeline_url, sql_hash, rw_schema, owner_id, ${CURRENT_OWNER_ID_SQL} AS current_owner_id FROM compute.native_epoch WHERE name=$1`,
      [this.name],
    );
    if (!epoch) return rejectAttachment("epoch_missing");
    if (
      epoch.owner_id && epoch.current_owner_id &&
      epoch.owner_id !== epoch.current_owner_id
    ) {
      throw new Error(
        `refusing to attach native epoch ${this.name} copied from ${epoch.owner_id} in ${epoch.current_owner_id}`,
      );
    }
    if (epoch.source_schema !== CARRIER_SCHEMA) {
      return rejectAttachment("source_version_changed");
    }
    if (epoch.pipeline_url !== this.pipelineUrl) {
      return rejectAttachment("pipeline_endpoint_changed");
    }
    if (!epoch.sql_hash) return rejectAttachment("sql_hash_missing");
    if (epoch.rw_schema !== this.sharedSchema) {
      return rejectAttachment("shared_schema_changed");
    }
    const expectedCount = inputNames.length > 0 ? 1 : 0;
    if (
      epoch.publications.length !== expectedCount ||
      epoch.slots.length !== expectedCount
    ) {
      return rejectAttachment("cdc_ownership_mismatch");
    }
    const sharedPublication = epoch.publications[0];
    const sharedSlot = epoch.slots[0];
    const candidateSql = nativeSql(
      this.program,
      inputNames.length > 0 ? this.sharedSchema : false,
    );
    if (epoch.sql_hash !== await sha256Hex(candidateSql)) {
      return rejectAttachment("sql_changed");
    }
    if (inputNames.length > 0) {
      const carrierNames = carriers.map((c) => c.carrier);
      const carrierTables = carriers.map((c) => c.table);
      const { rows: [resources] } = await db.query<{
        schema_present: boolean;
        publication_present: boolean;
        slot_present: boolean;
        slot_flushed: boolean;
        slot_lost: boolean;
        carriers_present?: number;
        carrier_triggers_present?: number;
        carriers_table_present?: boolean;
        cdc_table_present?: boolean;
      }>(
        `SELECT to_regnamespace($1) IS NOT NULL AS schema_present,
          EXISTS(
            SELECT 1
              FROM pg_publication p
              JOIN pg_publication_namespace pn ON pn.pnpubid = p.oid
              JOIN pg_namespace n ON n.oid = pn.pnnspid
             WHERE p.pubname = $2 AND n.nspname = $1
          ) AS publication_present,
          EXISTS(SELECT 1 FROM pg_replication_slots WHERE slot_name=$3) AS slot_present,
          EXISTS(SELECT 1 FROM pg_replication_slots WHERE slot_name=$3 AND confirmed_flush_lsn IS NOT NULL) AS slot_flushed,
          EXISTS(SELECT 1 FROM pg_replication_slots WHERE slot_name=$3 AND wal_status='lost') AS slot_lost,
          (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=$1 AND c.relname=ANY($4::text[])) AS carriers_present,
          (SELECT count(*)::int
             FROM unnest($4::text[], $5::text[]) AS expected(carrier, source_table)
            WHERE (
              SELECT count(DISTINCT t.tgname)::int
                FROM pg_trigger t
                JOIN pg_class c ON c.oid = t.tgrelid
                JOIN pg_namespace n ON n.oid = c.relnamespace
                JOIN pg_proc p ON p.oid = t.tgfoid
                JOIN pg_namespace f ON f.oid = p.pronamespace
               WHERE NOT t.tgisinternal
                 AND t.tgenabled IN ('O', 'A')
                 AND n.nspname = 'public'
                 AND c.relname = expected.source_table
                 AND f.nspname = $1
                 AND p.proname = expected.carrier
                 AND t.tgname IN (expected.carrier || '_row', expected.carrier || '_trunc')
            ) = 2) AS carrier_triggers_present,
          to_regclass('compute.native_carriers') IS NOT NULL AS carriers_table_present,
          to_regclass('compute.native_cdc') IS NOT NULL AS cdc_table_present`,
        [CARRIER_SCHEMA, sharedPublication, sharedSlot, carrierNames, carrierTables],
      );
      if (!resources) {
        throw new Error("native resource inspection returned no row");
      }
      if (!resources.schema_present) {
        return rejectAttachment("source_schema_missing");
      }
      if (!resources.publication_present) {
        return rejectAttachment("publication_missing");
      }
      if (!resources.slot_present) return rejectAttachment("slot_missing");
      if (resources.slot_lost) return rejectAttachment("slot_wal_lost");
      if (!resources.slot_flushed) return rejectAttachment("slot_not_flushed");
      if (
        resources.carriers_present !== undefined &&
        Number(resources.carriers_present) !== carrierNames.length
      ) {
        return rejectAttachment("carrier_table_missing");
      }
      if (
        resources.carrier_triggers_present !== undefined &&
        Number(resources.carrier_triggers_present) !== carrierNames.length
      ) {
        return rejectAttachment("carrier_trigger_missing");
      }
      if (resources.carriers_table_present) {
        await db.query(
          "ALTER TABLE compute.native_carriers ADD COLUMN IF NOT EXISTS carrier_oid oid",
        );
        const { rows: [oidCheck] } = await db.query<{ matched: number }>(
          `SELECT count(*)::int AS matched
             FROM unnest($2::text[]) AS expected(carrier)
             JOIN pg_namespace n ON n.nspname = $1
             JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = expected.carrier
             JOIN compute.native_carriers mc ON mc.carrier = expected.carrier
            WHERE mc.carrier_oid = c.oid`,
          [CARRIER_SCHEMA, carrierNames],
        );
        if (Number(oidCheck?.matched ?? 0) !== carrierNames.length) {
          return rejectAttachment("carrier_recreated");
        }
      }
      if (!resources.cdc_table_present) {
        return rejectAttachment("cdc_ownership_mismatch");
      }
      const { rows: [cdcRow] } = await db.query<{
        publication: string;
        slot: string;
        endpoint: string;
        source_hash: string | null;
      }>(
        "SELECT publication, slot, endpoint, source_hash FROM compute.native_cdc WHERE id = 1",
      );
      if (
        !cdcRow || cdcRow.publication !== sharedPublication ||
        cdcRow.slot !== sharedSlot || cdcRow.endpoint !== this.endpoint
      ) {
        return rejectAttachment("cdc_ownership_mismatch");
      }
      const expectedSourceHash = await sha256Hex(
        sharedSourceSql({
          uri: this.uri,
          slot: sharedSlot,
          publication: sharedPublication,
        }, this.sharedSchema),
      );
      if (!cdcRow.source_hash || cdcRow.source_hash !== expectedSourceHash) {
        return rejectAttachment("source_config_changed");
      }
    }

    const session = await this.connect(this.endpoint);
    let attached = false;
    try {
      const { rows: [rwSchemaRow] } = await session.query<{
        id: number | string;
      }>(
        `SELECT id FROM rw_catalog.rw_schemas WHERE name = ${
          sqlLiteral(this.rwSchema, "VARCHAR")
        }`,
      );
      if (!rwSchemaRow) return rejectAttachment("risingwave_schema_missing");
      const schemaId = Number(rwSchemaRow.id);

      let cdcSchemaId: number | undefined;
      if (inputNames.length > 0) {
        const { rows: [cdcRow] } = await session.query<{ id: number | string }>(
          `SELECT id FROM rw_catalog.rw_schemas WHERE name = ${
            sqlLiteral(this.sharedSchema, "VARCHAR")
          }`,
        );
        if (!cdcRow) return rejectAttachment("risingwave_cdc_schema_missing");
        cdcSchemaId = Number(cdcRow.id);
      }

      const ddlFilter = cdcSchemaId !== undefined
        ? `r.schema_id IN (${schemaId}, ${cdcSchemaId}) OR r.id IS NULL`
        : `r.schema_id=${schemaId} OR r.id IS NULL`;
      const { rows: ddlInProgress } = await session.query(
        `SELECT d.ddl_id FROM rw_catalog.rw_ddl_progress d
         LEFT JOIN rw_catalog.rw_relations r ON r.id=d.ddl_id
         WHERE ${ddlFilter} LIMIT 1`,
      );
      if (ddlInProgress.length > 0) return rejectAttachment("ddl_in_progress");

      if (cdcSchemaId !== undefined) {
        const { rows: rwSources } = await session.query<{ name: string }>(
          `SELECT name FROM rw_catalog.rw_sources WHERE schema_id = ${cdcSchemaId} AND name = ${
            sqlLiteral(SHARED_RW_SOURCE, "VARCHAR")
          }`,
        );
        if (rwSources.length !== 1) {
          return rejectAttachment("source_missing", SHARED_RW_SOURCE);
        }
        const { rows: cdcTables } = await session.query<{ name: string }>(
          `SELECT name FROM rw_catalog.rw_tables WHERE schema_id = ${cdcSchemaId}`,
        );
        const cdcTableSet = new Set(cdcTables.map((r) => r.name));
        for (const spec of carriers) {
          if (!cdcTableSet.has(spec.carrier)) {
            return rejectAttachment("table_missing", spec.carrier);
          }
        }
      }

      const { rows: rwTables } = await session.query<{ name: string }>(
        `SELECT name FROM rw_catalog.rw_tables WHERE schema_id = ${schemaId}`,
      );
      const tableSet = new Set(rwTables.map((r) => r.name));
      if (!tableSet.has("__ack_state")) {
        return rejectAttachment("table_missing", "__ack_state");
      }
      for (const out of Object.keys(this.program.outputs)) {
        if (!tableSet.has(`captured_${out}`)) {
          return rejectAttachment("table_missing", `captured_${out}`);
        }
      }

      const { rows: rwMvs } = await session.query<{ name: string }>(
        `SELECT name FROM rw_catalog.rw_materialized_views WHERE schema_id = ${schemaId}`,
      );
      const mvSet = new Set(rwMvs.map((r) => r.name));
      if (!mvSet.has("__pending")) {
        return rejectAttachment("view_missing", "__pending");
      }
      for (const out of Object.keys(this.program.outputs)) {
        if (!mvSet.has(`pending_${out}`)) {
          return rejectAttachment("view_missing", `pending_${out}`);
        }
      }
      for (const chk of Object.keys(this.program.incremental.checks ?? {})) {
        if (!mvSet.has(`invalid_${chk}`)) {
          return rejectAttachment("view_missing", `invalid_${chk}`);
        }
      }

      await configureRisingWaveStorage(session);
      await session.query(`SET search_path TO "${this.rwSchema}"`);
      await session.query("SET RW_IMPLICIT_FLUSH TO false");
      for (let flushAttempt = 0;; flushAttempt++) {
        try {
          await session.query("FLUSH");
          break;
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          if (
            flushAttempt >= 60 ||
            !/failed to recover in global recovery|The service is currently unavailable/i
              .test(msg)
          ) {
            throw error;
          }
          await sleep(500);
        }
      }

      const { rows: [ackRow] } = await session.query<{ capture_id: string }>(
        "SELECT capture_id FROM __ack_state WHERE id = 1",
      );
      if (!ackRow || ackRow.capture_id !== expectedCaptureId) {
        return rejectAttachment("capture_ack_mismatch");
      }

      this.capturedNonEmpty.clear();
      for (const out of Object.keys(this.program.outputs)) {
        const { rows } = await session.query(
          `SELECT 1 AS ok FROM captured_${out} LIMIT 1`,
        );
        if (rows.length > 0) this.capturedNonEmpty.add(out);
      }
      const { rows: [refsTbl] } = await db.query<{ present: boolean }>(
        "SELECT to_regclass('compute.native_carrier_refs') IS NOT NULL AS present",
      );
      if (refsTbl?.present) {
        const activeCarriers = carriers.map((c) => c.carrier);
        const client = await db.connect();
        try {
          let unusedCarriers: { carrier: string; source_table: string }[] = [];
          await client.query("BEGIN");
          try {
            await client.query(
              `DELETE FROM compute.native_carrier_refs
                WHERE name = $1 AND NOT (carrier = ANY($2::text[]))`,
              [this.name, activeCarriers],
            );
            unusedCarriers = (await client.query<{
              carrier: string;
              source_table: string;
            }>(
              `SELECT c.carrier, c.source_table
                 FROM compute.native_carriers c
                WHERE NOT EXISTS (
                  SELECT 1 FROM compute.native_carrier_refs r WHERE r.carrier = c.carrier
                )
                ORDER BY c.carrier`,
            )).rows;
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          }
          if (unusedCarriers.length > 0) {
            const { rows: [rwShared] } = cdcSchemaId !== undefined
              ? { rows: [{ id: cdcSchemaId }] }
              : await session.query<{ id: number | string }>(
                `SELECT id FROM rw_catalog.rw_schemas WHERE name = ${
                  sqlLiteral(this.sharedSchema, "VARCHAR")
                }`,
              );
            if (rwShared) {
              for (const c of unusedCarriers) {
                if (!/^c_[0-9a-f]{24}$/.test(c.carrier)) {
                  throw new Error(`invalid owned carrier table ${c.carrier}`);
                }
                await session.query(
                  `DROP TABLE IF EXISTS "${this.sharedSchema}".${
                    sqlIdentifier(c.carrier)
                  }`,
                );
              }
            }
            await client.query("BEGIN");
            try {
              for (const c of unusedCarriers) {
                await dropCarrierInPostgres(client, c.carrier, c.source_table);
              }
              await client.query("COMMIT");
            } catch (err) {
              await client.query("ROLLBACK");
              throw err;
            }
          }
        } finally {
          client.release();
        }
      }
      this.session = session;
      this.poisoned = false;
      this.sql = candidateSql;
      this.sharedSlot = sharedSlot;
      this.catchupFenceBytes = null;
      this.lastCatchupNudgeAt = 0;
      this.acknowledged = new Set(expectedCaptureId ? [expectedCaptureId] : []);
      attached = true;
      return { attached: true };
    } finally {
      if (!attached) {
        await session.end();
      }
    }
  }

  private async dropSharedReadiness(
    session: RisingWaveSqlSession,
    schema = this.sharedSchema,
  ) {
    assertOwnedSharedRwSchema(schema);
    const { rows: [cdcSchema] } = await session.query<{ id: number | string }>(
      `SELECT id FROM rw_catalog.rw_schemas WHERE name = ${
        sqlLiteral(schema, "VARCHAR")
      }`,
    );
    if (!cdcSchema) return;
    await session.query(
      `DROP SUBSCRIPTION IF EXISTS "${schema}".__readiness`,
    );
    await session.query(
      `DROP MATERIALIZED VIEW IF EXISTS "${schema}".__pending`,
    );
  }

  async initialize(
    db: pg.Pool,
    baseline: Record<string, Row[]>,
    captureIds: string[],
    lastCaptureId = "",
  ) {
    if (this.session) {
      await this.session.end();
      this.session = undefined;
    }
    const session = await this.connect(this.endpoint);
    this.session = session;
    this.poisoned = false;

    try {
      const inputNames = Object.keys(this.program.inputs);
      const carriers = inputNames.length > 0 ? this.uniqueCarriers() : [];
      const initialCounts = new Map<string, number>();
      const carrierLiveOids = new Map<string, string>();
      const staleRwCarriers = new Set<string>();
      this.catchupFenceBytes = null;
      this.lastCatchupNudgeAt = 0;
      this.sql = nativeSql(
        this.program,
        inputNames.length > 0 ? this.sharedSchema : false,
      );
      const sqlHash = await sha256Hex(this.sql);

      let sharedPublication = "";
      let sharedSlot = "";

      const client = await db.connect();
      try {
        await client.query(
          `CREATE SCHEMA IF NOT EXISTS compute; REVOKE ALL ON SCHEMA compute FROM PUBLIC;
          CREATE TABLE IF NOT EXISTS compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL);
          ALTER TABLE compute.native_epoch ADD COLUMN IF NOT EXISTS source_schema text, ADD COLUMN IF NOT EXISTS pipeline_url text, ADD COLUMN IF NOT EXISTS sql_hash text, ADD COLUMN IF NOT EXISTS rw_schema text, ADD COLUMN IF NOT EXISTS owner_id text;
          CREATE TABLE IF NOT EXISTS compute.native_cdc(
            id integer PRIMARY KEY CHECK (id = 1),
            publication text NOT NULL,
            slot text NOT NULL,
            endpoint text NOT NULL,
            source_hash text,
            rw_schema text,
            owner_id text
          );
          ALTER TABLE compute.native_cdc ADD COLUMN IF NOT EXISTS source_hash text, ADD COLUMN IF NOT EXISTS rw_schema text, ADD COLUMN IF NOT EXISTS owner_id text;
          CREATE TABLE IF NOT EXISTS compute.native_carriers(
            carrier text PRIMARY KEY,
            source_table text NOT NULL,
            carrier_oid oid,
            reconciled_oid oid
          );
          ALTER TABLE compute.native_carriers
            ADD COLUMN IF NOT EXISTS carrier_oid oid,
            ADD COLUMN IF NOT EXISTS reconciled_oid oid;
          CREATE TABLE IF NOT EXISTS compute.native_carrier_refs(
            name text NOT NULL,
            carrier text NOT NULL REFERENCES compute.native_carriers(carrier),
            PRIMARY KEY(name, carrier)
          )`,
        );

        await verifyNativeLedgerOwnership(client, {
          hasCdcTable: true,
          hasEpochTable: true,
          expectedRwSchema: this.sharedSchema,
        });

        const { rows: [existingShared] } = await client.query<{
          publication: string;
          slot: string;
          endpoint: string;
          source_hash: string | null;
          rw_schema: string;
        }>(
          "SELECT publication, slot, endpoint, source_hash, rw_schema FROM compute.native_cdc WHERE id = 1",
        );
        const existingRwSchema = existingShared
          ? assertOwnedSharedRwSchema(existingShared.rw_schema)
          : undefined;
        const ownsExistingRwSchema = Boolean(
          existingShared && existingRwSchema,
        );
        const { rows: oldEpochs } = await client.query<{
          publications: string[];
          slots: string[];
          source_schema: string | null;
          pipeline_url: string | null;
          rw_schema: string | null;
        }>(
          "SELECT publications, slots, source_schema, pipeline_url, rw_schema FROM compute.native_epoch WHERE name=$1",
          [this.name],
        );
        const dropPriorReadiness = async (schema: string) => {
          assertOwnedSharedRwSchema(schema);
          await this.dropSharedReadiness(session, schema);
        };
        await this.dropSharedReadiness(session, this.sharedSchema);
        if (
          ownsExistingRwSchema && existingRwSchema &&
          existingRwSchema !== this.sharedSchema &&
          existingShared?.endpoint === this.endpoint
        ) {
          await dropPriorReadiness(existingRwSchema);
        }
        for (const epoch of oldEpochs) {
          if (!epoch.rw_schema) continue;
          const priorSchema = assertOwnedSharedRwSchema(epoch.rw_schema);
          if (
            priorSchema !== this.sharedSchema &&
            priorSchema !== existingRwSchema &&
            (!epoch.pipeline_url ||
              endpointFromPipelineUrl(epoch.pipeline_url).endpoint ===
                this.endpoint)
          ) {
            await dropPriorReadiness(priorSchema);
          }
        }
        await session.query(`DROP SCHEMA IF EXISTS "${this.rwSchema}" CASCADE`);
        const { rows: peerEpochs } = await client.query<{
          name: string;
          publications: string[];
          slots: string[];
          rw_schema: string | null;
        }>(
          "SELECT name, publications, slots, rw_schema FROM compute.native_epoch WHERE name<>$1",
          [this.name],
        );
        const peerSlots = new Set<string>([
          ...(existingShared ? [existingShared.slot] : []),
          ...peerEpochs.flatMap((e) => e.slots ?? []),
        ]);
        const peerPubs = new Set<string>([
          ...(existingShared ? [existingShared.publication] : []),
          ...peerEpochs.flatMap((e) => e.publications ?? []),
        ]);

        for (const epoch of oldEpochs) {
          if (epoch.pipeline_url && epoch.pipeline_url !== this.pipelineUrl) {
            await retirePipeline(epoch.pipeline_url, this.connect);
          }
          const legacySlots = (epoch.slots ?? []).filter((s) =>
            !peerSlots.has(s)
          );
          const legacyPubs = (epoch.publications ?? []).filter((p) =>
            !peerPubs.has(p)
          );
          await dropOwnedSlots(client, legacySlots);
          for (const pub of legacyPubs) {
            await client.query(
              `DROP PUBLICATION IF EXISTS ${sqlIdentifier(pub)}`,
            );
          }
          if (epoch.source_schema && epoch.source_schema !== CARRIER_SCHEMA) {
            if (!/^duckstream_[0-9a-f]{24}$/.test(epoch.source_schema)) {
              throw new Error("invalid owned source schema");
            }
            await client.query(
              `DROP SCHEMA IF EXISTS ${
                sqlIdentifier(epoch.source_schema)
              } CASCADE`,
            );
          }
        }

        const { rows: [legacyLedger] } = await client.query<{
          present: boolean;
        }>(
          "SELECT to_regclass('compute.native_sources') IS NOT NULL AS present",
        );
        if (legacyLedger?.present) {
          const { rows: abandoned } = await client.query<{
            source_schema: string;
          }>(
            "SELECT source_schema FROM compute.native_sources WHERE name=$1",
            [this.name],
          );
          for (const owned of abandoned) {
            if (owned.source_schema !== CARRIER_SCHEMA) {
              if (!/^duckstream_[0-9a-f]{24}$/.test(owned.source_schema)) {
                throw new Error("invalid owned carrier schema");
              }
              await client.query(
                `DROP SCHEMA IF EXISTS ${
                  sqlIdentifier(owned.source_schema)
                } CASCADE`,
              );
            }
            await client.query(
              "DELETE FROM compute.native_sources WHERE name=$1 AND source_schema=$2",
              [this.name, owned.source_schema],
            );
          }
        }

        if (inputNames.length > 0) {
          let reusable = false;
          const existingExpectedHash = existingShared
            ? await sha256Hex(
              sharedSourceSql({
                uri: this.uri,
                slot: existingShared.slot,
                publication: existingShared.publication,
              }, this.sharedSchema),
            )
            : "";
          if (
            existingShared &&
            existingRwSchema === this.sharedSchema &&
            existingShared.endpoint === this.endpoint &&
            Boolean(existingShared.source_hash) &&
            existingShared.source_hash === existingExpectedHash
          ) {
            const { rows: [pgHealth] } = await client.query<{
              schema_present: boolean;
              pub_present: boolean;
              slot_healthy: boolean;
            }>(
              `SELECT to_regnamespace($1) IS NOT NULL AS schema_present,
                EXISTS(
                  SELECT 1
                    FROM pg_publication p
                    JOIN pg_publication_namespace pn ON pn.pnpubid = p.oid
                    JOIN pg_namespace n ON n.oid = pn.pnnspid
                   WHERE p.pubname = $2 AND n.nspname = $1
                ) AS pub_present,
                EXISTS(SELECT 1 FROM pg_replication_slots WHERE slot_name=$3 AND COALESCE(wal_status,'') <> 'lost') AS slot_healthy`,
              [
                CARRIER_SCHEMA,
                existingShared.publication,
                existingShared.slot,
              ],
            );
            if (
              pgHealth?.schema_present && pgHealth.pub_present &&
              pgHealth.slot_healthy
            ) {
              const peerSchemas = new Set(
                peerEpochs.flatMap((e) =>
                  typeof e.name === "string" && e.name.length > 0
                    ? [pipelineSchemaName(e.name)]
                    : []
                ),
              );
              const { rows: rwSchemas } = await session.query<{
                id: number | string;
                name: string;
              }>(
                "SELECT id, name FROM rw_catalog.rw_schemas WHERE name LIKE 'rw_%' AND name <> 'rw_catalog'",
              );
              const cdcSchema = rwSchemas.find((s) =>
                s.name === this.sharedSchema
              );
              const otherPipelines = rwSchemas.filter((s) =>
                s.name !== this.sharedSchema &&
                s.name !== this.rwSchema &&
                peerSchemas.has(s.name)
              );
              if (cdcSchema && otherPipelines.length > 0) {
                const { rows: rwSrc } = await session.query<{ name: string }>(
                  `SELECT name FROM rw_catalog.rw_sources WHERE schema_id = ${
                    Number(cdcSchema.id)
                  } AND name = ${sqlLiteral(SHARED_RW_SOURCE, "VARCHAR")}`,
                );
                reusable = rwSrc.length === 1;
              }
            }
          }

          if (reusable && existingShared) {
            sharedPublication = existingShared.publication;
            sharedSlot = existingShared.slot;
          } else {
            if (
              existingShared?.endpoint &&
              existingRwSchema &&
              ownsExistingRwSchema &&
              existingShared.endpoint !== this.endpoint
            ) {
              const oldSession = await this.connect(existingShared.endpoint);
              try {
                await oldSession.query(
                  `DROP SCHEMA IF EXISTS "${existingRwSchema}" CASCADE`,
                );
              } finally {
                await oldSession.end();
              }
            } else if (
              ownsExistingRwSchema && existingRwSchema &&
              existingRwSchema !== this.sharedSchema
            ) {
              await session.query(
                `DROP SCHEMA IF EXISTS "${existingRwSchema}" CASCADE`,
              );
            }
            await session.query(
              `DROP SCHEMA IF EXISTS "${this.sharedSchema}" CASCADE`,
            );
            if (existingShared) {
              await dropOwnedSlots(client, [existingShared.slot]);
              await client.query(
                `DROP PUBLICATION IF EXISTS ${
                  sqlIdentifier(existingShared.publication)
                }`,
              );
            }
            const prefix = "duckstream_" +
              crypto.randomUUID().replaceAll("-", "");
            sharedPublication = `${prefix}_pub`;
            sharedSlot = `${prefix}_slot`;
            const sourceSql = sharedSourceSql({
              uri: this.uri,
              slot: sharedSlot,
              publication: sharedPublication,
            }, this.sharedSchema);
            const sourceHash = await sha256Hex(sourceSql);
            await client.query("BEGIN");
            try {
              await client.query(
                `CREATE SCHEMA IF NOT EXISTS ${
                  sqlIdentifier(CARRIER_SCHEMA)
                }; REVOKE ALL ON SCHEMA ${
                  sqlIdentifier(CARRIER_SCHEMA)
                } FROM PUBLIC`,
              );
              await client.query(
                `CREATE PUBLICATION ${
                  sqlIdentifier(sharedPublication)
                } FOR TABLES IN SCHEMA ${sqlIdentifier(CARRIER_SCHEMA)}`,
              );
              await client.query(
                `INSERT INTO compute.native_cdc(id, publication, slot, endpoint, source_hash, rw_schema, owner_id)
                 VALUES (1, $1, $2, $3, $4, $5, ${CURRENT_OWNER_ID_SQL})
                 ON CONFLICT (id) DO UPDATE
                 SET publication = EXCLUDED.publication,
                     slot = EXCLUDED.slot,
                     endpoint = EXCLUDED.endpoint,
                     source_hash = EXCLUDED.source_hash,
                     rw_schema = EXCLUDED.rw_schema,
                     owner_id = EXCLUDED.owner_id`,
                [
                  sharedPublication,
                  sharedSlot,
                  this.endpoint,
                  sourceHash,
                  this.sharedSchema,
                ],
              );
              await client.query("COMMIT");
            } catch (err) {
              await client.query("ROLLBACK");
              throw err;
            }
            await configureRisingWaveStorage(session);
            await session.query(`CREATE SCHEMA "${this.sharedSchema}"`);
            await session.query(sourceSql);
          }

          for (const spec of carriers) {
            const { rows: [cnt] } = await client.query<{ n: number }>(
              `SELECT count(*)::int AS n FROM ${
                sqlIdentifier(CARRIER_SCHEMA)
              }.${sqlIdentifier(spec.carrier)}`,
            );
            initialCounts.set(spec.carrier, Number(cnt?.n ?? 0));
          }
          const { rows: carrierOidRows } = await client.query<{
            carrier: string;
            live_oid: string | null;
            recorded_oid: string | null;
          }>(
            `SELECT expected.carrier,
                    c.oid::text AS live_oid,
                    mc.carrier_oid::text AS recorded_oid
               FROM unnest($2::text[]) AS expected(carrier)
               LEFT JOIN pg_namespace n ON n.nspname = $1
               LEFT JOIN pg_class c ON c.relnamespace = n.oid AND c.relname = expected.carrier
               LEFT JOIN compute.native_carriers mc ON mc.carrier = expected.carrier`,
            [CARRIER_SCHEMA, carriers.map((c) => c.carrier)],
          );
          for (const row of carrierOidRows) {
            if (row.live_oid) carrierLiveOids.set(row.carrier, row.live_oid);
            if (row.live_oid && row.live_oid !== row.recorded_oid) {
              staleRwCarriers.add(row.carrier);
            }
          }
        }

        this.sharedSlot = inputNames.length > 0 ? sharedSlot : undefined;

        let unusedCarriers: { carrier: string; source_table: string }[] = [];
        let remainingRefs = false;
        await client.query("BEGIN");
        try {
          for (const spec of carriers) {
            await client.query(
              `INSERT INTO compute.native_carriers(carrier, source_table) VALUES($1, $2)
               ON CONFLICT(carrier) DO NOTHING`,
              [spec.carrier, spec.table],
            );
            await client.query(
              `INSERT INTO compute.native_carrier_refs(name, carrier) VALUES($1, $2)
               ON CONFLICT(name, carrier) DO NOTHING`,
              [this.name, spec.carrier],
            );
          }
          await client.query(
            `DELETE FROM compute.native_carrier_refs
              WHERE name = $1 AND NOT (carrier = ANY($2::text[]))`,
            [this.name, carriers.map((c) => c.carrier)],
          );
          unusedCarriers = (await client.query<{
            carrier: string;
            source_table: string;
          }>(
            `SELECT c.carrier, c.source_table
               FROM compute.native_carriers c
              WHERE NOT EXISTS (
                SELECT 1 FROM compute.native_carrier_refs r WHERE r.carrier = c.carrier
              )
              ORDER BY c.carrier`,
          )).rows;
          remainingRefs = (await client.query<{ present: boolean }>(
            "SELECT EXISTS(SELECT 1 FROM compute.native_carrier_refs) AS present",
          )).rows[0]?.present ?? false;
          await client.query(
            `INSERT INTO compute.native_epoch(name,publications,slots,source_schema,pipeline_url,sql_hash,rw_schema,owner_id)
             VALUES($1,$2,$3,$4,$5,$6,$7,${CURRENT_OWNER_ID_SQL})
             ON CONFLICT(name) DO UPDATE
             SET publications=EXCLUDED.publications,
                 slots=EXCLUDED.slots,
                 source_schema=EXCLUDED.source_schema,
                 pipeline_url=EXCLUDED.pipeline_url,
                 sql_hash=EXCLUDED.sql_hash,
                 rw_schema=EXCLUDED.rw_schema,
                 owner_id=EXCLUDED.owner_id`,
            [
              this.name,
              inputNames.length > 0 ? [sharedPublication] : [],
              inputNames.length > 0 ? [sharedSlot] : [],
              CARRIER_SCHEMA,
              this.pipelineUrl,
              sqlHash,
              this.sharedSchema,
            ],
          );
          await client.query("COMMIT");
        } catch (err) {
          await client.query("ROLLBACK");
          throw err;
        }

        const dropRwOnTarget = async (sql: string) => {
          if (
            existingShared?.endpoint &&
            existingShared.endpoint !== this.endpoint
          ) {
            const oldSession = await this.connect(existingShared.endpoint);
            try {
              await oldSession.query(sql);
            } finally {
              await oldSession.end();
            }
          } else {
            await session.query(sql);
          }
        };

        const activeSharedSchema = inputNames.length > 0
          ? this.sharedSchema
          : (ownsExistingRwSchema && existingRwSchema
            ? existingRwSchema
            : this.sharedSchema);
        if (unusedCarriers.length > 0) {
          for (const c of unusedCarriers) {
            if (!/^c_[0-9a-f]{24}$/.test(c.carrier)) {
              throw new Error(`invalid owned carrier table ${c.carrier}`);
            }
            await dropRwOnTarget(
              `DROP TABLE IF EXISTS "${activeSharedSchema}".${
                sqlIdentifier(c.carrier)
              }`,
            );
          }
          await client.query("BEGIN");
          try {
            for (const c of unusedCarriers) {
              await dropCarrierInPostgres(client, c.carrier, c.source_table);
            }
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          }
        }

        const peerHasCdc = peerEpochs.some((e) =>
          (e.slots?.length ?? 0) > 0 || (e.publications?.length ?? 0) > 0
        );
        if (
          inputNames.length === 0 && existingShared && existingRwSchema &&
          !peerHasCdc && !remainingRefs
        ) {
          if (ownsExistingRwSchema && existingShared.endpoint !== this.endpoint) {
            await dropRwOnTarget(
              `DROP SCHEMA IF EXISTS "${existingRwSchema}" CASCADE`,
            );
          } else if (
            ownsExistingRwSchema && existingRwSchema !== this.sharedSchema
          ) {
            await session.query(
              `DROP SCHEMA IF EXISTS "${existingRwSchema}" CASCADE`,
            );
          } else if (ownsExistingRwSchema) {
            await session.query(
              `DROP SOURCE IF EXISTS "${existingRwSchema}".${SHARED_RW_SOURCE} CASCADE`,
            );
          }
          await dropOwnedSlots(client, [existingShared.slot]);
          await client.query(
            `DROP PUBLICATION IF EXISTS ${
              sqlIdentifier(existingShared.publication)
            }`,
          );
          await client.query("BEGIN");
          try {
            await client.query(
              `DROP SCHEMA IF EXISTS ${sqlIdentifier(CARRIER_SCHEMA)} CASCADE`,
            );
            await client.query("DELETE FROM compute.native_cdc WHERE id = 1");
            await client.query("COMMIT");
          } catch (err) {
            await client.query("ROLLBACK");
            throw err;
          }
        } else if (inputNames.length === 0 && !existingShared) {
          const peerRwSchemas = new Set(
            peerEpochs.flatMap((p) => p.rw_schema ? [p.rw_schema] : []),
          );
          for (const epoch of oldEpochs) {
            if (!epoch.rw_schema) continue;
            const priorSchema = assertOwnedSharedRwSchema(epoch.rw_schema);
            if (
              priorSchema !== this.sharedSchema &&
              !peerRwSchemas.has(priorSchema) &&
              (!epoch.pipeline_url ||
                endpointFromPipelineUrl(epoch.pipeline_url).endpoint ===
                  this.endpoint)
            ) {
              await session.query(
                `DROP SCHEMA IF EXISTS "${priorSchema}" CASCADE`,
              );
            }
          }
        }
      } finally {
        client.release();
      }

      await configureRisingWaveStorage(session);
      await session.query(`CREATE SCHEMA "${this.rwSchema}"`);
      await session.query(`SET search_path TO "${this.rwSchema}"`);
      await session.query("SET RW_IMPLICIT_FLUSH TO false");
      await session.query(
        "CREATE TABLE __ack_state (id INT PRIMARY KEY, capture_id VARCHAR)",
      );
      await session.query(
        `INSERT INTO __ack_state (id, capture_id) VALUES (1, ${
          sqlLiteral(lastCaptureId, "VARCHAR")
        })`,
      );

      const statements = splitStatements(this.sql);
      const stripLeadingComments = (raw: string): string =>
        raw.replace(/^(?:(?:\s*--[^\n]*\n)|\s)+/, "");
      const isBaselineBootstrap = (raw: string): boolean =>
        /^CREATE\s+TABLE\s+captured_/i.test(stripLeadingComments(raw));

      // Seed captured_* before starting cdc_* backfills, then finish CDC snapshots
      // before creating derived MVs so load barriers neither block DDL nor retract MVs.
      for (const stmt of statements.filter(isBaselineBootstrap)) {
        await session.query(stmt);
      }

      this.capturedNonEmpty.clear();
      for (const [name, rows] of Object.entries(baseline)) {
        this.metrics.baselineRows += rows.length;
        await this.seedBaseline(name, rows);
      }
      await session.query("FLUSH");

      if (carriers.length > 0) {
        const { rows: existingRwTables } = await session.query<{
          name: string;
        }>(
          `SELECT t.name
             FROM rw_catalog.rw_tables t
             JOIN rw_catalog.rw_schemas s ON s.id = t.schema_id
            WHERE s.name = ${sqlLiteral(this.sharedSchema, "VARCHAR")}`,
        );
        const rwPresent = new Set(existingRwTables.map((r) => r.name));
        for (const spec of carriers) {
          if (staleRwCarriers.has(spec.carrier) && rwPresent.has(spec.carrier)) {
            await session.query(
              `DROP TABLE IF EXISTS "${this.sharedSchema}".${
                sqlIdentifier(spec.carrier)
              } CASCADE`,
            );
            rwPresent.delete(spec.carrier);
          }
          if (!rwPresent.has(spec.carrier)) {
            await session.query(
              sharedCarrierTableSql(
                spec.carrier,
                spec.fields,
                this.sharedSchema,
              ),
            );
          }
        }

        const watches = new Map(
          carriers.map((spec) => [spec.carrier, {
            progress: 0,
            phase: "",
            stalledTicks: 0,
            deadline: Date.now() + 600000,
          }]),
        );
        const remaining = new Set(carriers.map((spec) => spec.carrier));
        let flushNext = [...remaining].every((c) =>
          (initialCounts.get(c) ?? 0) <= 10_000
        );
        for (;;) {
          await this.check();
          const { rows: slotRows } = await db.query(
            "SELECT active, confirmed_flush_lsn IS NOT NULL AS flushed FROM pg_replication_slots WHERE slot_name=$1",
            [sharedSlot],
          );
          const slotReady = slotRows.length === 1 &&
            Boolean(slotRows[0].flushed);
          if (flushNext) {
            await session.query("FLUSH");
          }
          let forceFlush = false;
          for (const carrier of [...remaining]) {
            let expected = initialCounts.get(carrier) ?? 0;
            const [{ n }] = await this.rwQuery<{ n: number }>(
              `SELECT count(*)::int AS n FROM "${this.sharedSchema}".${
                sqlIdentifier(carrier)
              }`,
            );
            const current = Number(n ?? 0);
            const watch = watches.get(carrier)!;
            const isLarge = expected - watch.progress > 10_000;
            const stallThreshold = isLarge ? 3 : 0;
            if (
              slotReady && current < expected && current <= watch.progress &&
              watch.stalledTicks >= stallThreshold
            ) {
              const { rows: [live] } = await db.query(
                `SELECT count(*)::int AS n FROM ${
                  sqlIdentifier(CARRIER_SCHEMA)
                }.${sqlIdentifier(carrier)}`,
              );
              if (live?.n !== undefined) {
                expected = Math.min(expected, Number(live.n));
                initialCounts.set(carrier, expected);
              }
            }
            if (slotReady && current >= expected) {
              remaining.delete(carrier);
              continue;
            }
            const phase = `${slotRows.length}:${
              Boolean(slotRows[0]?.flushed)
            }`;
            if (current > watch.progress || phase !== watch.phase) {
              watch.progress = current;
              watch.phase = phase;
              watch.stalledTicks = 0;
              watch.deadline = Date.now() + 600000;
            } else {
              watch.stalledTicks++;
              if (watch.stalledTicks >= (isLarge ? 3 : 1)) {
                forceFlush = true;
              }
            }
            if (Date.now() > watch.deadline) {
              throw new Error(
                `native CDC bootstrap made no progress for ten minutes: ${carrier}`,
              );
            }
          }
          if (remaining.size === 0) {
            await session.query("FLUSH");
            break;
          }
          const largeRemaining = [...remaining].some((c) =>
            (initialCounts.get(c) ?? 0) - (watches.get(c)?.progress ?? 0) >
              10_000
          );
          flushNext = forceFlush || !largeRemaining;
          await sleep(largeRemaining ? 5000 : 100);
        }
      }

      for (const stmt of statements.filter((s) => !isBaselineBootstrap(s))) {
        await session.query(stmt);
      }
      await session.query("FLUSH");
      for (const spec of carriers) {
        const liveOid = carrierLiveOids.get(spec.carrier);
        if (liveOid) {
          await db.query(
            "UPDATE compute.native_carriers SET carrier_oid = $2::oid WHERE carrier = $1",
            [spec.carrier, liveOid],
          );
        }
      }
      this.acknowledged = new Set(captureIds);
    } catch (error) {
      this.poisoned = true;
      await this.close();
      throw error;
    }
  }

  async check() {
    if (this.poisoned || !this.session) {
      throw new Error("native pipeline requires reconstruction");
    }
    const rows = await this.rwQuery<{ present: string | null }>(
      `SELECT schema_name AS present FROM information_schema.schemata WHERE schema_name = '${this.rwSchema}'`,
    );
    if (rows.length === 0 || !rows[0].present) {
      throw new Error("native pipeline incarnation changed");
    }
  }

  async close() {
    const session = this.session;
    this.session = undefined;
    if (session) {
      await session.end();
    }
  }

  static async subscribeAll(
    engines: readonly NativeRisingWave[],
    signal: AbortSignal,
    wake: (name: string) => void,
  ): Promise<void> {
    if (engines.length === 0 || signal.aborted) return;
    const byGroup = new Map<string, NativeRisingWave[]>();
    for (const engine of engines) {
      const key = `${engine.endpoint}\0${engine.sharedSchema}`;
      const list = byGroup.get(key) ?? [];
      list.push(engine);
      byGroup.set(key, list);
    }
    await Promise.all(
      [...byGroup.values()].map((group) =>
        NativeRisingWave.subscribeEndpoint(
          group[0].endpoint,
          group[0].sharedSchema,
          group,
          group[0].connect,
          signal,
          wake,
        )
      ),
    );
  }

  private static async subscribeEndpoint(
    endpoint: string,
    sharedSchema: string,
    engines: readonly NativeRisingWave[],
    connect: RisingWaveConnect,
    signal: AbortSignal,
    wake: (name: string) => void,
  ): Promise<void> {
    assertOwnedSharedRwSchema(sharedSchema);
    const sortedNames = [...new Set(engines.map((e) => e.name))].sort();
    const session = await connect(endpoint);
    const failed = Promise.withResolvers<Error>();
    session.on?.("error", failed.resolve);
    let closing: Promise<void> | undefined;
    const close = () => {
      closing ??= session.end();
    };
    signal.addEventListener("abort", close, { once: true });

    const ensureMultiplexedReadiness = async () => {
      const { rows: [cdcRow] } = await session.query<{ id: number | string }>(
        `SELECT id FROM rw_catalog.rw_schemas WHERE name = ${
          sqlLiteral(sharedSchema, "VARCHAR")
        }`,
      );
      let readyMatches = false;
      if (cdcRow) {
        const cdcId = Number(cdcRow.id);
        const { rows: mvRows } = await session.query<{ name: string }>(
          `SELECT name FROM rw_catalog.rw_materialized_views WHERE schema_id = ${cdcId} AND name = '__pending'`,
        );
        const { rows: subRows } = await session.query<{ name: string }>(
          `SELECT name FROM rw_catalog.rw_subscriptions WHERE schema_id = ${cdcId} AND name = '__readiness'`,
        );
        if (mvRows.length === 1 && subRows.length === 1) {
          const { rows: wired } = await session.query<{ name: string }>(
            `SELECT name FROM "${sharedSchema}".__pending ORDER BY name`,
          );
          readyMatches = wired.length === sortedNames.length &&
            wired.every((r, i) => String(r.name) === sortedNames[i]);
        }
      } else {
        await session.query(`CREATE SCHEMA "${sharedSchema}"`);
      }
      if (!readyMatches) {
        await session.query(
          `DROP SUBSCRIPTION IF EXISTS "${sharedSchema}".__readiness`,
        );
        await session.query(
          `DROP MATERIALIZED VIEW IF EXISTS "${sharedSchema}".__pending`,
        );
        await session.query(sharedReadinessViewSql(sortedNames, sharedSchema));
        await session.query(
          `CREATE SUBSCRIPTION "${sharedSchema}".__readiness FROM "${sharedSchema}".__pending WITH (retention = '1 hour')`,
        );
      }
    };

    const consume = async () => {
      if (signal.aborted) return;
      await ensureMultiplexedReadiness();
      if (signal.aborted) return;
      await session.query(
        `DECLARE readiness SUBSCRIPTION CURSOR FOR "${sharedSchema}".__readiness FULL`,
      );
      while (!signal.aborted) {
        const { rows } = await session.query(
          "FETCH 64 FROM readiness WITH (timeout = '30s')",
        );
        for (const row of rows) {
          if (
            ["Insert", "UpdateInsert"].includes(String(row.op)) &&
            Number(row.n) > 0
          ) {
            const target = typeof row.name === "string" && row.name.length > 0
              ? row.name
              : engines.length === 1
              ? engines[0].name
              : undefined;
            if (target !== undefined) wake(target);
          }
        }
      }
    };

    try {
      await Promise.race([
        consume(),
        failed.promise.then((error) => {
          throw error;
        }),
      ]);
    } catch (error) {
      if (
        !signal.aborted || !(error instanceof Error) ||
        !/Connection terminated/.test(error.message)
      ) {
        throw error;
      }
    } finally {
      signal.removeEventListener("abort", close);
      close();
      await closing;
    }
  }

  async subscribe(signal: AbortSignal, wake: () => void): Promise<void> {
    await NativeRisingWave.subscribeAll([this], signal, () => wake());
  }

  async pending(): Promise<boolean> {
    const names = Object.keys(this.program.outputs);
    if (names.length === 0) {
      await this.check();
      return false;
    }
    return (await this.rwQuery(
      `SELECT 1 AS pending FROM ${
        sqlIdentifier(this.rwSchema)
      }.__pending WHERE n > 0`,
    )).length > 0;
  }

  private async sourceOffsetBytes(): Promise<bigint | null> {
    const tables = await this.rwQuery<{ name: string }>(
      `SELECT it.name
         FROM rw_catalog.rw_internal_tables it
         JOIN rw_catalog.rw_sources s
           ON it.job_id = s.id AND it.schema_id = s.schema_id
         JOIN rw_catalog.rw_schemas sc
           ON sc.id = s.schema_id
        WHERE sc.name = ${sqlLiteral(this.sharedSchema, "VARCHAR")}
          AND s.name = ${sqlLiteral(SHARED_RW_SOURCE, "VARCHAR")}
        ORDER BY it.id`,
    );
    const RAW_LSN = Symbol("raw_lsn");
    type BrandedLsn = { [RAW_LSN]: true; val: unknown; source?: string };
    let maxLsn: bigint | null = null;
    for (const { name } of tables) {
      if (!/^[a-z0-9_]+$/i.test(name)) continue;
      const splitRows = await this.rwQuery<{ start_offset: string | null }>(
        `SELECT offset_info->'split_info'->'pg_split'->'inner'->>'start_offset' AS start_offset
           FROM "${this.sharedSchema}"."${name}"`,
      );
      for (const { start_offset: raw } of splitRows) {
        if (raw === null || raw === undefined) continue;
        const parsed = JSON.parse(
          raw,
          (key: string, val: unknown, ctx?: { source?: string }) =>
            key === "lsn" && (val === null || typeof val !== "object")
              ? { [RAW_LSN]: true, val, source: ctx?.source } satisfies BrandedLsn
              : val,
        ) as { sourceOffset?: { lsn?: unknown } } | null;
        const lsnEntry = parsed?.sourceOffset?.lsn;
        if (lsnEntry === undefined) continue;
        if (
          typeof lsnEntry !== "object" || lsnEntry === null ||
          !(RAW_LSN in lsnEntry)
        ) {
          throw new Error(
            `invalid RisingWave CDC LSN offset for ${this.name}: ${raw}`,
          );
        }
        const { val, source } = lsnEntry as BrandedLsn;
        if (val === null || val === undefined) continue;
        const lsnText = typeof val === "number" &&
            typeof source === "string" && /^\d+$/.test(source)
          ? source
          : typeof val === "string" && /^\d+$/.test(val)
          ? val
          : null;
        if (lsnText === null) {
          throw new Error(
            `invalid RisingWave CDC LSN offset for ${this.name}: ${
              source ?? JSON.stringify(val)
            }`,
          );
        }
        const lsn = BigInt(lsnText);
        if (maxLsn === null || lsn > maxLsn) maxLsn = lsn;
      }
    }
    return maxLsn;
  }

  resetCatchupFence() {
    this.catchupEpoch++;
    this.catchupFenceBytes = null;
    this.lastCatchupNudgeAt = 0;
    this.catchupInFlight = undefined;
  }

  async caughtUp(
    db: pg.Pool,
    inputNames: readonly string[],
  ): Promise<{
    ready: boolean;
    observedBytes: bigint | null;
    progress: string;
  }> {
    if (inputNames.length === 0) {
      return { ready: true, observedBytes: 0n, progress: "empty" };
    }
    if (this.catchupInFlight) return await this.catchupInFlight;
    const epoch = this.catchupEpoch;
    const run = this.runCaughtUp(db, inputNames, epoch).finally(() => {
      if (this.catchupInFlight === run) this.catchupInFlight = undefined;
    });
    this.catchupInFlight = run;
    return await run;
  }

  private async runCaughtUp(
    db: pg.Pool,
    _inputNames: readonly string[],
    epoch: number,
  ): Promise<{
    ready: boolean;
    observedBytes: bigint | null;
    progress: string;
  }> {
    await this.check();
    if (!this.sharedSlot) {
      throw new Error(`native pipeline ${this.name} has no replication slot`);
    }
    let fenceBytes = this.catchupFenceBytes;
    if (fenceBytes === null) {
      const { rows: [fence] } = await db.query<{ fence_bytes: string }>(
        "SELECT trunc(pg_logical_emit_message(true, 'duckstream_sync', '') - '0/0'::pg_lsn)::text AS fence_bytes",
      );
      if (this.catchupEpoch !== epoch) {
        return { ready: false, observedBytes: null, progress: "stale" };
      }
      fenceBytes = BigInt(fence.fence_bytes);
      this.catchupFenceBytes = fenceBytes;
      this.lastCatchupNudgeAt = Date.now();
    }
    await this.rwQuery("FLUSH");
    const { rows } = await db.query<{
      flushed_lsn: string | null;
      flushed_bytes: string | null;
      lost: boolean;
    }>(
      `SELECT confirmed_flush_lsn::text AS flushed_lsn,
              trunc(confirmed_flush_lsn - '0/0'::pg_lsn)::text AS flushed_bytes,
              wal_status = 'lost' AS lost
         FROM pg_replication_slots
        WHERE slot_name = $1`,
      [this.sharedSlot],
    );
    if (rows.length !== 1 || rows[0].lost) {
      throw new Error(
        `native replication slot unavailable: ${this.sharedSlot}`,
      );
    }
    if (this.catchupEpoch !== epoch) {
      return { ready: false, observedBytes: null, progress: "stale" };
    }
    if (rows[0].flushed_lsn === null || rows[0].flushed_bytes === null) {
      return {
        ready: false,
        observedBytes: null,
        progress: `lsn:null/${fenceBytes}`,
      };
    }
    const rwBytes = await this.sourceOffsetBytes();
    if (this.catchupEpoch !== epoch) {
      return { ready: false, observedBytes: null, progress: "stale" };
    }
    const slotBytes = BigInt(rows[0].flushed_bytes);
    const effectiveBytes = rwBytes !== null && rwBytes > slotBytes
      ? rwBytes
      : slotBytes;
    const progress = `lsn:${effectiveBytes}/${fenceBytes}`;
    if (effectiveBytes < fenceBytes) {
      const now = Date.now();
      if (now - this.lastCatchupNudgeAt >= 2000) {
        this.lastCatchupNudgeAt = now;
        await db.query(
          "SELECT pg_logical_emit_message(true, 'duckstream_sync', '')",
        );
      }
      return { ready: false, observedBytes: effectiveBytes, progress };
    }
    await this.rwQuery("FLUSH");
    if (this.catchupEpoch !== epoch) {
      return { ready: false, observedBytes: null, progress: "stale" };
    }
    this.catchupFenceBytes = null;
    return { ready: true, observedBytes: effectiveBytes, progress };
  }

  async capture(): Promise<DeltaStep> {
    await this.check();
    await this.rwQuery("FLUSH");
    const names = Object.keys(this.program.outputs);
    const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
    const payloads = (selected?: string) =>
      names.map((name) => {
        const fields = [
          { name: "__partition", type: "VARCHAR" },
          ...this.program.outputs[name].fields,
        ];
        const value = name === selected
          ? `jsonb_build_object(${
            fields.flatMap((field) => [
              literal(field.name),
              field.type === "TIMESTAMP" || field.type === "BIGINT"
                ? `CAST(${sqlIdentifier(field.name)} AS VARCHAR)`
                : sqlIdentifier(field.name),
            ]).join(",")
          })`
          : "NULL::jsonb";
        return `${value} AS ${sqlIdentifier(name)}`;
      }).join(",");
    const queries = names.map((name) =>
      `SELECT __rw_mult AS __weight,NULL::varchar AS __invalid,${
        payloads(name)
      } FROM pending_${name}`
    );
    for (const name of Object.keys(this.program.incremental.checks ?? {})) {
      queries.push(
        `SELECT CAST(0 AS BIGINT) AS __weight,${
          literal(name)
        } AS __invalid,${payloads()} FROM (SELECT 1 FROM invalid_${name} LIMIT 1) __chk`,
      );
    }
    if (queries.length === 0) return {};
    const captured = await this.rwQuery(queries.join(" UNION ALL "));
    const invalid = captured.find((row) => row.__invalid !== null);
    if (invalid) throw new Error(`invalid native input: ${invalid.__invalid}`);
    const result: DeltaStep = {};
    for (const name of names) {
      const fields = [
        { name: "__partition", type: "VARCHAR" },
        ...this.program.outputs[name].fields,
      ];
      result[name] = captured.filter((row) => row[name] !== null).map((
        row,
      ) => {
        const weight = Number(row.__weight);
        if (!Number.isSafeInteger(weight) || weight === 0) {
          throw new Error("invalid native capture weight");
        }
        return {
          row: normalizeRows([row[name] as Row], fields, true)[0],
          weight,
        };
      });
      this.metrics.deltaRows += result[name].length;
    }
    this.metrics.captures++;
    return result;
  }

  private outputSchema(name: string) {
    const outputFields = [
      { name: "__partition", type: "VARCHAR" },
      ...this.program.outputs[name].fields,
    ];
    const rowKey = (row: Row) =>
      JSON.stringify(
        outputFields.map((f) => {
          const val = row[f.name] ?? null;
          return Object.is(val, -0) ? 0 : val;
        }),
      );
    const cols = [
      "__key",
      "__rw_mult",
      ...outputFields.map((f) => sqlIdentifier(f.name)),
    ].join(",");
    const formatTuple = (key: string, mult: number, row: Row) =>
      `(${
        [
          sqlLiteral(key, "VARCHAR"),
          String(mult),
          ...outputFields.map((f) => sqlLiteral(row[f.name], f.type)),
        ].join(",")
      })`;
    return { rowKey, cols, formatTuple };
  }

  private async seedBaseline(name: string, rows: readonly Row[]) {
    if (rows.length === 0) return;
    const { rowKey, cols, formatTuple } = this.outputSchema(name);
    const counts = new Map<string, { row: Row; count: number }>();
    for (const row of rows) {
      const key = rowKey(row);
      const prior = counts.get(key);
      if (prior) prior.count++;
      else counts.set(key, { row, count: 1 });
    }
    const chunkSize = 2500;
    let batch: string[] = [];
    for (const [key, { row, count }] of counts) {
      batch.push(formatTuple(key, count, row));
      if (batch.length >= chunkSize) {
        await this.rwQuery(
          `INSERT INTO captured_${name} (${cols}) VALUES ${batch.join(",")}`,
        );
        batch = [];
      }
    }
    if (batch.length > 0) {
      await this.rwQuery(
        `INSERT INTO captured_${name} (${cols}) VALUES ${batch.join(",")}`,
      );
    }
    this.capturedNonEmpty.add(name);
  }

  private async ingress(
    name: string,
    changes: readonly { row: Row; weight: number }[],
  ) {
    if (changes.length === 0) return;
    const { rowKey, cols, formatTuple } = this.outputSchema(name);
    const aggregated = new Map<string, { row: Row; delta: number }>();
    for (const { row, weight } of changes) {
      if (!Number.isSafeInteger(weight) || weight === 0) {
        throw new Error("invalid native capture weight");
      }
      const key = rowKey(row);
      const prior = aggregated.get(key);
      const delta = (prior?.delta ?? 0) + weight;
      if (!Number.isSafeInteger(delta)) {
        throw new Error("native capture weight overflow");
      }
      aggregated.set(key, { row, delta });
    }
    const activeKeys = [...aggregated.entries()]
      .filter(([, v]) => v.delta !== 0)
      .map(([k]) => k);
    if (activeKeys.length === 0) return;
    const chunkSize = 2500;
    const priorCounts = new Map<string, number>();
    if (this.capturedNonEmpty.has(name)) {
      for (let i = 0; i < activeKeys.length; i += chunkSize) {
        const chunk = activeKeys.slice(i, i + chunkSize).map((k) =>
          sqlLiteral(k, "VARCHAR")
        ).join(",");
        const existing = await this.rwQuery<{
          __key: string;
          __rw_mult: number | string;
        }>(
          `SELECT __key, __rw_mult FROM captured_${name} WHERE __key IN (${chunk})`,
        );
        for (const row of existing) {
          priorCounts.set(row.__key, Number(row.__rw_mult));
        }
      }
    }
    const deletes: string[] = [];
    const inserts: [string, number, Row][] = [];
    for (const key of activeKeys) {
      const { row, delta } = aggregated.get(key)!;
      const prev = priorCounts.get(key) ?? 0;
      const next = prev + delta;
      if (!Number.isSafeInteger(next) || next < 0) {
        throw new Error(`negative captured multiplicity for ${name}`);
      }
      if (prev > 0) deletes.push(sqlLiteral(key, "VARCHAR"));
      if (next > 0) inserts.push([key, next, row]);
    }
    for (let i = 0; i < deletes.length; i += chunkSize) {
      const chunk = deletes.slice(i, i + chunkSize).join(",");
      await this.rwQuery(
        `DELETE FROM captured_${name} WHERE __key IN (${chunk})`,
      );
    }
    for (let i = 0; i < inserts.length; i += chunkSize) {
      const chunk = inserts.slice(i, i + chunkSize).map(([k, m, r]) =>
        formatTuple(k, m, r)
      ).join(",");
      await this.rwQuery(
        `INSERT INTO captured_${name} (${cols}) VALUES ${chunk}`,
      );
    }
    if (inserts.length > 0) this.capturedNonEmpty.add(name);
  }

  async acknowledge(id: string, delta: DeltaStep) {
    if (this.acknowledged.has(id)) return;
    try {
      for (const [name, rows] of Object.entries(delta)) {
        await this.ingress(name, rows);
      }
      await this.rwQuery("DELETE FROM __ack_state WHERE id = 1");
      await this.rwQuery(
        `INSERT INTO __ack_state (id, capture_id) VALUES (1, ${
          sqlLiteral(id, "VARCHAR")
        })`,
      );
      await this.rwQuery("FLUSH");
      this.acknowledged = new Set([id]);
    } catch (error) {
      this.poisoned = true;
      throw error;
    }
  }
}
