import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { databaseFixture } from "./database-fixture.ts";

Deno.test("database fixtures prepare once, close their base, and isolate forks", async () => {
  let created = 0;
  let prepared = 0;
  let closed = 0;
  const fixture = databaseFixture(async (options) => {
    created++;
    const database = await PGlite.create(options);
    const close = database.close.bind(database);
    database.close = async () => {
      closed++;
      await close();
    };
    return database;
  }, async (database) => {
    prepared++;
    await database.exec(
      "CREATE TABLE entries (value text); INSERT INTO entries VALUES ('base')",
    );
  });

  const [first, second] = await Promise.all([fixture.fork(), fixture.fork()]);
  try {
    await first.exec("INSERT INTO entries VALUES ('first')");
    assertEquals(
      (await first.query("SELECT value FROM entries ORDER BY value")).rows,
      [
        { value: "base" },
        { value: "first" },
      ],
    );
    assertEquals((await second.query("SELECT value FROM entries")).rows, [
      { value: "base" },
    ]);
  } finally {
    await first.close();
    await second.close();
  }

  assertEquals(created, 3);
  assertEquals(prepared, 1);
  assertEquals(closed, 3);
});

Deno.test("failed fixture preparation remains failed", async () => {
  let prepared = 0;
  const fixture = databaseFixture(
    (options) => PGlite.create(options),
    async () => {
      prepared++;
      throw new Error("fixture preparation failed");
    },
  );

  await assertRejects(
    () => fixture.fork(),
    Error,
    "fixture preparation failed",
  );
  await assertRejects(
    () => fixture.fork(),
    Error,
    "fixture preparation failed",
  );
  assertEquals(prepared, 1);
});
