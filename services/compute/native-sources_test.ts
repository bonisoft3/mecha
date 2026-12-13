import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { pgTest, postgres } from "./pg-test.ts";
import {
  CARRIER_SCHEMA,
  carrierName,
  carrierRelation,
  type IncrementalProgram,
  installSources,
  nativeSql,
  SHARED_RW_SOURCE,
  sharedCarrierTableSql,
  sharedReadinessViewSql,
  sharedRwSchema,
  sharedSourceSql,
} from "./native-sources.ts";

const version = "a".repeat(64);
const program: IncrementalProgram = {
  sql:
    `CREATE TABLE source_item(id VARCHAR, amount BIGINT, label VARCHAR, moment TIMESTAMP(6));
    CREATE MATERIALIZED VIEW result_item AS SELECT * FROM source_item;`,
  inputs: {
    source_item: {
      query: "SELECT id, amount, label, moment FROM item",
      fields: [
        { name: "id", type: "VARCHAR" },
        { name: "amount", type: "BIGINT" },
        { name: "label", type: "VARCHAR" },
        { name: "moment", type: "TIMESTAMP" },
      ],
    },
  },
  outputs: {
    item: {
      view: "result_item",
      fields: [
        { name: "id", type: "VARCHAR" },
        { name: "amount", type: "BIGINT" },
        { name: "label", type: "VARCHAR" },
        { name: "moment", type: "TIMESTAMP" },
      ],
    },
  },
  incremental: {
    inputs: {
      source_item: {
        table: "item",
        projection:
          "id::text AS id, amount*2 AS amount, upper(label) AS label, moment",
      },
    },
    outputs: {
      item: {
        partitionQuery: "SELECT 'global' AS __partition, * FROM result_item",
      },
    },
    checks: { negative: "SELECT id FROM source_item WHERE amount<0" },
  },
};

const carrier = carrierName(
  program.incremental.inputs.source_item,
  program.inputs.source_item.fields,
);
const relation = carrierRelation(program, "source_item");

async function fixture() {
  const database = await postgres();
  const pool = new pg.Pool({ connectionString: database.url });
  const client = await pool.connect();
  await client.query(`CREATE ROLE editor NOLOGIN;
    CREATE TABLE public.item(id text PRIMARY KEY, amount bigint, label text, moment timestamp(6), ignored text);
    INSERT INTO item VALUES ('a', 7, 'first', '2026-10-23 10:11:12.123456', 'original'), ('b', 9, NULL, NULL, NULL);
    GRANT SELECT,INSERT,UPDATE,DELETE ON public.item TO editor;`);
  return {
    client,
    pool,
    async install() {
      await client.query("BEGIN");
      try {
        await installSources(client, program, version);
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    },
    async rows() {
      return (await client.query(
        `SELECT __key,id,amount::text,label,moment::text FROM ${relation} ORDER BY __key`,
      )).rows;
    },
    async [Symbol.asyncDispose]() {
      client.release();
      await pool.end();
      await database[Symbol.asyncDispose]();
    },
  };
}

pgTest(
  "deduplicated carriers share one table and trigger pair across matching computations while distinct projections isolate",
  async () => {
    await using db = await fixture();
    await db.client.query("BEGIN");
    await installSources(db.client, program, version, "statistics");
    await db.client.query("COMMIT");
    assertEquals(
      (await db.client.query(
        "SELECT carrier, source_table, carrier_oid, reconciled_oid = $1::regclass::oid AS reconciled_matches FROM compute.native_carriers",
        [relation],
      )).rows,
      [{ carrier, source_table: "item", carrier_oid: null, reconciled_matches: true }],
    );
    assertEquals(
      (await db.client.query(
        "SELECT * FROM compute.native_carrier_refs ORDER BY name",
      )).rows,
      [{ name: "statistics", carrier }],
    );
    assertEquals(
      (await db.client.query(
        "SELECT to_regclass('compute.native_epoch') AS registry",
      )).rows,
      [{ registry: null }],
    );

    const otherVersion = "b".repeat(64);
    await db.client.query("BEGIN");
    await installSources(
      db.client,
      program,
      otherVersion,
      "other_statistics",
    );
    await db.client.query("COMMIT");
    assertEquals(
      (await db.client.query(
        "SELECT * FROM compute.native_carrier_refs ORDER BY name",
      )).rows,
      [
        { name: "other_statistics", carrier },
        { name: "statistics", carrier },
      ],
    );
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM compute.native_carriers",
      )).rows,
      [{ n: 1 }],
    );
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid='public.item'::regclass AND NOT tgisinternal",
      )).rows,
      [{ n: 2 }],
    );

    const distinctProgram: IncrementalProgram = {
      ...program,
      incremental: {
        ...program.incremental,
        inputs: {
          source_item: {
            table: "item",
            projection:
              "id::text AS id, amount*3 AS amount, upper(label) AS label, moment",
          },
        },
      },
    };
    const distinctCarrier = carrierName(
      distinctProgram.incremental.inputs.source_item,
      distinctProgram.inputs.source_item.fields,
    );
    await db.client.query("BEGIN");
    await installSources(db.client, distinctProgram, otherVersion, "tripled");
    await db.client.query("ROLLBACK");
    assertEquals(
      (await db.client.query(
        "SELECT to_regclass($1) AS rel",
        [`${CARRIER_SCHEMA}.${distinctCarrier}`],
      )).rows,
      [{ rel: null }],
    );
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid='public.item'::regclass AND NOT tgisinternal",
      )).rows,
      [{ n: 2 }],
    );

    await db.client.query("BEGIN");
    await installSources(db.client, distinctProgram, otherVersion, "tripled");
    await db.client.query("COMMIT");
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM compute.native_carriers",
      )).rows,
      [{ n: 2 }],
    );
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM pg_trigger WHERE tgrelid='public.item'::regclass AND NOT tgisinternal",
      )).rows,
      [{ n: 4 }],
    );
  },
);

