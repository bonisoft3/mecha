import { assertEquals, assertNotEquals, assertRejects } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { pgTest, postgres } from "./pg-test.ts";
import {
  CURRENT_OWNER_ID_SQL,
  dropOwnedSlots,
  pipelineSchemaName,
  reconcileNativeResources,
  retirePipeline,
} from "./native-cleanup.ts";
import {
  CARRIER_SCHEMA,
  sharedRwSchema,
} from "./native-sources.ts";
import type { RisingWaveSqlSession } from "./risingwave.ts";

pgTest("native retirement retries exact owned resources and preserves active and unrelated resources", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  let fail = true;
  const calls: string[] = [];
  const connect = () => {
    const session: RisingWaveSqlSession = {
      query<R extends Record<string, unknown> = Record<string, unknown>>(
        sql: string,
      ): Promise<{ rows: R[] }> {
        calls.push(sql);
        if (fail && sql.startsWith("DROP SCHEMA")) {
          return Promise.reject(new Error("503"));
        }
        return Promise.resolve({ rows: [] });
      },
      end() {
        return Promise.resolve();
      },
    };
    return Promise.resolve(session);
  };
  const endpoint = "http://127.0.0.1:4566";
  const schema = "duckstream_" + "a".repeat(24);
  const orphan = "duckstream_" + "b".repeat(24);
  try {
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL,source_schema text,pipeline_url text);
      CREATE TABLE compute.native_sources(name text,source_schema text);
      CREATE TABLE public.source(id int);
      CREATE TABLE compute.stream_owner(name text); INSERT INTO compute.stream_owner VALUES('removed'),('kept');
      CREATE FUNCTION compute.repair_sink() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER retired_repair AFTER INSERT ON public.source FOR EACH ROW EXECUTE FUNCTION compute.repair_sink('removed');
      CREATE TRIGGER kept_repair AFTER INSERT ON public.source FOR EACH ROW EXECUTE FUNCTION compute.repair_sink('kept');
      CREATE SCHEMA ${schema}; CREATE SCHEMA ${orphan}; CREATE SCHEMA unrelated;
      CREATE FUNCTION ${schema}.changed() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NEW; END';
      CREATE TRIGGER owned AFTER INSERT ON public.source FOR EACH ROW EXECUTE FUNCTION ${schema}.changed();
      CREATE PUBLICATION owned_pub FOR TABLE public.source;
      CREATE PUBLICATION unrelated_pub FOR TABLE public.source;`);
    await db.query(
      "SELECT pg_create_logical_replication_slot('owned_slot','pgoutput')",
    );
    await db.query(
      "SELECT pg_create_logical_replication_slot('unrelated_slot','pgoutput')",
    );
    await db.query(
      `INSERT INTO compute.native_epoch VALUES
      ('removed',ARRAY['owned_pub'],ARRAY['owned_slot'],$1,$2),
      ('renamed','{}','{}',NULL,$3),('kept','{}','{}',NULL,$4)`,
      [
        schema,
        `${endpoint}/pipelines/removed`,
        `${endpoint}/pipelines/renamed`,
        `${endpoint}/pipelines/kept`,
      ],
    );
    await db.query(
      "INSERT INTO compute.native_sources VALUES('removed',$1),('orphan',$2)",
      [schema, orphan],
    );
    await assertRejects(
      () =>
        reconcileNativeResources(
          db,
          ["kept", "new-name"],
          undefined,
          connect,
          database.url,
        ),
      Error,
      "503",
    );
    assertEquals(
      (await db.query("SELECT count(*)::int AS n FROM compute.native_epoch"))
        .rows[0].n,
      3,
    );
    assertEquals(
      (await db.query(
        "SELECT count(*)::int AS n FROM pg_replication_slots WHERE slot_name='owned_slot'",
      )).rows[0].n,
      1,
    );
    fail = false;
    await reconcileNativeResources(
      db,
      ["kept", "new-name"],
      undefined,
      connect,
      database.url,
    );
    await reconcileNativeResources(
      db,
      ["kept", "new-name"],
      undefined,
      connect,
      database.url,
    );
    assertEquals(
      (await db.query("SELECT name FROM compute.native_epoch")).rows,
      [{ name: "kept" }],
    );
    assertEquals(
      (await db.query("SELECT * FROM compute.native_sources")).rows,
      [],
    );
    assertEquals(
      (await db.query("SELECT slot_name FROM pg_replication_slots")).rows,
      [{ slot_name: "unrelated_slot" }],
    );
    assertEquals(
      (await db.query("SELECT pubname FROM pg_publication")).rows,
      [{ pubname: "unrelated_pub" }],
    );
    assertEquals(
      (await db.query(
        "SELECT to_regnamespace($1) AS retired,to_regnamespace($2) AS orphan,to_regnamespace('unrelated')::text AS unrelated",
        [schema, orphan],
      )).rows,
      [{ retired: null, orphan: null, unrelated: "unrelated" }],
    );
    await db.query("INSERT INTO public.source VALUES(1)");
    assertEquals(
      (await db.query("SELECT name FROM compute.stream_owner")).rows,
      [{ name: "kept" }],
    );
    assertEquals(
      (await db.query(
        "SELECT tgname FROM pg_trigger WHERE tgrelid='public.source'::regclass AND NOT tgisinternal",
      )).rows,
      [{ tgname: "kept_repair" }],
    );
    assertEquals(calls.some((call) => call.includes("rw_kept")), false);
    await reconcileNativeResources(db, [], undefined, connect, database.url);
    assertEquals(
      (await db.query("SELECT * FROM compute.native_epoch")).rows,
      [],
    );
  } finally {
    await db.end();
  }
});

pgTest("shared CDC source and deduplicated carriers survive partial retirement and clean up when last owner retires", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  const rwCalls: string[] = [];
  const connect = () =>
    Promise.resolve({
      query<R>(sql: string) {
        rwCalls.push(sql);
        return Promise.resolve({ rows: [] as R[] });
      },
      end: () => Promise.resolve(),
    });
  const endpoint = "http://127.0.0.1:4566";
  const sharedCarrier = "c_" + "1".repeat(24);
  const exclusiveCarrier = "c_" + "2".repeat(24);
  const dbSharedSchema = sharedRwSchema(database.url);
  try {
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL,source_schema text,pipeline_url text,rw_schema text,owner_id text);
      CREATE TABLE compute.native_cdc(id integer PRIMARY KEY,publication text NOT NULL,slot text NOT NULL,endpoint text NOT NULL,rw_schema text,owner_id text);
      CREATE TABLE compute.native_carriers(carrier text PRIMARY KEY,source_table text NOT NULL);
      CREATE TABLE compute.native_carrier_refs(name text NOT NULL,carrier text NOT NULL REFERENCES compute.native_carriers(carrier),PRIMARY KEY(name,carrier));
      CREATE TABLE public.source(id int);
      CREATE SCHEMA ${CARRIER_SCHEMA};
      CREATE TABLE ${CARRIER_SCHEMA}.${sharedCarrier}(__key text PRIMARY KEY,id int);
      CREATE FUNCTION ${CARRIER_SCHEMA}.${sharedCarrier}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
      CREATE TRIGGER ${sharedCarrier}_row AFTER INSERT ON public.source FOR EACH ROW EXECUTE FUNCTION ${CARRIER_SCHEMA}.${sharedCarrier}();
      CREATE TRIGGER ${sharedCarrier}_trunc AFTER TRUNCATE ON public.source FOR EACH STATEMENT EXECUTE FUNCTION ${CARRIER_SCHEMA}.${sharedCarrier}();
      CREATE TABLE ${CARRIER_SCHEMA}.${exclusiveCarrier}(__key text PRIMARY KEY,id int);
      CREATE FUNCTION ${CARRIER_SCHEMA}.${exclusiveCarrier}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
      CREATE TRIGGER ${exclusiveCarrier}_row AFTER INSERT ON public.source FOR EACH ROW EXECUTE FUNCTION ${CARRIER_SCHEMA}.${exclusiveCarrier}();
      CREATE TRIGGER ${exclusiveCarrier}_trunc AFTER TRUNCATE ON public.source FOR EACH STATEMENT EXECUTE FUNCTION ${CARRIER_SCHEMA}.${exclusiveCarrier}();
      CREATE PUBLICATION shared_pub FOR TABLES IN SCHEMA ${CARRIER_SCHEMA};`);
    await db.query(
      "SELECT pg_create_logical_replication_slot('shared_slot','pgoutput')",
    );
    await db.query(
      `INSERT INTO compute.native_cdc VALUES (1,'shared_pub','shared_slot',$1,$2,${CURRENT_OWNER_ID_SQL})`,
      [endpoint, dbSharedSchema],
    );
    await db.query(
      "INSERT INTO compute.native_carriers VALUES ($1,'source'),($2,'source')",
      [sharedCarrier, exclusiveCarrier],
    );
    await db.query(
      "INSERT INTO compute.native_carrier_refs VALUES ('kept',$1),('removed',$1),('removed',$2)",
      [sharedCarrier, exclusiveCarrier],
    );
    await db.query(
      `INSERT INTO compute.native_epoch VALUES
         ('kept',ARRAY['shared_pub'],ARRAY['shared_slot'],$1,$2,$5,${CURRENT_OWNER_ID_SQL}),
         ('removed',ARRAY['shared_pub'],ARRAY['shared_slot'],$1,$3,$5,${CURRENT_OWNER_ID_SQL}),
         ('input-free','{}','{}',$1,$4,$5,${CURRENT_OWNER_ID_SQL})`,
      [
        CARRIER_SCHEMA,
        `${endpoint}/pipelines/kept`,
        `${endpoint}/pipelines/removed`,
        `${endpoint}/pipelines/input-free`,
        dbSharedSchema,
      ],
    );

    await reconcileNativeResources(
      db,
      ["kept", "input-free"],
      undefined,
      connect,
      database.url,
    );
    assertEquals(rwCalls, [
      'DROP SCHEMA IF EXISTS "rw_removed" CASCADE',
      `DROP TABLE IF EXISTS "${dbSharedSchema}"."${exclusiveCarrier}"`,
    ]);
    assertEquals(
      (await db.query("SELECT slot_name FROM pg_replication_slots")).rows,
      [{ slot_name: "shared_slot" }],
    );
    assertEquals(
      (await db.query("SELECT pubname FROM pg_publication")).rows,
      [{ pubname: "shared_pub" }],
    );
    assertEquals(
      (await db.query("SELECT carrier FROM compute.native_carriers")).rows,
      [{ carrier: sharedCarrier }],
    );
    assertEquals(
      (await db.query(
        "SELECT to_regclass($1) IS NOT NULL AS shared, to_regclass($2) IS NOT NULL AS exclusive",
        [
          `${CARRIER_SCHEMA}.${sharedCarrier}`,
          `${CARRIER_SCHEMA}.${exclusiveCarrier}`,
        ],
      )).rows,
      [{ shared: true, exclusive: false }],
    );

    rwCalls.length = 0;
    await reconcileNativeResources(
      db,
      ["input-free"],
      undefined,
      connect,
      database.url,
    );
    assertEquals(rwCalls, [
      'DROP SCHEMA IF EXISTS "rw_kept" CASCADE',
      `DROP TABLE IF EXISTS "${dbSharedSchema}"."${sharedCarrier}"`,
      `DROP SOURCE IF EXISTS "${dbSharedSchema}".pg_shared_source CASCADE`,
    ]);
    assertEquals(
      (await db.query("SELECT slot_name FROM pg_replication_slots")).rows,
      [],
    );
    assertEquals(
      (await db.query("SELECT pubname FROM pg_publication")).rows,
      [],
    );
    assertEquals(
      (await db.query("SELECT to_regnamespace($1) AS ns", [CARRIER_SCHEMA]))
        .rows,
      [{ ns: null }],
    );
    assertEquals(
      (await db.query("SELECT * FROM compute.native_cdc")).rows,
      [],
    );

    rwCalls.length = 0;
    await reconcileNativeResources(db, [], undefined, connect, database.url);
    assertEquals(rwCalls, [
      'DROP SCHEMA IF EXISTS "rw_input_hfree" CASCADE',
      `DROP SCHEMA IF EXISTS "${dbSharedSchema}" CASCADE`,
    ]);
  } finally {
    await db.end();
  }
});

