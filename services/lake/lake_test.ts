import { assertEquals, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { pgTest, postgres } from "../compute/pg-test.ts";
import { CatalogUnavailable, duckdb, Lake } from "./lake.ts";
import { config, handler, maintainEvery } from "./main.ts";

const event = (over: Record<string, unknown> = {}) => ({
  message_id: crypto.randomUUID(),
  type: "page",
  name: "home",
  anonymous_id: "guest-1",
  user_id: null,
  at: "2026-11-27T10:00:00.250-03:00",
  properties: { path: "/" },
  ...over,
});

const post = (serve: (req: Request) => Promise<Response>, body: unknown) =>
  serve(new Request("http://lake:8700/batch", { method: "POST", body: JSON.stringify(body) }));

/** A fresh `lake` database on a throwaway Postgres, as libpq conninfo. */
async function catalog() {
  const pg = await postgres();
  const url = new URL(pg.url);
  const { success, stderr } = await new Deno.Command("createdb", {
    args: ["-h", url.hostname, "-p", url.port, "-U", "postgres", "lake"],
    stdout: "null",
    stderr: "piped",
  }).output();
  if (!success) throw new Error(new TextDecoder().decode(stderr));
  return { pg, conninfo: `host=${url.hostname} port=${url.port} user=postgres dbname=lake` };
}

/** A second DuckDB, as a reader such as Rill attaches the same lake. */
async function reader(conninfo: string, data: string) {
  const con = await (await duckdb()).connect();
  await con.run("LOAD postgres; LOAD ducklake");
  await con.run(`ATTACH 'ducklake:postgres:${conninfo}' AS other (DATA_PATH '${data}/', READ_ONLY)`);
  return con;
}

pgTest("a committed batch is read back by a second DuckDB attaching the same catalog", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  const page = event();
  const track = event({ type: "track", name: "signup", user_id: "person-1", properties: { plan: { tier: 2 } } });
  const res = await post(handler(lake), { batch: [page, track] });
  assertEquals(res.status, 204);
  const rows = (await (await reader(conninfo, data)).runAndReadAll(
    `SELECT message_id, type, name, anonymous_id, user_id, epoch_ms("at") AS at, properties::VARCHAR AS properties,
            received_at IS NOT NULL AS received
       FROM other.events ORDER BY type`,
  )).getRowObjectsJson();
  assertEquals(rows, [
    { ...page, at: String(Date.parse(page.at)), properties: '{"path":"/"}', received: true },
    { ...track, at: String(Date.parse(page.at)), properties: '{"plan":{"tier":2}}', received: true },
  ]);
});

pgTest("an audit acknowledges one durable row even if its sender retries a lost response", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  const send = (body: unknown) => handler(lake)(new Request("http://lake/audit", { method: "POST", body: JSON.stringify(body) }));
  const audit = event({ type: "track", name: "flag_override", flags: { banner: "blue" } });
  assertEquals((await send({})).status, 400);
  assertEquals((await send(audit)).status, 204);
  assertEquals((await send(audit)).status, 204);
  const con = await reader(conninfo, data);
  try {
    assertEquals((await con.runAndReadAll("SELECT message_id, flags->>'banner' FROM other.events")).getRows(), [[audit.message_id, "blue"]]);
  } finally { con.closeSync(); }
});

// Vector merges up to 1000 events from many requests into one batch and does
// not retry a 400: refusing the whole batch for one event that slipped past
// the decoder discarded everyone's events with it.
pgTest("a batch with invalid events commits the valid ones and logs each one dropped", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  const logged: unknown[][] = [];
  const { message_id: _id, ...missing } = event();
  const kept = [event(), event({ type: "track", name: "signup" })];
  const res = await post(handler(lake, (...line) => logged.push(line)), {
    batch: [kept[0], missing, event({ at: "2026-11-27T12:00:60Z" }), kept[1], event({ at: "0050-01-01T00:00:00Z" })],
  });
  assertEquals(res.status, 204);
  const ids = (await (await reader(conninfo, data)).runAndReadAll("SELECT message_id FROM other.events ORDER BY name"))
    .getRowObjects().map((r) => r.message_id);
  assertEquals(ids, [kept[0].message_id, kept[1].message_id]);
  assertEquals(logged.length, 1);
  const line = logged[0].join(" ");
  assertMatch(line, /dropped 3 of 5 events/);
  assertMatch(line, /batch\[1\]\.message_id/);
  assertMatch(line, /batch\[2\]\.at/);
  assertMatch(line, /batch\[4\]\.at/);
});