pgTest(
  "ownership is recorded even when adopting an already installed carrier table",
  async () => {
    await using db = await fixture();
    await db.install();
    await db.client.query("BEGIN");
    await installSources(db.client, program, version, "statistics");
    await db.client.query("ROLLBACK");
    assertEquals(
      (await db.client.query("SELECT to_regnamespace('compute') AS schema"))
        .rows,
      [{ schema: null }],
    );
    await db.client.query("BEGIN");
    await installSources(db.client, program, version, "statistics");
    await db.client.query("COMMIT");
    assertEquals(
      (await db.client.query("SELECT * FROM compute.native_carrier_refs")).rows,
      [{ name: "statistics", carrier }],
    );
    assertEquals((await db.rows()).length, 2);
  },
);

pgTest(
  "native sources bootstrap populated rows and maintain only changed projections in the source transaction",
  async () => {
    await using db = await fixture();
    await db.install();
    assertEquals(await db.rows(), [
      {
        __key: "a",
        id: "a",
        amount: "14",
        label: "FIRST",
        moment: "2026-10-23 10:11:12.123456",
      },
      { __key: "b", id: "b", amount: "18", label: null, moment: null },
    ]);
    await db.client.query(
      `CREATE TABLE public.mirror_writes(kind text, key text);
    CREATE FUNCTION public.audit_mirror() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN
      INSERT INTO public.mirror_writes VALUES (TG_OP,COALESCE(NEW.__key,OLD.__key)); RETURN NULL;
    END$$;
    CREATE TRIGGER audit AFTER INSERT OR UPDATE OR DELETE ON ${relation}
      FOR EACH ROW EXECUTE FUNCTION public.audit_mirror();`,
    );
    await db.client.query("BEGIN; SET LOCAL ROLE editor");
    await db.client.query(
      "UPDATE item SET label='FIRST', ignored='changed' WHERE id='a'",
    );
    await db.client.query("UPDATE item SET amount=8 WHERE id='a'");
    await db.client.query(
      "INSERT INTO item VALUES ('c', 5, 'third', NULL, NULL)",
    );
    await db.client.query("UPDATE item SET id='d' WHERE id='c'");
    await db.client.query("DELETE FROM item WHERE id='b'");
    await db.client.query("COMMIT");
    assertEquals(await db.rows(), [
      {
        __key: "a",
        id: "a",
        amount: "16",
        label: "FIRST",
        moment: "2026-10-23 10:11:12.123456",
      },
      { __key: "d", id: "d", amount: "10", label: "THIRD", moment: null },
    ]);
    assertEquals((await db.client.query("SELECT * FROM mirror_writes")).rows, [
      { kind: "UPDATE", key: "a" },
      { kind: "INSERT", key: "c" },
      { kind: "DELETE", key: "c" },
      { kind: "INSERT", key: "d" },
      { kind: "DELETE", key: "b" },
    ]);
    await db.client.query("BEGIN; SET LOCAL ROLE editor");
    await db.client.query(
      "UPDATE item SET amount=90 WHERE id='a'; DELETE FROM item WHERE id='d'; INSERT INTO item VALUES ('e',1,NULL,NULL,NULL)",
    );
    await db.client.query("ROLLBACK");
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM mirror_writes",
      )).rows,
      [{ n: 5 }],
    );
    assertEquals(await db.rows(), [
      {
        __key: "a",
        id: "a",
        amount: "16",
        label: "FIRST",
        moment: "2026-10-23 10:11:12.123456",
      },
      { __key: "d", id: "d", amount: "10", label: "THIRD", moment: null },
    ]);
    await db.install();
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM mirror_writes",
      )).rows,
      [{ n: 5 }],
    );
  },
);

