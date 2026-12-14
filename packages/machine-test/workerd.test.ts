import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { workerdFactory } from "./workerd.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { installInvariants } from "./invariants.ts";
import { installEngines } from "../mecha-edge/src/machines.ts";
import { replay, unbridge } from "./check-sql.ts";

Deno.test("production pgl_step bindings survive a database fork and failures roll back SQL", async () => {
	const create = await workerdFactory(
		new URL("../mecha-pglite/dist/", import.meta.url),
		{
			proof: (input) => ({ input }),
			broken: () => {
				throw new Error("rule failed");
			},
		},
	);
	const db = await ForkableDatabase.create({}, create);
	try {
		await db.use((d) =>
			d.exec(
				`CREATE FUNCTION step(name text, input jsonb) RETURNS jsonb LANGUAGE c STRICT AS '$libdir/pgl_step', 'pgl_step';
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
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url), {});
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

// A guard that calls a database function reached none on PGlite, where plv8's
// engine is fenced out, and the proof counted the arrow as an execution failure.
Deno.test("a database function answers under its plv8 name, apart from a machine of the same name", async () => {
	const create = await workerdFactory(
		new URL("../mecha-pglite/dist/", import.meta.url),
		{ permits: () => ({ from: "machine" }) },
		{ permits: (input) => ({ from: "function", input }) },
	);
	const db = await ForkableDatabase.create({}, create);
	try {
		await db.use(async (d) => {
			await d.exec("CREATE SCHEMA pronto_functions");
			await installEngines(d, {}, ["permits"]);
		});
		assertEquals(
			(await db.use((d) =>
				d.query("SELECT pronto_functions.permits($1) AS answer", ['{"actor":1}'])
			)).rows,
			[{ answer: { from: "function", input: { actor: 1 } } }],
		);
	} finally {
		await db.close();
	}
});

// golaberto's 20261126_z_engine_ses shipped its engines outside the fence:
// replayed, a machine's plv8 engine of that day replaced the bridge, which the
// proof then kept, so it checked an obsolete reducer.
Deno.test("a released plv8 engine gives way to the bridge in place, a hand-written plv8 function stays", async () => {
	const create = await workerdFactory(
		new URL("../mecha-pglite/dist/", import.meta.url),
		{ m: () => ({ from: "declared" }) },
		{},
	);
	const db = await ForkableDatabase.create({}, create);
	try {
		await db.use(async (d) => {
			await d.exec(`
				CREATE EXTENSION plv8;
				CREATE SCHEMA hybrid_m;
				CREATE OR REPLACE FUNCTION hybrid_m.engine(input jsonb) RETURNS jsonb LANGUAGE plv8 AS $$ return { from: 'released' } $$;
				CREATE FUNCTION hybrid_m.helper() RETURNS int LANGUAGE plv8 AS $$ return 1 $$;
				CREATE VIEW hybrid_m.answer AS SELECT hybrid_m.engine('{}') AS answer;
			`);
			await installEngines(d, { m: {} });
			await unbridge(d, ["m"], []);
			assertEquals((await d.query("SELECT answer FROM hybrid_m.answer")).rows, [{ answer: { from: "declared" } }]);
			assertEquals((await d.query("SELECT hybrid_m.helper() AS one")).rows, [{ one: 1 }]);
		});
	} finally {
		await db.close();
	}
});

// The cluster creates plv8 in a step fenced to its tier, which the replay
// drops; a migration that creates it itself, IF NOT EXISTS or not, still runs.
Deno.test("the replay creates plv8 for a migration that writes it without creating it, and only then", async () => {
	const create = await workerdFactory(new URL("../mecha-pglite/dist/", import.meta.url), {});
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
