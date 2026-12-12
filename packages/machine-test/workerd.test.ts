import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { workerdFactory } from "./workerd.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { installEngines } from "../mecha-edge/src/machines.ts";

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
