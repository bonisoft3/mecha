import { createHash } from "node:crypto";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { ForkableDatabase } from "./snapshot.ts";
import { checkVisibility } from "./visibility.ts";
import { screenLists, screenWorlds } from "./screen-worlds.ts";

Deno.test("screen keys collide across SQL readers without copying another reader's rows", async () => {
	const db = await ForkableDatabase.create();
	try {
		const entities = {
			Note: { table: "note", durability: "live", fields: [{ name: "slug", pk: true }] },
		};
		const tables = ["note", "viewer"];
		assertEquals(await screenWorlds(db, entities, tables, () => { throw Error("unexpected mount"); }), []);
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA mecha;
			CREATE SCHEMA machine_test;
			CREATE VIEW machine_test.screen_readers AS SELECT unnest(ARRAY['a','b']) AS id;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$
				SELECT set_config('app.reader', current_setting('request.jwt.claims')::jsonb->>'sub', true)
			$$;
			CREATE VIEW viewer AS SELECT current_setting('app.reader') AS id;
			CREATE TABLE note(slug text PRIMARY KEY, owner text DEFAULT current_setting('app.reader'));
			ALTER TABLE note ENABLE ROW LEVEL SECURITY;
			CREATE POLICY own ON note USING (owner = current_setting('app.reader'));
			GRANT SELECT ON viewer TO app_user;
			GRANT SELECT, INSERT ON note TO app_user;
			INSERT INTO note VALUES ('old','a');
			CREATE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT CASE WHEN $1='public.note' THEN 'slug <> ''old''' ELSE 'TRUE' END
			$$;
		`));
		const mounts: string[] = [];
		const histories = await screenWorlds(db, entities, tables, async ({ tables, hiddenKeys, created }) => {
			assertEquals(tables.note, []);
			mounts.push(String(tables.viewer[0].id));
			created("notes", "note", { slug: "draft" }, !!hiddenKeys?.note?.has("draft"));
			created("notes", "note", { slug: "draft" }, !!hiddenKeys?.note?.has("draft"));
		});
		assertEquals(mounts, ["a", "b", "a", "b"]);
		assertEquals(histories.length, 2);
		assertEquals(histories[0].attempts, [
			{ reader: "a", before: false, inserted: true, after: true, live: true },
			{ reader: "a", before: true, inserted: false, after: true, live: true },
			{ reader: "b", before: false, inserted: false, after: false, live: false, screenIgnored: true },
		]);
		assertEquals(histories[1].attempts[0].inserted, true);
		assertEquals(await db.use(async d => (await d.query("SELECT slug FROM note")).rows), [{ slug: "old" }]);
		await db.use(d => d.exec(`
			CREATE TABLE app_user (id text PRIMARY KEY, handle text);
			INSERT INTO app_user(id) SELECT id FROM machine_test.screen_readers;
			CREATE VIEW mecha.reach AS SELECT 'public.note'::text AS table_name;
		`));
		await assertRejects(() => checkVisibility(db, entities, ["note"]), Error, 'reader a: missing {"slug":"old"}');
		await db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT 'TRUE'::text $$;
		`));
		await assertRejects(() => checkVisibility(db, entities, ["note"]), Error, 'missing  extra {"slug":"old"}');
		await db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT format('owner = %L', $2) $$;
		`));
		await checkVisibility(db, entities, ["note"]);
		// A missing SELECT policy on a reach table can break only the edge path.
		await db.use(d => d.exec(`
			CREATE TABLE visible(slug text);
			INSERT INTO visible VALUES ('old');
			ALTER TABLE visible ENABLE ROW LEVEL SECURITY;
			GRANT SELECT ON visible TO app_user;
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT format('owner = %L AND slug IN (SELECT slug FROM visible)', $2)
			$$;
		`));
		await assertRejects(() => checkVisibility(db, entities, ["note"]), Error, "edge visibility differs from RLS");
		await db.use(d => d.exec("CREATE POLICY visible_read ON visible FOR SELECT TO app_user USING (true)"));
		await checkVisibility(db, entities, ["note"]);
	} finally {
		await db.close();
	}
});

async function fixtureModel(app: string, name: string, expected: number[]) {
	const source = "fixture";
	const cases = [{ name, input: [1], expected }];
	const sha256 = createHash("sha256").update(source).update(JSON.stringify(cases)).digest("hex");
	await Deno.mkdir(app + "/tests");
	const path = app + "/tests/" + name;
	await Deno.writeTextFile(path + ".mzn", source);
	await Deno.writeTextFile(path + ".json", JSON.stringify({ sha256, cases }));
	return path;
}

Deno.test("a complete list must show both the old and the screen-minted row after commit", async () => {
	const app = await Deno.makeTempDir();
	await fixtureModel(app, "docs", [1]);
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA machine_test;
			CREATE SCHEMA mecha;
			CREATE VIEW machine_test.screen_readers AS SELECT unnest(ARRAY['a','b']) AS id;
			CREATE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT 'true' $$;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;
			CREATE TABLE doc(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text);
			INSERT INTO doc(name) VALUES ('Old');
			GRANT SELECT, INSERT ON doc TO app_user;
			CREATE VIEW machine_test.docs AS SELECT r.id AS reader, d.id::text, ARRAY[1] AS input
			FROM machine_test.screen_readers r CROSS JOIN doc d;
		`));
		const entities = { Doc: { table: "doc", durability: "live", fields: [
			{ name: "id", type: "uuid", pk: true, default: "gen_random_uuid()" }, { name: "name", type: "string" },
		] } };
		const tables = ["doc"];
		const id = "10000000-0000-4000-8000-000000000001";
		let dropOld = true;
		let afterCommit = 0;
		const lists = await screenLists(db, entities, tables, async (_, __, rows) => {
			if (rows.doc.length > 1) afterCommit++;
			const docs = dropOld && rows.doc.length > 1 ? rows.doc.filter(r => r.id === id) : rows.doc;
			return [docs, rows.doc].map(list => list.map(r => [String(r.id), String(r.name)] as [string, string]));
		}, app, undefined, { list: { docs: { screen: "docs", entity: "Doc", label: "name", regions: ["strong"] } } });
		const run = () => screenWorlds(db, entities, tables, async ({ created }) => {
			created("docs", "doc", { id, name: "New" }, false);
		}, lists);
		await assertRejects(() => screenWorlds(db, entities, tables, async () => {}, lists), Error, "no successful screen create");
		await assertRejects(run, Error, "differs from RLS");
		dropOld = false;
		afterCommit = 0;
		const [history] = await run();
		assertEquals(history.key, id);
		assertEquals(afterCommit, 4);
		await assertRejects(() => screenWorlds(db, entities, tables, async ({ created }) => {
			created("docs", "doc", { id, name: "New" }, false);
		}, lists, async (_, rows) => rows.filter(r => r.id !== id)), Error, "client visibility differs from RLS");
		assertEquals(history.attempts.map(a => a.inserted), [true, false, false]);
		assertEquals(await db.use(async d => (await d.query("SELECT name FROM doc")).rows), [{ name: "Old" }]);
	} finally {
		await db.close();
		await Deno.remove(app, { recursive: true });
	}
});

