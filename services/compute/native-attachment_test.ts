import { assertEquals, assertRejects } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { NativeRuntime } from "./native-runtime.ts";
import { NativeRisingWave } from "./native-risingwave.ts";
import {
  CARRIER_SCHEMA,
  carrierName,
  type IncrementalProgram,
  nativeSql,
  SHARED_RW_SOURCE,
  sharedRwSchema,
  sharedSourceSql,
} from "./native-sources.ts";
import type { RisingWaveSqlSession } from "./risingwave.ts";

async function fixture(withInput = false) {
  const version = "a".repeat(64);
  const uri = "postgres://user:do-not-log@database/app";
  const program: IncrementalProgram = {
    sql: withInput ? "CREATE TABLE probe(id VARCHAR);" : "",
    inputs: withInput
      ? {
        probe: {
          query: "SELECT id FROM items",
          fields: [{ name: "id", type: "VARCHAR" }],
        },
      }
      : {},
    outputs: {},
    incremental: {
      inputs: withInput
        ? { probe: { table: "items", projection: "id" } }
        : {},
      outputs: {},
    },
  };
  const carrier = withInput
    ? carrierName(
      program.incremental.inputs.probe,
      program.inputs.probe.fields,
    )
    : undefined;
  const dbSharedSchema = sharedRwSchema(uri);
  const sql = nativeSql(program, withInput ? dbSharedSchema : false);
  const sha256 = async (text: string) =>
    [
      ...new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
      ),
    ].map((x) => x.toString(16).padStart(2, "0")).join("");
  const hash = await sha256(sql);
  const sourceHash = await sha256(
    sharedSourceSql({ uri, slot: "slot", publication: "pub" }),
  );
  const state = {
    epoch: true,
    hash,
    rwSchema: dbSharedSchema,
    cdcTable: withInput,
    sourceHash,
    pendingView: true,
    sharedSource: true,
    ack: "capture",
    ddl: false,
    closed: 0,
    failure: false,
    slotLost: false,
    carrierTriggersPresent: withInput ? 1 : 0,
    carrierOidMatched: withInput ? 1 : 0,
    refsPresent: false,
    unusedCarriers: [] as { carrier: string; source_table: string }[],
    pgQueries: [] as string[],
    queries: [] as string[],
  };
  const client = {
    query(sql: string) {
      state.pgQueries.push(sql);
      if (sql.includes("FROM compute.native_carriers c")) {
        return Promise.resolve({ rows: state.unusedCarriers });
      }
      if (sql.includes("to_regnamespace($1)")) {
        return Promise.resolve({ rows: [{ present: true }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query(sql: string) {
      if (sql.includes("to_regclass('compute.native_epoch')")) {
        return Promise.resolve({ rows: [{ present: state.epoch }] });
      }
      if (sql.startsWith("SELECT publications")) {
        return Promise.resolve({
          rows: [{
            publications: withInput ? ["pub"] : [],
            slots: withInput ? ["slot"] : [],
            source_schema: CARRIER_SCHEMA,
            pipeline_url: "http://rw:4566/pipelines/probe",
            sql_hash: state.hash,
            rw_schema: state.rwSchema,
          }],
        });
      }
      if (sql.includes("AS schema_present")) {
        return Promise.resolve({
          rows: [{
            schema_present: true,
            publication_present: true,
            slot_present: true,
            slot_flushed: true,
            slot_lost: state.slotLost,
            carriers_present: withInput ? 1 : 0,
            carrier_triggers_present: state.carrierTriggersPresent,
            carriers_table_present: withInput,
            cdc_table_present: state.cdcTable,
          }],
        });
      }
      if (sql.includes("AS matched")) {
        return Promise.resolve({ rows: [{ matched: state.carrierOidMatched }] });
      }
      if (sql.includes("to_regclass('compute.native_carrier_refs')")) {
        return Promise.resolve({ rows: [{ present: state.refsPresent }] });
      }
      if (sql.includes("FROM compute.native_cdc")) {
        return Promise.resolve({
          rows: [{
            publication: "pub",
            slot: "slot",
            endpoint: "http://rw:4566",
            source_hash: state.sourceHash,
          }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
  } as unknown as pg.Pool;
  const session = {
    query(sql: string) {
      return Promise.resolve().then(() => {
        state.queries.push(sql);
        if (state.failure) throw new Error("catalog unavailable");
        if (sql.includes("rw_schemas")) {
          return {
            rows: [{ id: sql.includes(dbSharedSchema) ? 9 : 7 }],
          };
        }
        if (sql.includes("rw_ddl_progress")) {
          assertEquals(
            sql.includes(
              withInput
                ? "r.schema_id IN (7, 9) OR r.id IS NULL"
                : "r.schema_id=7 OR r.id IS NULL",
            ),
            true,
          );
          return { rows: state.ddl ? [{ ddl_id: 12 }] : [] };
        }
        if (sql.includes("rw_sources")) {
          return {
            rows: state.sharedSource ? [{ name: SHARED_RW_SOURCE }] : [],
          };
        }
        if (sql.includes("rw_tables") && sql.includes("schema_id = 9")) {
          return { rows: carrier ? [{ name: carrier }] : [] };
        }
        if (sql.includes("rw_tables")) {
          return { rows: [{ name: "__ack_state" }] };
        }
        if (sql.includes("rw_materialized_views")) {
          return { rows: state.pendingView ? [{ name: "__pending" }] : [] };
        }
        if (sql.includes("SELECT capture_id")) {
          return { rows: [{ capture_id: state.ack }] };
        }
        return { rows: [] };
      });
    },
    end() {
      state.closed++;
      return Promise.resolve();
    },
  } as RisingWaveSqlSession;
  return {
    state,
    db,
    engine: new NativeRisingWave(
      "http://rw:4566",
      "probe",
      program,
      version,
      uri,
      () => Promise.resolve(session),
    ),
  };
}

Deno.test("reattachment diagnoses persisted state rejection and closes rejected sessions", async () => {
  for (
    const [key, value, withInput, expected] of [
      ["epoch", false, false, { attached: false, reason: "epoch_table_missing" }],
      ["hash", "changed", false, { attached: false, reason: "sql_changed" }],
      ["rwSchema", "rw__cdc_0000000000000000", false, { attached: false, reason: "shared_schema_changed" }],
      ["cdcTable", false, true, { attached: false, reason: "cdc_ownership_mismatch" }],
      ["sourceHash", "rotated", true, { attached: false, reason: "source_config_changed" }],
      [
        "pendingView",
        false,
        false,
        { attached: false, reason: "view_missing", object: "__pending" },
      ],
      [
        "sharedSource",
        false,
        true,
        {
          attached: false,
          reason: "source_missing",
          object: SHARED_RW_SOURCE,
        },
      ],
      ["ack", "different", false, { attached: false, reason: "capture_ack_mismatch" }],
      ["ddl", true, false, { attached: false, reason: "ddl_in_progress" }],
    ] as const
  ) {
    const { state, db, engine } = await fixture(withInput);
    Object.assign(state, { [key]: value });
    const outcome = await engine.tryAttach(db, "capture");
    assertEquals(outcome, expected);
    assertEquals(JSON.stringify(outcome).includes("do-not-log"), false);
    assertEquals(
      state.closed,
      ["epoch", "hash", "rwSchema", "cdcTable", "sourceHash"].includes(key)
        ? 0
        : 1,
    );
  }
});

Deno.test("reattachment retains a valid session and never turns query failure into rebuild", async () => {
  const { state, db, engine } = await fixture(true);
  assertEquals(await engine.tryAttach(db, "capture"), { attached: true });
  assertEquals(state.closed, 0);
  await engine.close();
  assertEquals(state.closed, 1);
  state.failure = true;
  await assertRejects(
    () => engine.tryAttach(db, "capture"),
    Error,
    "catalog unavailable",
  );
  assertEquals(state.closed, 2);
});

Deno.test("lost WAL is diagnosed separately from a missing slot without exposing credentials", async () => {
  const { state, db, engine } = await fixture(true);
  state.slotLost = true;
  assertEquals(await engine.tryAttach(db, "capture"), {
    attached: false,
    reason: "slot_wal_lost",
  });
  assertEquals(state.queries, []);
});

Deno.test("missing or disabled carrier triggers reject warm attachment cleanly", async () => {
  const { state, db, engine } = await fixture(true);
  state.carrierTriggersPresent = 0;
  assertEquals(await engine.tryAttach(db, "capture"), {
    attached: false,
    reason: "carrier_trigger_missing",
  });
  assertEquals(state.queries, []);
});

Deno.test("recreated PostgreSQL carrier table rejects warm attachment cleanly", async () => {
  const { state, db, engine } = await fixture(true);
  state.carrierOidMatched = 0;
  assertEquals(await engine.tryAttach(db, "capture"), {
    attached: false,
    reason: "carrier_recreated",
  });
  assertEquals(state.queries, []);
});

Deno.test("successful warm attachment prunes abandoned carrier references and drops unreferenced carriers", async () => {
  const { state, db, engine } = await fixture(true);
  state.refsPresent = true;
  state.unusedCarriers = [
    { carrier: "c_deadbeef0123456789abcdef", source_table: "item" },
  ];
  assertEquals(await engine.tryAttach(db, "capture"), { attached: true });
  assertEquals(
    state.pgQueries.some((s) =>
      s.includes("DELETE FROM compute.native_carrier_refs")
    ),
    true,
  );
  assertEquals(
    state.pgQueries.some((s) =>
      s.includes('DROP TABLE IF EXISTS "duckstream_carriers"."c_deadbeef0123456789abcdef"')
    ),
    true,
  );
  assertEquals(
    state.queries.some((s) =>
      s.includes('"c_deadbeef0123456789abcdef"') && s.startsWith("DROP TABLE IF EXISTS")
    ),
    true,
  );
});

Deno.test("startup refuses to discard unfinished DDL and does not claim readiness", async () => {
  const version = "a".repeat(64);
  const db = {
    query(sql: string) {
      if (sql.startsWith("UPDATE compute.stream_partition")) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes("FROM compute.stream_state")) {
        return Promise.resolve({
          rows: [{ version, initialized: true, last_capture_id: "capture" }],
        });
      }
      throw new Error("must not load a reconstruction baseline");
    },
  } as unknown as pg.Pool;
  const runtime = new NativeRuntime(
    db,
    "http://unused.invalid",
    {
      name: "probe",
      to: [],
      calculate: () => Promise.resolve({}),
    },
    {
      sql: "",
      inputs: {},
      outputs: {},
      incremental: { inputs: {}, outputs: {} },
    },
    version,
    "postgres://unused.invalid/app",
    { role: "service" },
  );
  runtime.engine.tryAttach = () =>
    Promise.resolve({ attached: false, reason: "ddl_in_progress" });
  runtime.engine.initialize = () => {
    throw new Error("must not discard the running DDL");
  };
  await assertRejects(
    () => runtime.initialize(),
    Error,
    "refusing to discard reconstruction in progress",
  );
  assertEquals(runtime.initialization, undefined);
});
