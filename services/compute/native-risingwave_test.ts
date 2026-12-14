import { assert, assertEquals, assertRejects } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { openNativeReadiness } from "./native-readiness.ts";
import {
  pipelineSchemaName,
  reconcileNativeResources,
} from "./native-cleanup.ts";
import { NativeRuntime } from "./native-runtime.ts";
import { type Batches, openBatches } from "./batches.ts";
import { NativeRisingWave } from "./native-risingwave.ts";
import { defaultRisingWaveConnect, type RisingWaveSqlSession } from "./risingwave.ts";
import {
  carrierName,
  type IncrementalProgram,
  installSources,
  SHARED_RW_SOURCE,
  sharedRwSchema,
  sharedSourceSql,
} from "./native-sources.ts";

const APP_SHARED_RW_SCHEMA = sharedRwSchema("postgres://postgres@database/app");

function bootstrapFixture(
  pollFn: (
    poll: number,
  ) => { flushed: boolean; counts: Record<string, number> },
  secondSource = false,
) {
  const originalNow = Date.now;
  let now = 0;
  let polls = 0;
  let registeredPipeline: unknown;
  const sourceNames = ["probe", ...(secondSource ? ["stuck"] : [])];
  const carrierByName = Object.fromEntries(
    sourceNames.map((name) => [
      name,
      carrierName(
        { table: "items", projection: `${name}_col AS id` },
        [{ name: "id", type: "VARCHAR" }],
      ),
    ]),
  );

  const client = {
    query: (sql: string, args?: unknown[]) => {
      if (sql.includes("INSERT INTO compute.native_epoch")) {
        registeredPipeline = args?.[4];
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 100 }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };

  let latestSnapshot = { flushed: false, counts: {} as Record<string, number> };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) => {
      if (sql.includes("pg_replication_slots")) {
        latestSnapshot = pollFn(++polls);
        return Promise.resolve({
          rows: [{ active: true, flushed: latestSnapshot.flushed }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
  } as unknown as pg.Pool;

  const session: RisingWaveSqlSession = {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
    ): Promise<{ rows: R[] }> {
      if (sql.includes("information_schema.schemata")) {
        return Promise.resolve({
          rows: [{ present: "rw_startup" }] as unknown as R[],
        });
      }
      for (const name of sourceNames) {
        const carrier = carrierByName[name];
        if (sql.includes(`FROM "${APP_SHARED_RW_SCHEMA}"."${carrier}"`)) {
          const n = latestSnapshot.counts[name] ?? 0;
          return Promise.resolve({ rows: [{ n }] as unknown as R[] });
        }
      }
      return Promise.resolve({ rows: [] });
    },
    end() {
      return Promise.resolve();
    },
  };

  Date.now = () => now;
  const program: IncrementalProgram = {
    sql:
      sourceNames.map((name) => `CREATE TABLE ${name}(id VARCHAR);\n`).join("") +
      "CREATE VIEW empty AS SELECT 1;",
    inputs: Object.fromEntries(
      sourceNames.map((name) => [
        name,
        {
          query: "SELECT id FROM items",
          fields: [{ name: "id", type: "VARCHAR" }],
        },
      ]),
    ),
    outputs: {},
    incremental: {
      inputs: Object.fromEntries(
        sourceNames.map((name) => [
          name,
          { table: "items", projection: `${name}_col AS id` },
        ]),
      ),
      outputs: {},
    },
  };
  const runtime = new NativeRisingWave(
    "http://risingwave:4566",
    "startup",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    () => Promise.resolve(session),
  );
  return {
    carrierByName,
    initialize: async () => {
      await runtime.initialize(db, {}, []);
      assertEquals(registeredPipeline, "http://risingwave:4566/pipelines/startup");
    },
    advance: (minutes: number) => {
      now += minutes * 60000;
    },
    [Symbol.dispose]() {
      Date.now = originalNow;
    },
  };
}

Deno.test("native bootstrap permits a progressing snapshot beyond ten minutes", async () => {
  using fake = bootstrapFixture((poll) => {
    fake.advance(4);
    return {
      flushed: true,
      counts: { probe: poll === 5 ? 100 : poll * 20 },
    };
  });
  await fake.initialize();
});

Deno.test("native bootstrap fails when neither ingestion nor the circuit advances", async () => {
  using fake = bootstrapFixture(() => {
    fake.advance(11);
    return { flushed: false, counts: { probe: 0 } };
  });
  await assertRejects(
    fake.initialize,
    Error,
    "native CDC bootstrap made no progress for ten minutes",
  );
});

Deno.test("progress on another source cannot hide a stalled bootstrap", async () => {
  using fake = bootstrapFixture((poll) => {
    fake.advance(4);
    return {
      flushed: true,
      counts: { probe: poll * 100, stuck: 0 },
    };
  }, true);
  await assertRejects(
    fake.initialize,
    Error,
    `native CDC bootstrap made no progress for ten minutes: ${fake.carrierByName.stuck}`,
  );
});

// Derived materialized views must wait for CDC table snapshots and captured_*
// seeding so multi-hundred-thousand-row backfills do not stall barriers or
// retract intermediate aggregates on every CDC batch.
Deno.test("native bootstrap finishes CDC snapshots and baseline ingress before creating derived views", async (t) => {
  const order: string[] = [];
  const queries: string[] = [];
  let countPolls = 0;
  const itemCarrier = carrierName(
    { table: "item", projection: "id" },
    [{ name: "id", type: "VARCHAR" }],
  );
  const client = {
    query: (sql: string) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 2 }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_replication_slots")
          ? [{ active: true, flushed: true }]
          : [],
      }),
  } as unknown as pg.Pool;
  const session: RisingWaveSqlSession = {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
    ): Promise<{ rows: R[] }> {
      queries.push(sql);
      if (sql.includes("information_schema.schemata")) {
        return Promise.resolve({
          rows: [{ present: "rw_ordered" }] as unknown as R[],
        });
      }
      if (
        sql.startsWith(
          `SELECT count(*)::int AS n FROM "${APP_SHARED_RW_SCHEMA}"."${itemCarrier}"`,
        )
      ) {
        const n = ++countPolls >= 2 ? 2 : 1;
        order.push(`poll:${n}`);
        return Promise.resolve({ rows: [{ n }] as unknown as R[] });
      }
      if (
        sql.startsWith("CREATE ") ||
        sql.startsWith("INSERT INTO captured_")
      ) {
        order.push(sql.split(/\s+/).slice(0, 3).join(" "));
      }
      return Promise.resolve({ rows: [] });
    },
    end: () => Promise.resolve(),
  };
  const program: IncrementalProgram = {
    sql: [
      "CREATE TABLE source_item(id VARCHAR);",
      "CREATE LOCAL VIEW local_items AS SELECT id FROM source_item;",
      "CREATE MATERIALIZED VIEW result_items AS SELECT id FROM local_items;",
    ].join("\n"),
    inputs: {
      source_item: {
        query: "SELECT id FROM item",
        fields: [{ name: "id", type: "VARCHAR" }],
      },
    },
    outputs: {
      items: {
        view: "result_items",
        fields: [{ name: "id", type: "VARCHAR" }],
      },
    },
    incremental: {
      inputs: { source_item: { table: "item", projection: "id" } },
      outputs: { items: { partitionQuery: "SELECT '' AS __partition, id FROM result_items" } },
    },
  };
  const runtime = new NativeRisingWave(
    "http://risingwave:4566",
    "ordered",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    () => Promise.resolve(session),
  );
  await runtime.initialize(db, { items: [{ __partition: "", id: "seed" }] }, []);
  assertEquals(order, [
    `CREATE SCHEMA "${APP_SHARED_RW_SCHEMA}"`,
    `CREATE SOURCE "${APP_SHARED_RW_SCHEMA}".${SHARED_RW_SOURCE}`,
    "CREATE SCHEMA \"rw_ordered\"",
    "CREATE TABLE __ack_state",
    "CREATE TABLE captured_items",
    "INSERT INTO captured_items",
    `CREATE TABLE "${APP_SHARED_RW_SCHEMA}"."${itemCarrier}"`,
    "poll:1",
    "poll:2",
    "CREATE VIEW source_item",
    "CREATE VIEW local_items",
    "CREATE MATERIALIZED VIEW",
    "CREATE VIEW stream_items",
    "CREATE MATERIALIZED VIEW",
    "CREATE MATERIALIZED VIEW",
  ]);
  await t.step("idle readiness observes committed output without forcing a global barrier", async () => {
    queries.length = 0;
    assertEquals(await runtime.pending(), false);
    assertEquals(queries, ['SELECT 1 AS pending FROM "rw_ordered".__pending WHERE n > 0']);
    assert(!queries.some((sql) => sql.includes("information_schema.schemata")));
    assert(!queries.includes("FLUSH"));
  });
  await t.step("capture still flushes before reading the output delta", async () => {
    queries.length = 0;
    assertEquals(await runtime.capture(), { items: [] });
    const flush = queries.indexOf("FLUSH");
    assert(flush >= 0);
    assert(flush < queries.findIndex((sql) => sql.includes("FROM pending_items")));
  });
});

