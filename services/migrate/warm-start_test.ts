import assert from "node:assert/strict";
import pg from "npm:pg@8.16.3";
import { pgTest, postgres } from "../compute/pg-test.ts";

for (const [command, file] of [["bash", "migrate.sh"], ["nu", "migrate.nu"]]) {
  pgTest(`${file} preserves warm history and delegates version compatibility to pgroll`, async () => {
    await using server = await postgres();
    const root = await Deno.makeTempDir();
    const directory = `${root}/set[1](a)`;
    await Deno.mkdir(directory);
    await Deno.writeTextFile(`${directory}/reconcile.sql`, "CREATE TABLE IF NOT EXISTS warm_reconciled (id int);");
    const db = new pg.Client({ connectionString: server.url });
    await db.connect();
    const boot = async () => {
      const result = await new Deno.Command(command, {
        args: [new URL(file, import.meta.url).pathname, directory, "00_initdb"],
        env: { DATABASE_URL: `${server.url}?sslmode=disable`, REQUIRED_TABLES: "", LC_ALL: "C" },
        stdout: "piped", stderr: "piped",
      }).output();
      assert.equal(result.success, true, new TextDecoder().decode(result.stderr));
    };
    const snapshot = async () => (await db.query(`SELECT
      pg_relation_filenode('pgroll.migrations') AS file,
      jsonb_agg(jsonb_build_array(xmin::text, name, resulting_schema) ORDER BY schema,name) AS rows
      FROM pgroll.migrations`)).rows[0];
    try {
      await boot();
      assert.equal((await db.query("SELECT to_regclass('public.warm_reconciled') IS NOT NULL AS ok")).rows[0].ok, true);
      await db.query(`INSERT INTO pgroll.migrations
        (schema,name,migration,done,parent,migration_type,resulting_schema)
        SELECT 'fixture',i::text,'{}',true,CASE WHEN i>1 THEN (i-1)::text END,'inferred',
          jsonb_build_object('fixture',repeat(md5(i::text),64))
        FROM generate_series(1,128) i`);
      const before = await snapshot();
      await boot();
      // Equal row values missed pgroll init's unconditional timestamp heap rewrite.
      assert.deepEqual(await snapshot(), before);
      await db.query(`SET pgroll.no_inferred_migrations='TRUE';
        INSERT INTO pgroll.migrations(schema,name,migration,done,parent,migration_type)
        SELECT 'public','fixture_'||i,jsonb_build_object('version_schema','v_'||i),true,
          CASE WHEN i=1 THEN pgroll.latest_migration('public') ELSE 'fixture_'||(i-1) END,'inferred'
        FROM generate_series(1,2048) i;
        CREATE SCHEMA public_v_1024; CREATE SCHEMA public_v_2048;`);
      const deep = await snapshot();
      await boot();
      assert.deepEqual(await snapshot(), deep);
      await db.query("BEGIN; SET LOCAL track_functions='all'");
      const calls = async () => Number((await db.query("SELECT coalesce(sum(calls),0) AS calls FROM pg_stat_xact_user_functions WHERE funcid='pgroll.latest_migration(name)'::regprocedure")).rows[0].calls);
      const prior = await calls();
      assert.deepEqual((await db.query("SELECT pgroll.latest_version('public') AS latest, pgroll.previous_version('public') AS previous")).rows[0], { latest: "v_2048", previous: "v_1024" });
      // A stable function in a row filter was evaluated once per history row.
      assert.equal(await calls() - prior, 2);
      await db.query("ROLLBACK");
      await db.query("UPDATE pgroll.pgroll_version SET version='0.16.2'");
      await boot();
      assert.equal((await db.query("SELECT version FROM pgroll.pgroll_version ORDER BY initialized_at DESC LIMIT 1")).rows[0].version, "0.16.3");
      await db.query("UPDATE pgroll.pgroll_version SET version='999.0.0'");
      await assert.rejects(boot, /schema|version/i);
      await db.query(`UPDATE pgroll.pgroll_version SET version='0.16.3';
        DO $$ BEGIN
          EXECUTE replace(pg_get_functiondef('pgroll.find_version_schema(name,integer)'::regprocedure),
            'name = (SELECT "pgroll".latest_migration (p_schema_name))',
            'name IN (SELECT "pgroll".latest_migration (p_schema_name))');
        END $$;`);
      await assert.rejects(boot, /unexpected pgroll.find_version_schema definition/);
    } finally {
      await db.end();
      await Deno.remove(root, { recursive: true });
    }
  });
}

