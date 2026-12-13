import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { type Batches, type BatchSpec, DEFERRED_CAPTURE, openBatches } from "./batches.ts";
import { BoundedRuntime } from "./bounded-runtime.ts";
import type { DeltaStep } from "./deltas.ts";
import { computeReadiness } from "./main.ts";
import { reconcileNativeResources } from "./native-cleanup.ts";
import { openNativeReadiness } from "./native-readiness.ts";
import { NativeRuntime } from "./native-runtime.ts";
import { carrierRelation, type IncrementalProgram } from "./native-sources.ts";
import { pgTest, postgres } from "./pg-machine-test.ts";
import { table as portableTypes } from "./portable-fixture.ts";

type Row = Record<string, unknown>;
const rowKey = (row: Row) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(row).sort(([a], [b]) => a.localeCompare(b)),
    ),
  );
const version = "a".repeat(64);
const program: IncrementalProgram = {
  sql:
    "CREATE TABLE source_item(id VARCHAR, bucket VARCHAR, amount INTEGER); CREATE MATERIALIZED VIEW result_totals AS SELECT bucket,SUM(amount) AS amount FROM source_item GROUP BY bucket;",
  inputs: {
    source_item: {
      query: "SELECT * FROM item",
      fields: [{ name: "id", type: "VARCHAR" }, {
        name: "bucket",
        type: "VARCHAR",
      }, { name: "amount", type: "INTEGER" }],
    },
  },
  outputs: {
    totals: {
      view: "result_totals",
      fields: [{ name: "bucket", type: "VARCHAR" }, {
        name: "amount",
        type: "BIGINT",
      }],
    },
  },
  incremental: {
    inputs: { source_item: { table: "item", projection: "id,bucket,amount" } },
    outputs: {
      totals: {
        partitionQuery: "SELECT bucket AS __partition,* FROM result_totals",
      },
    },
  },
};

Deno.test("native CDC rejects publication cycles independently of coordinator invalidation", () => {
  const runtime = (name: string, source: string, sink: string) =>
    new NativeRuntime(
      {} as pg.Pool,
      "http://unused.invalid",
      { name, to: [sink], calculate: () => Promise.resolve({}) },
      {
        ...program,
        incremental: {
          ...program.incremental,
          inputs: {
            source_item: { table: source, projection: "id,bucket,amount" },
          },
        },
      },
      version,
      "postgresql://unused.invalid/database",
      {},
    );
  const self = runtime("self", "item", "item");
  assertThrows(
    () => NativeRuntime.validateGraph([self]),
    Error,
    "computation cycle: self -> self",
  );
  const first = runtime("first", "second_sink", "first_sink");
  const second = runtime("second", "first_sink", "second_sink");
  assertThrows(
    () => NativeRuntime.validateGraph([first, second]),
    Error,
    "computation cycle: first -> second -> first",
  );
  const ratings = runtime("ratings", "game", "team_rating");
  const chances = runtime("chances", "team_rating", "team_chance");
  const ordered = NativeRuntime.validateGraph([chances, ratings]);
  assertEquals(ordered.map((r) => r.spec.name), ["ratings", "chances"]);
  assertEquals(NativeRuntime.validateGraph([]), []);
  assertEquals([
    ratings.spec.reads,
    ratings.spec.to,
    chances.spec.reads,
    chances.spec.to,
  ], [[], [], [], []]);
});

async function until(ready: () => Promise<boolean>) {
  for (let n = 0; n < 1000; n++) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("native runtime did not settle");
}
const ids = {
  a: "abcdefab-1234-5678-9000-000000000001",
  b: "abcdefab-1234-5678-9000-000000000002",
};
async function fixture(uuid = false) {
  const server = await postgres();
  const db = new pg.Pool({ connectionString: server.url });
  try {
    await db.query(`CREATE ROLE service NOLOGIN;
    CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
    CREATE TABLE item(id text PRIMARY KEY,bucket text NOT NULL,amount int NOT NULL);
    INSERT INTO item VALUES ('a1','a',2),('a2','a',3),('b1','b',7);
    CREATE TABLE sink(id ${
      uuid ? "uuid" : "text"
    } PRIMARY KEY,amount bigint NOT NULL);
    INSERT INTO sink VALUES ('${
      uuid ? "abcdefab-1234-5678-9000-000000000003" : "obsolete"
    }',99);
    GRANT ALL ON sink TO service;`);
  } catch (error) {
    await db.end();
    await server[Symbol.asyncDispose]();
    throw error;
  }
  let batches: Batches | undefined;
  let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
  let runtime: NativeRuntime;
  let baseline: Row[] = [];
  let acknowledged = new Set<string>();
  const baselines: Row[][] = [];
  const calculated: string[] = [];
  let failCalculation = false;
  let beforeCalculate:
    | ((bucket: string) => Promise<Row[] | void>)
    | undefined;
  let failAck = false;
  let overlap = false;
  let noise = false;
  let activeVersion = version;
  const totals = async () =>
    (await db.query(
      `SELECT bucket AS __partition,bucket,SUM(amount)::int AS amount FROM ${
        carrierRelation(program, "source_item")
      } GROUP BY bucket ORDER BY bucket`,
    )).rows as Row[];
  const difference = async (): Promise<DeltaStep> => {
    const current = await totals();
    const old = new Map(baseline.map((row) => [rowKey(row), row]));
    const next = new Map(current.map((row) => [rowKey(row), row]));
    return {
      totals: [
        ...[...old].filter(([key]) => !next.has(key)).map(([, row]) => ({
          row,
          weight: -1,
        })),
        ...[...next].filter(([key]) => !old.has(key)).map(([, row]) => ({
          row,
          weight: 1,
        })),
      ],
    };
  };
  async function start(
    nextVersion = version,
    write: "replace" | "upsert" = "replace",
  ) {
    activeVersion = nextVersion;
    runtime = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "totals",
        to: ["sink"],
        sinkWrites: { sink: write },
        calculate: (value) => {
          const { totals } = value as { totals: Row[] };
          const buckets = totals.map((row) => String(row.bucket)).join(",");
          calculated.push(buckets);
          if (beforeCalculate) {
            return beforeCalculate(buckets).then((rows) => ({
              sink: rows ??
                totals.map((row) => ({ id: row.bucket, amount: row.amount })),
            }));
          }
          if (failCalculation) {
            throw new Error(
              "calculation interrupted after durable capture",
            );
          }
          return Promise.resolve({
            sink: totals.map((row) => ({
              id: uuid
                ? (overlap
                  ? ids.a.replaceAll("-", "").toUpperCase()
                  : ids[row.bucket as keyof typeof ids])
                : overlap
                ? "a"
                : row.bucket,
              amount: row.amount,
            })),
          });
        },
      },
      program,
      activeVersion,
      server.url,
      { role: "service" },
    );
    runtime.engine.check = () => Promise.resolve();
    runtime.engine.initialize = (_db, initial, ids) => {
      baseline = structuredClone(initial.totals);
      baselines.push(structuredClone(baseline));
      acknowledged = new Set(ids);
      return Promise.resolve();
    };
    runtime.engine.pending = async () => (await difference()).totals.length > 0;
    runtime.engine.capture = async () => {
      const delta = await difference();
      if (noise && baseline.length) {
        delta.totals = [...delta.totals, { row: baseline[0], weight: -1 }, {
          row: baseline[0],
          weight: 1,
        }];
      }
      return delta;
    };
    runtime.engine.acknowledge = (id, delta) => {
      if (!acknowledged.has(id)) {
        const rows = new Map(baseline.map((row) => [rowKey(row), row]));
        for (const { row, weight } of delta.totals) {
          if (weight < 0) rows.delete(rowKey(row));
          else rows.set(rowKey(row), row);
        }
        baseline = [...rows.values()];
        acknowledged.add(id);
      }
      if (failAck) return Promise.reject(new Error("ambiguous acknowledgment"));
      return Promise.resolve();
    };
    batches = await openBatches(server.url, [runtime.spec], {
      coalesceMs: 0,
      pollInterval: 20,
    });
    await runtime.initialize();
  }
  async function poll() {
    if (await runtime.pending()) await batches!.invalidateNames(["totals"]);
    await until(async () =>
      (await db.query("SELECT requested=completed AS done FROM compute.batch"))
        .rows[0].done
    );
  }
  return {
    db,
    calculated,
    baselines,
    start,
    poll,
    runtime: () => runtime,
    fail: (value: boolean) => failCalculation = value,
    beforeCalculate: (hook: typeof beforeCalculate) => beforeCalculate = hook,
    failAck: (value: boolean) => failAck = value,
    overlap: (value: boolean) => overlap = value,
    noise: (value: boolean) => noise = value,
    invalidate: () => batches!.invalidateNames(["totals"]),
    async failed() {
      await until(async () =>
        (await db.query(
          "SELECT count(*)::int AS n FROM graphile_worker.jobs WHERE attempts>0 AND locked_at IS NULL",
        )).rows[0].n === 1
      );
    },
    async listen() {
      runtime.engine.subscribe = (signal) => new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener("abort", () => resolve(), {once:true});
      });
      readiness = await openNativeReadiness(server.url, db, [runtime], batches!);
      return readiness;
    },
    async stop() {
      await readiness?.close();
      readiness = undefined;
      await batches!.close();
      batches = undefined;
    },
    async [Symbol.asyncDispose]() {
      await readiness?.close();
      if (batches) await batches.close();
      await db.end();
      await server[Symbol.asyncDispose]();
    },
  };
}

pgTest(
  "native partitions bootstrap, update, delete and restart without unrelated recomputation",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    assertEquals(f.calculated, ["a", "b"]);
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }],
    );
    const b =
      (await f.db.query("SELECT xmin::text AS tx FROM sink WHERE id='b'"))
        .rows[0].tx;
    await f.db.query("UPDATE item SET amount=4 WHERE id='a1'");
    await f.poll();
    assertEquals(f.calculated, ["a", "b", "a"]);
    assertEquals(
      (await f.db.query("SELECT xmin::text AS tx FROM sink WHERE id='b'"))
        .rows[0].tx,
      b,
    );
    await f.db.query("DELETE FROM item WHERE bucket='a'");
    await f.poll();
    assertEquals(f.calculated, ["a", "b", "a", ""]);
    assertEquals((await f.db.query("SELECT id,amount::int FROM sink")).rows, [{
      id: "b",
      amount: 7,
    }]);
    assertEquals(
      (await f.db.query("SELECT id,partition FROM compute.stream_owner")).rows,
      [{ id: "b", partition: "b" }],
    );
    await f.stop();
    await f.start();
    assertEquals(f.baselines.at(-1), [{
      __partition: "b",
      bucket: "b",
      amount: 7,
    }]);
    await f.poll();
    assertEquals(f.calculated, ["a", "b", "a", ""]);
  },
);

pgTest(
  "native upsert to replacement retracts unowned history across a captured upgrade restart",
  async () => {
    await using f = await fixture();
    await f.start(version, "upsert");
    await f.poll();
    await f.db.query("DELETE FROM item WHERE bucket='a'");
    await f.poll();
    assertEquals(
      (await f.db.query("SELECT id FROM sink ORDER BY id")).rows,
      [{ id: "a" }, { id: "b" }, { id: "obsolete" }],
    );
    await f.stop();
    const upgraded = "b".repeat(64);
    f.fail(true);
    await f.start(upgraded);
    await f.invalidate();
    await f.failed();
    await f.stop();
    f.fail(false);
    await f.db.query("UPDATE graphile_worker._private_jobs SET run_at=now()");
    await f.start(upgraded);
    await f.poll();
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "b", amount: 7 }],
    );
    const calculations = f.calculated.length;
    await f.stop();
    await f.start(upgraded);
    await f.poll();
    assertEquals(f.calculated.length, calculations);
    assertEquals(
      (await f.db.query("SELECT id FROM sink ORDER BY id")).rows,
      [{ id: "b" }],
    );
  },
);

pgTest(
  "native retained capture survives restart and then processes newer source state",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    f.fail(true);
    await f.db.query("UPDATE item SET amount=4 WHERE id='a1'");
    await f.invalidate();
    await f.failed();
    assertEquals(
      (await f.db.query("SELECT amount::int FROM sink WHERE id='a'")).rows,
      [{ amount: 5 }],
    );
    await f.stop();
    f.fail(false);
    await f.db.query(
      "UPDATE item SET amount=8 WHERE id='a1'; UPDATE graphile_worker._private_jobs SET run_at=now()",
    );
    await f.start();
    assertEquals(
      f.baselines.at(-1)!.find((row) => row.bucket === "a")!.amount,
      7,
    );
    await until(async () =>
      (await f.db.query(
        "SELECT requested=completed AS done FROM compute.batch",
      )).rows[0].done
    );
    assertEquals(
      (await f.db.query("SELECT amount::int FROM sink WHERE id='a'")).rows,
      [{ amount: 7 }],
    );
    await f.poll();
    assertEquals(
      (await f.db.query("SELECT amount::int FROM sink WHERE id='a'")).rows,
      [{ amount: 11 }],
    );
    assertEquals(f.calculated, ["a", "b", "a", "a", "a"]);
  },
);

pgTest(
  "native partition ownership rejects cross-partition replacement atomically",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    const before = (await f.db.query(
      "SELECT key,outputs FROM compute.stream_partition ORDER BY key",
    )).rows;
    f.overlap(true);
    await f.db.query("UPDATE item SET amount=9 WHERE id='b1'");
    await f.invalidate();
    await f.failed();
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }],
    );
    assertEquals(
      (await f.db.query(
        "SELECT key,outputs FROM compute.stream_partition ORDER BY key",
      )).rows,
      before,
    );
    assertEquals(
      (await f.db.query(
        "SELECT id,partition FROM compute.stream_owner ORDER BY id",
      )).rows,
      [{ id: "a", partition: "a" }, { id: "b", partition: "b" }],
    );
    assertEquals(
      (await f.db.query("SELECT completed,claimed FROM compute.batch")).rows,
      [{ completed: "1", claimed: "2" }],
    );
  },
);

pgTest(
  "a consolidated no-op delta cannot recalculate a native partition",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    f.noise(true);
    await f.invalidate();
    await f.poll();
    assertEquals(f.calculated, ["a", "b"]);
  },
);

pgTest(
  "native ownership canonicalizes UUID aliases across sequential partition publications",
  async () => {
    await using f = await fixture(true);
    await f.start();
    await f.poll();
    f.overlap(true);
    await f.db.query("UPDATE item SET amount=9 WHERE id='b1'");
    await f.invalidate();
    await f.failed();
    assertEquals(
      (await f.db.query("SELECT id::text,amount::int FROM sink ORDER BY id"))
        .rows,
      [{ id: ids.a, amount: 5 }, { id: ids.b, amount: 7 }],
    );
    assertEquals(
      (await f.db.query(
        "SELECT id,partition FROM compute.stream_owner ORDER BY id",
      )).rows,
      [{ id: ids.a, partition: "a" }, { id: ids.b, partition: "b" }],
    );
  },
);