Deno.test("native acknowledge casts DOUBLE literals from text to avoid RisingWave DECIMAL rounding", async () => {
  const executed: string[] = [];
  const client = {
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_control_system()")
          ? [{ owner_id: "1001:16384:app" }]
          : sql.includes("AS present")
          ? [{ present: false }]
          : [],
      }),
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  const session: RisingWaveSqlSession = {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
    ): Promise<{ rows: R[] }> {
      executed.push(sql);
      return Promise.resolve({ rows: [] });
    },
    end() {
      return Promise.resolve();
    },
  };
  const program: IncrementalProgram = {
    sql: "CREATE VIEW games AS SELECT '' AS id, 0.0::double precision AS away_off;",
    inputs: {},
    outputs: {
      games: {
        view: "games",
        fields: [
          { name: "id", type: "VARCHAR" },
          { name: "away_off", type: "DOUBLE" },
        ],
      },
    },
    incremental: {
      inputs: {},
      outputs: {
        games: { partitionQuery: "SELECT '' AS __partition, * FROM games" },
      },
    },
  };
  const runtime = new NativeRisingWave(
    "http://risingwave:4566",
    "chances",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    () => Promise.resolve(session),
  );
  await runtime.initialize(db, { games: [] }, []);
  await runtime.acknowledge("step-1", {
    games: [
      {
        row: { __partition: "p1", id: "g1", away_off: 0.4494880139827728 },
        weight: 1,
      },
    ],
  });
  const insert = executed.find((sql) => sql.startsWith("INSERT INTO captured_games"));
  assert(
    insert?.includes("'0.4494880139827728'::double precision"),
    `expected string-to-double cast in ${insert}`,
  );
});

// PostgreSQL jsonb reorders object keys by length before lexicographical order,
// so baseline rows reloaded from compute.stream_partition.inputs arrive with
// short keys (`id`) ahead of `__partition`. Retracting that row on acknowledge
// must produce the identical `__key` as baseline insertion.
Deno.test("native ingress keys captured rows in schema order regardless of jsonb key order", async () => {
  const keys = new Set<string>();
  const client = {
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_control_system()")
          ? [{ owner_id: "1001:16384:app" }]
          : sql.includes("AS present")
          ? [{ present: false }]
          : [],
      }),
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  const mults = new Map<string, number>();
  const session: RisingWaveSqlSession = {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
    ): Promise<{ rows: R[] }> {
      const sel = /^SELECT __key, __rw_mult FROM captured_games WHERE __key IN \('((?:''|[^'])*)'\)/.exec(sql);
      if (sel) {
        const k = sel[1].replaceAll("''", "'");
        const m = mults.get(k);
        return Promise.resolve({
          rows: (m !== undefined ? [{ __key: k, __rw_mult: m }] : []) as unknown as R[],
        });
      }
      const del = /^DELETE FROM captured_games WHERE __key IN \('((?:''|[^'])*)'\)/.exec(sql);
      if (del) {
        const k = del[1].replaceAll("''", "'");
        keys.delete(k);
        mults.delete(k);
      }
      const ins = /^INSERT INTO captured_games \([^)]+\) VALUES \('((?:''|[^'])*)',(\d+)/.exec(sql);
      if (ins) {
        const k = ins[1].replaceAll("''", "'");
        keys.add(k);
        mults.set(k, Number(ins[2]));
      }
      return Promise.resolve({ rows: [] });
    },
    end: () => Promise.resolve(),
  };
  const program: IncrementalProgram = {
    sql: "CREATE VIEW games AS SELECT '' AS id, 0 AS amount;",
    inputs: {},
    outputs: {
      games: {
        view: "games",
        fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
      },
    },
    incremental: {
      inputs: {},
      outputs: { games: { partitionQuery: "SELECT '' AS __partition, * FROM games" } },
    },
  };
  const runtime = new NativeRisingWave(
    "http://risingwave:4566",
    "chances",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    () => Promise.resolve(session),
  );
  const dup = JSON.parse('{"id":"g1","amount":10,"__partition":"p1"}');
  await runtime.initialize(
    db,
    { games: [dup, dup] },
    [],
  );
  assertEquals(keys.size, 1);
  assertEquals([...mults.values()], [2]);
  await runtime.acknowledge("step-dec", {
    games: [{ row: { __partition: "p1", id: "g1", amount: 10 }, weight: -1 }],
  });
  assertEquals(keys.size, 1);
  assertEquals([...mults.values()], [1]);
  await runtime.acknowledge("step-del", {
    games: [{ row: { __partition: "p1", id: "g1", amount: 10 }, weight: -1 }],
  });
  assertEquals(keys.size, 0);
});

Deno.test("native bootstrap converges when concurrent deletes shrink mirror rows below pre-slot count", async () => {
  const client = {
    query: (sql: string) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 100 }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) => {
      if (sql.includes("pg_replication_slots")) {
        return Promise.resolve({ rows: [{ active: true, flushed: true }] });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 40 }] });
      }
      return Promise.resolve({ rows: [] });
    },
  } as unknown as pg.Pool;
  const probeCarrier = carrierName(
    { table: "items", projection: "id" },
    [{ name: "id", type: "VARCHAR" }],
  );
  const session: RisingWaveSqlSession = {
    query<R extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
    ): Promise<{ rows: R[] }> {
      if (sql.includes("information_schema.schemata")) {
        return Promise.resolve({ rows: [{ present: "rw_startup" }] as unknown as R[] });
      }
      if (sql.includes(`FROM "${APP_SHARED_RW_SCHEMA}"."${probeCarrier}"`)) {
        return Promise.resolve({ rows: [{ n: 40 }] as unknown as R[] });
      }
      return Promise.resolve({ rows: [] });
    },
    end: () => Promise.resolve(),
  };
  const program: IncrementalProgram = {
    sql: "CREATE TABLE probe(id VARCHAR);\nCREATE VIEW empty AS SELECT 1;",
    inputs: {
      probe: { query: "SELECT id FROM items", fields: [{ name: "id", type: "VARCHAR" }] },
    },
    outputs: {},
    incremental: {
      inputs: { probe: { table: "items", projection: "id" } },
      outputs: {},
    },
  };
  const runtime = new NativeRisingWave(
    "http://risingwave:4566",
    "startup",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    () => Promise.resolve(session),
  );
  await runtime.initialize(db, {}, []);
});

