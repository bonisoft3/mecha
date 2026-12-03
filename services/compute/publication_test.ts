import { assertEquals, assertRejects } from "@std/assert";
import pg from "npm:pg@8.16.3";
import { pgTest, postgres } from "./pg-test.ts";
import { table as types } from "./portable-fixture.ts";
import { dropStagedPages, type Publication, publish, publishDelta, publishPages, publishStagedPages, stagePages } from "./publication.ts";

const CRUD = `CREATE ROLE anon NOLOGIN; CREATE ROLE service NOLOGIN;
  CREATE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN END$$;`;

async function fixture(sql: string) {
  const database = await postgres();
  const pool = new pg.Pool({ connectionString: database.url });
  const client = await pool.connect();
  await client.query(`${CRUD}\n${sql}`);
  const apply = (publisher: typeof publish) =>
  async (
    spec: Publication,
    out: unknown,
    claims: Record<string, unknown> = { role: "service" },
  ) => {
    await client.query("BEGIN");
    try {
      const summary = await publisher(client, spec, out, claims);
      await client.query("COMMIT");
      return summary;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  };
  return {
    client,
    apply: apply(publish),
    applyDelta: apply(publishDelta),
    async [Symbol.asyncDispose]() {
      client.release();
      await pool.end();
      await database[Symbol.asyncDispose]();
    },
  };
}

pgTest(
  "publication changes only distinct rows and records completion in its transaction",
  async () => {
    await using db = await fixture(`
    CREATE TABLE sink (id text PRIMARY KEY, value jsonb);
    CREATE TABLE history (count integer);
    CREATE TABLE updates (id text);
    CREATE FUNCTION audit_update() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN INSERT INTO updates VALUES (NEW.id); RETURN NEW; END$$;
    CREATE TRIGGER audit AFTER UPDATE ON sink FOR EACH ROW EXECUTE FUNCTION audit_update();
    CREATE FUNCTION complete() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
      AS $$INSERT INTO history SELECT count(*) FROM sink$$;
    REVOKE ALL ON FUNCTION complete() FROM PUBLIC; GRANT EXECUTE ON FUNCTION complete() TO service;
    GRANT ALL ON sink, updates TO service;`);
    const spec = { name: "stats", to: ["sink"], onComplete: "complete" };
    const out = {
      sink: [{ id: "a", value: { x: 1, y: 2 } }, { id: "b", value: null }],
    };
    assertEquals(await db.apply(spec, out), {
      sink: { rows: 2, upserted: 2, deleted: 0 },
    });
    assertEquals(
      await db.apply(spec, {
        sink: [{ id: "a", value: { y: 2, x: 1 } }, out.sink[1]],
      }),
      {
        sink: { rows: 2, upserted: 0, deleted: 0 },
      },
    );
    // A later day's capture still needs history when the numerical rows are unchanged.
    assertEquals((await db.client.query("SELECT * FROM history")).rows, [{
      count: 2,
    }, { count: 2 }]);
    assertEquals((await db.client.query("SELECT * FROM updates")).rows, []);
    assertEquals(
      await db.apply(spec, { sink: [{ id: "a", value: { x: 2 } }] }),
      {
        sink: { rows: 1, upserted: 1, deleted: 1 },
      },
    );
    assertEquals((await db.client.query("SELECT * FROM updates")).rows, [{
      id: "a",
    }]);
    assertEquals(await db.apply(spec, { sink: [] }), {
      sink: { rows: 0, upserted: 0, deleted: 1 },
    });
    assertEquals(await db.apply(spec, { sink: [] }), {
      sink: { rows: 0, upserted: 0, deleted: 0 },
    });
    assertEquals(
      (await db.client.query("SELECT * FROM history ORDER BY count")).rows,
      [{ count: 0 }, { count: 0 }, { count: 1 }, { count: 2 }, { count: 2 }],
    );
  },
);

pgTest(
  "publication rolls back every sink and hook on failure, then can retry",
  async () => {
    await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY);
    CREATE TABLE b (id text PRIMARY KEY, value integer CHECK(value > 0));
    CREATE TABLE history (id text);
    INSERT INTO a VALUES ('old');
    CREATE FUNCTION complete() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN INSERT INTO history VALUES ('attempt'); RAISE EXCEPTION 'hook failed'; END$$;
    GRANT ALL ON a, b TO service;`);
    const spec = { name: "stats", to: ["a", "b"] };
    await assertRejects(
      () => db.apply(spec, { a: [{ id: "new" }], b: [{ id: "b", value: 0 }] }),
      Error,
      "b_value_check",
    );
    assertEquals((await db.client.query("SELECT * FROM a")).rows, [{
      id: "old",
    }]);
    const out = { a: [{ id: "new" }], b: [{ id: "b", value: 1 }] };
    await assertRejects(
      () => db.apply({ ...spec, onComplete: "complete" }, out),
      Error,
      "hook failed",
    );
    assertEquals((await db.client.query("SELECT * FROM a")).rows, [{
      id: "old",
    }]);
    assertEquals((await db.client.query("SELECT * FROM b")).rows, []);
    assertEquals((await db.client.query("SELECT * FROM history")).rows, []);
    assertEquals(await db.apply(spec, out), {
      a: { rows: 1, upserted: 1, deleted: 1 },
      b: { rows: 1, upserted: 1, deleted: 0 },
    });
  },
);

pgTest(
  "publication upserts all sinks before deleting old referenced rows",
  async () => {
    await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY);
    CREATE TABLE b (id text PRIMARY KEY, a_id text REFERENCES a(id));
    INSERT INTO a VALUES ('old'); INSERT INTO b VALUES ('b', 'old');
    GRANT ALL ON a, b TO service;`);
    await db.apply({ name: "stats", to: ["a", "b"] }, {
      a: [{ id: "new" }],
      b: [{ id: "b", a_id: "new" }],
    });
    assertEquals((await db.client.query("SELECT * FROM a")).rows, [{
      id: "new",
    }]);
    assertEquals((await db.client.query("SELECT * FROM b")).rows, [{
      id: "b",
      a_id: "new",
    }]);
  },
);