Deno.test("scope visibility generates an owner and stranger on an empty database and honors an explicit denial", async () => {
	const db = await ForkableDatabase.create();
	try {
		const entities = {
			Note: { table: "note", access: { scope: "private", owner: "owner" },
				fields: [{ name: "id", pk: true, type: "uuid" }, { name: "owner" }] },
		};
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$
				SELECT set_config('app.reader', current_setting('request.jwt.claims')::jsonb->>'sub', true)
			$$;
			CREATE FUNCTION has_scope(regclass) RETURNS bool LANGUAGE sql AS $$ SELECT true $$;
			CREATE FUNCTION subject_scopes(text) RETURNS text[] LANGUAGE sql AS $$ SELECT ARRAY['public:', 'user:' || $1] $$;
			CREATE TABLE note(id uuid PRIMARY KEY, owner text NOT NULL,
				scope_id text GENERATED ALWAYS AS ('user:' || owner) STORED NOT NULL);
			ALTER TABLE note ENABLE ROW LEVEL SECURITY;
			CREATE POLICY own ON note USING (owner = current_setting('app.reader'));
			GRANT SELECT ON note TO app_user;
		`));
		const check = () => checkVisibility(db, entities, ["note"]);
		assertEquals(await check(), [{ table: "note", readers: 2, rows: 1, changes: [] }]);
		await assertRejects(() => checkVisibility(db, entities, ["note"], async () => []),
			Error, "client visibility differs from RLS");
		await assertRejects(() => checkVisibility(db, entities, ["note"], async (_, rows) => rows.length ? rows : [{ id: "stale" }]),
			Error, 'extra {"id":"stale"}');
		assertEquals(await db.use(async d => (await d.query("SELECT * FROM note")).rows), []);
		await db.use(d => d.exec(`
			ALTER TABLE note DROP COLUMN scope_id;
			ALTER TABLE note ADD scope_id text GENERATED ALWAYS AS ('public:'::text) STORED NOT NULL;
		`));
		await assertRejects(check, Error, "missing  extra");
		await db.use(d => d.exec("CREATE FUNCTION app_shape_key(text,jsonb) RETURNS jsonb LANGUAGE sql AS $$ SELECT NULL::jsonb $$"));
		await assertRejects(check, Error, 'missing {"id"');
	} finally {
		await db.close();
	}
});

Deno.test("direct grants and group membership exercise grant and revoke through triggers", async () => {
	const db = await ForkableDatabase.create();
	try {
		const id = { name: "id", pk: true, type: "uuid" };
		const entities = {
			Note: { table: "note", access: { scope: "private", owner: "owner", shared: { via: "sharing", on: "note_id", user: "recipient", group: "team" } },
				fields: [id, { name: "owner" }] },
			Sharing: { table: "sharing", fields: [id, { name: "note_id" }, { name: "recipient" }, { name: "team" }] },
			Members: { table: "members", access: { scope: "group", user: "person", group: "team" },
				fields: [id, { name: "person" }, { name: "team" }] },
		};
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA mecha;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$
				SELECT set_config('app.reader', current_setting('request.jwt.claims')::jsonb->>'sub', true)
			$$;
			CREATE TABLE note(id uuid PRIMARY KEY, owner text NOT NULL);
			CREATE TABLE sharing(id uuid PRIMARY KEY, note_id uuid REFERENCES note, recipient text, team text);
			CREATE TABLE members(id uuid PRIMARY KEY, person text NOT NULL, team text NOT NULL);
			ALTER TABLE note ENABLE ROW LEVEL SECURITY;
			CREATE FUNCTION visible(n uuid, u text) RETURNS bool LANGUAGE sql AS $$
				SELECT EXISTS (SELECT FROM sharing WHERE note_id=n AND
					(recipient=u OR team IN (SELECT team FROM members WHERE person=u)))
			$$;
			CREATE POLICY own ON note USING (owner=current_setting('app.reader') OR visible(id,current_setting('app.reader')));
			GRANT SELECT ON note, sharing, members TO app_user;
			CREATE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT format('owner=%L OR visible(id,%L)', $2, $2)
			$$;
		`));
		const check = () => checkVisibility(db, entities, ["note"]);
		assertEquals((await check())[0].changes, ["share", "membership"]);
		// A refused membership must not hide a group share that leaks to nonmembers.
		await db.use(d => d.exec(`
			CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'validation members.applies'; END $$;
			CREATE TRIGGER rules BEFORE INSERT ON members FOR EACH ROW EXECUTE FUNCTION refuse();
		`));
		assertEquals((await check())[0].refused, ["membership: validation members.applies"]);
		await db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT format('owner=%L OR id IN (SELECT note_id FROM sharing WHERE recipient=%L OR team IS NOT NULL)', $2, $2)
			$$;
		`));
		await assertRejects(check, Error, "host visibility differs from RLS");
		await db.use(d => d.exec("DROP TRIGGER rules ON members"));
		await db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT format('owner=%L OR id IN (SELECT note_id FROM sharing WHERE recipient=%L)', $2, $2)
			$$;
		`));
		await assertRejects(check, Error, 'missing {"id"');
		await db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$
				SELECT CASE WHEN current_setting('app.revoked', true)=$2 THEN 'TRUE'
					ELSE format('owner=%L OR visible(id,%L)', $2, $2) END
			$$;
			CREATE FUNCTION stale() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN PERFORM set_config('app.revoked', OLD.person, true); RETURN OLD; END $$;
			CREATE TRIGGER stale AFTER DELETE ON members FOR EACH ROW EXECUTE FUNCTION stale();
		`));
		await assertRejects(check, Error, "missing  extra");
	} finally {
		await db.close();
	}
});

// Generated references need not agree with each other, so a rule across them can refuse the witness.
Deno.test("a rule refusing the generated row leaves the table compared and names the refusal", async () => {
	const db = await ForkableDatabase.create();
	try {
		const id = { name: "id", pk: true, type: "uuid" };
		const note = (table: string) => ({ table, access: { scope: "private", owner: "owner" }, fields: [id, { name: "owner" }] });
		const entities = {
			Command: note("command"),
			Note: { ...note("note"), access: { scope: "private", owner: "owner", shared: { via: "sharing", on: "note_id", user: "recipient" } } },
			Sharing: { table: "sharing", fields: [id, { name: "note_id" }, { name: "recipient" }] },
		};
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA mecha;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$
				SELECT set_config('app.reader', current_setting('request.jwt.claims')::jsonb->>'sub', true)
			$$;
			CREATE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT format('owner=%L', $2) $$;
			CREATE TABLE command(id uuid PRIMARY KEY, owner text NOT NULL);
			CREATE TABLE note(id uuid PRIMARY KEY, owner text NOT NULL);
			CREATE TABLE sharing(id uuid PRIMARY KEY, note_id uuid REFERENCES note, recipient text);
			ALTER TABLE command ENABLE ROW LEVEL SECURITY;
			ALTER TABLE note ENABLE ROW LEVEL SECURITY;
			CREATE POLICY own ON command USING (owner=current_setting('app.reader'));
			CREATE POLICY own ON note USING (owner=current_setting('app.reader'));
			GRANT SELECT ON command, note TO app_user;
			CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'validation ' || TG_TABLE_NAME || '.applies'; END $$;
			CREATE TRIGGER rules BEFORE INSERT ON command FOR EACH ROW EXECUTE FUNCTION refuse();
			CREATE TRIGGER rules BEFORE INSERT ON sharing FOR EACH ROW EXECUTE FUNCTION refuse();
		`));
		const check = () => checkVisibility(db, entities, ["command", "note"]);
		assertEquals(await check(), [
			{ table: "command", readers: 2, rows: 0, changes: [], refused: ["row: validation command.applies"] },
			{ table: "note", readers: 2, rows: 1, changes: [], refused: ["share: validation sharing.applies"] },
		]);
		await db.use(d => d.exec(`
			ALTER TABLE command DISABLE TRIGGER rules;
			INSERT INTO command VALUES ('10000000-0000-4000-8000-000000000001', 'someone');
			ALTER TABLE command ENABLE TRIGGER rules;
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT 'TRUE'::text $$;
		`));
		await assertRejects(check, Error, "host visibility differs from RLS for public.command");
		await db.use(d => d.exec(`
			DELETE FROM command;
			CREATE OR REPLACE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT format('owner=%L', $2) $$;
		`));
		const rule = (body: string) => db.use(d => d.exec(`
			CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body}; RETURN NEW; END $$;
		`));
		// Handwritten rules raise without a SQLSTATE, or under one Postgres shares.
		for (const [raise, message] of [
			["RAISE EXCEPTION 'payment_not_found'", "payment_not_found"],
			["RAISE insufficient_privilege USING MESSAGE = 'admin only'", "admin only"],
			["RAISE unique_violation USING MESSAGE = 'already requested'", "already requested"],
		]) {
			await rule(raise);
			assertEquals((await check()).map(v => v.refused), [["row: " + message], ["share: " + message]]);
		}
		// An app may keep its rules in a schema of its own.
		await db.use(d => d.exec(`
			CREATE SCHEMA billing;
			CREATE FUNCTION billing.guard() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'plan expired'; END $$;
		`));
		await rule("PERFORM billing.guard()");
		assertEquals((await check())[0].refused, ["row: plan expired"]);
		// What Postgres or the platform's own functions report is a fault, whatever code it shares with a rule.
		await db.use(d => d.exec(`
			CREATE FUNCTION mecha.fault() RETURNS void LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'reach is unbalanced'; END $$;
			CREATE FUNCTION mecha.orphan() RETURNS void LANGUAGE plpgsql AS $$
			BEGIN RAISE foreign_key_violation USING MESSAGE = 'parent is missing'; END $$;
			CREATE SCHEMA durex;
			CREATE FUNCTION durex.enqueue_work() RETURNS void LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'invalid internal work declaration'; END $$;
			CREATE SCHEMA graphile_worker;
			CREATE FUNCTION graphile_worker.add_job() RETURNS void LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'Invalid job_key_mode' USING ERRCODE = 'GWBKM'; END $$;
			CREATE SCHEMA pronto_flags;
			CREATE FUNCTION pronto_flags.resolved() RETURNS void LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'FLAG_NOT_FOUND: beta'; END $$;
			CREATE SCHEMA hybrid_job;
			CREATE FUNCTION hybrid_job.step() RETURNS void LANGUAGE plpgsql SET search_path = hybrid_job, public AS $$
			BEGIN RAISE EXCEPTION 'invalid mecha result'; END $$;
			CREATE FUNCTION portable_reject(message text) RETURNS void LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = message; END $$;
			CREATE TABLE once(n int PRIMARY KEY);
			INSERT INTO once VALUES (1);
		`));
		for (const [body, message] of [
			["PERFORM missing_column FROM note", "missing_column"],
			["INSERT INTO once VALUES (1)", "once_pkey"],
			["PERFORM mecha.fault()", "reach is unbalanced"],
			["PERFORM mecha.orphan()", "parent is missing"],
			["PERFORM durex.enqueue_work()", "invalid internal work declaration"],
			["PERFORM graphile_worker.add_job()", "Invalid job_key_mode"],
			["PERFORM pronto_flags.resolved()", "FLAG_NOT_FOUND"],
			["PERFORM hybrid_job.step()", "invalid mecha result"],
			["PERFORM portable_reject('not a decimal')", "not a decimal"],
			["RAISE EXCEPTION 'Cortex composition wake did not settle in 100 passes'", "did not settle"],
			["RAISE EXCEPTION 'predicate note.applies answered nothing'", "answered nothing"],
			["RAISE EXCEPTION 'machine Order Review state waiting waits after grace, whose duration grace_ms is null'", "is null"],
			["RAISE EXCEPTION 'timer owner note was recreated by an earlier AFTER trigger'", "was recreated"],
			["RAISE serialization_failure USING MESSAGE = 'gate is busy'", "gate is busy"],
		]) {
			await rule(body);
			await assertRejects(check, Error, message);
		}
	} finally {
		await db.close();
	}
});