Deno.test({
  name:
    "native CDC runtime captures deltas, restores baseline, and retires only owned slots",
  ignore: Deno.env.get("NATIVE_RISINGWAVE_INTEGRATION") !== "1",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const directory = await Deno.makeTempDir({
      prefix: "native-risingwave-test-",
    });
    const project = "native-test-" + crypto.randomUUID().slice(0, 8);
    const rwToml = directory + "/risingwave.toml";
    await Deno.writeTextFile(
      rwToml,
      `[system]
time_travel_retention_ms = 0
max_concurrent_creating_streaming_jobs = 4

[meta]
default_parallelism = 1
max_heartbeat_interval_secs = 300
meta_leader_lease_secs = 300
gc_history_retention_time_sec = 0
clean_all_foreground_jobs_on_recovery = false
enable_compaction_group_normalize = false

[meta.developer]
actor_cnt_per_worker_parallelism_soft_limit = 2000
actor_cnt_per_worker_parallelism_hard_limit = 8000
time_travel_vacuum_interval_sec = 3600

[streaming]
in_flight_barrier_nums = 64
actor_runtime_worker_threads_num = 4
async_stack_trace = "Off"

[streaming.developer]
enable_snapshot_backfill = false

[storage]
shared_buffer_min_batch_flush_size_mb = 32
`,
    );
    const file = directory + "/compose.yaml";
    await Deno.writeTextFile(
      file,
      `services:
  postgres:
    image: bonitao/mecha-database:0.62.0@sha256:5e9bb50425dd6c3e60d7ef36e6a7ff76c81516d6c0900f68d542aef822055f57
    command: [postgres, -c, wal_level=logical, -c, max_replication_slots=20]
    environment: {POSTGRES_PASSWORD: spike, POSTGRES_DB: spike}
    ports: ["127.0.0.1::5432"]
    healthcheck:
      test: [CMD-SHELL, "pg_isready -U postgres -d spike"]
      interval: 1s
      timeout: 3s
      retries: 30
  risingwave:
    image: risingwavelabs/risingwave:v3.1.1@sha256:b869358fa704250d25045d3575145ca59cfb67a558a08fa4f8fd375874c24d63
    entrypoint:
      - bash
      - -c
      - |
        trap 'touch /tmp/rw.stop; kill -TERM "$$(cat /tmp/rw.pid 2>/dev/null)" 2>/dev/null || true; exit 0' TERM INT
        mkdir -p /root/.risingwave/state_store
        while true; do
          rm -f /tmp/rw.restart
          python3 -c 'import sqlite3; c = sqlite3.connect("/root/.risingwave/metadata.db"); c.execute("PRAGMA journal_mode=WAL"); c.close()'
          /risingwave/bin/risingwave standalone \
            --config-path /etc/risingwave/risingwave.toml \
            --meta-opts="--listen-addr 127.0.0.1:5690 --advertise-addr 127.0.0.1:5690 --backend sqlite --sql-endpoint /root/.risingwave/metadata.db --state-store hummock+fs:///root/.risingwave/state_store --data-directory hummock_001" \
            --compute-opts="--listen-addr 127.0.0.1:5688 --meta-address http://127.0.0.1:5690 --total-memory-bytes 1879048192 --role both --parallelism 1" \
            --frontend-opts="--listen-addr 0.0.0.0:4566 --meta-addr http://127.0.0.1:5690 --frontend-total-memory-bytes 268435456" \
            --compactor-opts="--listen-addr 127.0.0.1:6660 --meta-address http://127.0.0.1:5690 --compactor-total-memory-bytes 1073741824 --compactor-meta-cache-memory-bytes 67108864 --compaction-worker-threads-number 1" &
          pid=$$!
          echo "$$pid" > /tmp/rw.pid
          rc=0
          wait "$$pid" || rc=$$?
          [ -f /tmp/rw.stop ] && exit 0
          [ -f /tmp/rw.restart ] || exit "$$rc"
          sleep 0.2
        done
    volumes: ["${rwToml}:/etc/risingwave/risingwave.toml:ro"]
    environment: {JAVA_TOOL_OPTIONS: -Xmx512m, ENABLE_TELEMETRY: "false"}
    ports: ["127.0.0.1::4566"]
    healthcheck:
      test: [CMD-SHELL, "bash -c '</dev/tcp/127.0.0.1/4566'"]
      interval: 1s
      timeout: 3s
      retries: 60
    depends_on:
      postgres: {condition: service_healthy}
`,
    );
    async function compose(...args: string[]) {
      const result = await new Deno.Command("docker", {
        args: ["compose", "-p", project, "-f", file, ...args],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    }
    async function until(check: () => Promise<boolean>, label: string) {
      const deadline = Date.now() + 30000;
      do {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      throw new Error(label + " timed out");
    }
    let db: pg.Pool | undefined;
    let batches: Batches | undefined;
    let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
    try {
      await compose("up", "-d", "--wait");
      const pgAddr = await compose("port", "postgres", "5432");
      const rwAddr = await compose("port", "risingwave", "4566");
      db = new pg.Pool({
        connectionString: "postgres://postgres:spike@" + pgAddr + "/spike",
      });
      const endpoint = "http://" + rwAddr;
      const uri = "postgres://postgres:spike@postgres:5432/spike";
      const version = "a".repeat(64);
      const program: IncrementalProgram = JSON.parse(
        await Deno.readTextFile(
          new URL("./fixtures/native-integration.json", import.meta.url),
        ),
      );
      await db.query(`CREATE SCHEMA compute;
        CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL);
        CREATE TABLE items(id text PRIMARY KEY,group_id text NOT NULL,amount integer NOT NULL,ignored text);
        INSERT INTO items VALUES('one','a',2,'before'),('two','a',3,'before'),('three','b',7,'before');
        CREATE TABLE unrelated(id integer PRIMARY KEY);
        CREATE PUBLICATION unrelated_publication FOR TABLE unrelated;`);
      await db.query(
        "SELECT pg_create_logical_replication_slot('unrelated_slot','pgoutput')",
      );
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        await installSources(client, program, version);
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const runtime = new NativeRisingWave(
        endpoint,
        "native-runtime-test",
        program,
        version,
        uri,
      );
      await runtime.initialize(db, { totals: [] }, []);
      assert(await runtime.pending());
      const initial = await runtime.capture();
      assertEquals(
        initial.totals.toSorted((a, b) =>
          String(a.row.group_id).localeCompare(String(b.row.group_id))
        ),
        [
          { row: { __partition: "a", group_id: "a", amount: 5 }, weight: 1 },
          { row: { __partition: "b", group_id: "b", amount: 7 }, weight: 1 },
        ],
      );
      await runtime.acknowledge("initial", initial);
      assertEquals(await runtime.pending(), false);
      await runtime.acknowledge("initial", initial);
      assertEquals(await runtime.pending(), false);

      const { rows: [epoch] } = await db.query(
        "SELECT * FROM compute.native_epoch WHERE name=$1",
        [runtime.name],
      );
      await db.query("UPDATE items SET amount=11 WHERE id='one'");
      await until(() => runtime.pending(), "CDC update");
      const changed = await runtime.capture();
      assertEquals(changed.totals.toSorted((a, b) => a.weight - b.weight), [
        { row: { __partition: "a", group_id: "a", amount: 5 }, weight: -1 },
        { row: { __partition: "a", group_id: "a", amount: 14 }, weight: 1 },
      ]);
      await runtime.acknowledge("update", changed);
      assertEquals(await runtime.pending(), false);
      const baseline = [
        { __partition: "a", group_id: "a", amount: 14 },
        { __partition: "b", group_id: "b", amount: 7 },
      ];
      await runtime.close();
      const restarted = new NativeRisingWave(
        endpoint,
        runtime.name,
        program,
        version,
        uri,
      );
      await restarted.initialize(db, { totals: baseline }, [
        "initial",
        "update",
      ]);
      assertEquals(await restarted.pending(), false);
      const { rows: oldSlots } = await db.query(
        "SELECT slot_name FROM pg_replication_slots WHERE slot_name=ANY($1::text[])",
        [epoch.slots],
      );
      assertEquals(oldSlots, []);
      const { rows: oldPublications } = await db.query(
        "SELECT pubname FROM pg_publication WHERE pubname=ANY($1::text[])",
        [epoch.publications],
      );
      assertEquals(oldPublications, []);
      assertEquals(
        (await db.query(
          "SELECT slot_name FROM pg_replication_slots WHERE slot_name='unrelated_slot'",
        )).rows.length,
        1,
      );
      assertEquals(
        (await db.query(
          "SELECT pubname FROM pg_publication WHERE pubname='unrelated_publication'",
        )).rows.length,
        1,
      );
      await db.query("DELETE FROM items WHERE id='three'");
      await until(() => restarted.pending(), "CDC delete");
      const deleted = await restarted.capture();
      assertEquals(deleted.totals, [{ row: baseline[1], weight: -1 }]);
      await restarted.acknowledge("delete", deleted);
      assertEquals(await restarted.pending(), false);
      await restarted.close();
      await reconcileNativeResources(
        db,
        ["native-runtime-publication"],
        endpoint,
      );

      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
        CREATE TABLE runtime_items(id text PRIMARY KEY,group_id text NOT NULL,amount integer NOT NULL);
        INSERT INTO runtime_items VALUES('one','a',2),('two','a',3),('three','b',7);
        CREATE TABLE runtime_sink(id text PRIMARY KEY,amount integer NOT NULL);
        GRANT ALL ON runtime_sink TO service;`);
      const fullProgram: IncrementalProgram = {
        ...program,
        sql: `${program.sql} CREATE VIEW counts AS SELECT group_id,COUNT(*) AS cnt FROM source_rows GROUP BY group_id;`,
        outputs: {
          ...program.outputs,
          counts: {
            view: "counts",
            fields: [
              { name: "group_id", type: "VARCHAR" },
              { name: "cnt", type: "BIGINT" },
            ],
          },
        },
        incremental: {
          ...program.incremental,
          inputs: {
            source_rows: {
              table: "runtime_items",
              projection: "group_id,amount",
            },
          },
          outputs: {
            ...program.incremental.outputs,
            counts: {
              partitionQuery:
                "SELECT group_id AS __partition,group_id,cnt FROM counts",
            },
          },
        },
      };
      let calculations = 0;
      const computation = {
        name: "native-runtime-publication",
        to: ["runtime_sink"],
        calculate(input: unknown) {
          calculations++;
          const { totals } = input as {
            totals: { group_id: string; amount: number }[];
          };
          return Promise.resolve({
            runtime_sink: totals.map((r) => ({
              id: r.group_id,
              amount: r.amount * 2,
            })),
          });
        },
      };
      const options = { coalesceMs: 0, pollInterval: 20, invalidateOnStart:false };
      const full = new NativeRuntime(
        db,
        endpoint,
        computation,
        fullProgram,
        "b".repeat(64),
        uri,
        { role: "service" },
      );
      const connectionString = db.options.connectionString!;
      batches = await openBatches(connectionString, [full.spec], options);
      await full.initialize();
      readiness = await openNativeReadiness(connectionString, db, [full], batches);
      await Promise.race([readiness.promise, until(async () =>
        (await db!.query("SELECT count(*)::int AS n FROM runtime_sink")).rows[0].n === 2,
        "subscription initial publication")]);
      await until(async () => (await db!.query("SELECT requested=completed AS done FROM compute.batch WHERE name=$1", [computation.name])).rows[0].done, "initial completion");
      assertEquals(calculations, 2);
      assertEquals(
        (await db.query("SELECT * FROM runtime_sink ORDER BY id")).rows,
        [{ id: "a", amount: 10 }, { id: "b", amount: 14 }],
      );
      const { rows: [firstEpoch] } = await db.query(
        "SELECT slots, publications FROM compute.native_epoch WHERE name=$1",
        [computation.name],
      );
      await readiness?.close();
      readiness = undefined;
      await batches.close();
      batches = undefined;
      await full.close();
      await compose(
        "exec",
        "-T",
        "risingwave",
        "bash",
        "-c",
        "set -eu; old=$(cat /tmp/rw.pid); kill -0 \"$old\"; touch /tmp/rw.restart; kill -TERM \"$old\"; for _ in $(seq 1 150); do kill -0 \"$old\" 2>/dev/null || break; sleep 0.2; done; kill -0 \"$old\" 2>/dev/null && exit 1; for _ in $(seq 1 150); do cur=$(cat /tmp/rw.pid 2>/dev/null || true); if [ -n \"$cur\" ] && [ \"$cur\" != \"$old\" ] && kill -0 \"$cur\" 2>/dev/null && </dev/tcp/127.0.0.1/4566 2>/dev/null; then exit 0; fi; sleep 0.2; done; exit 1",
      );

      // Persisted COMPUTE_STATE_DIR across restarts reattaches without dropping
      // the replication slot or recomputing unchanged partitions, while still
      // streaming subsequent WAL mutations.
      const reattached = new NativeRuntime(
        db,
        endpoint,
        computation,
        fullProgram,
        "b".repeat(64),
        uri,
        { role: "service" },
      );
      batches = await openBatches(connectionString, [reattached.spec], options);
      await reattached.initialize();
      assertEquals(reattached.initialization, { mode: "attached" });
      const { rows: [reattachedEpoch] } = await db.query(
        "SELECT slots, publications FROM compute.native_epoch WHERE name=$1",
        [computation.name],
      );
      assertEquals(reattachedEpoch.slots, firstEpoch.slots);
      assertEquals(reattachedEpoch.publications, firstEpoch.publications);
      readiness = await openNativeReadiness(connectionString, db, [reattached], batches);
      await db.query("UPDATE runtime_items SET amount=5 WHERE id='one'");
      await Promise.race([readiness.promise, until(async () =>
        (await db!.query("SELECT amount FROM runtime_sink WHERE id='a'")).rows[0]?.amount === 16,
        "subscription CDC publication")]);
      await until(async () => (await db!.query("SELECT requested=completed AS done FROM compute.batch WHERE name=$1", [computation.name])).rows[0].done, "CDC completion");
      assertEquals(calculations, 3);
      assertEquals(
        (await db.query("SELECT * FROM runtime_sink ORDER BY id")).rows,
        [{ id: "a", amount: 16 }, { id: "b", amount: 14 }],
      );
      await db.query("UPDATE runtime_sink SET amount=999 WHERE id='a'");
      await Promise.race([readiness.promise, until(async () =>
        (await db!.query("SELECT amount FROM runtime_sink WHERE id='a'")).rows[0]?.amount === 16,
        "subscription PostgreSQL-only repair")]);
      await readiness?.close();
      readiness = undefined;
      await batches.close();
      batches = undefined;
      await reattached.close();

      // Changing the computation version invalidates warm attach, retires the
      // prior slot and publication, and rebuilds cleanly.
      const upgraded = new NativeRuntime(
        db,
        endpoint,
        computation,
        fullProgram,
        "c".repeat(64),
        uri,
        { role: "service" },
      );
      batches = await openBatches(connectionString, [upgraded.spec], options);
      await upgraded.initialize();
      const { rows: retiredSlots } = await db.query(
        "SELECT slot_name FROM pg_replication_slots WHERE slot_name=ANY($1::text[])",
        [firstEpoch.slots],
      );
      assertEquals(retiredSlots, []);
      await batches.close();
      batches = undefined;
      await upgraded.close();
      await reconcileNativeResources(db, ["dag-parent", "dag-child"], endpoint);

      // Cold DAG bootstrap on RisingWave runs a consumer with populated base
      // inputs only once, after its producer publishes and CDC catches up.
      await db.query(`CREATE TABLE dag_parent_sink(id text PRIMARY KEY, bonus integer NOT NULL);
        CREATE TABLE dag_child_sink(id text PRIMARY KEY, combined integer NOT NULL);
        GRANT ALL ON dag_parent_sink, dag_child_sink TO service;
        CREATE FUNCTION public.hold_dag_parent() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$
        BEGIN
          PERFORM pg_advisory_xact_lock_shared(424242);
          RETURN NULL;
        END $$;
        CREATE TRIGGER zzz_hold_dag_parent AFTER INSERT ON dag_parent_sink
          FOR EACH STATEMENT EXECUTE FUNCTION public.hold_dag_parent();`);
      const childProgram: IncrementalProgram = {
        sql: `CREATE TABLE source_rows(group_id VARCHAR, amount INTEGER);
          CREATE TABLE source_bonus(id VARCHAR, bonus INTEGER);
          CREATE MATERIALIZED VIEW combined_totals AS
            SELECT r.group_id, SUM(r.amount) + COALESCE(MAX(b.bonus), -100) AS combined
            FROM source_rows r
            LEFT JOIN source_bonus b ON b.id = r.group_id
            GROUP BY r.group_id;`,
        inputs: {
          source_rows: {
            query: "SELECT group_id, amount FROM runtime_items",
            fields: [
              { name: "group_id", type: "VARCHAR" },
              { name: "amount", type: "INTEGER" },
            ],
          },
          source_bonus: {
            query: "SELECT id, bonus FROM dag_parent_sink",
            fields: [
              { name: "id", type: "VARCHAR" },
              { name: "bonus", type: "INTEGER" },
            ],
          },
        },
        outputs: {
          combined: {
            view: "combined_totals",
            fields: [
              { name: "group_id", type: "VARCHAR" },
              { name: "combined", type: "BIGINT" },
            ],
          },
        },
        incremental: {
          inputs: {
            source_rows: { table: "runtime_items", projection: "group_id,amount" },
            source_bonus: { table: "dag_parent_sink", projection: "id,bonus" },
          },
          outputs: {
            combined: {
              partitionQuery: "SELECT group_id AS __partition, group_id, combined FROM combined_totals",
            },
          },
        },
      };
      const childSeen: number[] = [];
      const dagParent = new NativeRuntime(
        db,
        endpoint,
        {
          name: "dag-parent",
          to: ["dag_parent_sink"],
          calculate(input: unknown) {
            const { totals } = input as {
              totals: { group_id: string; amount: number }[];
            };
            return Promise.resolve({
              dag_parent_sink: totals.map((r) => ({
                id: r.group_id,
                bonus: r.amount * 10,
              })),
            });
          },
        },
        fullProgram,
        "e".repeat(64),
        uri,
        { role: "service" },
      );
      const dagChild = new NativeRuntime(
        db,
        endpoint,
        {
          name: "dag-child",
          to: ["dag_child_sink"],
          calculate(input: unknown) {
            const { combined } = input as {
              combined: { group_id: string; combined: number }[];
            };
            for (const r of combined) childSeen.push(r.combined);
            return Promise.resolve({
              dag_child_sink: combined.map((r) => ({
                id: r.group_id,
                combined: r.combined,
              })),
            });
          },
        },
        childProgram,
        "f".repeat(64),
        uri,
        { role: "service" },
      );
      const dagOrder = NativeRuntime.validateGraph([dagChild, dagParent]);
      const holder = await db.connect();
      try {
        await holder.query("SELECT pg_advisory_lock(424242)");
        batches = await openBatches(connectionString, dagOrder.map((r) => r.spec), options);
        for (const rt of dagOrder) await rt.initialize();
        readiness = await openNativeReadiness(connectionString, db, dagOrder, batches);
        await until(
          async () =>
            (await db!.query(
              "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 424242 AND NOT granted) AS waiting",
            )).rows[0].waiting,
          "parent publication held open after writing carrier rows",
        );
        // Commit a sibling mutation on the shared source while dag-parent's
        // transaction is still open; this must not prematurely release dag-child.
        await db.query("INSERT INTO runtime_items VALUES ('four', 'a', 1)");
        await new Promise((resolve) => setTimeout(resolve, 1500));
        assertEquals(childSeen, []);
        await holder.query("SELECT pg_advisory_unlock(424242)");
      } finally {
        await holder.query("SELECT pg_advisory_unlock_all()");
        holder.release();
      }
      await Promise.race([
        readiness.promise,
        until(
          async () =>
            (await db!.query(
              `SELECT bool_and(s.initialized)
                  AND bool_and(b.requested = b.completed)
                  AND (SELECT combined FROM dag_child_sink WHERE id = 'a') = 99 AS done
                 FROM compute.batch b JOIN compute.stream_state s USING (name)
                WHERE b.name IN ('dag-parent', 'dag-child')`,
            )).rows[0].done,
          "DAG cold bootstrap completion",
        ),
      ]);
      assertEquals(childSeen.some((v) => v < 0), false);
      assertEquals(
        (await db.query("SELECT * FROM dag_child_sink ORDER BY id")).rows,
        [{ id: "a", combined: 99 }, { id: "b", combined: 77 }],
      );
      // Both computations share 1 CDC replication slot, 1 publication, and 1
      // deduplicated carrier table + trigger pair on runtime_items.
      const { rows: dagEpochs } = await db.query<{
        name: string;
        slots: string[];
        publications: string[];
      }>(
        "SELECT name, slots, publications FROM compute.native_epoch WHERE name IN ('dag-parent', 'dag-child') ORDER BY name",
      );
      assertEquals(dagEpochs.length, 2);
      assertEquals(dagEpochs[0].slots, dagEpochs[1].slots);
      assertEquals(dagEpochs[0].publications, dagEpochs[1].publications);
      assertEquals(
        (await db.query(
          "SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='public.runtime_items'::regclass AND NOT tgisinternal",
        )).rows,
        [{ n: 2 }],
      );
      await readiness.close();
      readiness = undefined;
      await batches.close();
      batches = undefined;
      for (const rt of dagOrder) await rt.close();
      await db.query("DROP TRIGGER zzz_hold_dag_parent ON dag_parent_sink; DROP FUNCTION public.hold_dag_parent()");

      // Rebuilding an upgraded upstream pipeline preserves the shared CDC slot,
      // lets its unchanged downstream consumer warm-attach, and re-wires the
      // multiplexed readiness cursor across both.
      const upgradedParentProgram: IncrementalProgram = {
        ...fullProgram,
        sql: `${program.sql} CREATE VIEW counts AS SELECT group_id,COUNT(*) + 1 AS cnt FROM source_rows GROUP BY group_id;`,
      };
      const dagParent2 = new NativeRuntime(
        db,
        endpoint,
        {
          name: "dag-parent",
          to: ["dag_parent_sink"],
          calculate(input: unknown) {
            const { totals } = input as {
              totals: { group_id: string; amount: number }[];
            };
            return Promise.resolve({
              dag_parent_sink: totals.map((r) => ({
                id: r.group_id,
                bonus: r.amount * 10,
              })),
            });
          },
        },
        upgradedParentProgram,
        "1".repeat(64),
        uri,
        { role: "service" },
      );
      const dagChild2 = new NativeRuntime(
        db,
        endpoint,
        {
          name: "dag-child",
          to: ["dag_child_sink"],
          calculate(input: unknown) {
            const { combined } = input as {
              combined: { group_id: string; combined: number }[];
            };
            return Promise.resolve({
              dag_child_sink: combined.map((r) => ({
                id: r.group_id,
                combined: r.combined,
              })),
            });
          },
        },
        childProgram,
        "f".repeat(64),
        uri,
        { role: "service" },
      );
      const dagOrder2 = NativeRuntime.validateGraph([dagChild2, dagParent2]);
      batches = await openBatches(connectionString, dagOrder2.map((r) => r.spec), options);
      for (const rt of dagOrder2) await rt.initialize();
      assertEquals(dagParent2.initialization, { mode: "rebuilt", reason: "sql_changed" });
      assertEquals(dagChild2.initialization, { mode: "attached" });
      const { rows: partialEpochs } = await db.query<{ slots: string[]; publications: string[] }>(
        "SELECT slots, publications FROM compute.native_epoch WHERE name IN ('dag-parent', 'dag-child') ORDER BY name",
      );
      assertEquals(partialEpochs[0].slots, dagEpochs[0].slots);
      assertEquals(partialEpochs[1].slots, dagEpochs[0].slots);
      readiness = await openNativeReadiness(connectionString, db, dagOrder2, batches);
      await db.query("UPDATE runtime_items SET amount = 2 WHERE id = 'four'");
      await Promise.race([
        readiness.promise,
        until(
          async () =>
            (await db!.query(
              "SELECT combined FROM dag_child_sink WHERE id = 'a'",
            )).rows[0]?.combined === 110,
          "partial rebuild + warm attach CDC propagation",
        ),
      ]);
      await readiness.close();
      readiness = undefined;
      await batches.close();
      batches = undefined;

      await db.query("DELETE FROM dag_parent_sink");
      await until(
        async () => (await dagChild2.engine.caughtUp(db!, ["source_bonus"])).ready,
        "empty-table delete catchup via logical fence",
      );
      const afterDelete = await dagChild2.engine.capture();
      const postDeleteRows = (afterDelete.combined ?? [])
        .filter((d) => d.weight > 0)
        .map((d) => ({ id: d.row.group_id, combined: d.row.combined }))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      assertEquals(postDeleteRows, [
        { id: "a", combined: -90 },
        { id: "b", combined: -93 },
      ]);
      for (const rt of dagOrder2) await rt.close();
      const declared = Promise.withResolvers<void>();
      const empty = new NativeRisingWave(endpoint, "empty-runtime", {
        sql:"", inputs:{}, outputs:{}, incremental:{inputs:{}, outputs:{}},
      }, "d".repeat(64), uri, async (url) => {
        const session = await defaultRisingWaveConnect(url);
        return {
          async query<R extends Record<string, unknown>>(sql: string, values?: unknown[]) {
            const result = await session.query<R>(sql, values);
            if (sql.startsWith("DECLARE")) declared.resolve();
            return result;
          },
          end: () => session.end(),
        };
      });
      await empty.initialize(db, {}, []);
      const abortEmpty = new AbortController();
      const watchingEmpty = empty.subscribe(abortEmpty.signal, () => { throw new Error("zero-output pipeline woke"); });
      await Promise.race([declared.promise, watchingEmpty]);
      assertEquals(await empty.pending(), false);
      abortEmpty.abort();
      await watchingEmpty;
      await empty.close();
      await reconcileNativeResources(db, [], endpoint);
      assertEquals(
        (await db.query("SELECT slot_name FROM pg_replication_slots")).rows,
        [{ slot_name: "unrelated_slot" }],
      );

    } finally {
      await readiness?.close();
      if (batches) await batches.close();
      if (db) await db.end();
      await compose("down", "-v");
      await Deno.remove(directory, { recursive: true });
    }
  },
});

Deno.test("native subscription multiplexes pipelines over one shared cursor and closes on abort", async () => {
  const program: IncrementalProgram = JSON.parse(await Deno.readTextFile(new URL("./fixtures/native-integration.json", import.meta.url)));
  const abort = new AbortController();
  const queries: string[] = [];
  let connects = 0;
  let closes = 0;
  const batches = [
    [{ op: "UpdateDelete", name: "sub-a", n: 2 }, { op: "UpdateInsert", name: "sub-a", n: 0 }],
    [{ op: "Insert", name: "sub-b", n: 1 }, { op: "UpdateInsert", name: "sub-a", n: 3 }],
  ];
  const connect = () => {
    connects++;
    const session = {
      query: (sql: string) => {
        queries.push(sql);
        if (sql.startsWith("FETCH")) {
          return Promise.resolve({ rows: batches.shift() ?? [] });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => { closes++; return Promise.resolve(); },
    } as RisingWaveSqlSession;
    return Promise.resolve(session);
  };
  const engineA = new NativeRisingWave("http://unused.invalid", "sub-a", program, "a".repeat(64), "postgres://unused.invalid", connect);
  const engineB = new NativeRisingWave("http://unused.invalid", "sub-b", program, "b".repeat(64), "postgres://unused.invalid", connect);
  const woken: string[] = [];
  await NativeRisingWave.subscribeAll([engineA, engineB], abort.signal, (name) => {
    woken.push(name);
    if (woken.length === 2) abort.abort();
  });
  assertEquals(connects, 1);
  assertEquals(closes, 1);
  assertEquals(woken, ["sub-b", "sub-a"]);
  assert(
    queries.includes(
      `DECLARE readiness SUBSCRIPTION CURSOR FOR "${
        sharedRwSchema("postgres://unused.invalid")
      }".__readiness FULL`,
    ),
  );
  assertEquals(queries.filter((sql) => sql.startsWith("FETCH 64")).length, 2);
  assert(!queries.includes("FLUSH"));
});

Deno.test("native blocked subscription abort closes its dedicated connection", async () => {
  const program: IncrementalProgram = JSON.parse(await Deno.readTextFile(new URL("./fixtures/native-integration.json", import.meta.url)));
  const fetching = Promise.withResolvers<void>();
  const blocked = Promise.withResolvers<{rows: Record<string, unknown>[]}>();
  const abort = new AbortController();
  let closes = 0;
  const session = {
    query: (sql: string) => {
      if (sql.startsWith("FETCH")) { fetching.resolve(); return blocked.promise; }
      return Promise.resolve({ rows: [] });
    },
    end: () => { closes++; blocked.reject(new Error("Connection terminated")); return Promise.resolve(); },
  } as RisingWaveSqlSession;
  const engine = new NativeRisingWave("http://unused.invalid", "blocked", program, "a".repeat(64), "postgres://unused.invalid", () => Promise.resolve(session));
  const task = engine.subscribe(abort.signal, () => { throw new Error("unexpected idle wake"); });
  await fetching.promise;
  abort.abort();
  await task;
  assertEquals(closes, 1);
});

Deno.test("native caughtUp freezes post-commit WAL fence, nudges without moving fence, and flushes", async () => {
  const program: IncrementalProgram = JSON.parse(await Deno.readTextFile(new URL("./fixtures/native-integration.json", import.meta.url)));
  const rwSql: string[] = [];
  const pgSql: string[] = [];
  const flushedBytes = "256";
  let nextFenceBytes = 500;
  let hummockLsn: number | string | { raw: string } | { rawOffset: string } | null = 300;
  const session = {
    query: (sql: string) => {
      rwSql.push(sql);
      if (sql.includes("information_schema.schemata")) {
        return Promise.resolve({ rows: [{ present: "rw_catchup" }] });
      }
      if (sql.includes("rw_internal_tables")) {
        return Promise.resolve({ rows: [{ name: "__internal_pg_shared_source_1_source_0" }] });
      }
      if (sql.includes("__internal_pg_shared_source_1_source_0")) {
        return Promise.resolve({
          rows: [{
            start_offset: hummockLsn === null
              ? null
              : typeof hummockLsn === "object" && "rawOffset" in hummockLsn
              ? hummockLsn.rawOffset
              : typeof hummockLsn === "object"
              ? `{"sourceOffset":{"lsn":${hummockLsn.raw}}}`
              : JSON.stringify({ sourceOffset: { lsn: hummockLsn } }),
          }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
    end: () => Promise.resolve(),
  } as RisingWaveSqlSession;
  const engine = new NativeRisingWave("http://unused.invalid", "catchup", program, "a".repeat(64), "postgres://unused.invalid", () => Promise.resolve(session));
  Object.assign(engine, { session, sharedSlot: "duckstream_slot" });

  const mockDb = {
    query: (sql: string) => {
      pgSql.push(sql);
      if (sql.includes("pg_logical_emit_message")) {
        const val = String(nextFenceBytes);
        nextFenceBytes += 200;
        return Promise.resolve({ rows: [{ fence_bytes: val }] });
      }
      if (sql.includes("FROM pg_replication_slots")) {
        return Promise.resolve({
          rows: [{
            flushed_lsn: "0/100",
            flushed_bytes: flushedBytes,
            lost: false,
          }],
        });
      }
      throw new Error(`unexpected query: ${sql}`);
    },
  } as unknown as pg.Pool;

  const first = await engine.caughtUp(mockDb, ["source_rows"]);
  assertEquals(first, { ready: false, observedBytes: 300n, progress: "lsn:300/500" });
  assertEquals(rwSql.filter((q) => q === "FLUSH").length, 1);

  // Nudge emits a fresh message when stalled >=2s without raising the frozen 500 target.
  (engine as unknown as { lastCatchupNudgeAt: number }).lastCatchupNudgeAt = Date.now() - 3000;
  const nudged = await engine.caughtUp(mockDb, ["source_rows"]);
  assertEquals(nudged, { ready: false, observedBytes: 300n, progress: "lsn:300/500" });
  assertEquals(pgSql.filter((q) => q.includes("pg_logical_emit_message")).length, 2);

  rwSql.length = 0;
  hummockLsn = 500;
  const second = await engine.caughtUp(mockDb, ["source_rows"]);
  assertEquals(second, { ready: true, observedBytes: 500n, progress: "lsn:500/500" });
  assertEquals(rwSql.filter((q) => q === "FLUSH").length, 2);

  // Concurrent caughtUp callers share one in-flight emission instead of
  // advancing the target fence twice.
  let sends = 0;
  let releaseEmit: (() => void) | undefined;
  const emitEntered = Promise.withResolvers<void>();
  hummockLsn = 150;
  const concurrentDb = {
    query: async (sql: string) => {
      if (sql.includes("pg_logical_emit_message")) {
        const target = ++sends * 100;
        emitEntered.resolve();
        await new Promise<void>((resolve) => {
          releaseEmit = resolve;
        });
        return { rows: [{ fence_bytes: String(target) }] };
      }
      return {
        rows: [{ flushed_lsn: "0/1", flushed_bytes: "1", lost: false }],
      };
    },
  } as unknown as pg.Pool;
  const inflight = Promise.all([
    engine.caughtUp(concurrentDb, ["source_rows"]),
    engine.caughtUp(concurrentDb, ["source_rows"]),
  ]);
  await emitEntered.promise;
  releaseEmit!();
  const [resA, resB] = await inflight;
  assertEquals(sends, 1);
  assertEquals(resA, { ready: true, observedBytes: 150n, progress: "lsn:150/100" });
  assertEquals(resB, resA);

  // Calling resetCatchupFence() while caughtUp() is suspended mid-query discards
  // the in-flight poll as stale without caching its fence; the next call emits a fresh fence.
  const secondEntered = Promise.withResolvers<void>();
  let releaseSecond: (() => void) | undefined;
  const resetDb = {
    query: async (sql: string) => {
      if (sql.includes("pg_logical_emit_message")) {
        const target = ++sends * 100;
        if (sends === 2) {
          secondEntered.resolve();
          await new Promise<void>((resolve) => {
            releaseSecond = resolve;
          });
        }
        return { rows: [{ fence_bytes: String(target) }] };
      }
      return {
        rows: [{ flushed_lsn: "0/300", flushed_bytes: "350", lost: false }],
      };
    },
  } as unknown as pg.Pool;
  hummockLsn = 350;
  const staleRun = engine.caughtUp(resetDb, ["source_rows"]);
  await secondEntered.promise;
  engine.resetCatchupFence();
  releaseSecond!();
  assertEquals(await staleRun, {
    ready: false,
    observedBytes: null,
    progress: "stale",
  });
  assertEquals(
    (engine as unknown as { catchupFenceBytes: bigint | null }).catchupFenceBytes,
    null,
  );
  const freshRun = await engine.caughtUp(resetDb, ["source_rows"]);
  assertEquals(sends, 3);
  assertEquals(freshRun, {
    ready: true,
    observedBytes: 350n,
    progress: "lsn:350/300",
  });

  // Malformed LSN strings ("500bad"), non-integer JSON tokens ("499.99999999999999999"),
  // and object/array LSN shapes ({"val":"9000"}, {"val":9000}, [9000]) reject loudly
  // instead of rounding or spoofing the reviver wrapper, while >2^53 integers preserve precision.
  hummockLsn = "500bad";
  await assertRejects(
    () => engine.caughtUp(resetDb, ["source_rows"]),
    Error,
    "invalid RisingWave CDC LSN offset",
  );
  for (
    const badRaw of [
      "499.99999999999999999",
      '{"val":"9000"}',
      '{"val":9000}',
      "[9000]",
    ]
  ) {
    hummockLsn = { raw: badRaw };
    await assertRejects(
      () => engine.caughtUp(resetDb, ["source_rows"]),
      Error,
      "invalid RisingWave CDC LSN offset",
    );
  }
  hummockLsn = { rawOffset: "" };
  await assertRejects(
    () => engine.caughtUp(resetDb, ["source_rows"]),
    SyntaxError,
  );
  engine.resetCatchupFence();
  hummockLsn = { raw: "9007199254740993" };
  const hugeDb = {
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_logical_emit_message")
          ? [{ fence_bytes: "9007199254740993" }]
          : [{ flushed_lsn: "0/300", flushed_bytes: "9007199254740993", lost: false }],
      }),
  } as unknown as pg.Pool;
  assertEquals(await engine.caughtUp(hugeDb, ["source_rows"]), {
    ready: true,
    observedBytes: 9007199254740993n,
    progress: "lsn:9007199254740993/9007199254740993",
  });
});

// Moving RISINGWAVE_URL to a new cluster must drop rw__cdc on the old endpoint
// before waiting for the old replication slot to become inactive in PostgreSQL.
Deno.test("native initialize retires shared CDC schema on old RisingWave endpoint before dropping its slot", async () => {
  let oldClusterHasCdc = true;
  let droppedSlot = false;
  const oldCalls: string[] = [];
  const itemCarrier = carrierName(
    { table: "items", projection: "id" },
    [{ name: "id", type: "VARCHAR" }],
  );
  const client = {
    query: (sql: string, args?: unknown[]) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "old_pub",
            slot: "old_slot",
            endpoint: "http://old-rw:4566",
            source_hash: "old_hash",
            rw_schema: APP_SHARED_RW_SCHEMA,
            owner_id: "1001:16384:app",
          }],
        });
      }
      if (sql.includes("FROM pg_replication_slots WHERE slot_name=$1")) {
        assertEquals(args, ["old_slot"]);
        // Slot stays active until the old RisingWave cluster drops the database-scoped CDC schema.
        return Promise.resolve({
          rows: droppedSlot ? [] : [{ active: oldClusterHasCdc, owned: true }],
        });
      }
      if (sql.includes("pg_drop_replication_slot")) {
        assertEquals(oldClusterHasCdc, false);
        droppedSlot = true;
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 1 }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_replication_slots")
          ? [{ active: true, flushed: true }]
          : [],
      }),
  } as unknown as pg.Pool;
  const connect = (url: string): Promise<RisingWaveSqlSession> => {
    if (url === "http://old-rw:4566") {
      return Promise.resolve({
        query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
        ): Promise<{ rows: R[] }> {
          oldCalls.push(sql);
          if (sql === `DROP SCHEMA IF EXISTS "${APP_SHARED_RW_SCHEMA}" CASCADE`) {
            oldClusterHasCdc = false;
          }
          return Promise.resolve({ rows: [] });
        },
        end: () => Promise.resolve(),
      });
    }
    return Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        if (sql.includes("information_schema.schemata")) {
          return Promise.resolve({ rows: [{ present: "rw_migrated" }] as unknown as R[] });
        }
        if (sql.includes(`FROM "${APP_SHARED_RW_SCHEMA}"."${itemCarrier}"`)) {
          return Promise.resolve({ rows: [{ n: 1 }] as unknown as R[] });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });
  };
  const program: IncrementalProgram = {
    sql: "CREATE TABLE probe(id VARCHAR);\nCREATE VIEW empty AS SELECT 1;",
    inputs: {
      probe: { query: "SELECT id FROM items", fields: [{ name: "id", type: "VARCHAR" }] },
    },
    outputs: {},
    incremental: {
      inputs: { probe: { table: "items", projection: "id" } },
      outputs: {},
    },
  };
  const runtime = new NativeRisingWave(
    "http://new-rw:4566",
    "migrated",
    program,
    "a".repeat(64),
    "postgres://postgres@database/app",
    connect,
  );
  await runtime.initialize(db, {}, []);
  assertEquals(oldCalls, [`DROP SCHEMA IF EXISTS "${APP_SHARED_RW_SCHEMA}" CASCADE`]);
  assertEquals(droppedSlot, true);
});