pgTest("legacy native retirement fails closed without endpoint and ignores unregistered prefixes", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  try {
    // Batch-only databases without native tables accept socket-override URIs without error.
    await reconcileNativeResources(
      db,
      [],
      undefined,
      undefined,
      "postgresql:///postgres?host=/var/run/postgresql",
    );
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL);
      INSERT INTO compute.native_epoch VALUES('legacy','{}','{}');
      CREATE SCHEMA duckstream_cccccccccccccccccccccccc;`);
    await assertRejects(
      () => reconcileNativeResources(db, []),
      Error,
      "RISINGWAVE_URL required",
    );
    assertEquals(
      (await db.query("SELECT count(*)::int AS n FROM compute.native_epoch"))
        .rows[0].n,
      1,
    );
    await db.query("DELETE FROM compute.native_epoch");
    await reconcileNativeResources(db, []);
    assertEquals(
      (await db.query(
        "SELECT to_regnamespace('duckstream_cccccccccccccccccccccccc') IS NOT NULL AS exists",
      )).rows[0].exists,
      true,
    );
  } finally {
    await db.end();
  }
});

Deno.test("retirePipeline preserves endpoint credentials and database and keeps hyphen/underscore schemas distinct", async () => {
  assertNotEquals(pipelineSchemaName("foo-bar"), pipelineSchemaName("foo_bar"));
  assertNotEquals(pipelineSchemaName("foo_hbar"), pipelineSchemaName("foo-bar"));
  const seen: { endpoint: string; sql: string[] }[] = [];
  await retirePipeline(
    "postgresql://rw_user:rw_pass@risingwave.internal:4566/custom_db/pipelines/foo-bar",
    (endpoint) => {
      const entry = { endpoint, sql: [] as string[] };
      seen.push(entry);
      return Promise.resolve({
        query: <R>(sql: string) => {
          entry.sql.push(sql);
          return Promise.resolve({ rows: [] as R[] });
        },
        end: () => Promise.resolve(),
      });
    },
  );
  assertEquals(seen, [{
    endpoint: "postgresql://rw_user:rw_pass@risingwave.internal:4566/custom_db",
    sql: ['DROP SCHEMA IF EXISTS "rw_foo_hbar" CASCADE'],
  }]);
});

pgTest("reconcileNativeResources retires pre-RisingWave /v0/pipelines epochs without dialing removed HTTP endpoints", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  const schema = "duckstream_" + "d".repeat(24);
  let dialed = false;
  const connect = () => {
    dialed = true;
    return Promise.reject(new Error("unexpected RisingWave connection"));
  };
  try {
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL,source_schema text,pipeline_url text);
      CREATE TABLE public.source(id int);
      CREATE SCHEMA ${schema};
      CREATE PUBLICATION legacy_pub FOR TABLE public.source;`);
    await db.query(
      "SELECT pg_create_logical_replication_slot('legacy_slot','pgoutput')",
    );
    await db.query(
      "INSERT INTO compute.native_epoch VALUES('legacy-pipe',ARRAY['legacy_pub'],ARRAY['legacy_slot'],$1,'http://feldera:8080/v0/pipelines/legacy-pipe')",
      [schema],
    );
    await reconcileNativeResources(db, [], undefined, connect);
    assertEquals(dialed, false);
    assertEquals((await db.query("SELECT * FROM compute.native_epoch")).rows, []);
    assertEquals((await db.query("SELECT * FROM pg_replication_slots WHERE slot_name='legacy_slot'")).rows, []);
    assertEquals((await db.query("SELECT * FROM pg_publication WHERE pubname='legacy_pub'")).rows, []);
    assertEquals((await db.query("SELECT to_regnamespace($1) AS ns", [schema])).rows, [{ ns: null }]);
  } finally {
    await db.end();
  }
});