for (const [command, file] of [["bash", "migrate.sh"], ["nu", "migrate.nu"]]) {
  pgTest(`${file} checks retained flags before advancing a migration and commits seeding once`, async () => {
    await using server = await postgres();
    const dir = await Deno.makeTempDir();
    const db = new pg.Client({ connectionString: server.url });
    await db.connect();
    try {
      await db.query(`CREATE SCHEMA pronto_flags;
        CREATE TABLE flag_fixture(blocked boolean, applied int);
        INSERT INTO flag_fixture VALUES(true, 0);
        CREATE FUNCTION pronto_flags.seed(text,jsonb,jsonb) RETURNS void LANGUAGE plpgsql AS $$
        BEGIN
          IF (SELECT blocked FROM flag_fixture) THEN RAISE EXCEPTION 'conflicting override'; END IF;
          UPDATE flag_fixture SET applied = applied + 1;
        END $$`);
      await Deno.writeTextFile(`${dir}/flags.document`, "{}");
      await Deno.writeTextFile(`${dir}/flags.release`, "candidate");
      await Deno.writeTextFile(`${dir}/flags.sql`, `SELECT pronto_flags.seed('candidate','{}','{}');
        CREATE FUNCTION pronto_flags.candidate_value() RETURNS int LANGUAGE sql AS 'SELECT applied FROM flag_fixture';`);
      await Deno.writeTextFile(`${dir}/01_step.json`, JSON.stringify({ operations: [{ create_table: {
        name: "candidate_table", columns: [{ name: "id", type: "integer", pk: true, default: "pronto_flags.candidate_value()" }],
      } }] }));
      const run = () => new Deno.Command(command, {
        args: [new URL(file, import.meta.url).pathname, dir, "00_initdb"],
        env: { DATABASE_URL: `${server.url}?sslmode=disable`, REQUIRED_TABLES: "", LC_ALL: "C" },
        stdout: "piped", stderr: "piped",
      }).output();
      const refused = await run();
      assert.equal(refused.success, false);
      assert.match(new TextDecoder().decode(refused.stderr), /conflicting override/);
      assert.equal((await db.query("SELECT to_regclass('pgroll.migrations') AS ledger")).rows[0].ledger, null);
      await db.query("UPDATE flag_fixture SET blocked=false");
      const accepted = await run();
      assert.equal(accepted.success, true, new TextDecoder().decode(accepted.stderr));
      assert.deepEqual((await db.query("INSERT INTO candidate_table DEFAULT VALUES RETURNING id")).rows, [{ id: 1 }]);
      assert.deepEqual((await db.query("SELECT applied,to_regclass('candidate_table') AS migrated FROM flag_fixture")).rows,
        [{ applied: 1, migrated: "candidate_table" }]);
    } finally {
      await db.end();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (const [command, file] of [["bash", "migrate.sh"], ["nu", "migrate.nu"]]) {
  // Regression: pgroll recorded a session's CREATE TEMP TABLE as an inferred
  // migration of pg_temp, so two loads at one moment named the same parent and
  // one failed on history_is_linear.
  pgTest(`${file} leaves a session's temporary objects out of pgroll's history`, async () => {
    await using server = await postgres();
    const dir = await Deno.makeTempDir();
    const db = new pg.Client({ connectionString: server.url });
    await db.connect();
    try {
      const booted = await new Deno.Command(command, {
        args: [new URL(file, import.meta.url).pathname, dir, "00_initdb"],
        env: { DATABASE_URL: `${server.url}?sslmode=disable`, REQUIRED_TABLES: "", LC_ALL: "C" },
        stdout: "piped", stderr: "piped",
      }).output();
      assert.equal(booted.success, true, new TextDecoder().decode(booted.stderr));
      const recorded = async () => (await db.query("SELECT schema FROM pgroll.migrations WHERE migration_type = 'inferred' ORDER BY created_at")).rows.map((r) => r.schema);
      const before = await recorded();
      await db.query("CREATE TEMP TABLE loading (id int, body text); CREATE INDEX ON loading (id); DROP TABLE loading");
      assert.deepEqual(await recorded(), before);
      await db.query("CREATE TABLE recorded_one (id int)");
      assert.deepEqual(await recorded(), [...before, "public"]);
    } finally {
      await db.end();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
