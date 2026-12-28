import { createHash } from "node:crypto";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { insertOracles } from "./insert-oracle.ts";
import { ForkableDatabase } from "./snapshot.ts";

Deno.test("a declared insert oracle distinguishes global, scoped and missing uniqueness", async () => {
	const app = await Deno.makeTempDir();
	const db = await ForkableDatabase.create();
	try {
		await Deno.mkdir(app + "/tests");
		const name = "document-key";
		const model = app + "/tests/" + name;
		const cases = [[0, 0], [0, 1], [1, 0], [1, 1]].map(input => ({ name, input, expected: [Number(!input.every(Boolean))] }));
		const sha256 = createHash("sha256").update("model\n").update(JSON.stringify(cases)).digest("hex");
		await Deno.writeTextFile(model + ".mzn", "model\r\n");
		await Deno.writeTextFile(model + ".json", JSON.stringify({ sha256, cases }));
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA machine_test;
			CREATE VIEW machine_test.screen_readers AS SELECT unnest(ARRAY['a','b']) AS id;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$
				SELECT set_config('app.reader', current_setting('request.jwt.claims')::jsonb->>'sub', true)
			$$;
			CREATE TABLE doc(owner text DEFAULT current_setting('app.reader'), slug text NOT NULL);
			ALTER TABLE doc ENABLE ROW LEVEL SECURITY;
			CREATE POLICY own ON doc USING (owner = current_setting('app.reader'));
			GRANT INSERT, SELECT ON doc TO app_user;
			CREATE UNIQUE INDEX scoped ON doc(owner, slug);
		`));
		const entities = { Doc: { table: "doc", fields: [{ name: "owner" }, { name: "slug", type: "string" }] } };
		const check = () => insertOracles(db, app, entities, { [name]: { entity: "Doc", scope: "owner", field: "slug" } });
		assertEquals(await insertOracles(db, app, entities), []);
		assertEquals(await check(), [{ name, inserted: { "[0,0]": 1, "[0,1]": 1, "[1,0]": 1, "[1,1]": 0 } }]);
		await db.use(d => d.exec("CREATE UNIQUE INDEX global_slug ON doc(slug)"));
		await assertRejects(check, Error, "document-key [0,1] expected 1 inserted 0");
		await db.use(d => d.exec("DROP INDEX global_slug, scoped"));
		await assertRejects(check, Error, "document-key [1,1] expected 0 inserted 1");
		assertEquals(await db.use(async d => (await d.query("SELECT * FROM doc")).rows), []);
		await Deno.writeTextFile(model + ".mzn", "changed");
		await assertRejects(check, Error, "Recompile document-key.mzn");
	} finally {
		await db.close();
		await Deno.remove(app, { recursive: true });
	}
});
