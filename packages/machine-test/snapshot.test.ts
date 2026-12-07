import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { ForkableDatabase } from "./snapshot.ts";

Deno.test("snapshots include committed triggers and sequences but refuse an open transaction", async () => {
	const root = await ForkableDatabase.create();
	try {
		await root.use((db) =>
			db.exec(`CREATE TABLE events (id serial PRIMARY KEY, value text);
      CREATE TABLE audit (id integer);
      CREATE FUNCTION record() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO audit VALUES(NEW.id); RETURN NEW; END $$;
      CREATE TRIGGER record AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION record();
      INSERT INTO events(value) VALUES ('prefix')`)
		);
		await root.use((db) =>
			db.exec("BEGIN; INSERT INTO events(value) VALUES ('rolled back')")
		);
		await assertRejects(
			() => root.snapshot(),
			Error,
			"open PostgreSQL transaction",
		);
		await assertRejects(
			() => root.rollbackFork(),
			Error,
			"open PostgreSQL transaction",
		);
		// Refusing rollbackFork must not roll back the caller's open transaction.
		assertEquals(
			(await root.use((db) => db.query("SELECT value FROM events ORDER BY id")))
				.rows,
			[{ value: "prefix" }, { value: "rolled back" }],
		);
		await root.use((db) => db.exec("ROLLBACK"));
		const image = await root.snapshot();
		for (let i = 0; i < 2; i++) {
			const branch = await image.fork();
			try {
				assertEquals(
					(await branch.use((db) =>
						db.query("INSERT INTO events(value) VALUES ('suffix') RETURNING id")
					)).rows,
					[{ id: 3 }],
				);
				assertEquals(
					(await branch.use((db) =>
						db.query("SELECT id FROM audit ORDER BY id")
					)).rows,
					[{ id: 1 }, { id: 3 }],
				);
				const next = await branch.snapshot();
				const descendant = await next.fork();
				try {
					assertEquals(
						(await descendant.use((db) =>
							db.query("SELECT count(*)::integer AS n FROM events")
						)).rows,
						[{ n: 2 }],
					);
				} finally {
					await descendant.close();
				}
			} finally {
				await branch.close();
			}
		}
		assertEquals(
			(await root.use((db) => db.query("SELECT id FROM events"))).rows,
			[{ id: 1 }],
		);
	} finally {
		await root.close();
	}
});