Deno.test("membership supplies independent facts when both SQL and the screen omit a row", async () => {
	const app = await Deno.makeTempDir();
	const db = await ForkableDatabase.create();
	try {
		const path = await fixtureModel(app, "folders", [1, 0]);
		await db.use(d => d.exec(`
			CREATE ROLE app_user;
			CREATE SCHEMA machine_test;
			CREATE SCHEMA mecha;
			CREATE VIEW machine_test.screen_readers AS SELECT 'a' AS id;
			CREATE FUNCTION mecha.reach_where(text,text) RETURNS text LANGUAGE sql AS $$ SELECT 'true' $$;
			CREATE FUNCTION app_pre_request() RETURNS void LANGUAGE sql AS $$ SELECT 1 $$;
			CREATE TABLE folder(id text PRIMARY KEY, name text);
			INSERT INTO folder VALUES ('x','Work');
			GRANT SELECT ON folder TO app_user;
			ALTER TABLE folder ENABLE ROW LEVEL SECURITY;
			CREATE VIEW machine_test.folders AS SELECT 'a' AS reader, 'x' AS id, ARRAY[1] AS input;
		`));
		const entities = { Folder: { table: "folder", fields: [{ name: "id", pk: true }] } };
		const check = (swap = false) => screenLists(db, entities, ["folder"], async (_, selectors, rows) => {
			assertEquals(selectors, ["current, others", "current", "others"]);
			const all: [string, string][] = rows.folder.map(row => [String(row.id), String(row.name)]);
			return swap ? [all, [], all] : [all, all, []];
		}, app, undefined, { list: { folders: { screen: "home", entity: "Folder", label: "name", regions: ["current", "others"] } } });
		await assertRejects(() => check(), Error, "expected [1,0] rendered [0,0]");
		await db.use(d => d.exec("CREATE POLICY read_all ON folder FOR SELECT TO app_user USING (true)"));
		await assertRejects(() => check(true), Error, "expected [1,0] rendered [0,1]");
		const lists = await check();
		assertEquals(lists?.evidence, [{ name: "folders", before: 1, after: 0, inputs: { "[1]": 1 } }]);
		await db.use(d => d.exec(`
			DROP VIEW machine_test.screen_readers;
			DROP FUNCTION mecha.reach_where(text,text);
		`));
		const snapshot = () => screenLists(db, { Folder: { ...entities.Folder, durability: "server" } }, ["folder", "unrelated"], async (_, selectors, rows) => {
			assertEquals(selectors, ["current", "others"]);
			return [rows.folder.map(r => [String(r.id), String(r.name)] as [string, string]), []];
		}, app, (_screen, table) => Promise.resolve({ reads: [table], regions: ["current", "others"] }),
		{ snapshot: { folders: { screen: "home", entity: "Folder", regions: ["current", "others"], reader: "a" } } });
		const initial = await snapshot();
		assertEquals(initial?.evidence, lists?.evidence);
		assertEquals(initial?.required.size, 0);
		await db.use(d => d.exec("DROP POLICY read_all ON folder"));
		await assertRejects(snapshot, Error, "expected [1,0] rendered [0,0]");
		await db.use(d => d.exec("CREATE OR REPLACE VIEW machine_test.folders AS SELECT 'b' AS reader, 'x' AS id, ARRAY[1] AS input"));
		await assertRejects(snapshot, Error, "missing folders oracle input");
		await Deno.writeTextFile(path + ".mzn", "changed");
		await assertRejects(snapshot, Error, "Recompile folders.mzn");
	} finally {
		await db.close();
		await Deno.remove(app, { recursive: true });
	}
});
