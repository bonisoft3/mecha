import { installEngines } from "../mecha-edge/src/machines.ts";
import { applyScripts, recordScripts } from "../pglite-workerd/scripts.ts";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { workerdFactory } from "./workerd.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { installInvariants } from "./invariants.ts";
import { replay } from "./check-sql.ts";

Deno.test("pljs functions survive a database fork and failures roll back SQL", async () => {
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url));
	const db = await ForkableDatabase.create({}, create);
	try {
		await db.use((d) =>
			d.exec(
				`CREATE EXTENSION plv8;
      CREATE FUNCTION step(name text, input jsonb) RETURNS jsonb LANGUAGE plv8 AS $$
        if (name === 'broken') throw new Error("rule failed");
        return {input};
      $$;
      CREATE TABLE changes (id integer PRIMARY KEY);`,
			)
		);
		const image = await db.snapshot();
		const child = await image.fork();
		try {
			assertEquals(
				(await child.use((d) =>
					d.query("SELECT step($1,$2) AS answer", ["proof", "{}"])
				)).rows,
				[{ answer: { input: {} } }],
			);
			await assertRejects(
				() =>
					child.use((d) =>
						d.exec(
							"INSERT INTO changes VALUES (1); SELECT step('broken', '{}')",
						)
					),
				Error,
				"rule failed",
			);
			assertEquals(
				(await child.use((d) => d.query("SELECT * FROM changes"))).rows,
				[],
			);
		} finally {
			await child.close();
		}
	} finally {
		await db.close();
	}
});

// check-sql runs an app's release migrations on this PGlite: a `plv8`
// statement outside a container fence stopped the run before
// installInvariants, so no gate ran an app's declared invariants.
Deno.test("an unfenced plv8 migration installs and its invariant gates on workerd PGlite", async () => {
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url));
	const db = await ForkableDatabase.create({}, create);
	try {
		await db.use(async (d) => {
			await d.exec(`
				CREATE EXTENSION IF NOT EXISTS plv8;
				CREATE FUNCTION slug(s text) RETURNS text LANGUAGE plv8 IMMUTABLE AS $$ return s.toLowerCase().replace(/\\s+/g, '-') $$;
				CREATE TABLE deck (id text PRIMARY KEY, title text NOT NULL, slug text GENERATED ALWAYS AS (slug(title)) STORED);
				CREATE TABLE card (id text PRIMARY KEY, deck_id text NOT NULL, status text NOT NULL);
			`);
			await installInvariants(d, {
				"live-card-in-closed-deck": {
					sql: "SELECT c.id FROM public.card c JOIN public.deck d ON d.id = c.deck_id WHERE d.slug = 'closed-deck' AND c.status = 'live'",
					note: "a closed deck holds no live card",
				},
			});
			await d.exec("INSERT INTO deck (id, title) VALUES ('d1', 'Closed Deck'); INSERT INTO card VALUES ('c1', 'd1', 'done');");
			assertEquals((await d.query("SELECT slug FROM deck")).rows, [{ slug: "closed-deck" }]);
			await assertRejects(
				() => d.exec("UPDATE card SET status = 'live' WHERE id = 'c1';"),
				Error,
				'invariant "live-card-in-closed-deck" violated',
			);
		});
	} finally {
		await db.close();
	}
});

// The cluster creates plv8 in a step fenced to its tier, which the replay
// drops; a migration that creates it itself, IF NOT EXISTS or not, still runs.
Deno.test("the replay creates plv8 for a migration that writes it without creating it, and only then", async () => {
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url));
	for (const sql of [
		"CREATE FUNCTION one() RETURNS int LANGUAGE plv8 AS $$ return 1 $$;",
		"CREATE EXTENSION plv8; CREATE FUNCTION one() RETURNS int LANGUAGE plv8 AS $$ return 1 $$;",
	]) {
		const db = await ForkableDatabase.create({}, create);
		try {
			await db.use(async (d) => {
				await replay(d, sql);
				assertEquals((await d.query("SELECT one() AS one")).rows, [{ one: 1 }]);
			});
		} finally {
			await db.close();
		}
	}
});

Deno.test("an interrupted edge upgrade cannot leave a historical engine stamped current", async () => {
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url));
	const db = await create({});
	try {
		await db.exec(`CREATE SCHEMA hybrid_deal;
			COMMENT ON SCHEMA hybrid_deal IS 'v1';
			CREATE FUNCTION hybrid_deal.engine(input jsonb) RETURNS jsonb LANGUAGE sql STRICT AS $$ SELECT input $$;
			CREATE VIEW held AS SELECT hybrid_deal.engine('{}') AS result;`);
		const engine = (value: number) =>
			`CREATE OR REPLACE FUNCTION hybrid_deal.engine(input jsonb) RETURNS jsonb LANGUAGE plv8 AS $mecha$ return { value: ${value} }; $mecha$;`;
		const release = { deal: { protocol: "v1", sql: engine(2) } };
		const read = async () => (await db.query("SELECT * FROM held")).rows;
		await installEngines(db, release);
		assertEquals(await read(), [{ result: { value: 2 } }]);
		await recordScripts(db, []);
		const sql = `-- tier: container
${engine(1)}
CREATE PUBLICATION ignored FOR ALL TABLES;
-- tier: any`;
		await applyScripts(db, [{ name: "001", sql }], () => {});
		assertEquals(await read(), [{ result: { value: 1 } }]);
		assertEquals((await db.query("SELECT * FROM pg_publication")).rows, []);
		await installEngines(db, release);
		assertEquals(await read(), [{ result: { value: 2 } }]);
	} finally {
		await db.close();
	}
});