pgTest(
  "a delta deletes a child before the parent it references, whatever the declaration order",
  async () => {
    await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY);
    CREATE TABLE b (id text PRIMARY KEY, a_id text REFERENCES a(id));
    INSERT INTO a VALUES ('gone'),('kept'); INSERT INTO b VALUES ('b', 'gone');
    GRANT ALL ON a, b TO service;`);
    // Declared parent-first, then child-first: the foreign key decides.
    await db.applyDelta({ name: "stats", to: ["a", "b"] }, {
      a: { upserts: [], deletes: ["gone"] },
      b: { upserts: [], deletes: ["b"] },
    });
    assertEquals((await db.client.query("SELECT * FROM a")).rows, [{ id: "kept" }]);
    assertEquals((await db.client.query("SELECT * FROM b")).rows, []);
    await db.client.query("INSERT INTO b VALUES ('c', 'kept')");
    await db.applyDelta({ name: "stats", to: ["b", "a"] }, {
      b: { upserts: [], deletes: ["c"] },
      a: { upserts: [], deletes: ["kept"] },
    });
    assertEquals((await db.client.query("SELECT * FROM a")).rows, []);
  },
);

pgTest(
  "sinks referencing each other through keys checked at commit still publish together",
  async () => {
    await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY, b_id text);
    CREATE TABLE b (id text PRIMARY KEY, a_id text REFERENCES a(id) DEFERRABLE INITIALLY DEFERRED);
    ALTER TABLE a ADD FOREIGN KEY (b_id) REFERENCES b(id) DEFERRABLE INITIALLY DEFERRED;
    GRANT ALL ON a, b TO service;`);
    await db.apply({ name: "stats", to: ["a", "b"] }, {
      a: [{ id: "a", b_id: "b" }],
      b: [{ id: "b", a_id: "a" }],
    });
    assertEquals((await db.client.query("SELECT count(*)::int AS n FROM a JOIN b ON b.a_id=a.id AND a.b_id=b.id")).rows, [{ n: 1 }]);
  },
);