pgTest(
  "ambiguous native acknowledgment fails polling and resumes the durable claim after reconstruction",
  async () => {
    await using f = await fixture();
    await f.start();
    f.failAck(true);
    await f.invalidate();
    await f.failed();
    await assertRejects(
      () => f.runtime().pending(),
      Error,
      "ambiguous acknowledgment",
    );
    assertEquals(f.calculated, []);
    assertEquals(
      (await f.db.query(
        "SELECT count(*)::int AS n FROM compute.stream_partition",
      )).rows,
      [{ n: 2 }],
    );
    assertEquals(
      (await f.db.query("SELECT completed,claimed FROM compute.batch")).rows,
      [{ completed: "0", claimed: "1" }],
    );
    await f.stop();
    f.failAck(false);
    await f.db.query("UPDATE graphile_worker._private_jobs SET run_at=now()");
    await f.start();
    await until(async () =>
      (await f.db.query(
        "SELECT requested=completed AS done FROM compute.batch",
      )).rows[0].done
    );
    assertEquals(f.calculated, ["a", "b"]);
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }],
    );
  },
);

pgTest(
  "foreign-key supersession retains every unpublished partition despite unrelated successor deltas",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    await f.db.query(
      `CREATE TABLE bucket(id text PRIMARY KEY); INSERT INTO bucket VALUES ('a'),('b');
    ALTER TABLE sink ADD FOREIGN KEY(id) REFERENCES bucket(id) ON DELETE CASCADE`,
    );
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calculate = f.runtime().spec.calculate;
    f.runtime().spec.calculate = async (value) => {
      began.resolve();
      await release.promise;
      return await calculate(value);
    };
    try {
      await f.db.query(
        "UPDATE item SET amount=4 WHERE id='a1'; UPDATE item SET amount=9 WHERE id='b1'",
      );
      await f.invalidate();
      await began.promise;
      await f.db.query(
        "DELETE FROM item WHERE bucket='a'; DELETE FROM bucket WHERE id='a'",
      );
      await f.invalidate();
      release.resolve();
      await until(async () =>
        (await f.db.query(
          "SELECT requested=completed AS done FROM compute.batch",
        )).rows[0].done
      );
      assertEquals(f.calculated, ["a", "b", "a", "b", "", "b"]);
      assertEquals((await f.db.query("SELECT id,amount::int FROM sink")).rows, [
        { id: "b", amount: 9 },
      ]);
      assertEquals(
        (await f.db.query("SELECT id,partition FROM compute.stream_owner"))
          .rows,
        [{ id: "b", partition: "b" }],
      );
      assertEquals(
        (await f.db.query(
          "SELECT last_superseded->>'reason' AS reason FROM compute.batch",
        )).rows,
        [{ reason: "foreign_key_violation" }],
      );
    } finally {
      release.resolve();
    }
  },
);

pgTest(
  "cascade deletion and identical source reinsertion repair sinks without relational deltas",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    await assertRejects(
      () => f.db.query("UPDATE sink SET id='orphan' WHERE id='a'"),
      Error,
      "derived sink identities are immutable",
    );
    await f.db.query("INSERT INTO sink VALUES ('manual',999)");
    assertEquals(await f.runtime().pending(), false);
    await f.db.query("DELETE FROM sink WHERE id='manual'");
    assertEquals(await f.runtime().pending(), false);
    await f.db.query(
      `CREATE TABLE bucket(id text PRIMARY KEY); INSERT INTO bucket VALUES ('a'),('b');
    ALTER TABLE item ADD FOREIGN KEY(bucket) REFERENCES bucket(id) ON DELETE CASCADE;
    ALTER TABLE sink ADD FOREIGN KEY(id) REFERENCES bucket(id) ON DELETE CASCADE`,
    );
    const before =
      (await f.db.query("SELECT xmin::text AS tx FROM sink WHERE id='b'"))
        .rows[0].tx;
    const replace = () =>
      f.db.query(`BEGIN;
    DELETE FROM bucket WHERE id='a'; INSERT INTO bucket VALUES ('a');
    INSERT INTO item VALUES ('a1','a',2),('a2','a',3); COMMIT`);
    await replace();
    assertEquals(await f.runtime().engine.pending(), false);
    assertEquals(await f.runtime().pending(), true);
    assertEquals((await f.db.query("SELECT id FROM sink")).rows, [{ id: "b" }]);
    await f.poll();
    assertEquals(f.calculated, ["a", "b", "a"]);
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }],
    );
    assertEquals(
      (await f.db.query("SELECT xmin::text AS tx FROM sink WHERE id='b'"))
        .rows[0].tx,
      before,
    );
    assertEquals(await f.runtime().pending(), false);
    await replace();
    await f.stop();
    await f.start();
    await f.poll();
    assertEquals(f.calculated, ["a", "b", "a", "a"]);
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }],
    );
    assertEquals(await f.runtime().pending(), false);
  },
);

pgTest(
  "native partitions publish as each finishes and a retry skips the published ones",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    let seen: Row[] | undefined;
    f.beforeCalculate(async (bucket) => {
      if (bucket !== "b" || seen) return;
      seen = (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id"))
        .rows;
      throw new Error("calculation interrupted after a published partition");
    });
    await f.db.query(
      "UPDATE item SET amount=20 WHERE id='a1'; UPDATE item SET amount=70 WHERE id='b1'",
    );
    const before = f.calculated.length;
    await f.invalidate();
    await f.failed();
    // b's calculation already saw a's new total; the batch was not settled.
    assertEquals(seen, [{ id: "a", amount: 23 }, { id: "b", amount: 7 }]);
    await f.db.query("UPDATE graphile_worker._private_jobs SET run_at=now()");
    await until(async () =>
      (await f.db.query(
        "SELECT requested=completed AS done FROM compute.batch",
      )).rows[0].done
    );
    assertEquals(f.calculated.slice(before), ["a", "b", "b"]);
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 23 }, { id: "b", amount: 70 }],
    );
    assertEquals(
      (await f.db.query(
        "SELECT count(*)::int AS n FROM compute.stream_partition WHERE dirty",
      )).rows,
      [{ n: 0 }],
    );
  },
);

pgTest(
  "a row moving to a later slice's partition is updated in place, not deleted",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    await f.db.query(`CREATE TABLE note(id text PRIMARY KEY,sink_id text NOT NULL REFERENCES sink(id) ON DELETE CASCADE ON UPDATE CASCADE);
      INSERT INTO note VALUES ('n','a')`);
    let renamed = "";
    f.beforeCalculate(async (bucket) => {
      if (bucket === "a") return [];
      // Released by a but not yet claimed, the row's identity stays fixed.
      renamed = await f.db.query("UPDATE sink SET id='z' WHERE id='a'").then(
        () => "accepted",
        (error) => error.message,
      );
      return [{ id: "a", amount: 70 }, { id: "b", amount: 70 }];
    });
    await f.db.query(
      "UPDATE item SET amount=20 WHERE id='a1'; UPDATE item SET amount=70 WHERE id='b1'",
    );
    await f.poll();
    assertEquals(
      (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 70 }, { id: "b", amount: 70 }],
    );
    assertEquals(renamed, "derived sink identities are immutable");
    // A delete before the later slice claimed the row would have cascaded.
    assertEquals((await f.db.query("SELECT id FROM note")).rows, [{ id: "n" }]);
    assertEquals(
      (await f.db.query("SELECT count(*)::int AS n FROM compute.stream_released"))
        .rows,
      [{ n: 0 }],
    );
  },
);

pgTest(
  "source and sink edits during calculation retain repairs outside the active partition",
  async () => {
    await using f = await fixture();
    await f.start();
    await f.poll();
    const began = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const calculate = f.runtime().spec.calculate;
    f.runtime().spec.calculate = async (value) => {
      began.resolve();
      await release.promise;
      return await calculate(value);
    };
    try {
      await f.db.query("UPDATE item SET amount=9 WHERE id='b1'");
      await f.invalidate();
      await began.promise;
      await f.db.query(
        "DELETE FROM sink WHERE id='a'; UPDATE sink SET amount=999 WHERE id='b'; UPDATE item SET amount=11 WHERE id='b1'",
      );
      release.resolve();
      await until(async () =>
        (await f.db.query(
          "SELECT requested=completed AS done FROM compute.batch",
        )).rows[0].done
      );
      assertEquals((await f.db.query("SELECT id,amount::int FROM sink")).rows, [
        { id: "b", amount: 9 },
      ]);
      assertEquals(
        (await f.db.query(
          "SELECT key FROM compute.stream_partition WHERE dirty",
        )).rows,
        [{ key: "a" }],
      );
      await f.poll();
      // The last batch runs b, whose source changed, before a, which only
      // repairs a sink edit.
      assertEquals(f.calculated, ["a", "b", "b", "b", "a"]);
      assertEquals(
        (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
        [{ id: "a", amount: 5 }, { id: "b", amount: 11 }],
      );
      assertEquals(await f.runtime().pending(), false);
    } finally {
      release.resolve();
    }
  },
);

pgTest(
  "openBatches native bootstrap includes source commits while installation waits for its fence",
  async () => {
    await using f = await fixture();
    const writer = await f.db.connect();
    await writer.query("BEGIN");
    await writer.query(
      "UPDATE item SET amount=11 WHERE id='a1'; DELETE FROM item WHERE id='a2'; INSERT INTO item VALUES ('c1','c',13)",
    );
    const starting = f.start();
    try {
      await until(async () =>
        (await f.db.query(
          `SELECT EXISTS(SELECT FROM pg_locks WHERE relation='public.item'::regclass
          AND mode='ShareRowExclusiveLock' AND NOT granted) AS blocked`,
        )).rows[0].blocked
      );
      // Bootstrap has already read the coordinator before reaching the source fence.
      await writer.query("COMMIT");
      await starting;
      assertEquals(
        (await f.db.query(
          `SELECT id,bucket,amount FROM ${
            carrierRelation(program, "source_item")
          } ORDER BY id`,
        )).rows,
        [
          { id: "a1", bucket: "a", amount: 11 },
          { id: "b1", bucket: "b", amount: 7 },
          { id: "c1", bucket: "c", amount: 13 },
        ],
      );
      await f.poll();
      assertEquals(
        (await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
        [
          { id: "a", amount: 11 },
          { id: "b", amount: 7 },
          { id: "c", amount: 13 },
        ],
      );
      await f.db.query("UPDATE item SET amount=17 WHERE id='c1'");
      await f.poll();
      assertEquals(
        (await f.db.query("SELECT amount::int FROM sink WHERE id='c'")).rows,
        [{ amount: 17 }],
      );
    } finally {
      await writer.query("ROLLBACK");
      writer.release();
      await starting;
    }
  },
);

// Single-partition global computations (e.g. ratings) exceed 5,000 rows and
// approach PostgreSQL's 256 MiB jsonb datum cap if stored inline.
pgTest(
  "oversized native partitions spill to stream_partition_chunk and survive restart",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
        CREATE TABLE item(id text PRIMARY KEY,bucket text NOT NULL,amount int NOT NULL);
        INSERT INTO item SELECT 'k'||i,'global',1 FROM generate_series(1,5200) i;
        CREATE TABLE sink(id text PRIMARY KEY,amount bigint NOT NULL);
        GRANT ALL ON sink TO service;`);
      const detailProgram: IncrementalProgram = {
        ...program,
        outputs: {
          totals: {
            view: "result_totals",
            fields: [
              { name: "id", type: "VARCHAR" },
              { name: "bucket", type: "VARCHAR" },
              { name: "amount", type: "INTEGER" },
            ],
          },
        },
        incremental: {
          ...program.incremental,
          outputs: {
            totals: {
              partitionQuery: "SELECT bucket AS __partition,* FROM source_item",
            },
          },
        },
      };
      let baselineRows = 0;
      const runOnce = async () => {
        let acked = false;
        const runtime = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "totals",
            to: ["sink"],
            calculate: (val) => {
              const { totals } = val as { totals: Row[] };
              return Promise.resolve({
                sink: [{
                  id: "global",
                  amount: totals.reduce((s, r) => s + Number(r.amount), 0),
                }],
              });
            },
          },
          detailProgram,
          version,
          server.url,
          { role: "service" },
        );
        runtime.engine.check = () => Promise.resolve();
        runtime.engine.initialize = (_db, initial) => {
          baselineRows = initial.totals.length;
          acked = baselineRows === 5200;
          return Promise.resolve();
        };
        runtime.engine.pending = () => Promise.resolve(!acked);
        runtime.engine.capture = async () => {
          if (acked) return { totals: [] };
          const { rows } = await db.query(
            `SELECT bucket AS __partition,id,bucket,amount FROM ${
              carrierRelation(detailProgram, "source_item")
            } ORDER BY id`,
          );
          return { totals: rows.map((row) => ({ row, weight: 1 })) };
        };
        runtime.engine.acknowledge = () => {
          acked = true;
          return Promise.resolve();
        };
        const batches = await openBatches(server.url, [runtime.spec], {
          coalesceMs: 0,
          pollInterval: 20,
          afterBootstrap: () => runtime.initialize(),
        });
        try {
          if (await runtime.pending()) {
            await batches.invalidateNames(["totals"]);
          }
          await until(async () =>
            (await db.query(
              "SELECT requested=completed AS done FROM compute.batch",
            )).rows[0].done
          );
        } finally {
          await batches.close();
          await runtime.close();
        }
      };
      await runOnce();
      assertEquals(baselineRows, 0);
      assertEquals(
        (await db.query(
          "SELECT count(*)::int AS n FROM compute.stream_partition_chunk",
        )).rows,
        [{ n: 2 }],
      );
      assertEquals(
        (await db.query("SELECT id,amount::int FROM sink")).rows,
        [{ id: "global", amount: 5200 }],
      );
      await runOnce();
      assertEquals(baselineRows, 5200);
    } finally {
      await db.end();
    }
  },
);

pgTest(
  "native bounded steps stream chunked global partitions, stage sink pages, repair manual edits, and clean scratch files",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    const directory = await Deno.makeTempDir();
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
        CREATE TABLE item(id text PRIMARY KEY,bucket text NOT NULL,amount int NOT NULL);
        INSERT INTO item SELECT 'item-' || lpad(i::text,4,'0'),'global',1 FROM generate_series(1,5200) i;
        CREATE TABLE sink(id text PRIMARY KEY,amount int NOT NULL);
        GRANT ALL ON sink TO service`);
      const detailProgram: IncrementalProgram = {
        ...program,
        outputs: {
          totals: {
            view: "result_totals",
            fields: [
              { name: "id", type: "VARCHAR" },
              { name: "bucket", type: "VARCHAR" },
              { name: "amount", type: "INTEGER" },
            ],
          },
        },
        incremental: {
          ...program.incremental,
          outputs: {
            totals: {
              partitionQuery:
                "SELECT '' AS __partition,id,bucket,amount FROM result_totals",
            },
          },
        },
      };
      // Unpaged ratings-style global partitions exceed V8 heap if routed through
      // monolithic calculate(); bounded steps page through DuckDB scratch tables.
      const stepBundle =
        `export const reads=[]; export const queries={}; export const finish=()=>({});
export async function plan(host, _seed, checkpoint) {
  if (checkpoint === 'done') return {checkpoint:'done',writes:{},done:true};
  const [row] = await host.query("SELECT coalesce(sum((value->>'amount')::INTEGER),0)::INTEGER AS total FROM duckstream_private.result_totals");
  return {checkpoint:'done',writes:{sink:[{id:'global',amount:row.total}]},done:true};
}`;
      const stepsRuntime = await BoundedRuntime.create({
        directory,
        databaseUrl: "",
        source: stepBundle,
        version,
        spec: {
          name: "totals",
          file: "totals.js",
          steps: "totals-steps",
          to: ["sink"],
          wasm: [],
        },
        reads: ["item"],
        queries: { totals: "SELECT id,bucket,amount FROM item" },
        runner: {
          run: () => {
            throw new Error("unexpected WASM");
          },
        },
      });
      await Deno.writeTextFile(
        `${directory}/capture-00000000-0000-4000-8000-000000000099.duckdb`,
        "orphan",
      );
      let acked = false;
      const runtime = new NativeRuntime(
        db,
        "http://unused.invalid",
        {
          name: "totals",
          to: ["sink"],
          calculate: () => {
            throw new Error("monolithic calculate must not run when steps exist");
          },
        },
        detailProgram,
        version,
        server.url,
        { role: "service" },
        { runtime: stepsRuntime, directory },
      );
      runtime.engine.check = () => Promise.resolve();
      runtime.engine.initialize = () => Promise.resolve();
      runtime.engine.pending = () => Promise.resolve(!acked);
      runtime.engine.capture = async () => {
        if (acked) return { totals: [] };
        const { rows } = await db.query(
          `SELECT '' AS __partition,id,bucket,amount FROM ${
            carrierRelation(detailProgram, "source_item")
          } ORDER BY id`,
        );
        return { totals: rows.map((row) => ({ row, weight: 1 })) };
      };
      runtime.engine.acknowledge = () => {
        acked = true;
        return Promise.resolve();
      };
      const batches = await openBatches(server.url, [runtime.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        afterBootstrap: () => runtime.initialize(),
      });
      try {
        if (await runtime.pending()) await batches.invalidateNames(["totals"]);
        await until(async () =>
          (await db.query(
            "SELECT requested=completed AS done FROM compute.batch",
          )).rows[0].done &&
          (await Array.fromAsync(Deno.readDir(directory))).length === 0
        );
        assertEquals(
          (await db.query("SELECT id,amount::int FROM sink")).rows,
          [{ id: "global", amount: 5200 }],
        );

        // Manual sink mutation marks the global partition dirty through compute.stream_owner.
        await db.query("UPDATE sink SET amount=0 WHERE id='global'");
        assertEquals(await runtime.pending(), true);
        await batches.invalidateNames(["totals"]);
        await until(async () =>
          (await db.query(
            "SELECT requested=completed AND completed=2 AS done FROM compute.batch",
          )).rows[0].done &&
          (await Array.fromAsync(Deno.readDir(directory))).length === 0
        );
        assertEquals(
          (await db.query("SELECT id,amount::int FROM sink")).rows,
          [{ id: "global", amount: 5200 }],
        );
      } finally {
        await batches.close();
        await runtime.close();
      }
    } finally {
      await Deno.remove(directory, { recursive: true });
      await db.end();
    }
  },
);