// Vector retries a batch whose response it never saw: the lake keeps both
// copies, and every reader deduplicates by message_id.
pgTest("a batch delivered twice lands twice", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  const batch = [event()];
  assertEquals((await post(handler(lake), { batch })).status, 204);
  assertEquals((await post(handler(lake), { batch })).status, 204);
  const count = (await (await reader(conninfo, data)).runAndReadAll(
    `SELECT count(*)::INTEGER AS n FROM other.events WHERE message_id = '${batch[0].message_id}'`,
  )).getRowObjects();
  assertEquals(count, [{ n: 2 }]);
});

// A week of small batches would otherwise be a catalog of inlined rows and
// thousands of tiny files.
pgTest("maintenance leaves every row in one Parquet file and none inlined", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  for (let i = 0; i < 3; i++) {
    assertEquals((await post(handler(lake), { batch: [event(), event()] })).status, 204);
    await lake.maintain(86_400);
  }
  const con = await reader(conninfo, data);
  const files = (await con.runAndReadAll("SELECT data_file FROM ducklake_list_files('other', 'events')"))
    .getRowObjects().map((r) => String(r.data_file));
  assertEquals(files.length, 1);
  assertMatch(files[0], /\.parquet$/);
  const inFiles = (await con.runAndReadAll(`SELECT count(*)::INTEGER AS n FROM read_parquet('${files[0]}')`))
    .getRowObjects();
  assertEquals(inFiles, [{ n: 6 }]);
});

// The writer cannot outlive its catalog: one re-open, then the process ends
// and the orchestrator restarts it, rather than answering 503 forever.
pgTest("a batch with the catalog gone is a 503, and a failed re-open ends the writer", async () => {
  const { pg, conninfo } = await catalog();
  const data = await Deno.makeTempDir();
  const died: unknown[] = [];
  await using lake = await Lake.open(conninfo, data, (cause) => died.push(cause));
  await pg[Symbol.asyncDispose]();
  const res = await post(handler(lake), { batch: [event()] });
  assertEquals(res.status, 503);
  assertEquals(await res.text(), "catalog unavailable");
  assertEquals(died.length, 1);
  assertMatch(String((died[0] as AggregateError).errors[1]), /Postgres/);
});

pgTest("health asks the catalog, and answers 503 once it is gone", async () => {
  const { pg, conninfo } = await catalog();
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data, () => {});
  assertEquals((await handler(lake)(new Request("http://lake:8700/health"))).status, 200);
  await pg[Symbol.asyncDispose]();
  assertEquals((await handler(lake)(new Request("http://lake:8700/health"))).status, 503);
});

// Kubernetes takes a writer whose readiness fails out of the Service, so no
// batch reaches it to re-open the lake: health must recover with no batch.
pgTest("after the catalog restarts, health recovers by itself, at most after one 503", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  const died: unknown[] = [];
  await using lake = await Lake.open(conninfo, data, (cause) => died.push(cause));
  const health = () => handler(lake)(new Request("http://lake:8700/health"));
  assertEquals((await health()).status, 200);
  await pg.restart();
  const first = await health();
  const statuses = [first.status];
  if (first.status === 503) statuses.push((await health()).status);
  assertEquals(statuses.at(-1), 200);
  assertEquals(died, []);
});

// A catalog restart drops the writer's connections; the writer must not stay
// on dead ones once Postgres is back.
pgTest("after the catalog restarts, the next batch lands, at most after one 503", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  const died: unknown[] = [];
  await using lake = await Lake.open(conninfo, data, (cause) => died.push(cause));
  assertEquals((await post(handler(lake), { batch: [event()] })).status, 204);
  await pg.restart();
  const first = await post(handler(lake), { batch: [event()] });
  const statuses = [first.status];
  if (first.status === 503) statuses.push((await post(handler(lake), { batch: [event()] })).status);
  assertEquals(statuses.at(-1), 204, JSON.stringify(statuses));
  assertEquals(died, []);
  const count = (await (await reader(conninfo, data)).runAndReadAll("SELECT count(*)::INTEGER AS n FROM other.events"))
    .getRowObjects();
  assertEquals(count, [{ n: 2 }]);
});