pgTest(
  "new and adopted native mirrors reject inherited grants while source triggers retain authority",
  async () => {
    await using db = await fixture();
    await db.client.query(`CREATE ROLE observer NOLOGIN;
      ALTER TABLE public.item ENABLE ROW LEVEL SECURITY;
      CREATE POLICY editor ON public.item TO editor USING(true) WITH CHECK(true);
      GRANT SELECT ON public.item TO observer;
      ALTER DEFAULT PRIVILEGES GRANT USAGE ON SCHEMAS TO observer;
      ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO observer;
      ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO observer`);
    for (const adopted of [false, true]) {
      if (adopted) {
        await db.client.query(`GRANT USAGE ON SCHEMA ${CARRIER_SCHEMA} TO observer;
          GRANT ALL ON ALL TABLES IN SCHEMA ${CARRIER_SCHEMA} TO observer;
          GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${CARRIER_SCHEMA} TO observer;
          ALTER TABLE ${relation} DISABLE ROW LEVEL SECURITY`);
      }
      await db.install();
      assertEquals(
        (await db.client.query(
          `SELECT
        has_schema_privilege('observer',$1,'USAGE') AS schema,
        has_table_privilege('observer',$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') AS table,
        has_function_privilege('observer',$3,'EXECUTE') AS function,
        (SELECT relrowsecurity FROM pg_class WHERE oid=$2::regclass) AS rls`,
          [CARRIER_SCHEMA, relation, `${relation}()`],
        )).rows,
        [{ schema: false, table: false, function: false, rls: true }],
      );
      await db.client.query("SET ROLE observer");
      try {
        assertEquals(
          (await db.client.query("SELECT * FROM public.item")).rows,
          [],
        );
        await assertRejects(
          () => db.client.query(`SELECT * FROM ${relation}`),
          pg.DatabaseError,
          "permission denied",
        );
      } finally {
        await db.client.query("RESET ROLE");
      }
      await db.client.query(
        `BEGIN; GRANT USAGE ON SCHEMA ${CARRIER_SCHEMA} TO observer; SET LOCAL ROLE observer`,
      );
      try {
        for (
          const sql of [
            `SELECT * FROM ${relation}`,
            `UPDATE ${relation} SET amount=999`,
            `DELETE FROM ${relation}`,
            `TRUNCATE ${relation}`,
            `SELECT ${relation}()`,
          ]
        ) {
          await db.client.query("SAVEPOINT denied");
          await assertRejects(
            () => db.client.query(sql),
            pg.DatabaseError,
            "permission denied",
          );
          await db.client.query("ROLLBACK TO SAVEPOINT denied");
        }
      } finally {
        await db.client.query("ROLLBACK");
      }
      await db.client.query(`BEGIN; SET LOCAL ROLE editor;
        UPDATE public.item SET amount=amount+1 WHERE id='a'; COMMIT`);
      assertEquals(
        (await db.client.query(
          `SELECT amount::integer AS amount FROM ${relation} WHERE __key='a'`,
        )).rows,
        [{ amount: adopted ? 18 : 16 }],
      );
    }
  },
);