pgTest(
  "large partition batches page outputs through stream_partition without retaining full V8 maps",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
        CREATE TABLE item(id text PRIMARY KEY,bucket text NOT NULL,amount int NOT NULL);
        INSERT INTO item SELECT 'i-' || lpad(i::text,4,'0'),'p-' || lpad(i::text,4,'0'),i FROM generate_series(1,200) i;
        CREATE TABLE sink(id text PRIMARY KEY,amount int NOT NULL);
        CREATE TABLE child_sink(id text PRIMARY KEY,parent_id text NOT NULL REFERENCES sink(id),amount int NOT NULL);
        INSERT INTO sink VALUES ('stale',999);
        GRANT ALL ON sink,child_sink TO service`);
      let manyCalls = 0;
      let emitNaN = true;
      let acked = false;
      let parent = "p-0200";
      const runtime = new NativeRuntime(
        db,
        "http://unused.invalid",
        {
          name: "totals",
          to: ["sink", "child_sink"],
          calculate: () => Promise.reject(new Error("expected calculateMany")),
          calculateMany: (entries) => {
            if (emitNaN) {
              emitNaN = false;
              const [[firstKey]] = [...entries];
              return Promise.resolve({
                [firstKey]: {
                  sink: [{ id: firstKey, amount: Number.NaN }],
                  child_sink: [],
                },
              });
            }
            manyCalls++;
            return Promise.resolve(
              Object.fromEntries(
                [...entries].map(([k, val]) => {
                  const { totals } = val as { totals: Row[] };
                  return [
                    k,
                    {
                      sink: totals.map((r) => ({
                        id: r.bucket,
                        amount: r.amount,
                      })),
                      // Slice 0 references p-0200 from slice 1 to verify parent-first sink ordering across slices.
                      child_sink: totals.map((r) => ({
                        id: `c-${r.bucket}`,
                        parent_id: parent,
                        amount: r.amount,
                      })),
                    },
                  ];
                }),
              ),
            );
          },
        },
        program,
        version,
        server.url,
        { role: "service" },
      );
      runtime.engine.check = () => Promise.resolve();
      runtime.engine.initialize = () => Promise.resolve();
      runtime.engine.pending = () => Promise.resolve(!acked);
      runtime.engine.capture = async () => {
        if (acked) return { totals: [] };
        if (parent === "p-0201") {
          return {
            totals: [
              { row: { __partition: "p-0001", bucket: "p-0001", amount: 1 }, weight: -1 },
              { row: { __partition: "p-0001", bucket: "p-0001", amount: 5 }, weight: 1 },
              { row: { __partition: "p-0201", bucket: "p-0201", amount: 201 }, weight: 1 },
            ],
          };
        }
        const { rows } = await db.query(
          `SELECT bucket AS __partition,bucket,amount FROM ${
            carrierRelation(program, "source_item")
          } ORDER BY bucket`,
        );
        return { totals: rows.map((row) => ({ row, weight: 1 })) };
      };
      runtime.engine.acknowledge = () => {
        acked = true;
        return Promise.resolve();
      };
      const batches = await openBatches(server.url, [runtime.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        afterBootstrap: () => runtime.initialize(),
      });
      try {
        if (await runtime.pending()) await batches.invalidateNames(["totals"]);
        await until(async () =>
          (await db.query(
            "SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE attempts = 1 AND locked_at IS NULL AND last_error IS NOT NULL",
          )).rows[0].n === 1
        );
        await db.query("UPDATE graphile_worker._private_jobs SET run_at = now()");
        await until(async () =>
          (await db.query(
            "SELECT requested=completed AS done FROM compute.batch",
          )).rows[0].done
        );
        assertEquals(manyCalls, 2);
        assertEquals(
          (await db.query(
            "SELECT count(*)::int AS n,sum(amount)::int AS total FROM sink",
          )).rows,
          [{ n: 200, total: 20100 }],
        );
        assertEquals(
          (await db.query(
            "SELECT count(*)::int AS n,sum(amount)::int AS total FROM child_sink",
          )).rows,
          [{ n: 200, total: 20100 }],
        );
        assertEquals(
          (await db.query(
            "SELECT count(*)::int AS n FROM compute.stream_partition WHERE outputs <> '{}'::jsonb",
          )).rows,
          [{ n: 0 }],
        );
        // After adoption, p-0001's child references a parent only the later
        // partition p-0201 produces; sinks that reference each other publish
        // as one batch instead of one slice at a time.
        parent = "p-0201";
        acked = false;
        await batches.invalidateNames(["totals"]);
        await until(async () =>
          (await db.query(
            "SELECT requested=completed AS done FROM compute.batch",
          )).rows[0].done
        );
        assertEquals(
          (await db.query(
            "SELECT id,parent_id,amount FROM child_sink WHERE id IN ('c-p-0001','c-p-0201') ORDER BY id",
          )).rows,
          [
            { id: "c-p-0001", parent_id: "p-0201", amount: 5 },
            { id: "c-p-0201", parent_id: "p-0201", amount: 201 },
          ],
        );
      } finally {
        await batches.close();
        await runtime.close();
      }
    } finally {
      await db.end();
    }
  },
);

pgTest("native readiness repairs PostgreSQL-only damage and reconciles repairs missed while stopped", async () => {
  await using f = await fixture();
  await f.start();
  await f.listen();
  const repaired = async () => (await f.db.query("SELECT amount::int FROM sink WHERE id='a'")).rows[0]?.amount === 5;
  await until(repaired);
  await f.db.query("UPDATE sink SET amount=999 WHERE id='a'");
  await until(repaired);
  await until(async () => (await f.db.query("SELECT requested=completed AS done FROM compute.batch")).rows[0].done);
  await f.stop();
  await f.db.query("UPDATE sink SET amount=888 WHERE id='a'");
  await f.start();
  await f.listen();
  await until(repaired);
});

pgTest("native readiness leaves serialization, deadlock, and lock-timeout retries to the coordinator", async () => {
  for (const code of ["40001", "40P01", "55P03"]) {
    await using f = await fixture();
    await f.start();
    await f.db.query(`CREATE SEQUENCE capture_attempt;
      CREATE FUNCTION fail_capture_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('capture_attempt')=1 THEN
          RAISE EXCEPTION 'retry capture' USING ERRCODE='${code}';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER fail_capture_once BEFORE INSERT ON compute.stream_partition
        FOR EACH ROW EXECUTE FUNCTION fail_capture_once();`);
    const runtime = f.runtime();
    const capture = runtime.spec.capture;
    let retried = false;
    runtime.spec.capture = async (client, prepared) => {
      try {
        return await capture(client, prepared);
      } catch (error) {
        if (!(error instanceof pg.DatabaseError) || error.code !== code) throw error;
        // A readiness hint can run before the coordinator gets its next attempt.
        await runtime.check();
        retried = true;
        throw error;
      }
    };
    const watcher = await f.listen();
    await Promise.race([
      watcher.promise,
      until(async () => (await f.db.query(
        "SELECT requested>0 AND requested=completed AS done FROM compute.batch",
      )).rows[0].done),
    ]);
    assertEquals(retried, true);
    assertEquals((await f.db.query("SELECT id,amount::int FROM sink ORDER BY id")).rows,
      [{ id: "a", amount: 5 }, { id: "b", amount: 7 }]);
    await runtime.check();
  }
});

// Regression: on cold boot, downstream pipelines whose base-table inputs are
// already populated must wait for producer pipelines to publish their initial
// sinks and for RisingWave CDC to catch up, avoiding a throwaway unrated pass.
pgTest("cold bootstrap holds downstream native pipelines until producer sinks land and CDC catches up", async () => {
  await using server = await postgres();
  const db = new pg.Pool({ connectionString: server.url });
  let batches: Batches | undefined;
  let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
  const releaseRatings = Promise.withResolvers<void>();
  const ratingsStarted = Promise.withResolvers<void>();
  try {
    await db.query(`CREATE ROLE service NOLOGIN;
      CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
      CREATE TABLE game(id text PRIMARY KEY, bucket text NOT NULL, amount int NOT NULL);
      INSERT INTO game VALUES ('g1', 'a', 10);
      CREATE TABLE team_rating(id text PRIMARY KEY, rating int NOT NULL);
      CREATE TABLE team_chance(id text PRIMARY KEY, score int NOT NULL);
      GRANT ALL ON team_rating, team_chance TO service;`);

    const ratingsVersion = "1".repeat(64);
    const chancesVersion = "2".repeat(64);
    const ratingsProgram: IncrementalProgram = {
      sql: "CREATE TABLE source_game(id VARCHAR, bucket VARCHAR, amount INTEGER); CREATE MATERIALIZED VIEW out_ratings AS SELECT bucket, SUM(amount) AS rating FROM source_game GROUP BY bucket;",
      inputs: {
        source_game: {
          query: "SELECT * FROM game",
          fields: [
            { name: "id", type: "VARCHAR" },
            { name: "bucket", type: "VARCHAR" },
            { name: "amount", type: "INTEGER" },
          ],
        },
      },
      outputs: {
        ratings: {
          view: "out_ratings",
          fields: [
            { name: "bucket", type: "VARCHAR" },
            { name: "rating", type: "BIGINT" },
          ],
        },
      },
      incremental: {
        inputs: { source_game: { table: "game", projection: "id,bucket,amount" } },
        outputs: { ratings: { partitionQuery: "SELECT bucket AS __partition, * FROM out_ratings" } },
      },
    };
    const chancesProgram: IncrementalProgram = {
      sql: "CREATE TABLE source_game(id VARCHAR, bucket VARCHAR, amount INTEGER); CREATE TABLE source_rating(id VARCHAR, rating INTEGER); CREATE MATERIALIZED VIEW out_chances AS SELECT g.bucket, COALESCE(r.rating, -1) + g.amount AS score FROM source_game g LEFT JOIN source_rating r ON r.id = g.bucket;",
      inputs: {
        source_game: {
          query: "SELECT * FROM game",
          fields: [
            { name: "id", type: "VARCHAR" },
            { name: "bucket", type: "VARCHAR" },
            { name: "amount", type: "INTEGER" },
          ],
        },
        source_rating: {
          query: "SELECT * FROM team_rating",
          fields: [
            { name: "id", type: "VARCHAR" },
            { name: "rating", type: "INTEGER" },
          ],
        },
      },
      outputs: {
        chances: {
          view: "out_chances",
          fields: [
            { name: "bucket", type: "VARCHAR" },
            { name: "score", type: "BIGINT" },
          ],
        },
      },
      incremental: {
        inputs: {
          source_game: { table: "game", projection: "id,bucket,amount" },
          source_rating: { table: "team_rating", projection: "id,rating" },
        },
        outputs: { chances: { partitionQuery: "SELECT bucket AS __partition, * FROM out_chances" } },
      },
    };

    const chancesScores: number[][] = [];
    const ratings = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "ratings",
        to: ["team_rating"],
        calculate: async (value) => {
          ratingsStarted.resolve();
          await releaseRatings.promise;
          const { ratings: rows } = value as { ratings: Row[] };
          return {
            team_rating: rows.map((r) => ({ id: r.bucket, rating: r.rating })),
          };
        },
      },
      ratingsProgram,
      ratingsVersion,
      server.url,
      { role: "service" },
    );
    const chances = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "chances",
        to: ["team_chance"],
        calculate: (value) => {
          const { chances: rows } = value as { chances: Row[] };
          chancesScores.push(rows.map((r) => Number(r.score)));
          return Promise.resolve({
            team_chance: rows.map((r) => ({ id: r.bucket, score: r.score })),
          });
        },
      },
      chancesProgram,
      chancesVersion,
      server.url,
      { role: "service" },
    );

    const mockEngine = (
      rt: NativeRuntime,
      key: string,
      querySql: string,
      caughtUpFn?: () => Promise<{
        ready: boolean;
        observedBytes: bigint | null;
        progress: string;
      }>,
    ) => {
      let held: Row[] = [];
      const acked = new Set<string>();
      const diff = async (): Promise<DeltaStep> => {
        const next = (await db.query(querySql)).rows as Row[];
        const oldMap = new Map(held.map((r) => [rowKey(r), r]));
        const nextMap = new Map(next.map((r) => [rowKey(r), r]));
        return {
          [key]: [
            ...[...oldMap].filter(([k]) => !nextMap.has(k)).map(([, row]) => ({ row, weight: -1 })),
            ...[...nextMap].filter(([k]) => !oldMap.has(k)).map(([, row]) => ({ row, weight: 1 })),
          ],
        };
      };
      rt.engine.check = () => Promise.resolve();
      rt.engine.initialize = (_db, initial, ids) => {
        held = structuredClone(initial[key] ?? []);
        for (const id of ids) acked.add(id);
        return Promise.resolve();
      };
      rt.engine.pending = async () => (await diff())[key].length > 0;
      rt.engine.capture = () => diff();
      rt.engine.acknowledge = (id, delta) => {
        if (!acked.has(id)) {
          const map = new Map(held.map((r) => [rowKey(r), r]));
          for (const { row, weight } of delta[key] ?? []) {
            if (weight < 0) map.delete(rowKey(row));
            else map.set(rowKey(row), row);
          }
          held = [...map.values()];
          acked.add(id);
        }
        return Promise.resolve();
      };
      rt.engine.subscribe = (signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      if (caughtUpFn) rt.engine.caughtUp = caughtUpFn;
    };

    let catchupPolls = 0;
    mockEngine(
      ratings,
      "ratings",
      `SELECT bucket AS __partition, bucket, SUM(amount)::int AS rating FROM ${carrierRelation(ratingsProgram, "source_game")} GROUP BY bucket ORDER BY bucket`,
    );
    mockEngine(
      chances,
      "chances",
      `SELECT g.bucket AS __partition, g.bucket, (COALESCE(r.rating, -1) + g.amount)::int AS score
       FROM ${carrierRelation(chancesProgram, "source_game")} g
       LEFT JOIN ${carrierRelation(chancesProgram, "source_rating")} r ON r.id = g.bucket
       ORDER BY g.bucket`,
      () => {
        const poll = ++catchupPolls;
        return Promise.resolve({
          ready: poll >= 2,
          observedBytes: BigInt(poll * 100),
          progress: `poll:${poll}`,
        });
      },
    );

    const ordered = NativeRuntime.validateGraph([chances, ratings]);
    batches = await openBatches(server.url, ordered.map((r) => r.spec), {
      coalesceMs: 0,
      pollInterval: 20,
      invalidateOnStart: false,
    });
    for (const rt of ordered) await rt.initialize();
    readiness = await openNativeReadiness(server.url, db, ordered, batches);

    await ratingsStarted.promise;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assertEquals(chancesScores, []);

    releaseRatings.resolve();
    await until(async () =>
      (await db.query(
        "SELECT bool_and(s.initialized) AND bool_and(b.requested = b.completed) AS done FROM compute.batch b JOIN compute.stream_state s USING (name)",
      )).rows[0].done
    );
    assertEquals(chancesScores, [[20]]);
    assertEquals(catchupPolls >= 2, true);
    assertEquals((await db.query("SELECT id, score::int FROM team_chance")).rows, [
      { id: "a", score: 20 },
    ]);

    // Simultaneous version upgrade resets stream_state; even when a child is
    // manually queued ahead of its producer under maxAttempts: 1, deferring the
    // unclaimed child yields the single worker without spending its attempt.
    await readiness.close();
    readiness = undefined;
    await batches.close();
    batches = undefined;

    const ratingsV2 = "3".repeat(64);
    const chancesV2 = "4".repeat(64);
    const chancesV2Scores: number[][] = [];
    let upgradeCatchupPolls = 0;
    const nextRatings = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "ratings",
        to: ["team_rating"],
        calculate: (value) => {
          const { ratings: rows } = value as { ratings: Row[] };
          return Promise.resolve({
            team_rating: rows.map((r) => ({ id: r.bucket, rating: Number(r.rating) * 2 })),
          });
        },
      },
      ratingsProgram,
      ratingsV2,
      server.url,
      { role: "service" },
    );
    const nextChances = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "chances",
        to: ["team_chance"],
        calculate: (value) => {
          const { chances: rows } = value as { chances: Row[] };
          chancesV2Scores.push(rows.map((r) => Number(r.score)));
          return Promise.resolve({
            team_chance: rows.map((r) => ({ id: r.bucket, score: r.score })),
          });
        },
      },
      chancesProgram,
      chancesV2,
      server.url,
      { role: "service" },
    );
    let allowPostRestartCatchup = false;
    mockEngine(
      nextRatings,
      "ratings",
      `SELECT bucket AS __partition, bucket, SUM(amount)::int AS rating FROM ${carrierRelation(ratingsProgram, "source_game")} GROUP BY bucket ORDER BY bucket`,
    );
    mockEngine(
      nextChances,
      "chances",
      `SELECT g.bucket AS __partition, g.bucket, (COALESCE(r.rating, -1) + g.amount)::int AS score
       FROM ${carrierRelation(chancesProgram, "source_game")} g
       LEFT JOIN ${carrierRelation(chancesProgram, "source_rating")} r ON r.id = g.bucket
       ORDER BY g.bucket`,
      () => {
        const poll = ++upgradeCatchupPolls;
        return Promise.resolve({
          ready: allowPostRestartCatchup && poll >= 2,
          observedBytes: BigInt(poll * 100),
          progress: `upgrade:${poll}`,
        });
      },
    );
    const orderedV2 = NativeRuntime.validateGraph([nextChances, nextRatings]);
    batches = await openBatches(server.url, orderedV2.map((r) => r.spec), {
      coalesceMs: 0,
      pollInterval: 20,
      maxAttempts: 1,
      invalidateOnStart: false,
    });
    for (const rt of orderedV2) await rt.initialize();
    await batches.invalidateNames(["chances"]);
    readiness = await openNativeReadiness(server.url, db, orderedV2, batches);
    await until(async () =>
      (await db.query(
        "SELECT initialized FROM compute.stream_state WHERE name = 'ratings'",
      )).rows[0]?.initialized === true
    );
    // Unclean PostgreSQL crash after parent publication before child catch-up
    // must not lose parent readiness or release the child prematurely.
    await readiness.close();
    readiness = undefined;
    await batches.close();
    batches = undefined;
    await db.end();
    await server.restart();
    const restartedDb = new pg.Pool({ connectionString: server.url });
    try {
      const crashRatings = new NativeRuntime(
        restartedDb,
        "http://unused.invalid",
        {
          name: "ratings",
          to: ["team_rating"],
          calculate: () => Promise.resolve({ team_rating: [] }),
        },
        ratingsProgram,
        ratingsV2,
        server.url,
        { role: "service" },
      );
      const crashChances = new NativeRuntime(
        restartedDb,
        "http://unused.invalid",
        {
          name: "chances",
          to: ["team_chance"],
          calculate: (value) => {
            const { chances: rows } = value as { chances: Row[] };
            chancesV2Scores.push(rows.map((r) => Number(r.score)));
            return Promise.resolve({
              team_chance: rows.map((r) => ({ id: r.bucket, score: r.score })),
            });
          },
        },
        chancesProgram,
        chancesV2,
        server.url,
        { role: "service" },
      );
      let postCrashPolls = 0;
      const mockRestarted = (
        rt: NativeRuntime,
        key: string,
        querySql: string,
        caughtUpFn?: () => Promise<{
          ready: boolean;
          observedBytes: bigint | null;
          progress: string;
        }>,
      ) => {
        let held: Row[] = [];
        const acked = new Set<string>();
        const diff = async (): Promise<DeltaStep> => {
          const next = (await restartedDb.query(querySql)).rows as Row[];
          const oldMap = new Map(held.map((r) => [rowKey(r), r]));
          const nextMap = new Map(next.map((r) => [rowKey(r), r]));
          return {
            [key]: [
              ...[...oldMap].filter(([k]) => !nextMap.has(k)).map(([, row]) => ({ row, weight: -1 })),
              ...[...nextMap].filter(([k]) => !oldMap.has(k)).map(([, row]) => ({ row, weight: 1 })),
            ],
          };
        };
        rt.engine.check = () => Promise.resolve();
        rt.engine.initialize = (_db, initial, ids) => {
          held = structuredClone(initial[key] ?? []);
          for (const id of ids) acked.add(id);
          return Promise.resolve();
        };
        rt.engine.pending = async () => (await diff())[key].length > 0;
        rt.engine.capture = () => diff();
        rt.engine.acknowledge = (id, delta) => {
          if (!acked.has(id)) {
            const map = new Map(held.map((r) => [rowKey(r), r]));
            for (const { row, weight } of delta[key] ?? []) {
              if (weight < 0) map.delete(rowKey(row));
              else map.set(rowKey(row), row);
            }
            held = [...map.values()];
            acked.add(id);
          }
          return Promise.resolve();
        };
        rt.engine.subscribe = (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
        if (caughtUpFn) rt.engine.caughtUp = caughtUpFn;
      };
      mockRestarted(
        crashRatings,
        "ratings",
        `SELECT bucket AS __partition, bucket, SUM(amount)::int AS rating FROM ${carrierRelation(ratingsProgram, "source_game")} GROUP BY bucket ORDER BY bucket`,
      );
      mockRestarted(
        crashChances,
        "chances",
        `SELECT g.bucket AS __partition, g.bucket, (COALESCE(r.rating, -1) + g.amount)::int AS score
         FROM ${carrierRelation(chancesProgram, "source_game")} g
         LEFT JOIN ${carrierRelation(chancesProgram, "source_rating")} r ON r.id = g.bucket
         ORDER BY g.bucket`,
        () => {
          const poll = ++postCrashPolls;
          return Promise.resolve({
            ready: allowPostRestartCatchup && poll >= 2,
            observedBytes: 500n,
            progress: `post-crash:${poll}`,
          });
        },
      );
      const orderedCrash = NativeRuntime.validateGraph([crashChances, crashRatings]);
      batches = await openBatches(server.url, orderedCrash.map((r) => r.spec), {
        coalesceMs: 0,
        pollInterval: 20,
        maxAttempts: 1,
        invalidateOnStart: false,
      });
      for (const rt of orderedCrash) await rt.initialize();
      readiness = await openNativeReadiness(server.url, restartedDb, orderedCrash, batches);
      await until(() => Promise.resolve(postCrashPolls >= 2));
      assertEquals(chancesV2Scores, []);
      allowPostRestartCatchup = true;
      await until(async () =>
        (await restartedDb.query(
          "SELECT bool_and(s.initialized) AND bool_and(b.requested = b.completed) AS done FROM compute.batch b JOIN compute.stream_state s USING (name)",
        )).rows[0].done
      );
      assertEquals(chancesV2Scores, [[30]]);
      assertEquals((await restartedDb.query("SELECT id, score::int FROM team_chance")).rows, [
        { id: "a", score: 30 },
      ]);
    } finally {
      await readiness?.close();
      readiness = undefined;
      await batches?.close();
      batches = undefined;
      await restartedDb.end();
    }
  } finally {
    releaseRatings.resolve();
    await readiness?.close();
    await batches?.close();
    await db.end().catch(() => {});
  }
});

Deno.test("parent catchup deadline only extends on strictly higher consumer observedBytes", async () => {
  const version = "a".repeat(64);
  const parentProgram: IncrementalProgram = {
    sql: "",
    inputs: {},
    outputs: {},
    incremental: { inputs: {}, outputs: {} },
  };
  const childProgram: IncrementalProgram = {
    sql: "CREATE TABLE source_p(id VARCHAR);",
    inputs: { source_p: { query: "SELECT id FROM p", fields: [{ name: "id", type: "VARCHAR" }] } },
    outputs: {},
    incremental: { inputs: { source_p: { table: "p", projection: "id" } }, outputs: {} },
  };
  let parentSettled = true;
  let parentCompleted = "1";
  const db = {
    query: () =>
      Promise.resolve({
        rows: [{
          name: "parent",
          settled: parentSettled,
          completed: parentCompleted,
        }],
      }),
  } as unknown as pg.Pool;
  const parent = new NativeRuntime(db, "http://unused.invalid", {
    name: "parent", to: ["p"], calculate: () => Promise.resolve({}),
  }, parentProgram, version, "postgres://unused.invalid/app", { role: "service" });
  const child = new NativeRuntime(db, "http://unused.invalid", {
    name: "child", to: ["c"], calculate: () => Promise.resolve({}),
  }, childProgram, version, "postgres://unused.invalid/app", { role: "service" });
  NativeRuntime.validateGraph([child, parent]);
  child.engine.check = () => Promise.resolve();
  let observed = 100n;
  let tick = 0;
  let resets = 0;
  const origReset = child.engine.resetCatchupFence.bind(child.engine);
  child.engine.resetCatchupFence = () => {
    resets++;
    origReset();
  };
  child.engine.caughtUp = () => Promise.resolve({
    ready: false,
    observedBytes: observed,
    progress: `lsn:${observed}/${1000 + ++tick}`,
  });
  try {
    assertEquals(await child.pending(), false);
    assertEquals(resets, 1);
    (child as unknown as { parentCatchupDeadline: number }).parentCatchupDeadline = Date.now() - 1;
    // Varying target/progress string with stationary observedBytes must NOT reset the deadline.
    await assertRejects(
      () => child.pending(),
      Error,
      "native parent CDC catchup made no progress for ten minutes: child",
    );
    // Advancing observedBytes above the prior high-water mark DOES reset the deadline.
    observed = 200n;
    (child as unknown as { failure: undefined }).failure = undefined;
    assertEquals(await child.pending(), false);

    // An initialized parent with requested > completed (settled=false) resets the
    // fence and blocks child catchup; settling a newer revision acquires a fresh fence.
    parentSettled = false;
    assertEquals(await child.pending(), false);
    assertEquals(resets, 2);
    parentSettled = true;
    parentCompleted = "2";
    assertEquals(await child.pending(), false);
    assertEquals(resets, 3);

    // A ready catchup at revision 2 does NOT permanently latch across a later
    // unsettled parent or a newer parent revision before child initialization.
    let caughtUpCalls = 0;
    child.engine.caughtUp = () => {
      caughtUpCalls++;
      return Promise.resolve({ ready: true, observedBytes: 300n, progress: "ok" });
    };
    child.engine.pending = () => Promise.resolve(true);
    (child as unknown as { ready: { resolve: () => void } }).ready.resolve();
    assertEquals(await child.pending(), true);
    assertEquals(caughtUpCalls, 1);
    assertEquals(await child.spec.defer!(), false);
    assertEquals(caughtUpCalls, 1);

    parentSettled = false;
    assertEquals(await child.pending(), false);
    assertEquals(await child.spec.defer!(), true);
    assertEquals(resets, 4);

    parentSettled = true;
    parentCompleted = "3";
    assertEquals(await child.pending(), true);
    assertEquals(caughtUpCalls, 2);
  } finally {
    child.abort();
  }
});

pgTest(
  "empty bounded steps parent claim wakes waiting cold child on settlement",
  async () => {
    await using server = await postgres();
    const directory = await Deno.makeTempDir();
    const db = new pg.Pool({ connectionString: server.url });
    let batches: Batches | undefined;
    let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
    const holdParentCalc = Promise.withResolvers<void>();
    const parentCalcEntered = Promise.withResolvers<void>();
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE TABLE item(id text PRIMARY KEY, amount integer NOT NULL);
        CREATE TABLE parent_sink(id text PRIMARY KEY, total integer NOT NULL);
        CREATE TABLE child_sink(id text PRIMARY KEY, doubled integer NOT NULL);
        INSERT INTO item VALUES ('x', 7);
        GRANT ALL ON item, parent_sink, child_sink TO service;`);

      const parentProgram: IncrementalProgram = {
        sql: "CREATE TABLE source_item(id VARCHAR, amount INTEGER); CREATE MATERIALIZED VIEW result_totals AS SELECT id, amount FROM source_item;",
        inputs: {
          source_item: {
            query: "SELECT id, amount FROM item",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        outputs: {
          totals: {
            view: "result_totals",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: { source_item: { table: "item", projection: "id, amount" } },
          outputs: {
            totals: {
              partitionQuery: "SELECT '' AS __partition, id, amount FROM result_totals",
            },
          },
        },
      };
      const childProgram: IncrementalProgram = {
        sql: "CREATE TABLE source_parent(id VARCHAR, total INTEGER); CREATE MATERIALIZED VIEW result_child AS SELECT id, total FROM source_parent;",
        inputs: {
          source_parent: {
            query: "SELECT id, total FROM parent_sink",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
        },
        outputs: {
          child_out: {
            view: "result_child",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: { source_parent: { table: "parent_sink", projection: "id, total" } },
          outputs: {
            child_out: {
              partitionQuery: "SELECT id AS __partition, id, total FROM result_child",
            },
          },
        },
      };
      const stepBundle =
        `export const reads=[]; export const queries={}; export const finish=()=>({});
export async function plan(host, _seed, checkpoint) {
  if (checkpoint === 'done') return {checkpoint:'done',writes:{},done:true};
  const [row] = await host.query("SELECT coalesce(sum((value->>'amount')::INTEGER),0)::INTEGER AS total FROM duckstream_private.result_totals");
  return {checkpoint:'done',writes:{parent_sink:[{id:'global',total:row.total}]},done:true};
}`;
      const makeParent = async () => {
        const stepsRuntime = await BoundedRuntime.create({
          directory,
          databaseUrl: "",
          source: stepBundle,
          version,
          spec: {
            name: "steps-parent",
            file: "steps-parent.js",
            steps: "steps-parent-steps",
            to: ["parent_sink"],
            wasm: [],
          },
          reads: ["item"],
          queries: { totals: "SELECT id, amount FROM item" },
          runner: { run: () => Promise.reject(new Error("no wasm")) },
        });
        const rt = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "steps-parent",
            to: ["parent_sink"],
            calculate: () => Promise.reject(new Error("steps owns calculate")),
          },
          parentProgram,
          version,
          server.url,
          { role: "service" },
          { runtime: stepsRuntime, directory },
        );
        const acked = new Set<string>();
        let prior: Row[] = [];
        rt.engine.tryAttach = () =>
          Promise.resolve({ attached: false, reason: "epoch_missing" });
        rt.engine.initialize = (_db, baseline, ids) => {
          prior = baseline.totals ?? [];
          for (const id of ids) acked.add(id);
          return Promise.resolve();
        };
        rt.engine.check = () => Promise.resolve();
        rt.engine.close = () => Promise.resolve();
        rt.engine.subscribe = (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
        const diff = async () => {
          const { rows: next } = await db.query(
            `SELECT '' AS __partition, id, amount FROM ${carrierRelation(parentProgram, "source_item")} ORDER BY id`,
          );
          const counts = new Map<string, { row: Row; weight: number }>();
          for (const r of prior) {
            const k = rowKey(r);
            counts.set(k, { row: r, weight: (counts.get(k)?.weight ?? 0) - 1 });
          }
          for (const r of next) {
            const k = rowKey(r);
            counts.set(k, { row: r, weight: (counts.get(k)?.weight ?? 0) + 1 });
          }
          return {
            totals: [...counts.values()].filter((e) => e.weight !== 0),
          };
        };
        rt.engine.pending = async () => (await diff()).totals.length > 0;
        rt.engine.capture = diff;
        rt.engine.acknowledge = (id, delta) => {
          if (!acked.has(id)) {
            const counts = new Map<string, { row: Row; count: number }>();
            for (const r of prior) {
              const k = rowKey(r);
              counts.set(k, { row: r, count: (counts.get(k)?.count ?? 0) + 1 });
            }
            for (const { row, weight } of delta.totals ?? []) {
              const k = rowKey(row);
              const next = (counts.get(k)?.count ?? 0) + weight;
              if (next === 0) counts.delete(k);
              else counts.set(k, { row, count: next });
            }
            prior = [...counts.values()].flatMap(({ row, count }) =>
              Array.from({ length: count }, () => row)
            );
            acked.add(id);
          }
          return Promise.resolve();
        };
        return rt;
      };

      // Phase 1: Initialize steps-parent alone so stream_state.initialized = true.
      const p1 = await makeParent();
      batches = await openBatches(server.url, [p1.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        maxAttempts: 1,
        invalidateOnStart: false,
      });
      await p1.initialize();
      readiness = await openNativeReadiness(server.url, db, [p1], batches);
      await until(async () =>
        (await db.query("SELECT total FROM parent_sink WHERE id='global'")).rows[0]?.total === 7
      );
      await readiness.close();
      readiness = undefined;
      await batches.close();
      batches = undefined;
      await p1.close();

      // Phase 2: Restart with steps-parent + cold child; enqueue a no-op (0-key)
      // batch on steps-parent and hold its calculate() while cold child checks readiness.
      const p2 = await makeParent();
      const origCalc = p2.spec.calculate;
      p2.spec.calculate = async (value) => {
        parentCalcEntered.resolve();
        await holdParentCalc.promise;
        return await origCalc(value);
      };
      const childVersion = "b".repeat(64);
      const childSeen: number[] = [];
      const child = new NativeRuntime(
        db,
        "http://unused.invalid",
        {
          name: "steps-child",
          to: ["child_sink"],
          calculate: (inputs) => {
            const rows = (inputs as Record<string, Row[]>).child_out ?? [];
            const val = Number(rows[0]?.total ?? -1) * 2;
            childSeen.push(val);
            return Promise.resolve({ child_sink: [{ id: "global", doubled: val }] });
          },
        },
        childProgram,
        childVersion,
        server.url,
        { role: "service" },
      );
      let childPrior: Row[] = [];
      const childAcked = new Set<string>();
      child.engine.tryAttach = () =>
        Promise.resolve({ attached: false, reason: "epoch_missing" });
      child.engine.initialize = (_db, baseline, ids) => {
        childPrior = baseline.child_out ?? [];
        for (const id of ids) childAcked.add(id);
        return Promise.resolve();
      };
      child.engine.check = () => Promise.resolve();
      child.engine.close = () => Promise.resolve();
      child.engine.caughtUp = () =>
        Promise.resolve({ ready: true, observedBytes: 100n, progress: "ok" });
      child.engine.subscribe = (signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      const childDiff = async () => {
        const { rows: next } = await db.query(
          `SELECT id AS __partition, id, total FROM ${carrierRelation(childProgram, "source_parent")} ORDER BY id`,
        );
        const counts = new Map<string, { row: Row; weight: number }>();
        for (const r of childPrior) {
          const k = rowKey(r);
          counts.set(k, { row: r, weight: (counts.get(k)?.weight ?? 0) - 1 });
        }
        for (const r of next) {
          const k = rowKey(r);
          counts.set(k, { row: r, weight: (counts.get(k)?.weight ?? 0) + 1 });
        }
        return {
          child_out: [...counts.values()].filter((e) => e.weight !== 0),
        };
      };
      child.engine.pending = async () => (await childDiff()).child_out.length > 0;
      child.engine.capture = childDiff;
      child.engine.acknowledge = (id, delta) => {
        if (!childAcked.has(id)) {
          childPrior = (delta.child_out ?? []).filter((e) => e.weight > 0).map((e) => e.row);
          childAcked.add(id);
        }
        return Promise.resolve();
      };

      const ordered = NativeRuntime.validateGraph([child, p2]);
      batches = await openBatches(server.url, ordered.map((r) => r.spec), {
        coalesceMs: 0,
        pollInterval: 20,
        maxAttempts: 1,
        invalidateOnStart: false,
      });
      for (const rt of ordered) await rt.initialize();
      await batches.invalidateNames(["steps-parent"]);
      await parentCalcEntered.promise;

      // Child checks readiness while steps-parent holds a 0-key claimed batch;
      // releasing steps-parent must wake child via recordPublication().
      readiness = await openNativeReadiness(server.url, db, ordered, batches);
      await new Promise((r) => setTimeout(r, 80));
      assertEquals(childSeen, []);
      holdParentCalc.resolve();
      await until(async () =>
        (await db.query("SELECT doubled FROM child_sink WHERE id='global'")).rows[0]?.doubled === 14
      );
      assertEquals(childSeen, [14]);
    } finally {
      holdParentCalc.resolve();
      await readiness?.close();
      await batches?.close();
      await db.end();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

pgTest(
  "zero-key staged and direct publishes mark stream_state initialized and validatePrepared discards stale parent fences",
  async () => {
    await using server = await postgres();
    const directory = await Deno.makeTempDir();
    const db = new pg.Pool({ connectionString: server.url });
    let batches: Batches | undefined;
    let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
    const pauseFirstChildPrepare = Promise.withResolvers<void>();
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE TABLE item(id text PRIMARY KEY, amount integer NOT NULL);
        CREATE TABLE staged_sink(id text PRIMARY KEY, total integer NOT NULL);
        CREATE TABLE direct_sink(id text PRIMARY KEY, total integer NOT NULL);
        CREATE TABLE child_sink(id text PRIMARY KEY, combined integer NOT NULL);
        INSERT INTO staged_sink VALUES ('g', 5);
        INSERT INTO direct_sink VALUES ('g', 9);
        GRANT ALL ON item, staged_sink, direct_sink, child_sink TO service;`);

      const makeSourceProgram = (): IncrementalProgram => ({
        sql: "CREATE TABLE source_item(id VARCHAR, amount INTEGER); CREATE MATERIALIZED VIEW result_totals AS SELECT id, amount FROM source_item;",
        inputs: {
          source_item: {
            query: "SELECT id, amount FROM item",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        outputs: {
          totals: {
            view: "result_totals",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: { source_item: { table: "item", projection: "id, amount" } },
          outputs: {
            totals: {
              partitionQuery: "SELECT '' AS __partition, id, amount FROM result_totals",
            },
          },
        },
      });
      const childProgram: IncrementalProgram = {
        sql: "CREATE TABLE source_s(id VARCHAR, total INTEGER); CREATE TABLE source_d(id VARCHAR, total INTEGER); CREATE MATERIALIZED VIEW result_child AS SELECT s.id, s.total + d.total AS combined FROM source_s s JOIN source_d d USING (id);",
        inputs: {
          source_s: {
            query: "SELECT id, total FROM staged_sink",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
          source_d: {
            query: "SELECT id, total FROM direct_sink",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
        },
        outputs: {
          child_out: {
            view: "result_child",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "combined", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: {
            source_s: { table: "staged_sink", projection: "id, total" },
            source_d: { table: "direct_sink", projection: "id, total" },
          },
          outputs: {
            child_out: {
              partitionQuery: "SELECT id AS __partition, id, combined FROM result_child",
            },
          },
        },
      };

      const stagedVer = "1".repeat(64);
      const directVer = "2".repeat(64);
      const childVer = "3".repeat(64);
      const stepBundle =
        `export const reads=[]; export const queries={}; export const finish=()=>({});
export function plan(_host, _seed, checkpoint) {
  if (checkpoint === 'done') return {checkpoint:'done',writes:{},done:true};
  return {checkpoint:'done',writes:{staged_sink:[]},done:true};
}`;
      const stubIdleEngine = (rt: NativeRuntime) => {
        rt.engine.tryAttach = () =>
          Promise.resolve({ attached: false, reason: "epoch_missing" });
        rt.engine.initialize = () => Promise.resolve();
        rt.engine.check = () => Promise.resolve();
        rt.engine.close = () => Promise.resolve();
        rt.engine.pending = () => Promise.resolve(false);
        rt.engine.capture = () => Promise.resolve({ totals: [] });
        rt.engine.acknowledge = () => Promise.resolve();
        rt.engine.subscribe = (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
      };

      const makeRuntimes = async () => {
        const stepsRuntime = await BoundedRuntime.create({
          spec: { name: "staged-parent", file: "p.js", to: ["staged_sink"], wasm: [] },
          version: stagedVer,
          databaseUrl: server.url,
          directory,
          runner: { run: () => Promise.resolve([]) },
          source: stepBundle,
          reads: ["item"],
          queries: { totals: "SELECT id, amount FROM item" },
        });
        const stagedParent = new NativeRuntime(
          db,
          "http://unused.invalid",
          { name: "staged-parent", to: ["staged_sink"], calculate: () => Promise.resolve({}) },
          makeSourceProgram(),
          stagedVer,
          server.url,
          { role: "service" },
          { runtime: stepsRuntime, directory },
        );
        stubIdleEngine(stagedParent);

        const directParent = new NativeRuntime(
          db,
          "http://unused.invalid",
          { name: "direct-parent", to: ["direct_sink"], calculate: () => Promise.resolve({ direct_sink: [] }) },
          makeSourceProgram(),
          directVer,
          server.url,
          { role: "service" },
        );
        stubIdleEngine(directParent);
        return { stagedParent, directParent };
      };

      // Pre-claim a 0-key capture on BOTH staged-parent (!bounded stage) and
      // direct-parent (direct 0-key publish) with stream_state.initialized = false.
      {
        const { stagedParent, directParent } = await makeRuntimes();
        for (const rt of [stagedParent, directParent]) {
          const name = rt.spec.name;
          rt.spec.capture = async (client) => {
            const id = crypto.randomUUID();
            await client.query(
              "UPDATE compute.stream_state SET last_capture_id=$2 WHERE name=$1",
              [name, id],
            );
            return {
              id,
              keys: [],
              initial: true,
              deltaRows: 0,
            };
          };
          rt.spec.calculate = () =>
            Promise.reject(new Error("stop after claim"));
        }
        const seedBatches = await openBatches(
          server.url,
          [stagedParent.spec, directParent.spec],
          {
            coalesceMs: 0,
            pollInterval: 20,
            maxAttempts: 2,
            invalidateOnStart: false,
            async afterBootstrap() {
              await stagedParent.initialize();
              await directParent.initialize();
            },
          },
        );
        await seedBatches.invalidateNames(["staged-parent", "direct-parent"]);
        await until(async () =>
          (await db.query(
            "SELECT count(*)::int AS n FROM graphile_worker._private_jobs WHERE attempts = 1 AND locked_at IS NULL",
          )).rows[0].n === 2
        );
        await seedBatches.close();
        await stagedParent.close();
        await directParent.close();
      }

      await db.query(
        "UPDATE compute.stream_state SET initialized = false WHERE name IN ('staged-parent', 'direct-parent')",
      );
      assertEquals(
        (await db.query(
          "SELECT name, initialized, (claimed IS NOT NULL) AS claimed FROM compute.stream_state JOIN compute.batch USING (name) ORDER BY name",
        )).rows,
        [
          { name: "direct-parent", initialized: false, claimed: true },
          { name: "staged-parent", initialized: false, claimed: true },
        ],
      );

      // Replay both 0-key retained batches alongside an uninitialized child,
      // and pause child's prepareCapture after it captures at direct-parent:1
      // so direct-parent can advance to revision 2 before child claims.
      const fresh = await makeRuntimes();

      const childSeen: number[] = [];
      const childAcked = new Set<string>();
      let childPrepareCount = 0;
      const firstChildCaptured = Promise.withResolvers<void>();
      const child = new NativeRuntime(
        db,
        "http://unused.invalid",
        {
          name: "both-child",
          to: ["child_sink"],
          calculate: (inputs) => {
            const rows = (inputs as Record<string, Row[]>).child_out ?? [];
            const val = Number(rows[0]?.combined ?? -1);
            childSeen.push(val);
            return Promise.resolve({ child_sink: [{ id: "g", combined: val }] });
          },
        },
        childProgram,
        childVer,
        server.url,
        { role: "service" },
      );
      child.engine.tryAttach = () =>
        Promise.resolve({ attached: false, reason: "epoch_missing" });
      child.engine.initialize = (_db, _b, ids) => {
        for (const id of ids) childAcked.add(id);
        return Promise.resolve();
      };
      child.engine.check = () => Promise.resolve();
      child.engine.close = () => Promise.resolve();
      child.engine.caughtUp = () =>
        Promise.resolve({ ready: true, observedBytes: 100n, progress: "ok" });
      child.engine.subscribe = (signal) =>
        new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
      const readChildDelta = async () => {
        const { rows } = await db.query<{ id: string; combined: number }>(
          `SELECT s.id, (s.total + d.total)::int AS combined
             FROM ${carrierRelation(childProgram, "source_s")} s
             JOIN ${carrierRelation(childProgram, "source_d")} d USING (id)`,
        );
        return {
          child_out: rows.map((r) => ({
            row: { __partition: r.id, id: r.id, combined: r.combined },
            weight: 1,
          })),
        };
      };
      child.engine.pending = () => Promise.resolve(true);
      child.engine.capture = async () => {
        const delta = await readChildDelta();
        if (++childPrepareCount === 1) {
          firstChildCaptured.resolve();
          await pauseFirstChildPrepare.promise;
        }
        return delta;
      };
      child.engine.acknowledge = (id) => {
        childAcked.add(id);
        return Promise.resolve();
      };

      const ordered = NativeRuntime.validateGraph([
        child,
        fresh.stagedParent,
        fresh.directParent,
      ]);
      for (const rt of [fresh.stagedParent, fresh.directParent]) {
        (rt as unknown as { first: boolean }).first = false;
      }
      batches = await openBatches(server.url, ordered.map((r) => r.spec), {
        coalesceMs: 0,
        pollInterval: 20,
        maxAttempts: 2,
        invalidateOnStart: false,
        async afterBootstrap() {
          for (const rt of ordered) await rt.initialize();
        },
      });
      readiness = await openNativeReadiness(server.url, db, ordered, batches);
      await db.query("UPDATE graphile_worker._private_jobs SET run_at = now()");

      // Wait until BOTH 0-key branches commit stream_state.initialized = true
      // and wake child into its first prepareCapture() (which sees 5 + 9 = 14).
      await firstChildCaptured.promise;
      assertEquals(
        (await db.query(
          "SELECT name, initialized, completed::text FROM compute.stream_state JOIN compute.batch USING (name) WHERE name IN ('staged-parent', 'direct-parent') ORDER BY name",
        )).rows,
        [
          { name: "direct-parent", initialized: true, completed: "1" },
          { name: "staged-parent", initialized: true, completed: "1" },
        ],
      );
      assertEquals(childAcked.size, 0);

      // Advance direct-parent to revision 2 (direct_sink.total = 25) BEFORE
      // child enters lock_batches(); validatePrepared must discard child's stale
      // revision-1 capture without acknowledging it and recapture 5 + 25 = 30.
      await db.query("UPDATE direct_sink SET total = 25 WHERE id = 'g'");
      await batches.invalidateNames(["direct-parent"]);
      pauseFirstChildPrepare.resolve();

      await until(async () =>
        (await db.query(
          "SELECT combined FROM child_sink WHERE id = 'g'",
        )).rows[0]?.combined === 30
      );
      assertEquals(childPrepareCount >= 2, true);
      assertEquals(childSeen, [30]);
      assertEquals(childAcked.size, 1);
    } finally {
      pauseFirstChildPrepare.resolve();
      await readiness?.close();
      await batches?.close();
      await db.end();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

pgTest(
  "cold child defers preparation without deadlocking the batch worker when parent invalidates after defer",
  async () => {
    await using server = await postgres();
    const directory = await Deno.makeTempDir();
    const db = new pg.Pool({ connectionString: server.url });
    let batches: Batches | undefined;
    let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
    let live:
      | {
        parent: NativeRuntime;
        child: NativeRuntime;
        ordered: NativeRuntime[];
      }
      | undefined;
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE TABLE parent_src(id text PRIMARY KEY, amount integer NOT NULL);
        CREATE TABLE parent_out(id text PRIMARY KEY, total integer NOT NULL);
        CREATE TABLE child_out(id text PRIMARY KEY, doubled integer NOT NULL);
        INSERT INTO parent_src VALUES ('k', 10);
        GRANT ALL ON parent_src, parent_out, child_out TO service;`);

      const parentProgram: IncrementalProgram = {
        sql: "CREATE TABLE source_p(id VARCHAR, amount INTEGER); CREATE MATERIALIZED VIEW result_p AS SELECT id, amount FROM source_p;",
        inputs: {
          source_p: {
            query: "SELECT id, amount FROM parent_src",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        outputs: {
          p_rows: {
            view: "result_p",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "amount", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: { source_p: { table: "parent_src", projection: "id, amount" } },
          outputs: {
            p_rows: {
              partitionQuery: "SELECT id AS __partition, id, amount FROM result_p",
            },
          },
        },
      };
      const childProgram: IncrementalProgram = {
        sql: "CREATE TABLE source_c(id VARCHAR, total INTEGER); CREATE MATERIALIZED VIEW result_c AS SELECT id, total FROM source_c;",
        inputs: {
          source_c: {
            query: "SELECT id, total FROM parent_out",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
        },
        outputs: {
          c_rows: {
            view: "result_c",
            fields: [{ name: "id", type: "VARCHAR" }, { name: "total", type: "INTEGER" }],
          },
        },
        incremental: {
          inputs: { source_c: { table: "parent_out", projection: "id, total" } },
          outputs: {
            c_rows: {
              partitionQuery: "SELECT id AS __partition, id, total FROM result_c",
            },
          },
        },
      };

      const parentVer = "d".repeat(64);
      const childVer = "e".repeat(64);
      const childSeen: number[] = [];
      const makeGraph = (holdChildPending: boolean) => {
        const parent = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "parent-pipe",
            to: ["parent_out"],
            calculate: (inputs) => {
              const rows = (inputs as { p_rows: { id: string; amount: number }[] }).p_rows ?? [];
              return Promise.resolve({
                parent_out: rows.map((r) => ({ id: r.id, total: r.amount })),
              });
            },
          },
          parentProgram,
          parentVer,
          server.url,
          { role: "service" },
        );
        const child = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "child-pipe",
            to: ["child_out"],
            calculate: (inputs) => {
              const rows = (inputs as { c_rows: { id: string; total: number }[] }).c_rows ?? [];
              const out = rows.map((r) => ({ id: r.id, doubled: r.total * 2 }));
              for (const r of out) childSeen.push(r.doubled);
              return Promise.resolve({ child_out: out });
            },
          },
          childProgram,
          childVer,
          server.url,
          { role: "service" },
        );
        for (const rt of [parent, child]) {
          rt.engine.tryAttach = () =>
            Promise.resolve({ attached: false, reason: "epoch_missing" });
          rt.engine.check = () => Promise.resolve();
          rt.engine.close = () => Promise.resolve();
          rt.engine.initialize = () => Promise.resolve();
          rt.engine.acknowledge = () => Promise.resolve();
          rt.engine.caughtUp = () =>
            Promise.resolve({ ready: true, observedBytes: 100n, progress: "ok" });
          rt.engine.subscribe = (signal) =>
            new Promise<void>((resolve) =>
              signal.addEventListener("abort", () => resolve(), { once: true })
            );
        }
        let lastParent = new Map<string, number>();
        let lastChild = new Map<string, number>();
        const parentAcked = new Set<string>();
        const childAcked = new Set<string>();
        parent.engine.initialize = (_db, initial, ids) => {
          lastParent = new Map(
            (initial.p_rows ?? []).map((r) => [String(r.id), Number(r.amount)]),
          );
          for (const id of ids) parentAcked.add(id);
          return Promise.resolve();
        };
        const diffParent = async (): Promise<DeltaStep> => {
          const { rows } = await db.query<{ id: string; amount: number }>(
            `SELECT id, amount FROM ${carrierRelation(parentProgram, "source_p")}`,
          );
          const out: { row: Row; weight: number }[] = [];
          for (const [id, prev] of lastParent) {
            if (!rows.some((r) => r.id === id && r.amount === prev)) {
              out.push({ row: { __partition: id, id, amount: prev }, weight: -1 });
            }
          }
          for (const r of rows) {
            if (lastParent.get(r.id) !== r.amount) {
              out.push({ row: { __partition: r.id, id: r.id, amount: r.amount }, weight: 1 });
            }
          }
          return { p_rows: out };
        };
        parent.engine.pending = async () => (await diffParent()).p_rows.length > 0;
        parent.engine.capture = () => diffParent();
        parent.engine.acknowledge = (id, delta) => {
          if (!parentAcked.has(id)) {
            for (const { row, weight } of delta.p_rows ?? []) {
              if (weight < 0) lastParent.delete(String(row.id));
              else lastParent.set(String(row.id), Number(row.amount));
            }
            parentAcked.add(id);
          }
          return Promise.resolve();
        };
        child.engine.initialize = (_db, initial, ids) => {
          lastChild = new Map(
            (initial.c_rows ?? []).map((r) => [String(r.id), Number(r.total)]),
          );
          for (const id of ids) childAcked.add(id);
          return Promise.resolve();
        };
        const diffChild = async (): Promise<DeltaStep> => {
          const { rows } = await db.query<{ id: string; total: number }>(
            `SELECT id, total FROM ${carrierRelation(childProgram, "source_c")}`,
          );
          const out: { row: Row; weight: number }[] = [];
          for (const [id, prev] of lastChild) {
            if (!rows.some((r) => r.id === id && r.total === prev)) {
              out.push({ row: { __partition: id, id, total: prev }, weight: -1 });
            }
          }
          for (const r of rows) {
            if (lastChild.get(r.id) !== r.total) {
              out.push({ row: { __partition: r.id, id: r.id, total: r.total }, weight: 1 });
            }
          }
          return { c_rows: out };
        };
        child.engine.pending = async () =>
          !holdChildPending && (await diffChild()).c_rows.length > 0;
        child.engine.capture = () => diffChild();
        child.engine.acknowledge = (id, delta) => {
          if (!childAcked.has(id)) {
            for (const { row, weight } of delta.c_rows ?? []) {
              if (weight < 0) lastChild.delete(String(row.id));
              else lastChild.set(String(row.id), Number(row.total));
            }
            childAcked.add(id);
          }
          return Promise.resolve();
        };
        return { parent, child, ordered: NativeRuntime.validateGraph([child, parent]) };
      };

      // Phase 1: settle parent-pipe at revision 1 while keeping child-pipe uninitialized.
      {
        const seed = makeGraph(true);
        (seed.child as unknown as { first: boolean }).first = false;
        const seedBatches = await openBatches(server.url, seed.ordered.map((r) => r.spec), {
          coalesceMs: 0,
          pollInterval: 20,
          maxAttempts: 2,
          invalidateOnStart: false,
          async afterBootstrap() {
            for (const rt of seed.ordered) await rt.initialize();
          },
        });
        const seedReady = await openNativeReadiness(server.url, db, seed.ordered, seedBatches);
        try {
          await until(async () =>
            (await db.query("SELECT total FROM parent_out WHERE id = 'k'")).rows[0]?.total === 10
          );
        } finally {
          seed.child.abort();
          seed.parent.abort();
          await seedReady.close();
          await seedBatches.close();
        }
      }

      // Phase 2: child-pipe's defer() sees settled parent-pipe, then parent-pipe is
      // invalidated right before child-pipe's prepareCapture() runs on the single worker.
      live = makeGraph(false);
      const activeLive = live;
      (activeLive.parent as unknown as { first: boolean }).first = false;
      const origPrepare = activeLive.child.spec.prepareCapture!.bind(activeLive.child.spec);
      let injectedInvalidation = false;
      const sawDeferredSymbol = Promise.withResolvers<void>();
      activeLive.child.spec.prepareCapture = async () => {
        if (!injectedInvalidation) {
          injectedInvalidation = true;
          await db.query("UPDATE parent_src SET amount = 21 WHERE id = 'k'");
          await batches!.invalidateNames(["parent-pipe"]);
        }
        const out = await origPrepare();
        if (out === DEFERRED_CAPTURE) sawDeferredSymbol.resolve();
        return out;
      };

      batches = await openBatches(server.url, activeLive.ordered.map((r) => r.spec), {
        coalesceMs: 0,
        pollInterval: 20,
        maxAttempts: 2,
        invalidateOnStart: false,
        async afterBootstrap() {
          for (const rt of activeLive.ordered) await rt.initialize();
        },
      });
      readiness = await openNativeReadiness(server.url, db, activeLive.ordered, batches);

      let deferTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sawDeferredSymbol.promise,
          new Promise<never>((_, reject) => {
            deferTimer = setTimeout(() => {
              activeLive.child.abort();
              activeLive.parent.abort();
              reject(new Error("timed out waiting for DEFERRED_CAPTURE"));
            }, 10_000);
          }),
        ]);
      } finally {
        if (deferTimer !== undefined) clearTimeout(deferTimer);
      }
      await until(async () =>
        (await db.query("SELECT doubled FROM child_out WHERE id = 'k'")).rows[0]?.doubled === 42
      );
      assertEquals(childSeen, [42]);
      assertEquals(
        (await db.query(
          "SELECT name, initialized, completed::text FROM compute.stream_state JOIN compute.batch USING (name) ORDER BY name",
        )).rows,
        [
          { name: "child-pipe", initialized: true, completed: "2" },
          { name: "parent-pipe", initialized: true, completed: "2" },
        ],
      );
    } finally {
      live?.child.abort();
      live?.parent.abort();
      await readiness?.close();
      await batches?.close();
      await db.end();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

pgTest(
  "warm upgrade marks retained non-steps partitions dirty once for compartment isolation without rebuilding RisingWave",
  async () => {
    await using server = await postgres();
    const directory = await Deno.makeTempDir();
    const db = new pg.Pool({ connectionString: server.url });
    let batches: Batches | undefined;
    let readiness: Awaited<ReturnType<typeof openNativeReadiness>> | undefined;
    let parentRt: NativeRuntime | undefined;
    let rt: NativeRuntime | undefined;
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE TABLE item(id text PRIMARY KEY, bucket text NOT NULL, amount integer NOT NULL);
        CREATE TABLE parent_sink(id text PRIMARY KEY, bucket text NOT NULL, score integer NOT NULL);
        CREATE TABLE sink(id text PRIMARY KEY, score integer NOT NULL);
        INSERT INTO item VALUES ('g1', 'p1', 10), ('g2', 'p2', 20);
        GRANT ALL ON item, parent_sink, sink TO service;`);

      const childProgram: IncrementalProgram = {
        sql:
          "CREATE TABLE source_parent(id VARCHAR, bucket VARCHAR, score INTEGER); CREATE MATERIALIZED VIEW result_totals AS SELECT bucket,SUM(score) AS amount FROM source_parent GROUP BY bucket;",
        inputs: {
          source_parent: {
            query: "SELECT * FROM parent_sink",
            fields: [
              { name: "id", type: "VARCHAR" },
              { name: "bucket", type: "VARCHAR" },
              { name: "score", type: "INTEGER" },
            ],
          },
        },
        outputs: program.outputs,
        incremental: {
          inputs: { source_parent: { table: "parent_sink", projection: "id,bucket,score" } },
          outputs: program.incremental.outputs,
        },
      };

      const makeParent = (calcRuns: string[]) => {
        const instance = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "iso-parent",
            to: ["parent_sink"],
            calculate: (inputs) => {
              const rows = (inputs as { totals: { bucket: string; amount: number }[] }).totals ?? [];
              for (const r of rows) calcRuns.push(`parent:${r.bucket}`);
              return Promise.resolve({
                parent_sink: rows.map((r) => ({ id: r.bucket, bucket: r.bucket, score: Number(r.amount) })),
              });
            },
          },
          program,
          "d".repeat(64),
          server.url,
          { role: "service" },
        );
        instance.engine.check = () => Promise.resolve();
        instance.engine.close = () => Promise.resolve();
        instance.engine.acknowledge = () => Promise.resolve();
        instance.engine.subscribe = (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
        return instance;
      };

      const makeRuntime = (calcRuns: string[]) => {
        const instance = new NativeRuntime(
          db,
          "http://unused.invalid",
          {
            name: "iso-upgrade",
            to: ["sink"],
            calculate: async (inputs) => {
              const rows = (inputs as { totals: { bucket: string; amount: number }[] }).totals ?? [];
              const { rows: parentRows } = await db.query<{ id: string; score: number }>(
                "SELECT id, score FROM parent_sink",
              );
              const byId = new Map(parentRows.map((r) => [r.id, r.score]));
              for (const r of rows) calcRuns.push(r.bucket);
              return {
                sink: rows.map((r) => ({ id: r.bucket, score: byId.get(r.bucket) ?? Number(r.amount) })),
              };
            },
          },
          childProgram,
          version,
          server.url,
          { role: "service" },
        );
        instance.engine.check = () => Promise.resolve();
        instance.engine.close = () => Promise.resolve();
        instance.engine.acknowledge = () => Promise.resolve();
        instance.engine.caughtUp = () =>
          Promise.resolve({ ready: true, observedBytes: 1n, progress: "lsn:1/1" });
        instance.engine.subscribe = (signal) =>
          new Promise<void>((resolve) =>
            signal.addEventListener("abort", () => resolve(), { once: true })
          );
        return instance;
      };

      let savedParentAck = "";
      let savedChildAck = "";

      // Phase 1: initial population of parent -> child, then leave child with a claimed 0-key
      // capture and simulate pre-upgrade state (compartment_isolated=false and polluted sinks
      // on both parent and child while last_capture_id acknowledgements remain populated).
      {
        const runs: string[] = [];
        const initialParent = makeParent(runs);
        const initial = makeRuntime(runs);
        const ordered = NativeRuntime.validateGraph([initial, initialParent]);
        for (const r of [initialParent, initial]) {
          r.engine.tryAttach = () =>
            Promise.resolve({ attached: false, reason: "epoch_missing" });
          r.engine.initialize = () => Promise.resolve();
        }
        let parentCaptured = false;
        let childCaptured = false;
        initialParent.engine.pending = () => Promise.resolve(!parentCaptured);
        initialParent.engine.capture = () => {
          parentCaptured = true;
          return Promise.resolve({
            totals: [
              { row: { __partition: "p1", bucket: "p1", amount: 10 }, weight: 1 },
              { row: { __partition: "p2", bucket: "p2", amount: 20 }, weight: 1 },
            ],
          });
        };
        initial.engine.pending = () => Promise.resolve(!childCaptured);
        initial.engine.capture = () => {
          childCaptured = true;
          return Promise.resolve({
            totals: [
              { row: { __partition: "p1", bucket: "p1", amount: 10 }, weight: 1 },
              { row: { __partition: "p2", bucket: "p2", amount: 20 }, weight: 1 },
            ],
          });
        };
        const b1 = await openBatches(server.url, ordered.map((r) => r.spec), {
          coalesceMs: 0,
          pollInterval: 20,
          maxAttempts: 3,
          invalidateOnStart: false,
          async afterBootstrap() {
            for (const r of ordered) await r.initialize();
          },
        });
        const r1 = await openNativeReadiness(server.url, db, ordered, b1);
        let holdEmptyClaim = false;
        const emptyClaimed = Promise.withResolvers<void>();
        const origCalc = initial.spec.calculate;
        initial.spec.calculate = async (inputs, progress) => {
          if (holdEmptyClaim) {
            emptyClaimed.resolve();
            return await Promise.reject(new Error("simulated restart during empty claim"));
          }
          return await origCalc(inputs, progress);
        };
        try {
          await until(async () =>
            (await db.query("SELECT count(*)::int AS n FROM sink")).rows[0].n === 2 &&
            (await computeReadiness(db, ordered)).ready
          );
          const { rows: [pState] } = await db.query<{ last_capture_id: string }>(
            "SELECT last_capture_id FROM compute.stream_state WHERE name = 'iso-parent'",
          );
          savedParentAck = pState.last_capture_id;
          // Leave child with an in-flight claimed 0-key capture across the upgrade restart.
          holdEmptyClaim = true;
          initial.engine.capture = () => Promise.resolve({});
          await b1.invalidateNames(["iso-upgrade"]);
          await emptyClaimed.promise;
          const { rows: [cState] } = await db.query<{ last_capture_id: string }>(
            "SELECT last_capture_id FROM compute.stream_state WHERE name = 'iso-upgrade'",
          );
          savedChildAck = cState.last_capture_id;
        } finally {
          initialParent.abort();
          initial.abort();
          await r1.close();
          await b1.close();
        }
        assertEquals(savedParentAck.length > 0, true);
        assertEquals(savedChildAck.length > 0, true);
        await db.query("UPDATE graphile_worker._private_jobs SET run_at = now()");
        const { rows: [claimedBefore] } = await db.query<{ claimed: string | null }>(
          "SELECT claimed::text AS claimed FROM compute.batch WHERE name = 'iso-upgrade'",
        );
        assertEquals(claimedBefore.claimed !== null, true);
        await db.query(
          `ALTER TABLE parent_sink DISABLE TRIGGER USER;
           ALTER TABLE sink DISABLE TRIGGER USER;
           UPDATE parent_sink SET score = 888 WHERE id = 'p2';
           UPDATE sink SET score = 999 WHERE id = 'p2';
           ALTER TABLE parent_sink ENABLE TRIGGER USER;
           ALTER TABLE sink ENABLE TRIGGER USER;
           UPDATE compute.stream_state SET compartment_isolated = false WHERE name IN ('iso-parent', 'iso-upgrade');`,
        );
      }

      // Phase 2: warm upgrade on 1-worker coordinator with child already claimed.
      // Both pipelines must preserve last_capture_id for tryAttach, child must defer its
      // claimed batch so parent repairs parent_sink first, and child then repairs sink=20.
      {
        const upgradeRuns: string[] = [];
        parentRt = makeParent(upgradeRuns);
        rt = makeRuntime(upgradeRuns);
        const ordered = NativeRuntime.validateGraph([rt, parentRt]);
        let rebuildCalled = false;
        parentRt.engine.tryAttach = (_db, ack) =>
          Promise.resolve(
            ack === savedParentAck && ack !== ""
              ? { attached: true }
              : { attached: false, reason: "capture_ack_mismatch" },
          );
        rt.engine.tryAttach = (_db, ack) =>
          Promise.resolve(
            ack === savedChildAck && ack !== ""
              ? { attached: true }
              : { attached: false, reason: "capture_ack_mismatch" },
          );
        for (const r of ordered) {
          r.engine.initialize = () => {
            rebuildCalled = true;
            return Promise.resolve();
          };
          r.engine.pending = () => Promise.resolve(false);
          r.engine.capture = () => Promise.resolve({});
        }
        const activeParent = parentRt;
        const active = rt;
        batches = await openBatches(server.url, ordered.map((r) => r.spec), {
          coalesceMs: 0,
          pollInterval: 20,
          maxAttempts: 3,
          invalidateOnStart: false,
          async afterBootstrap() {
            for (const r of ordered) await r.initialize();
            const beforeScan = await computeReadiness(db, ordered);
            assertEquals(beforeScan.ready, false);
            assertEquals(beforeScan.pending, [
              { name: "iso-parent" },
              { name: "iso-upgrade" },
            ]);
          },
        });
        readiness = await openNativeReadiness(server.url, db, ordered, batches);
        await until(async () =>
          (await db.query("SELECT score FROM sink WHERE id = 'p2'")).rows[0]?.score === 20 &&
          (await computeReadiness(db, ordered)).ready
        );
        assertEquals(rebuildCalled, false);
        assertEquals(activeParent.initialization, { mode: "attached" });
        assertEquals(active.initialization, { mode: "attached" });
        assertEquals(upgradeRuns, ["parent:p1", "parent:p2", "p1", "p2"]);
        await readiness.close();
        readiness = undefined;
        await batches.close();
        batches = undefined;
        activeParent.abort();
        active.abort();
        parentRt = undefined;
        rt = undefined;
      }

      // Phase 3: subsequent warm restart with compartment_isolated=true performs 0 calculations
      // after the startup readiness capture advances and settles a new revision.
      {
        const { rows: [prior] } = await db.query<{ completed: string }>(
          "SELECT completed::text AS completed FROM compute.batch WHERE name = 'iso-upgrade'",
        );
        const warmRuns: string[] = [];
        parentRt = makeParent(warmRuns);
        rt = makeRuntime(warmRuns);
        const ordered = NativeRuntime.validateGraph([rt, parentRt]);
        for (const r of ordered) {
          r.engine.tryAttach = (_db, ack) =>
            Promise.resolve(
              ack !== "" ? { attached: true } : { attached: false, reason: "capture_ack_mismatch" },
            );
          r.engine.pending = () => Promise.resolve(false);
          r.engine.capture = () => Promise.resolve({});
        }
        batches = await openBatches(server.url, ordered.map((r) => r.spec), {
          coalesceMs: 0,
          pollInterval: 20,
          maxAttempts: 3,
          invalidateOnStart: false,
          async afterBootstrap() {
            for (const r of ordered) await r.initialize();
            const beforeScan = await computeReadiness(db, ordered);
            assertEquals(beforeScan.ready, true);
            assertEquals(beforeScan.pending, []);
          },
        });
        readiness = await openNativeReadiness(server.url, db, ordered, batches);
        await until(async () =>
          (await db.query(
            "SELECT completed > $1::bigint AND requested = completed AND claimed IS NULL AS settled FROM compute.batch WHERE name = 'iso-upgrade'",
            [prior.completed],
          )).rows[0]?.settled === true
        );
        assertEquals(warmRuns, []);
      }
    } finally {
      parentRt?.abort();
      rt?.abort();
      await readiness?.close();
      await batches?.close();
      await db.end();
      await Deno.remove(directory, { recursive: true });
    }
  },
);

pgTest(
  "computeReadiness blocks on uninitialized active native pipelines and ignores disabled definitions",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    let batches: Batches | undefined;
    try {
      await db.query(`CREATE ROLE service NOLOGIN;
        CREATE TABLE item(id text PRIMARY KEY, bucket text NOT NULL, amount integer NOT NULL);
        CREATE TABLE sink_a(id text PRIMARY KEY, score integer NOT NULL);
        CREATE TABLE sink_b(id text PRIMARY KEY, score integer NOT NULL);
        GRANT ALL ON item, sink_a, sink_b TO service;`);

      const makeRt = (name: string, sink: string, ver: string) => {
        const rt = new NativeRuntime(
          db,
          "http://unused.invalid",
          { name, to: [sink], calculate: () => Promise.resolve({ [sink]: [] }) },
          program,
          ver,
          server.url,
          { role: "service" },
        );
        rt.engine.tryAttach = () =>
          Promise.resolve({ attached: false, reason: "epoch_missing" });
        rt.engine.initialize = () => Promise.resolve();
        rt.engine.check = () => Promise.resolve();
        rt.engine.close = () => Promise.resolve();
        return rt;
      };

      // Bootstrap two native pipelines without completing either; leave retired-pipe
      // both uninitialized in stream_state and dirty (requested <> completed) in compute.batch.
      {
        const a = makeRt("active-pipe", "sink_a", "a".repeat(64));
        const b = makeRt("retired-pipe", "sink_b", "b".repeat(64));
        b.spec.defer = () => Promise.resolve(true);
        const b1 = await openBatches(server.url, [a.spec, b.spec], {
          coalesceMs: 0,
          pollInterval: 20,
          invalidateOnStart: false,
          async afterBootstrap() {
            await a.initialize();
            await b.initialize();
          },
        });
        await b1.invalidateNames(["retired-pipe"]);
        await db.query(
          "INSERT INTO compute.stream_state(name, initialized, version) VALUES ('retired-pipe', false, $1) ON CONFLICT (name) DO UPDATE SET initialized = false",
          ["b".repeat(64)],
        );
        a.abort();
        b.abort();
        await b1.close();
        const { rows } = await db.query<{ dirty: boolean }>(
          "SELECT requested <> completed AS dirty FROM compute.batch WHERE name = 'retired-pipe'",
        );
        assertEquals(rows, [{ dirty: true }]);
      }

      // Restart with active-pipe plus an enabled non-native batch (no stream_state row),
      // leaving retired-pipe in compute.definition with enabled = false.
      const active = makeRt("active-pipe", "sink_a", "a".repeat(64));
      const plainSpec: BatchSpec = {
        name: "plain-batch",
        reads: ["item"],
        to: [],
        version: "c".repeat(64),
        capture: () => Promise.resolve({}),
        calculate: () => Promise.resolve({}),
        publish: () => Promise.resolve(),
      };
      batches = await openBatches(server.url, [active.spec, plainSpec], {
        coalesceMs: 0,
        pollInterval: 20,
        invalidateOnStart: false,
        async afterBootstrap() {
          await active.initialize();
        },
      });
      try {
        const beforeInit = await computeReadiness(db, [active]);
        assertEquals(beforeInit.ready, false);
        assertEquals(beforeInit.pending, [{ name: "active-pipe" }]);

        await db.query(
          "UPDATE compute.stream_state SET initialized = true WHERE name = 'active-pipe'",
        );
        const afterInit = await computeReadiness(db, [active]);
        assertEquals(afterInit.ready, true);
        assertEquals(afterInit.pending, []);

        const zeroNative = await computeReadiness(db, []);
        assertEquals(zeroNative.ready, true);
        assertEquals(zeroNative.pending, []);
      } finally {
        active.abort();
      }
    } finally {
      await batches?.close();
      await db.end();
    }
  },
);

pgTest(
  "native runtime repair trigger ignores updates to unowned sink columns and drops on retirement",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    const waitDone = async (completed: number) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const { rows: [row] } = await db.query<{ done: boolean }>(
          "SELECT requested = completed AND completed = $1 AS done FROM compute.batch WHERE name = 'typed-sink-pipe'",
          [completed],
        );
        if (row?.done) return;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out waiting for completed=${completed}`);
    };
    await db.query(
      `CREATE ROLE service NOLOGIN;
      GRANT service TO CURRENT_USER;
      CREATE TABLE item(id text PRIMARY KEY, bucket text NOT NULL, amount integer NOT NULL);
      CREATE TABLE shared_sink(id text PRIMARY KEY, total integer NOT NULL, enriched integer NOT NULL DEFAULT 0);
      GRANT SELECT, INSERT, UPDATE, DELETE ON item, shared_sink TO service;
      INSERT INTO item VALUES ('a', 'p1', 10)`,
    );
    const ver = "d".repeat(64);
    let acked = false;
    let calculations = 0;
    const runtime = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "typed-sink-pipe",
        to: ["shared_sink"],
        types: portableTypes,
        sinkTypes: {
          shared_sink: [
            { name: "id", type: "string" },
            { name: "total", type: "int32" },
          ],
        },
        calculate: (inputs) => {
          calculations++;
          const rows = (inputs as { totals: { amount: number }[] }).totals;
          const total = rows.reduce((sum, r) => sum + Number(r.amount), 0);
          return Promise.resolve({ shared_sink: [{ id: "p1", total }] });
        },
      },
      program,
      ver,
      server.url,
      { role: "service" },
    );
    runtime.engine.tryAttach = () =>
      Promise.resolve({ attached: false, reason: "epoch_missing" });
    runtime.engine.check = () => Promise.resolve();
    runtime.engine.initialize = () => Promise.resolve();
    runtime.engine.close = () => Promise.resolve();
    runtime.engine.pending = () => Promise.resolve(!acked);
    runtime.engine.capture = async () => {
      if (acked) return { totals: [] };
      const { rows } = await db.query(
        `SELECT bucket AS __partition, bucket, SUM(amount)::bigint AS amount FROM ${
          carrierRelation(program, "source_item")
        } GROUP BY bucket ORDER BY bucket`,
      );
      return { totals: rows.map((row) => ({ row, weight: 1 })) };
    };
    runtime.engine.acknowledge = () => {
      acked = true;
      return Promise.resolve();
    };
    let batches: Batches | undefined;
    try {
      batches = await openBatches(server.url, [runtime.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        invalidateOnStart: false,
        afterBootstrap: () => runtime.initialize(),
      });
      if (await runtime.pending()) {
        await batches.invalidateNames(["typed-sink-pipe"]);
      }
      await waitDone(1);
      assertEquals(calculations, 1);

      // Downstream enrichment updating a column outside sinkTypes must not dirty the partition.
      await db.query("UPDATE shared_sink SET enriched = 99 WHERE id = 'p1'");
      assertEquals(await runtime.pending(), false);

      // Mutating an owned column still marks the partition dirty and repairs it.
      await db.query("UPDATE shared_sink SET total = 0 WHERE id = 'p1'");
      assertEquals(await runtime.pending(), true);
      await batches.invalidateNames(["typed-sink-pipe"]);
      await waitDone(2);
      assertEquals(
        (await db.query("SELECT id, total, enriched FROM shared_sink")).rows,
        [{ id: "p1", total: 10, enriched: 99 }],
      );

      // Owned sink identities remain immutable even when no other owned column changes.
      await assertRejects(
        () => db.query("UPDATE shared_sink SET id = 'p2' WHERE id = 'p1'"),
        Error,
        "derived sink identities are immutable",
      );

      runtime.abort();
      await batches.close();
      batches = undefined;

      await reconcileNativeResources(db, []);
      const { rows: remainingTriggers } = await db.query(
        `SELECT t.tgname FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         WHERE NOT t.tgisinternal AND c.relname = 'shared_sink'`,
      );
      assertEquals(remainingTriggers, []);
    } finally {
      runtime.abort();
      await batches?.close();
      await db.end();
    }
  },
);

