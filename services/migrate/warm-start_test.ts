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