pgTest(
  "publication enforces RLS, claims and pre-request under the service role, then restores authority",
  async () => {
    await using db = await fixture(`
    CREATE TABLE sink (id text PRIMARY KEY, owner text);
    ALTER TABLE sink ENABLE ROW LEVEL SECURITY;
    CREATE POLICY owned ON sink TO service USING (owner = current_setting('request.jwt.claims')::jsonb->>'sub');
    GRANT ALL ON sink TO service; GRANT SELECT ON sink TO anon;
    CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN
      IF current_user <> 'service' OR current_setting('request.jwt.claims')::jsonb->>'sub' <> 'me'
      THEN RAISE EXCEPTION 'bad request'; END IF;
    END$$;
    ALTER ROLE service SET statement_timeout = '1s'; GRANT service TO postgres;`);
    const spec = { name: "stats", to: ["sink"] };
    const claims = { role: "service", sub: "me" };
    await assertRejects(
      () => db.apply(spec, { sink: [{ id: "a", owner: "other" }] }, claims),
      Error,
      "row-level security",
    );
    await assertRejects(
      () => db.apply(spec, { sink: [] }, { role: "anon" }),
      Error,
      "bad request",
    );
    await db.client.query("BEGIN");
    await db.client.query(
      "SELECT set_config('request.jwt.claims', 'original', true)",
    );
    await publish(
      db.client,
      spec,
      { sink: [{ id: "a", owner: "me" }] },
      claims,
    );
    assertEquals(
      (await db.client.query(`SELECT current_user AS role,
    current_setting('request.jwt.claims') AS claims, current_setting('statement_timeout') AS timeout`))
        .rows,
      [{ role: "postgres", claims: "original", timeout: "0" }],
    );
    await db.client.query("COMMIT");
  },
);

pgTest(
  "publication refuses malformed output before changing any rows",
  async () => {
    await using db = await fixture(
      "CREATE TABLE sink (id text PRIMARY KEY, value integer); GRANT ALL ON sink TO service;",
    );
    const spec = { name: "stats", to: ["sink"] };
    for (
      const out of [
        { other: [] },
        { sink: [{ id: "a" }, { id: "a" }] },
        { sink: [{ id: 1 }] },
        { sink: [{ id: "a", value: Infinity }] },
        { sink: [{ id: "a", value: undefined }] },
        { sink: [{ id: "a" }, { id: "b", value: 1 }] },
        { sink: [{ id: "a", 'x"; DROP TABLE sink; --': 1 }] },
      ]
    ) await assertRejects(() => db.apply(spec, out));
    await assertRejects(() =>
      db.apply({ ...spec, onComplete: "complete(); DROP TABLE sink; --" }, {
        sink: [],
      })
    );
    await assertRejects(() =>
      db.apply({ ...spec, to: ["sink", "sink"] }, { sink: [] })
    );
    assertEquals((await db.client.query("SELECT * FROM sink")).rows, []);
  },
);

pgTest(
  "publication refuses incompatible role isolation and applies permitted role settings",
  async () => {
    await using db = await fixture(`
    CREATE TABLE sink (id text PRIMARY KEY);
    GRANT ALL ON sink TO service; GRANT service TO postgres;
    ALTER ROLE service SET default_transaction_isolation = 'serializable';`);
    const spec = { name: "stats", to: ["sink"] };
    await assertRejects(
      () => db.apply(spec, { sink: [{ id: "x" }] }),
      Error,
      "requires transaction isolation serializable",
    );
    await db.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await publish(db.client, spec, { sink: [{ id: "x" }] }, {
      role: "service",
    });
    await db.client.query("COMMIT");
    await db.client.query(
      `ALTER ROLE service RESET default_transaction_isolation;
    ALTER ROLE service SET statement_timeout = '50ms';
    CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN PERFORM pg_sleep(1); RETURN NEW; END$$;
    CREATE TRIGGER slow BEFORE INSERT ON sink FOR EACH ROW EXECUTE FUNCTION slow();`,
    );
    await assertRejects(
      () => db.apply(spec, { sink: [{ id: "y" }] }),
      Error,
      "statement timeout",
    );
    assertEquals((await db.client.query("SELECT * FROM sink")).rows, [{
      id: "x",
    }]);
  },
);