Deno.test(
  "repair_sink coalesces single-partition tuple updates across self-publication and bulk out-of-band writes",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    await db.query(
      `CREATE ROLE service NOLOGIN;
      GRANT service TO CURRENT_USER;
      CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
      CREATE TABLE item(id text PRIMARY KEY, bucket text NOT NULL, amount integer NOT NULL);
      CREATE TABLE bulk_sink(id text PRIMARY KEY, total integer NOT NULL);
      CREATE TABLE partition_update_counts(key text PRIMARY KEY, updates integer NOT NULL DEFAULT 0);
      GRANT SELECT, INSERT, UPDATE, DELETE ON item, bulk_sink TO service;
      INSERT INTO item VALUES ('a', 'p1', 1)`,
    );
    const ver = "e".repeat(64);
    let acked = false;
    let previousRows: Row[] = [];
    const rowCount = 64;
    const expectedSum = (base: number) =>
      rowCount * base + (rowCount * (rowCount - 1)) / 2;
    const runtime = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "bulk-sink-pipe",
        to: ["bulk_sink"],
        calculate: (inputs) => {
          const rows = (inputs as { totals: { amount: number }[] }).totals;
          const base = rows.reduce((sum, r) => sum + Number(r.amount), 0);
          return Promise.resolve({
            bulk_sink: Array.from({ length: rowCount }, (_, i) => ({
              id: `r_${String(i).padStart(3, "0")}`,
              total: base + i,
            })),
          });
        },
      },
      program,
      ver,
      server.url,
      { role: "service" },
    );
    runtime.engine.tryAttach = () =>
      Promise.resolve({ attached: false, reason: "epoch_missing" });
    runtime.engine.check = () => Promise.resolve();
    runtime.engine.initialize = () => Promise.resolve();
    runtime.engine.close = () => Promise.resolve();
    runtime.engine.pending = () => Promise.resolve(!acked);
    runtime.engine.capture = async () => {
      if (acked) return { totals: [] };
      const { rows } = await db.query<Row>(
        `SELECT bucket AS __partition, bucket, SUM(amount)::bigint AS amount FROM ${
          carrierRelation(program, "source_item")
        } GROUP BY bucket ORDER BY bucket`,
      );
      const delta = [
        ...previousRows.map((row) => ({ row, weight: -1 })),
        ...rows.map((row) => ({ row, weight: 1 })),
      ];
      previousRows = rows;
      return { totals: delta };
    };
    runtime.engine.acknowledge = () => {
      acked = true;
      return Promise.resolve();
    };
    const partitionUpdates = async (key = "p1") => {
      const { rows: [row] } = await db.query<{ updates: number }>(
        "SELECT COALESCE((SELECT updates FROM partition_update_counts WHERE key = $1), 0)::int AS updates",
        [key],
      );
      return row.updates;
    };
    const waitDone = async (name: string, completed: number) => {
      for (let i = 0; i < 400; i++) {
        const { rows: [row] } = await db.query<{
          completed: string;
          claimed: string | null;
        }>(
          "SELECT completed::text, claimed::text FROM compute.batch WHERE name = $1",
          [name],
        );
        if (row && Number(row.completed) >= completed && row.claimed === null) {
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`timed out waiting for ${name} completed=${completed}`);
    };
    let batches: Batches | undefined;
    try {
      batches = await openBatches(server.url, [runtime.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        invalidateOnStart: false,
        afterBootstrap: async () => {
          await runtime.initialize();
          await db.query(
            `CREATE FUNCTION count_partition_update() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN
              IF NEW.name = 'bulk-sink-pipe' THEN
                INSERT INTO public.partition_update_counts(key, updates) VALUES (NEW.key, 1)
                ON CONFLICT (key) DO UPDATE SET updates = public.partition_update_counts.updates + 1;
              END IF;
              RETURN NULL;
            END$$;
            CREATE TRIGGER count_stream_partition_updates
              AFTER UPDATE ON compute.stream_partition
              FOR EACH ROW EXECUTE FUNCTION count_partition_update()`,
          );
        },
      });
      await batches.invalidateNames(["bulk-sink-pipe"]);
      await waitDone("bulk-sink-pipe", 1);
      // Initial 64-row self-publication updates stream_partition only when clearing dirty=false (never per sink row).
      const afterInitial = await partitionUpdates();
      assertEquals(afterInitial, 1);

      // Incremental 64-row self-publication updating every sink row performs 1 capture update + 1 dirty=false clear.
      await db.query("UPDATE item SET amount = 100 WHERE id = 'a'");
      acked = false;
      await batches.invalidateNames(["bulk-sink-pipe"]);
      await waitDone("bulk-sink-pipe", 2);
      const afterUpdate = await partitionUpdates();
      assertEquals(afterUpdate - afterInitial, 2);
      const { rows: [updated] } = await db.query<{ n: number; sum: number }>(
        "SELECT count(*)::int AS n, COALESCE(SUM(total), 0)::int AS sum FROM bulk_sink",
      );
      assertEquals(updated, { n: rowCount, sum: expectedSum(100) });

      // Out-of-band bulk update across all 64 rows (including inside a SAVEPOINT) updates stream_partition once.
      const client = await db.connect();
      try {
        await client.query("BEGIN");
        await client.query("SAVEPOINT sp_bulk");
        await client.query("UPDATE bulk_sink SET total = -1");
        await client.query("RELEASE SAVEPOINT sp_bulk");
        await client.query("COMMIT");
      } finally {
        client.release();
      }
      const afterOob = await partitionUpdates();
      assertEquals(afterOob - afterUpdate, 1);
      assertEquals(await runtime.pending(), true);

      await batches.invalidateNames(["bulk-sink-pipe"]);
      await waitDone("bulk-sink-pipe", 3);
      const { rows: [repaired] } = await db.query<{ n: number; sum: number }>(
        "SELECT count(*)::int AS n, COALESCE(SUM(total), 0)::int AS sum FROM bulk_sink",
      );
      assertEquals(repaired, { n: rowCount, sum: expectedSum(100) });
    } finally {
      runtime.abort();
      await batches?.close();
      await db.end();
    }
  },
);

