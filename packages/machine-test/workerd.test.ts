import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { workerdFactory } from "./workerd.ts";
import { ForkableDatabase } from "./snapshot.ts";

Deno.test("production pgl_step bindings survive a database fork and failures roll back SQL", async () => {
	const create = await workerdFactory(
		new URL("../pglite-workerd/dist/", import.meta.url),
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