pgTest(
  "delta publication touches only supplied UUID keys and retains an indexed delete path",
  async () => {
    await using db = await fixture(`
    CREATE TABLE sink (id uuid PRIMARY KEY, value integer);
    INSERT INTO sink SELECT md5(i::text)::uuid, i FROM generate_series(1, 2000) i;
    CREATE TABLE history (count integer);
    CREATE FUNCTION complete() RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path=public
      AS $$INSERT INTO history SELECT count(*) FROM sink$$;
    GRANT ALL ON sink TO service;
    ANALYZE sink;`);
    const ids = (await db.client.query(
      "SELECT id FROM sink WHERE value<=502 ORDER BY value",
    )).rows.map((row) => row.id);
    const spec = { name: "stats", to: ["sink"], onComplete: "complete" };
    const commands: { sql: string; values: unknown[] }[] = [];
    const client = new Proxy(db.client, {
      get(target, key) {
        if (key === "query") {
          return (...args: unknown[]) => {
            if (typeof args[0] === "string") {
              commands.push({ sql: args[0], values: args[1] as unknown[] });
            }
            return Reflect.apply(target.query, target, args);
          };
        }
        return Reflect.get(target, key);
      },
    });
    await db.client.query("BEGIN");
    assertEquals(
      await publishDelta(client, spec, {
        sink: { upserts: [{ id: ids[0], value: -1 }], deletes: ids.slice(1) },
      }, { role: "service" }),
      { sink: { rows: 1, upserted: 1, deleted: 501 } },
    );
    // The staged ids last until commit; each 500-id batch, bounded by the service
    // role's statement timeout, must find its rows through the sink's key.
    const deletes = commands.filter(({ sql }) => sql.startsWith("DELETE"));
    assertEquals(deletes.length, 2);
    await db.client.query("SET LOCAL enable_seqscan=off");
    const plan = await db.client.query(
      "EXPLAIN (FORMAT JSON) " + deletes[0].sql,
      deletes[0].values,
    );
    const nodes = JSON.stringify(plan.rows);
    assertEquals(nodes.includes('"Index Name":"sink_pkey"'), true);
    await db.client.query("COMMIT");
    assertEquals(
      (await db.client.query(
        "SELECT count(*)::integer AS n FROM sink WHERE value>502",
      )).rows,
      [{ n: 1498 }],
    );
    assertEquals(
      (await db.client.query("SELECT * FROM sink WHERE id=$1", [ids[0]])).rows,
      [{ id: ids[0], value: -1 }],
    );
    assertEquals((await db.client.query("SELECT * FROM history")).rows, [{
      count: 1499,
    }]);
    // An empty delta deletes nothing, so it fires no statement-level delete trigger.
    commands.length = 0;
    await db.client.query("BEGIN");
    assertEquals(
      await publishDelta(client, spec, { sink: { upserts: [], deletes: [] } }, { role: "service" }),
      { sink: { rows: 0, upserted: 0, deleted: 0 } },
    );
    await db.client.query("COMMIT");
    assertEquals(commands.filter(({ sql }) => sql.startsWith("DELETE")), []);
    assertEquals(
      (await db.client.query("SELECT count(*)::integer AS n FROM sink")).rows,
      [{ n: 1499 }],
    );
  },
);

