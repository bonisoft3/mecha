import { assertEquals, assertThrows } from "@std/assert";
import { DuckDBInstance } from "@duckdb/node-api";
import { batchFault, fault, validate } from "./event.ts";

const event = (over: Record<string, unknown> = {}) => ({
  message_id: "0b7e6f0e-4a8e-4f7e-9c1e-2f1d0a3b4c5d",
  type: "page",
  name: "/decks",
  anonymous_id: "guest-1",
  user_id: null,
  at: "2026-11-27T12:00:00.000-03:00",
  properties: {},
  ...over,
});

// Every `at` fault() takes, DuckDB's TIMESTAMPTZ takes: an event the writer
// keeps is one its INSERT commits. Second 60 once passed the decoder and
// failed the whole merged batch in DuckDB. An offset stops at ±15:59, where
// Postgres, which holds DuckLake's inlined rows, stops (MAX_TZDISP_HOUR).
const TAKEN = ["2026-11-27T12:00:00Z", "1000-01-01T00:00:00Z", "2026-11-27T12:00:00.123456789+05:30", "2024-02-29T23:59:59-15:59"];
const REFUSED = [
  "2026-11-27T12:00:60Z",
  "0050-01-01T00:00:00Z",
  "0999-01-01T00:00:00Z",
  "2026-11-27T12:00:00.1234567891Z",
  "2026-02-29T00:00:00Z",
  "2026-11-27T24:00:00Z",
  "2026-11-27T12:00:00+24:00",
  "2026-11-27T12:00:00+16:00",
  "2026-11-27T12:00:00-23:59",
  "2026-11-27t12:00:00z",
];

Deno.test("an event's time is taken by fault() exactly where DuckDB's TIMESTAMPTZ takes it, within years from 1000", async () => {
  const con = await (await DuckDBInstance.create(":memory:")).connect();
  for (const at of TAKEN) {
    assertEquals(fault(event({ at }), "e"), undefined, at);
    await con.run("SELECT $1::TIMESTAMPTZ", [at]);
  }
  for (const at of REFUSED) assertEquals(fault(event({ at }), "e"), "e.at must be RFC 3339 with an offset", at);
});

// Postgres text holds no NUL, so a NUL in a string column failed the INSERT of
// every event merged into its batch once DuckLake inlined it into the catalog.
Deno.test("a string with a NUL is refused", () => {
  for (const key of ["name", "anonymous_id", "user_id"]) {
    assertEquals(fault(event({ [key]: "x\u0000y" }), "e"), `e.${key} must be ${key === "user_id" ? "a non-empty string without NUL or null" : "a non-empty string without NUL"}`);
  }
});

Deno.test("each fault names the first bad field, and validate() throws it", () => {
  assertEquals(batchFault({ batch: [event()] }), undefined);
  assertEquals(batchFault({ batch: [event(), event()] }, 1), "a batch holds at most 1 events");
  for (const body of [[event()], { batch: [] }, { batch: [event()], extra: 1 }]) {
    assertEquals(batchFault(body), "body must be {batch: [event, ...]} with at least one event");
  }
  assertEquals(fault(event({ message_id: "x" }), "batch[1]"), "batch[1].message_id must be a UUID");
  assertEquals(fault({ ...event(), context: {} }, "batch[0]"), "batch[0].context is not a field of an event");
  const { user_id: _, ...absent } = event();
  assertEquals(fault(absent, "batch[0]"), "batch[0].user_id must be a non-empty string without NUL or null");
  assertThrows(() => validate({ batch: [event(), event({ type: "identify" })] }), Error, `batch[1].type must be "page" or "track"`);
  assertEquals(validate({ batch: [event()] }).length, 1);
});