pgTest(
  "source truncate commits CDC row retractions atomically and rollback preserves the mirror",
  async () => {
    await using db = await fixture();
    await db.install();
    const baseline = await db.rows();
    await db.client.query("GRANT TRUNCATE ON public.item TO editor");
    await db.client.query(
      "SELECT pg_create_logical_replication_slot('mirror_test', 'test_decoding')",
    );
    await db.client.query(
      "BEGIN; SET LOCAL ROLE editor; TRUNCATE item; RESET ROLE",
    );
    assertEquals(await db.rows(), []);
    await db.client.query("ROLLBACK");
    assertEquals(await db.rows(), baseline);
    assertEquals(
      (await db.client.query("SELECT count(*)::integer AS n FROM item")).rows,
      [{ n: 2 }],
    );
    const rolledBack = await db.client.query(
      "SELECT data FROM pg_logical_slot_get_changes('mirror_test', NULL, NULL)",
    );
    assertEquals(
      rolledBack.rows.filter((row) => row.data.includes(relation)),
      [],
    );

    await db.client.query(
      "BEGIN; SET LOCAL ROLE editor; TRUNCATE item; COMMIT",
    );
    assertEquals(await db.rows(), []);
    assertEquals(
      (await db.client.query("SELECT count(*)::integer AS n FROM item")).rows,
      [{ n: 0 }],
    );
    const committed = await db.client.query(
      "SELECT data FROM pg_logical_slot_get_changes('mirror_test', NULL, NULL)",
    );
    assertEquals(
      committed.rows.map((row) =>
        row.data.replace(/^(BEGIN|COMMIT) \d+$/, "$1")
      ),
      [
        "BEGIN",
        "table public.item: TRUNCATE: (no-flags)",
        `table ${relation}: DELETE: __key[text]:'a'`,
        `table ${relation}: DELETE: __key[text]:'b'`,
        "COMMIT",
      ],
    );
    const retractions = committed.rows.map((row) => row.data).filter((data) =>
      data.includes(relation)
    );
    assertEquals(retractions.sort(), [
      `table ${relation}: DELETE: __key[text]:'a'`,
      `table ${relation}: DELETE: __key[text]:'b'`,
    ]);
    await db.client.query(
      "BEGIN; SET LOCAL ROLE editor; INSERT INTO item VALUES ('c',3,NULL,NULL,NULL); COMMIT",
    );
    assertEquals(await db.rows(), [{
      __key: "c",
      id: "c",
      amount: "6",
      label: null,
      moment: null,
    }]);
  },
);