pgTest(
  "delta publication rolls back sinks and completion hook together",
  async () => {
    await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY);
    CREATE TABLE b (id text PRIMARY KEY, value integer CHECK(value>0));
    CREATE TABLE history (id text);
    INSERT INTO a VALUES ('old'), ('untouched');
    CREATE FUNCTION complete() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$
      BEGIN INSERT INTO history VALUES ('attempt'); RAISE EXCEPTION 'hook failed'; END$$;
    GRANT ALL ON a,b TO service;`);
    const spec = { name: "stats", to: ["a", "b"] };
    const out = {
      a: { upserts: [{ id: "new" }], deletes: ["old"] },
      b: { upserts: [{ id: "b", value: 0 }], deletes: [] },
    };
    await assertRejects(() => db.applyDelta(spec, out), Error, "b_value_check");
    out.b.upserts[0].value = 1;
    await assertRejects(
      () => db.applyDelta({ ...spec, onComplete: "complete" }, out),
      Error,
      "hook failed",
    );
    assertEquals((await db.client.query("SELECT * FROM a ORDER BY id")).rows, [{
      id: "old",
    }, { id: "untouched" }]);
    assertEquals((await db.client.query("SELECT * FROM b")).rows, []);
    assertEquals((await db.client.query("SELECT * FROM history")).rows, []);
    assertEquals(await db.applyDelta(spec, out), {
      a: { rows: 1, upserted: 1, deleted: 1 },
      b: { rows: 1, upserted: 1, deleted: 0 },
    });
    assertEquals(await db.applyDelta(spec, out), {
      a: { rows: 1, upserted: 0, deleted: 0 },
      b: { rows: 1, upserted: 0, deleted: 0 },
    });
    assertEquals((await db.client.query("SELECT * FROM a ORDER BY id")).rows, [{
      id: "new",
    }, { id: "untouched" }]);
  },
);

pgTest(
  "delta publication retains RLS, request settings and authority restoration",
  async () => {
    await using db = await fixture(`
    CREATE TABLE sink (id text PRIMARY KEY, owner text);
    INSERT INTO sink VALUES ('mine','me'), ('theirs','other');
    ALTER TABLE sink ENABLE ROW LEVEL SECURITY;
    CREATE POLICY owned ON sink TO service USING (owner=current_setting('request.jwt.claims')::jsonb->>'sub');
    GRANT ALL ON sink TO service;
    GRANT service TO postgres;
    ALTER ROLE service SET statement_timeout='1s';
    ALTER ROLE service SET default_transaction_isolation='serializable';
    CREATE OR REPLACE FUNCTION public.app_pre_request() RETURNS void LANGUAGE plpgsql AS $$BEGIN
      IF current_user<>'service' OR current_setting('request.jwt.claims')::jsonb->>'sub'<>'me'
      THEN RAISE EXCEPTION 'bad request'; END IF;
    END$$;`);
    const spec = { name: "stats", to: ["sink"] };
    const claims = { role: "service", sub: "me" };
    await assertRejects(
      () =>
        db.applyDelta(
          spec,
          { sink: { upserts: [], deletes: ["mine"] } },
          claims,
        ),
      Error,
      "requires transaction isolation serializable",
    );
    await db.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
    await db.client.query(
      "SELECT set_config('request.jwt.claims','original',true)",
    );
    assertEquals(
      await publishDelta(db.client, spec, {
        sink: { upserts: [], deletes: ["mine", "theirs"] },
      }, claims),
      {
        sink: { rows: 0, upserted: 0, deleted: 1 },
      },
    );
    assertEquals(
      (await db.client.query(`SELECT current_user AS role,
    current_setting('request.jwt.claims') AS claims,current_setting('statement_timeout') AS timeout`))
        .rows,
      [{ role: "postgres", claims: "original", timeout: "0" }],
    );
    await db.client.query("COMMIT");
    assertEquals((await db.client.query("SELECT * FROM sink")).rows, [{
      id: "theirs",
      owner: "other",
    }]);
  },
);

pgTest(
  "delta publication refuses duplicate, overlapping or malformed keys before writing",
  async () => {
    await using db = await fixture(
      "CREATE TABLE sink (id text PRIMARY KEY); GRANT ALL ON sink TO service;",
    );
    const spec = { name: "stats", to: ["sink"] };
    for (
      const out of [
        { other: { upserts: [], deletes: [] } },
        { sink: { upserts: [], deletes: ["a", "a"] } },
        { sink: { upserts: [{ id: "a" }], deletes: ["a"] } },
        { sink: { upserts: [{ id: "a" }, { id: "a" }], deletes: [] } },
        { sink: { upserts: [], deletes: [null] } },
        { sink: { upserts: [], deletes: [1] } },
        { sink: { upserts: [], deletes: [], unexpected: true } },
        { sink: { upserts: [] } },
        { sink: [] },
      ]
    ) await assertRejects(() => db.applyDelta(spec, out));
    assertEquals((await db.client.query("SELECT * FROM sink")).rows, []);
  },
);

pgTest(
  "delta publication rejects UUID aliases across operation and chunk boundaries",
  async () => {
    await using db = await fixture(
      "CREATE TABLE sink (id uuid PRIMARY KEY); GRANT ALL ON sink TO service;",
    );
    const spec = { name: "stats", to: ["sink"] };
    const id = "aabbccdd-0000-4000-8000-000000000001";
    await assertRejects(
      () =>
        db.applyDelta(spec, {
          sink: { upserts: [{ id }], deletes: [id.toUpperCase()] },
        }),
      Error,
      "repeated PostgreSQL keys",
    );
    const ids = Array.from(
      { length: 500 },
      (_, i) =>
        `aabbccdd-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
    );
    await assertRejects(
      () =>
        db.applyDelta(spec, {
          sink: { upserts: [], deletes: [...ids, ids[0].toUpperCase()] },
        }),
      Error,
      "repeated PostgreSQL keys",
    );
    assertEquals((await db.client.query("SELECT * FROM sink")).rows, []);
  },
);