Deno.test(
  "persisted finalDelta preserves repairs triggered by onComplete side effects",
  async () => {
    await using server = await postgres();
    const db = new pg.Pool({ connectionString: server.url });
    const partCount = 129;
    await db.query(
      `CREATE ROLE service NOLOGIN;
      GRANT service TO CURRENT_USER;
      CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;
      CREATE TABLE item(id text PRIMARY KEY, bucket text NOT NULL, amount integer NOT NULL);
      CREATE TABLE persisted_sink(id text PRIMARY KEY, total integer NOT NULL);
      CREATE TABLE hook_state(armed boolean NOT NULL);
      INSERT INTO hook_state VALUES (false);
      CREATE FUNCTION public.corrupt_once() RETURNS void LANGUAGE plpgsql AS $$
      BEGIN
        IF (SELECT armed FROM public.hook_state) THEN
          UPDATE public.hook_state SET armed = false;
          UPDATE public.persisted_sink SET total = -999 WHERE id = 'p_000';
        END IF;
      END$$;
      GRANT SELECT, INSERT, UPDATE, DELETE ON item, persisted_sink, hook_state TO service;
      GRANT EXECUTE ON FUNCTION public.corrupt_once() TO service`,
    );
    for (let i = 0; i < partCount; i++) {
      const key = `p_${String(i).padStart(3, "0")}`;
      await db.query("INSERT INTO item VALUES ($1, $2, $3)", [key, key, i + 1]);
    }
    const ver = "f".repeat(64);
    let acked = false;
    let previousRows: Row[] = [];
    const runtime = new NativeRuntime(
      db,
      "http://unused.invalid",
      {
        name: "persisted-hook-pipe",
        to: ["persisted_sink"],
        onComplete: "corrupt_once",
        calculate: (inputs) => {
          const rows = (inputs as {
            totals: { bucket: string; amount: number }[];
          }).totals;
          return Promise.resolve({
            persisted_sink: rows.map((r) => ({
              id: r.bucket,
              total: Number(r.amount),
            })),
          });
        },
      },
      program,
      ver,
      server.url,
      { role: "service" },
    );
    runtime.engine.tryAttach = () =>
      Promise.resolve({ attached: false, reason: "epoch_missing" });
    runtime.engine.check = () => Promise.resolve();
    runtime.engine.initialize = () => Promise.resolve();
    runtime.engine.close = () => Promise.resolve();
    runtime.engine.pending = () => Promise.resolve(!acked);
    runtime.engine.capture = async () => {
      if (acked) return { totals: [] };
      const { rows } = await db.query<Row>(
        `SELECT bucket AS __partition, bucket, SUM(amount)::bigint AS amount FROM ${
          carrierRelation(program, "source_item")
        } GROUP BY bucket ORDER BY bucket`,
      );
      const delta = [
        ...previousRows.map((row) => ({ row, weight: -1 })),
        ...rows.map((row) => ({ row, weight: 1 })),
      ];
      previousRows = rows;
      return { totals: delta };
    };
    runtime.engine.acknowledge = () => {
      acked = true;
      return Promise.resolve();
    };
    let batches: Batches | undefined;
    try {
      batches = await openBatches(server.url, [runtime.spec], {
        coalesceMs: 0,
        pollInterval: 20,
        invalidateOnStart: false,
        afterBootstrap: () => runtime.initialize(),
      });
      const waitCompleted = async (target: number) => {
        for (let i = 0; i < 400; i++) {
          const { rows: [row] } = await db.query<{
            completed: string;
            claimed: string | null;
          }>(
            "SELECT completed::text, claimed::text FROM compute.batch WHERE name = 'persisted-hook-pipe'",
          );
          if (row && Number(row.completed) >= target && row.claimed === null) {
            return;
          }
          await new Promise((r) => setTimeout(r, 20));
        }
        throw new Error(`timed out waiting for completed=${target}`);
      };
      await batches.invalidateNames(["persisted-hook-pipe"]);
      await waitCompleted(1);

      await db.query("UPDATE hook_state SET armed = true; UPDATE item SET amount = amount + 10");
      acked = false;
      await batches.invalidateNames(["persisted-hook-pipe"]);
      await waitCompleted(2);
      assertEquals(await runtime.pending(), true);

      await batches.invalidateNames(["persisted-hook-pipe"]);
      await waitCompleted(3);
      const { rows: [repaired] } = await db.query<{ total: number; n: number }>(
        "SELECT (SELECT total FROM persisted_sink WHERE id = 'p_000') AS total, count(*)::int AS n FROM persisted_sink",
      );
      assertEquals(repaired, { total: 11, n: partCount });
      const { rows: dirtyLeft } = await db.query(
        "SELECT key, dirty FROM compute.stream_partition WHERE name = 'persisted-hook-pipe' AND dirty",
      );
      assertEquals(dirtyLeft, []);
      assertEquals(await runtime.pending(), false);
    } finally {
      runtime.abort();
      await batches?.close();
      await db.end();
    }
  },
);