pgTest(
  "native source installation fences concurrent source writes until baseline and triggers commit",
  async () => {
    await using db = await fixture();
    const writer = await db.pool.connect();
    try {
      await db.client.query("BEGIN");
      await installSources(db.client, program, version);
      const { rows: [{ pid }] } = await writer.query(
        "SELECT pg_backend_pid() AS pid",
      );
      const update = writer.query("UPDATE item SET amount=100 WHERE id='a'");
      const deadline = Date.now() + 5000;
      let blocked = false;
      while (Date.now() < deadline) {
        const { rows: [state] } = await db.client.query(
          "SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1",
          [pid],
        );
        if (state.wait_event_type === "Lock") {
          blocked = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assertEquals(blocked, true);
      assertEquals((await db.rows())[0].amount, "14");
      await db.client.query("COMMIT");
      await update;
      assertEquals((await db.rows())[0].amount, "200");
    } finally {
      await db.client.query("ROLLBACK");
      writer.release();
    }
  },
);

pgTest(
  "native mirror tables and trigger functions remain private while source writes work",
  async () => {
    await using db = await fixture();
    await db.install();
    const { rows: [permissions] } = await db.client.query(
      `SELECT
    has_schema_privilege('editor',$1,'USAGE') AS schema,
    has_table_privilege('editor',$2,'SELECT,INSERT,UPDATE,DELETE') AS table,
    has_function_privilege('editor',$3,'EXECUTE') AS function`,
      [CARRIER_SCHEMA, relation, `${relation}()`],
    );
    assertEquals(permissions, { schema: false, table: false, function: false });
    await db.client.query("BEGIN; SET LOCAL ROLE editor");
    await assertRejects(
      () => db.client.query(`SELECT * FROM ${relation}`),
      Error,
      "permission denied",
    );
    await db.client.query("ROLLBACK");
    await db.client.query(
      "BEGIN; SET LOCAL ROLE editor; UPDATE item SET amount=10 WHERE id='a'; COMMIT",
    );
    assertEquals((await db.rows())[0].amount, "20");
  },
);

Deno.test("native SQL wires shared RisingWave CDC carriers, multiplexed readiness, and difference feedback", () => {
  const uri = "postgres://postgres:secret@database:5432/app";
  const dbSharedSchema = sharedRwSchema(uri);
  const sql = nativeSql(program, dbSharedSchema);
  const srcDdl = sharedSourceSql({
    uri,
    slot: "shared_slot",
    publication: "shared_pub",
  });
  const carrierDdl = sharedCarrierTableSql(
    carrier,
    program.inputs.source_item.fields,
    dbSharedSchema,
  );
  const readinessDdl = sharedReadinessViewSql(
    ["comp-b", "comp-a"],
    dbSharedSchema,
  );
  const artifactSql = nativeSql(program);
  assertEquals(artifactSql, nativeSql(program));
  assertEquals(artifactSql.includes("postgres-cdc"), false);
  assertEquals(artifactSql.includes("rw__cdc"), false);
  assertEquals(
    dbSharedSchema !== sharedRwSchema("postgres://postgres:secret@database:5432/probe"),
    true,
  );
  assertThrows(
    () => sharedRwSchema("postgres://postgres@database:5432/app?host=override-host"),
    Error,
    "unsupported PostgreSQL connection parameter host",
  );
  assertEquals(
    sharedSourceSql({
      uri: "postgres://postgres@database:5432/accounts%2Farchive",
      slot: "shared_slot",
      publication: "shared_pub",
    }).includes("database.name = 'accounts%2Farchive'"),
    true,
  );
  assertEquals(sql.includes("CREATE TABLE source_item("), false);
  assertEquals(sql.includes("CREATE SUBSCRIPTION"), false);
  assertEquals(
    srcDdl.includes(
      `CREATE SOURCE "${dbSharedSchema}".${SHARED_RW_SOURCE} WITH (`,
    ),
    true,
  );
  assertEquals(srcDdl.includes("connector = 'postgres-cdc'"), true);
  assertEquals(srcDdl.includes("transactional = 'true'"), true);
  assertEquals(
    srcDdl.includes(`schema.name = '${CARRIER_SCHEMA}'`),
    true,
  );
  assertEquals(
    carrierDdl,
    `CREATE TABLE "${dbSharedSchema}"."${carrier}" (__key VARCHAR PRIMARY KEY,"id" VARCHAR,"amount" BIGINT,"label" VARCHAR,"moment" TIMESTAMP) WITH (snapshot.interval = 100000, snapshot.batch_size = 10000) FROM "${dbSharedSchema}".${SHARED_RW_SOURCE} TABLE '${relation}';`,
  );
  assertEquals(
    readinessDdl,
    `CREATE MATERIALIZED VIEW "${dbSharedSchema}".__pending AS SELECT 'comp-a'::VARCHAR AS name, n FROM "rw_comp_ha".__pending UNION ALL SELECT 'comp-b'::VARCHAR AS name, n FROM "rw_comp_hb".__pending;`,
  );
  assertEquals(
    sql.includes(
      `CREATE VIEW source_item AS SELECT "id","amount","label","moment" FROM "${dbSharedSchema}"."${carrier}";`,
    ),
    true,
  );
  assertEquals(
    sql.includes(
      'CREATE TABLE captured_item (__key VARCHAR PRIMARY KEY,__rw_mult BIGINT NOT NULL,__partition VARCHAR,"id" VARCHAR,"amount" BIGINT,"label" VARCHAR,"moment" TIMESTAMP);',
    ),
    true,
  );
  assertEquals(
    sql.includes(
      'CREATE MATERIALIZED VIEW pending_item AS SELECT "__partition","id","amount","label","moment",CAST(SUM(__rw_delta_weight) AS BIGINT) AS __rw_mult FROM (SELECT "__partition","id","amount","label","moment",CAST(1 AS BIGINT) AS __rw_delta_weight FROM stream_item UNION ALL SELECT "__partition","id","amount","label","moment",-__rw_mult AS __rw_delta_weight FROM captured_item) __rw_bag GROUP BY "__partition","id","amount","label","moment" HAVING SUM(__rw_delta_weight) <> 0;',
    ),
    true,
  );
  assertEquals(
    sql.includes(
      "CREATE MATERIALIZED VIEW invalid_negative AS SELECT id FROM source_item WHERE amount<0",
    ),
    true,
  );
  const staged = nativeSql({
    ...program,
    sql: [
      "CREATE TABLE source_item (id VARCHAR, amount BIGINT);",
      "CREATE LOCAL VIEW solo_proj AS SELECT id, amount FROM source_item;",
      "CREATE LOCAL VIEW shared_proj AS SELECT id, amount FROM solo_proj;",
      "CREATE LOCAL VIEW agg_stage AS SELECT id, SUM(amount) AS total FROM shared_proj GROUP BY id;",
      "CREATE LOCAL VIEW join_agg_leaf AS SELECT a.id, SUM(s.amount) AS total FROM agg_stage a JOIN shared_proj s ON s.id = a.id GROUP BY a.id;",
      "CREATE LOCAL VIEW const_stage (n) AS SELECT * FROM (VALUES (1), (2)) AS t(n);",
      "CREATE MATERIALIZED VIEW result_item AS SELECT j.id, j.total FROM join_agg_leaf j CROSS JOIN const_stage;",
    ].join("\n"),
  });
  assertEquals(staged.includes("CREATE VIEW solo_proj AS"), true);
  assertEquals(staged.includes("CREATE MATERIALIZED VIEW shared_proj AS"), true);
  assertEquals(staged.includes("CREATE MATERIALIZED VIEW agg_stage AS"), true);
  assertEquals(staged.includes("CREATE VIEW join_agg_leaf AS"), true);
  assertEquals(staged.includes("CREATE VIEW const_stage"), true);
  assertEquals(staged.includes("CREATE VIEW stream_item AS"), true);
  assertThrows(() =>
    nativeSql(
      {
        ...program,
        sql: program.sql + "\nCREATE TABLE source_item(id VARCHAR);",
      },
      dbSharedSchema,
    )
  );
  assertThrows(() =>
    sharedSourceSql({
      uri: "postgres://postgres@database/app",
      slot: "bad;slot",
      publication: "source_publication",
    })
  );
  assertThrows(() =>
    sharedSourceSql({
      uri: "postgres://postgres@database/app",
      slot: "source_slot",
      publication: "bad;publication",
    })
  );
});

pgTest(
  "native source point updates do not scan unrelated source history",
  async () => {
    await using db = await fixture();
    await db.client.query(`INSERT INTO item(id,amount,label)
    SELECT 'history-'||i::text,i,'retained' FROM generate_series(1,10000) i;
    ANALYZE item;`);
    await db.install();
    const writer = await db.pool.connect();
    try {
      await writer.query("SET track_counts=on");
      await writer.query("UPDATE item SET amount=amount+1 WHERE id='a'");
      await writer.query("SELECT pg_stat_force_next_flush()");
      const deadline = Date.now() + 5000;
      let reads;
      do {
        await db.client.query("SELECT pg_stat_clear_snapshot()");
        reads = (await db.client.query(
          `SELECT seq_tup_read,idx_tup_fetch FROM pg_stat_user_tables
        WHERE relid='public.item'::regclass`,
        )).rows[0];
        if (BigInt(reads.idx_tup_fetch) > 0n) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      } while (Date.now() < deadline);
      assertEquals(reads, { seq_tup_read: "0", idx_tup_fetch: "1" });
      assertEquals(
        (await db.client.query(
          `SELECT amount::text FROM ${relation} WHERE __key='a'`,
        )).rows,
        [{ amount: "16" }],
      );
    } finally {
      writer.release();
    }
  },
);

pgTest(
  "installSources detects missing or disabled carrier triggers on replaced tables and reconciles mirrors in place",
  async () => {
    await using db = await fixture();
    await db.install();
    const carrierOidBefore = (await db.client.query<{ oid: number }>(
      `SELECT $1::regclass::oid AS oid`,
      [relation],
    )).rows[0].oid;

    // 1) Dropping and replacing public.item removes carrier triggers while leaving the mirror stale.
    await db.client.query(`
      DROP TABLE public.item;
      CREATE TABLE public.item(id text PRIMARY KEY, amount bigint, label text, moment timestamp(6), ignored text);
      INSERT INTO public.item VALUES
        ('a', 50, 'replaced', '2026-10-23 10:11:12.123456', 'v2'),
        ('c', 12, 'inserted', NULL, NULL);
    `);
    await db.install();
    assertEquals(await db.rows(), [
      { __key: "a", id: "a", amount: "100", label: "REPLACED", moment: "2026-10-23 10:11:12.123456" },
      { __key: "c", id: "c", amount: "24", label: "INSERTED", moment: null },
    ]);
    assertEquals(
      (await db.client.query<{ oid: number }>(
        `SELECT $1::regclass::oid AS oid`,
        [relation],
      )).rows[0].oid,
      carrierOidBefore,
    );

    // Replacement triggers remain live for subsequent INSERT/UPDATE/DELETE/TRUNCATE.
    await db.client.query(`
      INSERT INTO public.item VALUES ('d', 3, 'live', NULL, NULL);
      UPDATE public.item SET amount=8, label='updated' WHERE id='a';
      DELETE FROM public.item WHERE id='c';
    `);
    assertEquals(await db.rows(), [
      { __key: "a", id: "a", amount: "16", label: "UPDATED", moment: "2026-10-23 10:11:12.123456" },
      { __key: "d", id: "d", amount: "6", label: "LIVE", moment: null },
    ]);

    // 2) Disabling a carrier trigger and mutating public.item also triggers reconciliation and restores it.
    await db.client.query(
      `ALTER TABLE public.item DISABLE TRIGGER "${carrier}_row"`,
    );
    await db.client.query(
      `UPDATE public.item SET amount=11, label='missed' WHERE id='d'`,
    );
    await db.install();
    assertEquals(await db.rows(), [
      { __key: "a", id: "a", amount: "16", label: "UPDATED", moment: "2026-10-23 10:11:12.123456" },
      { __key: "d", id: "d", amount: "22", label: "MISSED", moment: null },
    ]);

    // 3) Replica-only triggers (tgenabled = 'R') do not capture application writes
    // and must be treated as broken, repaired to 'O', and reconciled.
    await db.client.query(
      `ALTER TABLE public.item ENABLE REPLICA TRIGGER "${carrier}_row"`,
    );
    await db.client.query(
      `UPDATE public.item SET amount=15, label='replica_skipped' WHERE id='d'`,
    );
    await db.install();
    assertEquals(await db.rows(), [
      { __key: "a", id: "a", amount: "16", label: "UPDATED", moment: "2026-10-23 10:11:12.123456" },
      { __key: "d", id: "d", amount: "30", label: "REPLICA_SKIPPED", moment: null },
    ]);
    assertEquals(
      (await db.client.query<{ tgenabled: string }>(
        `SELECT tgenabled::text FROM pg_trigger WHERE tgname = $1`,
        [`${carrier}_row`],
      )).rows[0].tgenabled,
      "O",
    );
    await db.client.query("TRUNCATE public.item");
    assertEquals(await db.rows(), []);
  },
);

pgTest(
  "installSources reconciles carrier recreated empty while source triggers remain intact when recorded carrier_oid changed",
  async () => {
    await using db = await fixture();
    await db.client.query("BEGIN");
    await installSources(db.client, program, version, "statistics");
    await db.client.query("COMMIT");
    await db.client.query(
      `UPDATE compute.native_carriers SET carrier_oid = $1::regclass::oid WHERE carrier = $2`,
      [relation, carrier],
    );

    // Drop and recreate only the carrier mirror empty while keeping public.item triggers intact.
    await db.client.query(`
      DROP TABLE ${relation};
      CREATE TABLE ${relation} (__key text PRIMARY KEY, id text, amount bigint, label text, moment timestamp(6));
    `);
    assertEquals(await db.rows(), []);

    await db.client.query("BEGIN");
    await installSources(db.client, program, version, "statistics");
    await db.client.query("COMMIT");
    assertEquals(await db.rows(), [
      { __key: "a", id: "a", amount: "14", label: "FIRST", moment: "2026-10-23 10:11:12.123456" },
      { __key: "b", id: "b", amount: "18", label: null, moment: null },
    ]);
    const row = (await db.client.query<{
      reconciled_matches: boolean;
      carrier_oid_matches: boolean;
    }>(
      `SELECT reconciled_oid = $1::regclass::oid AS reconciled_matches,
              carrier_oid = $1::regclass::oid AS carrier_oid_matches
         FROM compute.native_carriers
        WHERE carrier = $2`,
      [relation, carrier],
    )).rows[0];
    assertEquals(row, { reconciled_matches: true, carrier_oid_matches: false });
  },
);