pgTest(
  "delta publication preserves portable byte and int64 transport",
  async () => {
    await using db = await fixture(
      `CREATE TABLE sink (id uuid PRIMARY KEY, payload bytea, total bigint);
    GRANT ALL ON sink TO service;`,
    );
    const spec: Publication = {
      name: "stats",
      to: ["sink"],
      types,
      sinkTypes: {
        sink: [
          { name: "id", type: "uuid", required: true },
          { name: "payload", type: "bytes", required: true },
          { name: "total", type: "int64", required: true },
        ],
      },
    };
    const id = "aabbccdd-0000-4000-8000-000000000001";
    await db.applyDelta(spec, {
      sink: {
        upserts: [{ id, payload: "AP8=", total: "9223372036854775807" }],
        deletes: [],
      },
    });
    assertEquals(
      (await db.client.query(
        "SELECT id, encode(payload,'hex') AS payload, total::text FROM sink",
      )).rows,
      [{ id, payload: "00ff", total: "9223372036854775807" }],
    );
    await assertRejects(() =>
      db.applyDelta(spec, {
        sink: {
          upserts: [{ id, payload: "AP8=", total: 9223372036854775807 }],
          deletes: [],
        },
      })
    );
    assertEquals(
      await db.applyDelta(spec, { sink: { upserts: [], deletes: [id] } }),
      {
        sink: { rows: 0, upserted: 0, deleted: 1 },
      },
    );
  },
);

pgTest(
  "full publication retains typed UUID aliases and rejects duplicate identities across chunks",
  async () => {
    await using db = await fixture(
      "CREATE TABLE sink (id uuid PRIMARY KEY, value integer); GRANT ALL ON sink TO service;",
    );
    const spec = { name: "stats", to: ["sink"] };
    const id = "aabbccdd-0000-4000-8000-000000000001";
    const alternate = id.replaceAll("-", "").toUpperCase();
    await db.client.query("INSERT INTO sink VALUES ($1, 0)", [
      crypto.randomUUID(),
    ]);
    assertEquals(
      await db.apply(spec, { sink: [{ id: alternate, value: 7 }] }),
      {
        sink: { rows: 1, upserted: 1, deleted: 1 },
      },
    );
    assertEquals(await db.apply(spec, { sink: [{ id, value: 7 }] }), {
      sink: { rows: 1, upserted: 0, deleted: 0 },
    });
    const rows = Array.from({ length: 500 }, (_, i) => ({
      id: `aabbccdd-0000-4000-8000-${(i + 1).toString(16).padStart(12, "0")}`,
      value: i,
    }));
    for (
      const duplicated of [[rows[0], { id: alternate, value: 9 }], [...rows, {
        id: alternate,
        value: 9,
      }]]
    ) {
      await assertRejects(
        () => db.apply(spec, { sink: duplicated }),
        Error,
        "repeated PostgreSQL keys",
      );
      assertEquals((await db.client.query("SELECT * FROM sink")).rows, [{
        id,
        value: 7,
      }]);
    }
  },
);

pgTest(
  "upsert history ignores snapshot absence and native delta removals while other sinks replace",
  async () => {
    await using db = await fixture(`
    CREATE TABLE history(id text PRIMARY KEY,value integer);
    CREATE TABLE current(id text PRIMARY KEY,value integer);
    INSERT INTO history VALUES('old',1),('now',2);
    INSERT INTO current VALUES('old',1),('now',2);
    GRANT ALL ON history,current TO service;`);
    const spec: Publication = {
      name: "ratings",
      to: ["history", "current"],
      sinkWrites: { history: "upsert" },
    };
    assertEquals(
      await db.apply(spec, {
        history: [{ id: "now", value: 3 }],
        current: [{ id: "now", value: 3 }],
      }),
      {
        history: { rows: 1, upserted: 1, deleted: 0 },
        current: { rows: 1, upserted: 1, deleted: 1 },
      },
    );
    assertEquals(
      await db.applyDelta(spec, {
        history: { upserts: [{ id: "old", value: 4 }], deletes: ["now"] },
        current: { upserts: [], deletes: ["now"] },
      }),
      {
        history: { rows: 1, upserted: 1, deleted: 0 },
        current: { rows: 0, upserted: 0, deleted: 1 },
      },
    );
    await db.apply(spec, { history: [], current: [] });
    assertEquals(
      (await db.client.query("SELECT * FROM history ORDER BY id")).rows,
      [{ id: "now", value: 3 }, { id: "old", value: 4 }],
    );
    assertEquals((await db.client.query("SELECT * FROM current")).rows, []);
    await assertRejects(
      () =>
        db.apply({ ...spec, sinkWrites: { undeclared: "upsert" } }, {
          history: [],
          current: [],
        }),
      Error,
      "invalid sink write mode",
    );
  },
);