// openBatches runs installSources for newly added CDC pipelines before any
// pipeline calls initialize(), so an upgraded inputless pipeline initializing
// first must check native_carrier_refs before dropping CARRIER_SCHEMA.
Deno.test("native initialize preserves CARRIER_SCHEMA when a newly registered peer pipeline already owns carrier refs", async () => {
  const pgSql: string[] = [];
  const rwSql: string[] = [];
  const client = {
    query: (sql: string) => {
      pgSql.push(sql);
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "shared_pub",
            slot: "shared_slot",
            endpoint: "http://rw:4566",
            source_hash: "shared_hash",
            rw_schema: APP_SHARED_RW_SCHEMA,
            owner_id: "1001:16384:app",
          }],
        });
      }
      if (sql.includes("FROM compute.native_epoch")) {
        if (sql.includes("WHERE name<>$1")) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({
          rows: [{
            name: "upgraded_empty",
            publications: ["shared_pub"],
            slots: ["shared_slot"],
            source_schema: "duckstream_carriers",
            pipeline_url: "http://rw:4566/v0/pipelines/upgraded_empty",
            rw_schema: APP_SHARED_RW_SCHEMA,
            owner_id: "1001:16384:app",
          }],
        });
      }
      if (
        sql.includes(
          "SELECT EXISTS(SELECT 1 FROM compute.native_carrier_refs) AS present",
        )
      ) {
        return Promise.resolve({ rows: [{ present: true }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  const connect = (): Promise<RisingWaveSqlSession> =>
    Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        rwSql.push(sql);
        if (sql.includes("information_schema.schemata")) {
          return Promise.resolve({
            rows: [{ present: "rw_upgraded_empty" }] as unknown as R[],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });
  const runtime = new NativeRisingWave(
    "http://rw:4566",
    "upgraded_empty",
    {
      sql: "CREATE VIEW empty AS SELECT 1;",
      inputs: {},
      outputs: {},
      incremental: { inputs: {}, outputs: {} },
    },
    "b".repeat(64),
    "postgres://postgres@database/app",
    connect,
  );
  await runtime.initialize(db, {}, []);
  assertEquals(
    pgSql.some((s) => s.includes("DROP SCHEMA IF EXISTS") && s.includes("duckstream_carriers")),
    false,
  );
  assertEquals(
    pgSql.some((s) => s.includes("DELETE FROM compute.native_cdc")),
    false,
  );
  assertEquals(
    rwSql.some((s) => s.includes(`DROP SOURCE IF EXISTS "${APP_SHARED_RW_SCHEMA}"`)),
    false,
  );
});

// Disposable probe/canary databases sharing RISINGWAVE_URL with a live database
// have no compute.native_cdc row of their own and must never drop or touch the
// existing database's shared RisingWave CDC schema or readiness subscription.
Deno.test("native initialize scopes shared RisingWave CDC schema by database owner and preserves sibling databases", async () => {
  const probeUri = "postgres://postgres@database/subscription_probe_disposable";
  const probeSchema = sharedRwSchema(probeUri);
  assert(probeSchema !== APP_SHARED_RW_SCHEMA);
  assert(probeSchema !== "rw__cdc");

  const probeCarrier = carrierName(
    { table: "items", projection: "id" },
    [{ name: "id", type: "VARCHAR" }],
  );
  const rwSql: string[] = [];
  const client = {
    query: (sql: string) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({
          rows: [{ owner_id: "1001:32768:subscription_probe_disposable" }],
        });
      }
      if (sql.includes("SELECT count(*)::int AS n FROM")) {
        return Promise.resolve({ rows: [{ n: 1 }] });
      }
      if (sql.includes("AS present")) {
        return Promise.resolve({ rows: [{ present: false }] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) =>
      Promise.resolve({
        rows: sql.includes("pg_replication_slots")
          ? [{ active: true, flushed: true }]
          : [],
      }),
  } as unknown as pg.Pool;
  const connect = (): Promise<RisingWaveSqlSession> =>
    Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        rwSql.push(sql);
        if (sql.includes("information_schema.schemata")) {
          return Promise.resolve({
            rows: [{
              present: pipelineSchemaName("subscription-adoption-probe"),
            }] as unknown as R[],
          });
        }
        if (sql.includes(`FROM "${probeSchema}"."${probeCarrier}"`)) {
          return Promise.resolve({ rows: [{ n: 1 }] as unknown as R[] });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });
  const runtime = new NativeRisingWave(
    "http://rw:4566",
    "subscription-adoption-probe",
    {
      sql: "CREATE TABLE probe(id VARCHAR);\nCREATE VIEW empty AS SELECT 1;",
      inputs: {
        probe: {
          query: "SELECT id FROM items",
          fields: [{ name: "id", type: "VARCHAR" }],
        },
      },
      outputs: {},
      incremental: {
        inputs: { probe: { table: "items", projection: "id" } },
        outputs: {},
      },
    },
    "c".repeat(64),
    probeUri,
    connect,
  );
  await runtime.initialize(db, {}, []);
  assertEquals(
    rwSql.some((s) =>
      s.includes(`"${APP_SHARED_RW_SCHEMA}"`) ||
      s.includes('"rw__cdc"')
    ),
    false,
  );
  assert(rwSql.includes(`CREATE SCHEMA "${probeSchema}"`));
});

// Restoring or cloning a PostgreSQL database under a new name copies
// compute.native_cdc.rw_schema from the source database; initialize() must
// reject that mismatched non-legacy owner before issuing any RisingWave DDL.
Deno.test("native initialize rejects copied CDC schema ownership from another database before issuing RisingWave DDL", async () => {
  const rwSql: string[] = [];
  const client = {
    query: (sql: string) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({
          rows: [{ owner_id: "2002:24576:cloned_staging" }],
        });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "prod_pub",
            slot: "prod_slot",
            endpoint: "http://rw:4566",
            source_hash: "prod_hash",
            rw_schema: APP_SHARED_RW_SCHEMA,
            owner_id: "1001:16384:app",
          }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  const connect = (): Promise<RisingWaveSqlSession> =>
    Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        rwSql.push(sql);
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });
  const cloned = new NativeRisingWave(
    "http://rw:4566",
    "cloned-pipeline",
    {
      sql: "CREATE VIEW empty AS SELECT 1;",
      inputs: {},
      outputs: {},
      incremental: { inputs: {}, outputs: {} },
    },
    "d".repeat(64),
    "postgres://postgres@database/cloned_staging",
    connect,
  );
  await assertRejects(
    () => cloned.initialize(db, {}, []),
    Error,
    "refusing to modify native CDC ledger copied from 1001:16384:app in 2002:24576:cloned_staging",
  );
  assertEquals(rwSql, []);

  // Missing PostgreSQL owner identity fails closed before any RisingWave DDL.
  const emptyOwnerDb = {
    connect: () =>
      Promise.resolve({
        query: () => Promise.resolve({ rows: [] }),
        release() {},
      }),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  await assertRejects(
    () => cloned.initialize(emptyOwnerDb, {}, []),
    Error,
    "failed to query PostgreSQL database owner identity",
  );
  assertEquals(rwSql, []);

  // Unscoped or missing rw_schema in compute.native_cdc is rejected outright
  // without ever connecting to or dropping a global rw__cdc schema.
  const oldEndpointCalls: string[] = [];
  const unscopedClient = {
    query: (sql: string) => {
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({
          rows: [{ owner_id: "2002:24576:cloned_staging" }],
        });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "legacy_pub",
            slot: "legacy_slot",
            endpoint: "http://old-rw:4566",
            source_hash: "legacy_hash",
            rw_schema: null,
            owner_id: null,
          }],
        });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const unscopedDb = {
    connect: () => Promise.resolve(unscopedClient),
    query: () => Promise.resolve({ rows: [] }),
  } as unknown as pg.Pool;
  const unscoped = new NativeRisingWave(
    "http://new-rw:4566",
    "cloned-legacy",
    {
      sql: "CREATE VIEW empty AS SELECT 1;",
      inputs: {},
      outputs: {},
      incremental: { inputs: {}, outputs: {} },
    },
    "e".repeat(64),
    "postgres://postgres@database/cloned_staging",
    (url) =>
      Promise.resolve({
        query<R extends Record<string, unknown> = Record<string, unknown>>(
          sql: string,
        ): Promise<{ rows: R[] }> {
          (url === "http://old-rw:4566" ? oldEndpointCalls : rwSql).push(sql);
          return Promise.resolve({ rows: [] });
        },
        end: () => Promise.resolve(),
      }),
  );
  await assertRejects(
    () => unscoped.initialize(unscopedDb, {}, []),
    Error,
    "refusing to modify native CDC ledger without database-scoped RisingWave schema",
  );
  assertEquals(oldEndpointCalls, []);
  assertEquals(rwSql, []);
});

