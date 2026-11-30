import { assertEquals, assertRejects } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { NativeRuntime } from "./native-runtime.ts";
import { NativeRisingWave } from "./native-risingwave.ts";
import { nativeSql, sourceSchema, type IncrementalProgram } from "./native-sources.ts";
import type { RisingWaveSqlSession } from "./risingwave.ts";

async function fixture(withInput = false) {
  const version = "a".repeat(64);
  const uri = "postgres://user:do-not-log@database/app";
  const program: IncrementalProgram = { sql: withInput ? "CREATE TABLE probe(id VARCHAR);" : "", inputs: withInput ? { probe: { query: "SELECT id FROM items", fields: [{ name: "id", type: "VARCHAR" }] } } : {}, outputs: {}, incremental: { inputs: {}, outputs: {} } };
  const sql = nativeSql(program, withInput ? sourceSchema(version) : undefined, withInput ? { probe: "pub" } : undefined, withInput ? { uri, slot: "slot", publication: "pub" } : undefined);
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql)))].map(x => x.toString(16).padStart(2, "0")).join("");
  const state = { epoch: true, hash, subscription: true, ack: "capture", ddl: false, closed: 0, failure: false, slotLost: false, queries: [] as string[] };
  const db = { query(sql: string) {
    if (sql.includes("AS present")) return Promise.resolve({ rows: [{ present: state.epoch }] });
    if (sql.startsWith("SELECT publications")) return Promise.resolve({ rows: [{ publications: withInput ? ["pub"] : [], slots: withInput ? ["slot"] : [], source_schema: sourceSchema(version), pipeline_url: "http://rw:4566/pipelines/probe", sql_hash: state.hash }] });
    if (sql.includes("AS schema_present")) return Promise.resolve({ rows: [{ schema_present: true, publication_present: true, slot_present: true, slot_flushed: true, slot_lost: state.slotLost }] });
    return Promise.resolve({ rows: [] });
  } } as unknown as pg.Pool;
  const session = { query(sql: string) {
    return Promise.resolve().then(() => {
    state.queries.push(sql);
    if (state.failure) throw new Error("catalog unavailable");
    if (sql.includes("rw_schemas")) return { rows: [{ id: 7 }] };
    if (sql.includes("rw_ddl_progress")) {
      assertEquals(sql.includes("r.schema_id=7 OR r.id IS NULL"), true);
      return { rows: state.ddl ? [{ ddl_id: 12 }] : [] };
    }
    if (sql.includes("rw_tables")) return { rows: [{ name: "__ack_state" }, ...(withInput ? [{ name: "cdc_probe" }] : [])] };
    if (sql.includes("rw_materialized_views")) return { rows: [{ name: "__pending" }] };
    if (sql.includes("rw_subscriptions")) return { rows: state.subscription ? [{ name: "__readiness" }] : [] };
    if (sql.includes("SELECT capture_id")) return { rows: [{ capture_id: state.ack }] };
    return { rows: [] };
    });
  }, end() { state.closed++; return Promise.resolve(); } } as RisingWaveSqlSession;
  return { state, db, engine: new NativeRisingWave("http://rw:4566", "probe", program, version, uri, () => Promise.resolve(session)) };
}

Deno.test("reattachment diagnoses persisted state rejection and closes rejected sessions", async () => {
  for (const [key, value, expected] of [
    ["epoch", false, { attached: false, reason: "epoch_table_missing" }],
    ["hash", "changed", { attached: false, reason: "sql_changed" }],
    ["subscription", false, { attached: false, reason: "subscription_missing", object: "__readiness" }],
    ["ack", "different", { attached: false, reason: "capture_ack_mismatch" }],
    ["ddl", true, { attached: false, reason: "ddl_in_progress" }],
  ] as const) {
    const { state, db, engine } = await fixture();
    Object.assign(state, { [key]: value });
    const outcome = await engine.tryAttach(db, "capture");
    assertEquals(outcome, expected);
    assertEquals(JSON.stringify(outcome).includes("do-not-log"), false);
    assertEquals(state.closed, key === "epoch" || key === "hash" ? 0 : 1);
  }
});

Deno.test("reattachment retains a valid session and never turns query failure into rebuild", async () => {
  const { state, db, engine } = await fixture();
  assertEquals(await engine.tryAttach(db, "capture"), { attached: true });
  assertEquals(state.closed, 0);
  await engine.close();
  assertEquals(state.closed, 1);
  state.failure = true;
  await assertRejects(() => engine.tryAttach(db, "capture"), Error, "catalog unavailable");
  assertEquals(state.closed, 2);
});

Deno.test("lost WAL is diagnosed separately from a missing slot without exposing credentials", async () => {
  const { state, db, engine } = await fixture(true);
  state.slotLost = true;
  assertEquals(await engine.tryAttach(db, "capture"), { attached: false, reason: "slot_wal_lost" });
  assertEquals(state.queries, []);
});

Deno.test("startup refuses to discard unfinished DDL and does not claim readiness", async () => {
  const version = "a".repeat(64);
  const db = { query(sql: string) {
    if (sql.startsWith("UPDATE compute.stream_partition")) return Promise.resolve({ rows: [] });
    if (sql.includes("FROM compute.stream_state")) return Promise.resolve({ rows: [{ version, initialized: true, last_capture_id: "capture" }] });
    throw new Error("must not load a reconstruction baseline");
  } } as unknown as pg.Pool;
  const runtime = new NativeRuntime(db, "http://unused.invalid", {
    name: "probe", to: [], calculate: () => Promise.resolve({}),
  }, { sql: "", inputs: {}, outputs: {}, incremental: { inputs: {}, outputs: {} } }, version, "postgres://unused.invalid/app", { role: "service" });
  runtime.engine.tryAttach = () => Promise.resolve({ attached: false, reason: "ddl_in_progress" });
  runtime.engine.initialize = () => { throw new Error("must not discard the running DDL"); };
  await assertRejects(() => runtime.initialize(), Error, "refusing to discard reconstruction in progress");
  assertEquals(runtime.initialization, undefined);
});