// The server sent every staged row through INSERT ... ON CONFLICT, locking each
// unchanged row and firing its insert triggers on every publication; Cloudflare
// left an equal row untouched, and both do now.
pgTest("publication applies a sink in id-ordered batches without losing or repeating rows", async () => {
  await using db = await fixture(`CREATE TABLE a (id text PRIMARY KEY, value integer); GRANT ALL ON a TO service;`);
  const spec = { name: "batched", to: ["a"] };
  const rows = Array.from({ length: 1201 }, (_, i) => ({ id: `k${String(i).padStart(4, "0")}`, value: i }));
  assertEquals(await db.apply(spec, { a: rows }), { a: { rows: 1201, upserted: 1201, deleted: 0 } });
  const next = rows.slice(1).map((row) => row.id === "k0700" ? { ...row, value: -1 } : row);
  assertEquals(await db.apply(spec, { a: next }), { a: { rows: 1200, upserted: 1, deleted: 1 } });
  assertEquals(
    (await db.client.query("SELECT count(*)::integer AS n, sum(value)::integer AS total FROM a")).rows,
    [{ n: 1200, total: next.reduce((sum, row) => sum + row.value, 0) }],
  );
});

pgTest("publication leaves a row equal to the stored one untouched", async () => {
  await using db = await fixture(`
    CREATE TABLE a (id text PRIMARY KEY, value integer, stamped integer NOT NULL DEFAULT 0, scope_id text);
    CREATE FUNCTION stamp() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.stamped := NEW.stamped + 1; RETURN NEW; END $$;
    CREATE TRIGGER stamp BEFORE INSERT ON a FOR EACH ROW EXECUTE FUNCTION stamp();
    INSERT INTO a (id, value) VALUES ('x', 1);
    GRANT ALL ON a TO service;`);
  const before = (await db.client.query("SELECT xmin::text, xmax::text, ctid::text, stamped FROM a")).rows;
  await db.client.query("BEGIN");
  const summary = await publishPages(db.client, { name: "unchanged", to: ["a"] }, async function* () {
    yield [{ id: "x", value: 1 }];
  }, { role: "service" });
  await db.client.query("COMMIT");
  assertEquals(summary, { a: { rows: 1, upserted: 0, deleted: 0 } });
  assertEquals((await db.client.query("SELECT xmin::text, xmax::text, ctid::text, stamped FROM a")).rows, before);
  // An output published whole follows the same rule and the same column contract.
  assertEquals(await db.apply({ name: "unchanged", to: ["a"] }, { a: [{ id: "x", value: 1 }] }), {
    a: { rows: 1, upserted: 0, deleted: 0 },
  });
  assertEquals((await db.client.query("SELECT xmin::text, xmax::text, ctid::text, stamped FROM a")).rows, before);
  await assertRejects(() => db.apply({ name: "unchanged", to: ["a"] }, { a: [{ id: "x", value: 1, scope_id: "s" }] }), Error, "a: invalid output columns");
});