pgTest("reconcileNativeResources rejects copied ledgers before retiring omitted pipelines and ignores physical slots", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  let dialed = false;
  const connect = () => {
    dialed = true;
    return Promise.reject(new Error("must not dial RisingWave on copied ledger"));
  };
  try {
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(
        name text PRIMARY KEY,
        publications text[] NOT NULL,
        slots text[] NOT NULL,
        source_schema text,
        pipeline_url text,
        rw_schema text,
        owner_id text
      );
      INSERT INTO compute.native_epoch VALUES(
        'omitted-prod-pipe',
        '{}',
        '{}',
        'duckstream_carriers',
        'http://rw:4566/pipelines/omitted-prod-pipe',
        'rw__cdc_0123456789abcdef',
        '9999999999999999999:16384:postgres'
      );`);
    await assertRejects(
      () => reconcileNativeResources(db, ["other-active"], "http://rw:4566", connect),
      Error,
      "refusing to modify native epoch omitted-prod-pipe copied from 9999999999999999999:16384:postgres",
    );
    assertEquals(dialed, false);

    // 2) Legacy unstamped epoch whose rw_schema belongs to another databaseUri -> expectedRwSchema fails before dialing RisingWave.
    await db.query(`UPDATE compute.native_epoch
      SET owner_id = NULL,
          rw_schema = $1
      WHERE name = 'omitted-prod-pipe'`, [
      sharedRwSchema("postgresql://postgres@other-pg-host:5432/postgres"),
    ]);
    await assertRejects(
      () =>
        reconcileNativeResources(
          db,
          ["other-active"],
          "http://rw:4566",
          connect,
          database.url,
        ),
      Error,
      "refusing to modify native epoch omitted-prod-pipe owned by another database",
    );
    assertEquals(dialed, false);

    // 3) Legacy unstamped epoch whose slot is absent/unowned must also fail before dialing RisingWave,
    // even if rw_schema happens to match database.url!
    await db.query(`UPDATE compute.native_epoch
      SET slots = ARRAY['unowned_prod_slot'], rw_schema = $1, owner_id = NULL
      WHERE name = 'omitted-prod-pipe'`, [sharedRwSchema(database.url)]);
    await assertRejects(
      () =>
        reconcileNativeResources(db, [], "http://rw:4566", connect, database.url),
      Error,
      "refusing to modify legacy native epoch omitted-prod-pipe whose replication slot unowned_prod_slot is not owned",
    );
    assertEquals(dialed, false);

    // 4) A valid local CDC slot on one epoch must not authorize or stamp an imported unstamped shared-carrier inputless epoch.
    await db.query(
      "SELECT pg_create_logical_replication_slot('local_valid_slot','pgoutput')",
    );
    await db.query(`INSERT INTO compute.native_epoch VALUES(
      'local-cdc-pipe',
      '{}',
      ARRAY['local_valid_slot'],
      'duckstream_carriers',
      'http://rw:4566/pipelines/local-cdc-pipe',
      NULL,
      NULL
    )`);
    await db.query(`UPDATE compute.native_epoch
      SET slots = '{}', source_schema = 'duckstream_carriers', rw_schema = NULL, owner_id = NULL
      WHERE name = 'omitted-prod-pipe'`);
    await assertRejects(
      () =>
        reconcileNativeResources(
          db,
          ["local-cdc-pipe"],
          "http://rw:4566",
          connect,
          database.url,
        ),
      Error,
      "refusing to modify native epoch omitted-prod-pipe missing owner_id",
    );
    assertEquals(dialed, false);

    // 5) Real inactive physical replication slot (database IS NULL) must never be dropped by dropOwnedSlots or retirement.
    await db.query("DELETE FROM compute.native_epoch");
    await db.query(
      "SELECT pg_create_physical_replication_slot('standby_phys_slot')",
    );
    const client = await db.connect();
    try {
      await dropOwnedSlots(client, ["standby_phys_slot"]);
    } finally {
      client.release();
    }
    await db.query(`INSERT INTO compute.native_epoch VALUES(
      'retired-with-phys-name',
      '{}',
      ARRAY['standby_phys_slot'],
      NULL,
      'http://feldera:8080/v0/pipelines/retired-with-phys-name',
      $1,
      ${CURRENT_OWNER_ID_SQL}
    )`, [sharedRwSchema(database.url)]);
    await reconcileNativeResources(
      db,
      [],
      undefined,
      connect,
      database.url,
    );
    assertEquals(
      (await db.query(
        "SELECT slot_name, slot_type FROM pg_replication_slots WHERE slot_name='standby_phys_slot'",
      )).rows,
      [{ slot_name: "standby_phys_slot", slot_type: "physical" }],
    );

    // 6) Verified database relocation (matching owner_id with prior host's rw_schema)
    // must be allowed and retire both the omitted pipeline and pre-relocation rw__cdc_<old> schema.
    const oldRelocatedSchema = sharedRwSchema(
      "postgresql://postgres@old-pg-host:5432/postgres",
    );
    const rwDrops: string[] = [];
    await db.query(`INSERT INTO compute.native_epoch VALUES(
      'relocated-db-pipe',
      '{}',
      '{}',
      'duckstream_carriers',
      'http://rw:4566/pipelines/relocated-db-pipe',
      $1,
      ${CURRENT_OWNER_ID_SQL}
    )`, [oldRelocatedSchema]);
    await reconcileNativeResources(
      db,
      [],
      "http://rw:4566",
      () =>
        Promise.resolve({
          query: <R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
          ): Promise<{ rows: R[] }> => {
            rwDrops.push(sql);
            return Promise.resolve({ rows: [] });
          },
          end: () => Promise.resolve(),
        }),
      database.url,
    );
    assertEquals(
      rwDrops.includes(
        `DROP SCHEMA IF EXISTS "${pipelineSchemaName("relocated-db-pipe")}" CASCADE`,
      ),
      true,
    );
    assertEquals(rwDrops.includes(`DROP SCHEMA IF EXISTS "${oldRelocatedSchema}" CASCADE`), true);
    assertEquals(
      (await db.query("SELECT name FROM compute.native_epoch")).rows,
      [],
    );
  } finally {
    await db.end();
  }
});

pgTest("reconcileNativeResources retires carrier triggers even after source table rename", async () => {
  await using database = await postgres();
  const db = new pg.Pool({ connectionString: database.url });
  const connect = () =>
    Promise.resolve({
      query<R>() {
        return Promise.resolve({ rows: [] as R[] });
      },
      end: () => Promise.resolve(),
    });
  const carrier = "c_" + "3".repeat(24);
  const dbSharedSchema = sharedRwSchema(database.url);
  try {
    await db.query(`CREATE SCHEMA compute;
      CREATE TABLE compute.native_epoch(name text PRIMARY KEY,publications text[] NOT NULL,slots text[] NOT NULL,source_schema text,pipeline_url text,rw_schema text,owner_id text);
      CREATE TABLE compute.native_cdc(id integer PRIMARY KEY,publication text NOT NULL,slot text NOT NULL,endpoint text NOT NULL,rw_schema text,owner_id text);
      CREATE TABLE compute.native_carriers(carrier text PRIMARY KEY,source_table text NOT NULL,carrier_oid oid);
      CREATE TABLE compute.native_carrier_refs(name text NOT NULL,carrier text NOT NULL REFERENCES compute.native_carriers(carrier),PRIMARY KEY(name,carrier));
      CREATE TABLE public.item(id int);
      CREATE SCHEMA ${CARRIER_SCHEMA};
      CREATE TABLE ${CARRIER_SCHEMA}.${carrier}(__key text PRIMARY KEY,id int);
      CREATE FUNCTION ${CARRIER_SCHEMA}.${carrier}() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RETURN NULL; END';
      CREATE TRIGGER ${carrier}_row AFTER INSERT ON public.item FOR EACH ROW EXECUTE FUNCTION ${CARRIER_SCHEMA}.${carrier}();
      CREATE TRIGGER ${carrier}_trunc AFTER TRUNCATE ON public.item FOR EACH STATEMENT EXECUTE FUNCTION ${CARRIER_SCHEMA}.${carrier}();
      ALTER TABLE public.item RENAME TO item_v2;
      CREATE PUBLICATION shared_pub FOR TABLES IN SCHEMA ${CARRIER_SCHEMA};`);
    await db.query(
      "SELECT pg_create_logical_replication_slot('shared_slot','pgoutput')",
    );
    await db.query(
      `INSERT INTO compute.native_cdc VALUES (1,'shared_pub','shared_slot','http://rw:4566',$1,${CURRENT_OWNER_ID_SQL})`,
      [dbSharedSchema],
    );
    await db.query(
      `INSERT INTO compute.native_carriers VALUES ($1,'item',$2::regclass::oid)`,
      [carrier, `${CARRIER_SCHEMA}.${carrier}`],
    );
    await db.query(
      `INSERT INTO compute.native_carrier_refs VALUES ('renamed-src-pipe',$1)`,
      [carrier],
    );
    await db.query(
      `INSERT INTO compute.native_epoch VALUES ('renamed-src-pipe',ARRAY['shared_pub'],ARRAY['shared_slot'],$1,'http://rw:4566/pipelines/renamed-src-pipe',$2,${CURRENT_OWNER_ID_SQL})`,
      [CARRIER_SCHEMA, dbSharedSchema],
    );

    await reconcileNativeResources(db, [], "http://rw:4566", connect, database.url);

    assertEquals(
      (await db.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgrelid='public.item_v2'::regclass AND NOT tgisinternal")).rows,
      [{ n: 0 }],
    );
    assertEquals(
      (await db.query("SELECT to_regproc($1) AS fn", [`${CARRIER_SCHEMA}.${carrier}()`])).rows,
      [{ fn: null }],
    );
    assertEquals(
      (await db.query("SELECT carrier FROM compute.native_carriers")).rows,
      [],
    );
  } finally {
    await db.end();
  }
});