// When DATABASE_URL relocates (e.g., short hostname -> FQDN) on the same verified
// PostgreSQL database (matching owner_id), initialize() allows the address change,
// drops the old rw__cdc_<old> readiness + schema, and recreates the new shared schema.
Deno.test("native initialize migrates shared schema when verified database address relocates", async () => {
  const oldUri = "postgres://postgres@old-db-host/app";
  const newUri = "postgres://postgres@database/app";
  const oldSharedRwSchema = sharedRwSchema(oldUri);
  const newSharedRwSchema = sharedRwSchema(newUri);
  const rwSql: string[] = [];

  const client = {
    query: (sql: string) => {
      if (sql.includes("INSERT INTO compute.native_epoch")) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "old_pub",
            slot: "old_slot",
            endpoint: "http://rw:4566",
            source_hash: "old_hash",
            rw_schema: oldSharedRwSchema,
            owner_id: "1001:16384:app",
          }],
        });
      }
      if (sql.includes("FROM compute.native_carriers")) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string) => {
      if (sql.includes("FROM pg_stat_activity") || sql.includes("pg_replication_slots")) {
        return Promise.resolve({ rows: [{ active: true, flushed: true }] });
      }
      if (sql.includes("count(*)::bigint")) {
        return Promise.resolve({ rows: [{ n: 0 }] });
      }
      return Promise.resolve({ rows: [] });
    },
  } as unknown as pg.Pool;

  const connect = (): Promise<RisingWaveSqlSession> =>
    Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        rwSql.push(sql);
        if (sql.includes("rw_catalog.rw_schemas")) {
          return Promise.resolve({
            rows: [{ id: 7 }] as unknown as R[],
          });
        }
        if (sql.includes("rw_catalog.rw_tables")) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes(`FROM "${newSharedRwSchema}".`)) {
          return Promise.resolve({ rows: [{ n: 0 }] as unknown as R[] });
        }
        if (sql.includes("rw_table_fragments")) {
          return Promise.resolve({
            rows: [{ actor_count: 1, backfill: [] }] as unknown as R[],
          });
        }
        if (sql.includes("rw_catalog.rw_internal_tables")) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes("information_schema.schemata")) {
          return Promise.resolve({
            rows: [{ present: "rw_relocated" }] as unknown as R[],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });

  const runtime = new NativeRisingWave(
    "http://rw:4566",
    "relocated",
    {
      sql: "CREATE TABLE orders(id VARCHAR);\nCREATE VIEW out AS SELECT id FROM captured_orders;",
      inputs: {
        orders: {
          query: "SELECT id FROM items",
          fields: [{ name: "id", type: "VARCHAR" }],
        },
      },
      outputs: {},
      incremental: {
        inputs: {
          orders: { table: "items", projection: "id AS id" },
        },
        outputs: {},
      },
    },
    "f".repeat(64),
    newUri,
    connect,
  );
  await runtime.initialize(db, { orders: [] }, []);
  assert(
    rwSql.includes(`DROP SUBSCRIPTION IF EXISTS "${oldSharedRwSchema}".__readiness`),
  );
  assert(
    rwSql.includes(`DROP SCHEMA IF EXISTS "${oldSharedRwSchema}" CASCADE`),
  );
  assert(
    rwSql.includes(`CREATE SCHEMA "${newSharedRwSchema}"`),
  );
});