pgTest("paged publication stages bounded pages atomically", async () => {
  await using db = await fixture(`
    CREATE TABLE a (id uuid PRIMARY KEY, value integer, scope_id text);
    CREATE TABLE b (id text PRIMARY KEY, value integer);
    CREATE TABLE c (id text PRIMARY KEY, needed integer NOT NULL);
    CREATE TABLE history (n integer);
    INSERT INTO a VALUES ('00000000-0000-0000-0000-000000000001', 1);
    INSERT INTO b VALUES ('old', 5);
    CREATE FUNCTION complete() RETURNS void LANGUAGE sql SECURITY DEFINER AS $$ INSERT INTO history VALUES (1) $$;
    CREATE FUNCTION fail_complete() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'hook failed'; END $$;
    CREATE FUNCTION fail_serializable() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE SQLSTATE '40001'; END $$;
    GRANT ALL ON a, b TO service;`);
  const one = '00000000-0000-0000-0000-000000000001';
  const two = '00000000-0000-0000-0000-000000000002';
  const spec: Publication = { name: 'paged', to: ['a', 'b'], onComplete: 'complete', sinkWrites: { b: 'upsert' } };
  const run = async (data: Record<string, Record<string, unknown>[][]>, options = spec) => {
    await db.client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    try {
      const result = await publishPages(db.client, options, async function* (sink) {
        for (const page of data[sink] ?? []) yield page;
      }, { role: 'service' });
      assertEquals((await db.client.query("SELECT current_user = session_user AS restored")).rows[0].restored, true);
      await db.client.query('COMMIT');
      return result;
    } catch (error) {
      await db.client.query('ROLLBACK');
      throw error;
    }
  };
  assertEquals(await run({ a: [[{ id: one, value: 1 }], [{ id: two, value: 2 }]], b: [] }), {
    a: { rows: 2, upserted: 1, deleted: 0 }, b: { rows: 0, upserted: 0, deleted: 0 },
  });
  // batches.ts branches on `error instanceof pg.DatabaseError` + `error.code`
  // (40001/40P01 retry, 23503 supersede); aborted-tx 25P02 during cleanup must
  // not wrap the DatabaseError in an AggregateError.
  await assertRejects(() => run({ a: [[{ id: one, value: 3 }], [{ id: `{${one}}`, value: 4 }]], b: [] }), pg.DatabaseError);
  await assertRejects(() => run({ a: [[{ id: one, value: 1 }], [{ id: two }]], b: [] }), Error, 'rows differ in columns');
  // Cloudflare's column contract, shared since one publication core: a page names
  // only writable columns and every required one.
  await assertRejects(() => run({ a: [[{ id: one, value: 1, scope_id: 'x' }]], b: [] }), Error, 'a: invalid output columns');
  await assertRejects(() => run({ c: [[{ id: 'x' }]] }, { name: 'paged', to: ['c'] }), Error, 'c: invalid output columns');
  await assertRejects(() => run({ a: [Array.from({ length: 129 }, (_, i) => ({ id: String(i), value: i }))], b: [] }), Error, 'exceeds its bound');
  await assertRejects(() => run({ a: [[{ id: one, value: 9 }]], b: [[{ id: 'new', value: 3 }]] }, { ...spec, onComplete: 'fail_complete' }), pg.DatabaseError, 'hook failed');
  const staged = await stagePages(db.client, spec, async function* (sink) {
    if (sink === 'a') yield [{ id: one, value: 9 }];
  });
  try {
    await db.client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
    const err = await assertRejects(
      () => publishStagedPages(db.client, { ...spec, onComplete: 'fail_serializable' }, staged, { role: 'service' }),
      pg.DatabaseError,
    );
    assertEquals(err.code, '40001');
    await db.client.query('ROLLBACK');
    assertEquals(await (async () => {
      await db.client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const out = await publishStagedPages(db.client, { ...spec, onComplete: undefined }, staged, { role: 'service' });
      await db.client.query('ROLLBACK');
      return out;
    })(), { a: { rows: 1, upserted: 1, deleted: 1 }, b: { rows: 0, upserted: 0, deleted: 0 } });
  } finally {
    await dropStagedPages(db.client, staged);
  }
  assertEquals((await db.client.query('SELECT id::text,value FROM a ORDER BY id')).rows, [{ id: one, value: 1 }, { id: two, value: 2 }]);
  assertEquals((await db.client.query('SELECT * FROM b')).rows, [{ id: 'old', value: 5 }]);
  assertEquals((await db.client.query('SELECT count(*)::int AS n FROM history')).rows[0].n, 1);
  assertEquals(await run({ a: [], b: [] }), {
    a: { rows: 0, upserted: 0, deleted: 2 }, b: { rows: 0, upserted: 0, deleted: 0 },
  });
});

// Regression: a capture naming a deleted parent must fail as the bare 23503 the
// coordinator supersedes on; wrapped, it was retried until exhausted and the
// sink stayed empty (golaberto standings after a test deleted its group).
pgTest("staged publication surfaces a foreign-key violation as the database error", async () => {
  await using db = await fixture(`
    CREATE TABLE parent (id text PRIMARY KEY);
    CREATE TABLE child (id text PRIMARY KEY, parent_id text NOT NULL REFERENCES parent);
    GRANT ALL ON parent, child TO service;`);
  const spec: Publication = { name: "child", to: ["child"] };
  const staged = await stagePages(db.client, spec, async function* () {
    yield [{ id: "orphan", parent_id: "deleted" }];
  });
  await db.client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
  const error = await assertRejects(() => publishStagedPages(db.client, spec, staged, { role: "service" }), pg.DatabaseError);
  await db.client.query("ROLLBACK");
  assertEquals([error.code, error.constraint], ["23503", "child_parent_id_fkey"]);
  assertEquals((await db.client.query("SELECT current_user = session_user AS restored")).rows[0].restored, true);
});