// Merging keeps the files it replaced for the snapshots that still name them;
// without expiry and cleanup the volume only grows.
pgTest("maintenance past the retention deletes superseded Parquet from disk", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  await using lake = await Lake.open(conninfo, data);
  for (let i = 0; i < 3; i++) {
    assertEquals((await post(handler(lake), { batch: [event()] })).status, 204);
    await lake.maintain(86_400);
  }
  const onDisk = async () => {
    const names: string[] = [];
    for await (const e of Deno.readDir(`${data}/main/events`)) names.push(`${data}/main/events/${e.name}`);
    return names.sort();
  };
  const listed = async () =>
    (await (await reader(conninfo, data)).runAndReadAll("SELECT data_file FROM ducklake_list_files('other', 'events')"))
      .getRowObjects().map((r) => String(r.data_file)).sort();
  assertEquals((await onDisk()).length > (await listed()).length, true);
  await lake.maintain(0);
  assertEquals(await onDisk(), await listed());
  const count = (await (await reader(conninfo, data)).runAndReadAll("SELECT count(*)::INTEGER AS n FROM other.events"))
    .getRowObjects();
  assertEquals(count, [{ n: 3 }]);
});

Deno.test("a body that is not a batch is a 400 naming what is wrong", async () => {
  const lake = { insert: () => Promise.reject(new Error("unreached")) } as unknown as Lake;
  for (const body of [[event()], { batch: [] }, { batch: [event()], extra: 1 }, { batch: {} }]) {
    const res = await post(handler(lake), body);
    assertEquals(res.status, 400, JSON.stringify(body));
    assertMatch(await res.text(), /body must be \{batch/);
  }
  const notJson = await handler(lake)(new Request("http://lake:8700/batch", { method: "POST", body: "{" }));
  assertEquals(notJson.status, 400);
});

Deno.test("a batch of nothing but invalid events writes nothing and is answered 204", async () => {
  const lake = { insert: () => Promise.reject(new Error("unreached")) } as unknown as Lake;
  const logged: unknown[][] = [];
  const cases: [Record<string, unknown>, RegExp][] = [
    [event({ message_id: "not-a-uuid" }), /batch\[0\]\.message_id/],
    [event({ type: "identify" }), /batch\[1\]\.type/],
    [event({ name: "" }), /batch\[2\]\.name/],
    [event({ anonymous_id: 7 }), /batch\[3\]\.anonymous_id/],
    [event({ user_id: undefined }), /batch\[4\]\.user_id/],
    [event({ at: "2026-11-27T10:00:00" }), /batch\[5\]\.at/],
    [event({ at: "2026-02-31T10:00:00Z" }), /batch\[6\]\.at/],
    [event({ at: "2026-11-27T24:00:00Z" }), /batch\[7\]\.at/],
    [event({ properties: [] }), /batch\[8\]\.properties/],
    [event({ extra: 1 }), /batch\[9\]\.extra/],
  ];
  const res = await post(handler(lake, (...line) => logged.push(line)), { batch: cases.map(([e]) => e) });
  assertEquals(res.status, 204);
  assertEquals(logged.length, 1);
  assertMatch(logged[0].join(" "), /dropped 10 of 10 events/);
  for (const [, field] of cases) assertMatch(logged[0].join(" "), field);
});

Deno.test("health answers 200 while the catalog answers; anything else is a 404", async () => {
  const lake = { healthy: () => Promise.resolve(true) } as unknown as Lake;
  assertEquals((await handler(lake)(new Request("http://lake:8700/health"))).status, 200);
  assertEquals((await handler(lake)(new Request("http://lake:8700/batch"))).status, 404);
  assertEquals((await handler(lake)(new Request("http://lake:8700/", { method: "POST" }))).status, 404);
});

Deno.test("the service refuses to start without its catalog, data path, maintenance period and retention", () => {
  const env = { LAKE_CATALOG: "dbname=lake", LAKE_DATA: "/lake/data", LAKE_MAINTAIN_EVERY: "300", LAKE_RETAIN_SNAPSHOTS: "86400" };
  const want = { catalog: "dbname=lake", data: "/lake/data", maintainEveryMs: 300_000, retainSeconds: 86_400 };
  assertEquals(config(env), want);
  assertEquals(config({ ...env, LAKE_DATA: "/lake/data//" }), want);
  assertEquals(config({ ...env, LAKE_RETAIN_SNAPSHOTS: "0" }).retainSeconds, 0);
  for (const name of Object.keys(env)) {
    assertThrows(() => config({ ...env, [name]: undefined }), Error, name);
  }
  for (const every of ["0", "-5", "1.5", "5m", ""]) {
    assertThrows(() => config({ ...env, LAKE_MAINTAIN_EVERY: every }), Error, "LAKE_MAINTAIN_EVERY");
  }
  for (const retain of ["-1", "1.5", "1d", ""]) {
    assertThrows(() => config({ ...env, LAKE_RETAIN_SNAPSHOTS: retain }), Error, "LAKE_RETAIN_SNAPSHOTS");
  }
  assertThrows(() => config({ ...env, LAKE_DATA: "/" }), Error, "LAKE_DATA");
});

// Maintenance runs on a timer, off the request path: a catalog that is down
// for a moment is retried by the next run, as Vector retries a 503. Any other
// failure is the writer's own and ends it; logging every error forever left a
// writer that took events while its storage grew unmaintained.
Deno.test("a scheduled maintenance that meets an unavailable catalog is logged and the next run retries", async () => {
  const runs: string[] = [];
  const logged: unknown[] = [];
  let fail = true;
  const done = Promise.withResolvers<void>();
  const task = () => {
    runs.push(fail ? "fail" : "ok");
    if (fail) {
      fail = false;
      return Promise.reject(new CatalogUnavailable("IO Error: catalog unreachable"));
    }
    done.resolve();
    return Promise.resolve();
  };
  using _ = maintainEvery(task, 5, (...args: unknown[]) => logged.push(...args), () => {});
  await done.promise;
  assertEquals(runs.slice(0, 2), ["fail", "ok"]);
  assertMatch(String(logged.join(" ")), /catalog unreachable/);
});

Deno.test("any other failure of a scheduled maintenance ends the writer, and no run follows", async () => {
  let runs = 0;
  const died = Promise.withResolvers<unknown>();
  const task = () => {
    runs++;
    return Promise.reject(new Error("Binder Error: no function ducklake_flush_inlined_data"));
  };
  using _ = maintainEvery(task, 5, () => {}, died.resolve);
  assertMatch(String(await died.promise), /Binder Error/);
  await new Promise((r) => setTimeout(r, 30));
  assertEquals(runs, 1);
});

pgTest("the lake refuses to open on a catalog it cannot reach", async () => {
  const data = await Deno.makeTempDir();
  await assertRejects(() => Lake.open("host=localhost port=1 user=postgres dbname=lake", data), Error, "Postgres");
});

// The appliance kept PGDATA on a named volume and the Parquet in the
// container's own layer: a recreated container opened a catalog whose files
// were gone, and every read of the lake failed.
pgTest("the lake refuses to open when the catalog names data files missing under LAKE_DATA", async () => {
  const { pg, conninfo } = await catalog();
  await using _ = pg;
  const data = await Deno.makeTempDir();
  {
    await using lake = await Lake.open(conninfo, data);
    assertEquals((await post(handler(lake), { batch: [event(), event()] })).status, 204);
    await lake.maintain(86_400);
  }
  const kept = `${data}.kept`;
  await Deno.rename(data, kept);
  await Deno.mkdir(data);
  await assertRejects(() => Lake.open(conninfo, data), Error, `missing under ${data}`);
  await Deno.remove(data);
  await Deno.rename(kept, data);
  await using reopened = await Lake.open(conninfo, data);
  assertEquals(await reopened.healthy(), true);
});