Deno.test("native initialize drops and rebuilds RisingWave carrier table when PostgreSQL carrier OID changed", async () => {
  const uri = "postgres://postgres@database/app";
  const sharedSchema = sharedRwSchema(uri);
  const program = {
    sql: "CREATE TABLE orders(id VARCHAR);\nCREATE VIEW out AS SELECT id FROM captured_orders;",
    inputs: {
      orders: {
        query: "SELECT id FROM items",
        fields: [{ name: "id", type: "VARCHAR" }],
      },
    },
    outputs: {},
    incremental: {
      inputs: {
        orders: { table: "items", projection: "id AS id" },
      },
      outputs: {},
    },
  };
  const carrier = carrierName(
    program.incremental.inputs.orders,
    program.inputs.orders.fields,
  );
  const matchingSourceHash = [
    ...new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(
          sharedSourceSql(
            { uri, slot: "shared_slot", publication: "shared_pub" },
            sharedSchema,
          ),
        ),
      ),
    ),
  ].map((b) => b.toString(16).padStart(2, "0")).join("");
  const rwSql: string[] = [];
  const dbUpdates: { sql: string; args?: unknown[] }[] = [];

  const client = {
    query: (sql: string) => {
      if (sql.includes("INSERT INTO compute.native_epoch")) {
        return Promise.resolve({ rows: [] });
      }
      if (sql.includes("pg_control_system()")) {
        return Promise.resolve({ rows: [{ owner_id: "1001:16384:app" }] });
      }
      if (sql.includes("FROM compute.native_cdc WHERE id = 1")) {
        return Promise.resolve({
          rows: [{
            publication: "shared_pub",
            slot: "shared_slot",
            endpoint: "http://rw:4566",
            source_hash: matchingSourceHash,
            rw_schema: sharedSchema,
            owner_id: "1001:16384:app",
          }],
        });
      }
      if (sql.includes("WHERE name<>$1")) {
        return Promise.resolve({
          rows: [{
            name: "peer",
            publications: ["shared_pub"],
            slots: ["shared_slot"],
            rw_schema: sharedSchema,
          }],
        });
      }
      if (sql.includes("AS schema_present")) {
        return Promise.resolve({
          rows: [{ schema_present: true, pub_present: true, slot_healthy: true }],
        });
      }
      if (sql.includes("AS live_oid")) {
        return Promise.resolve({
          rows: [{ carrier, live_oid: "99002", recorded_oid: "11001" }],
        });
      }
      if (sql.includes("FROM compute.native_carriers")) {
        return Promise.resolve({ rows: [] });
      }
      return Promise.resolve({ rows: [] });
    },
    release() {},
  };
  const db = {
    connect: () => Promise.resolve(client),
    query: (sql: string, args?: unknown[]) => {
      dbUpdates.push({ sql, args });
      if (sql.includes("pg_replication_slots")) {
        return Promise.resolve({ rows: [{ active: true, flushed: true }] });
      }
      if (sql.includes("count(*)::bigint")) {
        return Promise.resolve({ rows: [{ n: 0 }] });
      }
      return Promise.resolve({ rows: [] });
    },
  } as unknown as pg.Pool;

  const connect = (): Promise<RisingWaveSqlSession> =>
    Promise.resolve({
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        rwSql.push(sql);
        if (sql.includes("rw_catalog.rw_tables")) {
          return Promise.resolve({ rows: [{ name: carrier }] as unknown as R[] });
        }
        if (sql.includes("rw_catalog.rw_schemas")) {
          return Promise.resolve({
            rows: [
              { id: 7, name: sharedSchema },
              { id: 8, name: "rw_peer" },
            ] as unknown as R[],
          });
        }
        if (sql.includes("rw_catalog.rw_sources")) {
          return Promise.resolve({
            rows: [{ name: SHARED_RW_SOURCE }] as unknown as R[],
          });
        }
        if (sql.includes(`FROM "${sharedSchema}".`)) {
          return Promise.resolve({ rows: [{ n: 0 }] as unknown as R[] });
        }
        if (sql.includes("rw_table_fragments")) {
          return Promise.resolve({
            rows: [{ actor_count: 1, backfill: [] }] as unknown as R[],
          });
        }
        if (sql.includes("rw_catalog.rw_internal_tables")) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes("information_schema.schemata")) {
          return Promise.resolve({
            rows: [{ present: "rw_recreated" }] as unknown as R[],
          });
        }
        return Promise.resolve({ rows: [] });
      },
      end: () => Promise.resolve(),
    });

  const runtime = new NativeRisingWave(
    "http://rw:4566",
    "recreated",
    program,
    "1".repeat(64),
    uri,
    connect,
  );
  await runtime.initialize(db, { orders: [] }, []);
  const dropIdx = rwSql.indexOf(
    `DROP TABLE IF EXISTS "${sharedSchema}"."${carrier}" CASCADE`,
  );
  const createIdx = rwSql.findIndex((s) =>
    s.startsWith(`CREATE TABLE "${sharedSchema}"."${carrier}"`)
  );
  assert(dropIdx >= 0, "expected stale RisingWave carrier table drop");
  assert(createIdx > dropIdx, "expected RisingWave carrier table rebuild after drop");
  assertEquals(
    dbUpdates.some((u) =>
      u.sql.includes("UPDATE compute.native_carriers SET carrier_oid = $2::oid") &&
      u.args?.[0] === carrier &&
      u.args?.[1] === "99002"
    ),
    true,
  );
});
