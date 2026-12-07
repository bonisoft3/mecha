import assert from "node:assert/strict";
import { ForkableDatabase } from "../../snapshot.ts";
import { workerdFactory } from "../../workerd.ts";
import { loadIncrementalViews } from "../../../incremental-views/runtime.ts";
import { apply, build, edits, fixture } from "./fixture.mjs";
import { canonical } from "./engine.mjs";

const factory = await workerdFactory(
	new URL("../../../pglite-workerd/dist/", import.meta.url),
	{},
);
const db = await ForkableDatabase.create(
	{},
	async (options) => await loadIncrementalViews(await factory(options)),
);
const model = fixture(3, 4, 8), session = build(model);
session.flush();
const results: unknown[] = [];
const signature = (key: string) =>
	session.cells.get(key)?.signature ?? "<absent>";
async function sync() {
	const reads = session.receipts().flatMap((
		r: { id: string; reads: string[][] },
	) => r.reads.map(([key, expected]) => ({ node: r.id, key, expected })));
	const keys = new Set<string>([
		...session.cells.keys(),
		...reads.map((r: { key: string }) => r.key),
	]);
	await db.use(async (d) => {
		await d.exec("DELETE FROM reads");
		await d.query(
			`INSERT INTO facts SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(key text, signature text)
      ON CONFLICT(key) DO UPDATE SET signature=excluded.signature`,
			[JSON.stringify(
				[...keys].map((key) => ({ key, signature: signature(key) })),
			)],
		);
		await d.query(
			"INSERT INTO reads SELECT * FROM jsonb_to_recordset($1::jsonb) AS t(node text, key text, expected text)",
			[JSON.stringify(reads)],
		);
	});
}
try {
	await db.use((d) =>
		d.exec(`
    CREATE EXTENSION pg_ivm VERSION '1.13';
    CREATE TABLE facts(key text PRIMARY KEY, signature text NOT NULL);
    CREATE TABLE reads(node text, key text REFERENCES facts, expected text NOT NULL, PRIMARY KEY(node,key));
    SELECT pgivm.create_immv('invalid_reads', 'SELECT r.node, r.key FROM reads r JOIN facts f ON r.key=f.key WHERE r.expected<>f.signature');
    SELECT pgivm.create_immv('violations', 'SELECT key FROM facts WHERE signature=''true'' AND key LIKE ''%/oracle/violation''');
    CREATE TABLE watches(id text PRIMARY KEY, machine int, actor int);
    CREATE TABLE locks(id text PRIMARY KEY, machine int, actor int);
    SELECT pgivm.create_immv('lock_matches', 'SELECT w.id AS watch, l.id AS lock FROM watches w JOIN locks l ON w.machine=l.machine AND w.actor=l.actor');
    INSERT INTO watches VALUES ('input/0/blocked/0',0,0);
  `)
	);
	await sync();
	for (
		const edit of edits() as { name: string; changes: [string, unknown][] }[]
	) {
		const start = performance.now();
		await db.use(async (d) => {
			for (const [key, value] of edit.changes) {
				await d.query(
					"INSERT INTO facts VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET signature=excluded.signature",
					[key, value === undefined ? "<absent>" : canonical(value)],
				);
			}
		});
		const dirty = await db.use((d) =>
			d.query<{ node: string }>(
				"SELECT DISTINCT node FROM invalid_reads ORDER BY node",
			)
		);
		const ivmInvalidationMs = performance.now() - start;
		const changed = new Map(
			edit.changes.map((
				[key, value]: [string, unknown],
			) => [key, value === undefined ? "<absent>" : canonical(value)]),
		);
		const expected = session.receipts().filter((r: { reads: string[][] }) =>
			r.reads.some(([key, observed]) =>
				changed.has(key) && changed.get(key) !== observed
			)
		)
			.map((r: { id: string }) => r.id).sort();
		assert.deepEqual(dirty.rows.map((r) => r.node), expected, edit.name);
		const metrics = session.edit(edit.changes);
		apply(model.inputs, edit.changes);
		const clean = build(model);
		clean.flush();
		assert.deepEqual(session.outputs(), clean.outputs(), edit.name);
		await sync();
		const failures = await db.use((d) =>
			d.query<{ key: string }>("SELECT key FROM violations ORDER BY key")
		);
		assert.deepEqual(
			failures.rows.map((r) => r.key),
			(session.outputs() as [string, unknown][])
				.filter(([key, value]: [string, unknown]) =>
					key.endsWith("/oracle/violation") && value
				)
				.map(([key]: [string, unknown]) => key).sort(),
		);
		assert.equal(
			(await db.use((d) => d.query("SELECT * FROM invalid_reads"))).rows.length,
			0,
		);
		results.push({
			edit: edit.name,
			directInvalidated: expected.length,
			ivmInvalidationMs,
			...metrics,
			violations: failures.rows.length,
		});
	}
	const reset: [string, unknown][] = [
		["input/0/handler/advance", { target: "active" }],
		["input/0/guard", { maximum: 1000 }],
		["input/0/blocked/0", false],
	];
	session.edit(reset);
	apply(model.inputs, reset);
	for (
		const [id, machine, actor, expected] of [
			["unrelated", 1, 0, false],
			["matching", 0, 0, true],
		] as const
	) {
		await db.use((d) =>
			d.query("INSERT INTO locks VALUES($1,$2,$3)", [id, machine, actor])
		);
		const blocked = (await db.use((d) =>
			d.query("SELECT * FROM lock_matches")
		)).rows.length > 0;
		assert.equal(blocked, expected);
		const changes: [string, unknown][] = [["input/0/blocked/0", blocked]];
		session.edit(changes);
		apply(model.inputs, changes);
		const clean = build(model);
		clean.flush();
		assert.deepEqual(session.outputs(), clean.outputs());
	}
	await db.use((d) => d.exec("DELETE FROM locks WHERE id='matching'"));
	assert.equal(
		(await db.use((d) => d.query("SELECT * FROM lock_matches"))).rows.length,
		0,
	);
	const unblocked: [string, unknown][] = [["input/0/blocked/0", false]];
	session.edit(unblocked);
	apply(model.inputs, unblocked);
	const clean = build(model);
	clean.flush();
	assert.deepEqual(session.outputs(), clean.outputs());
	await Deno.writeTextFile(
		new URL("./ivm-results.json", import.meta.url),
		JSON.stringify(
			{
				engine: "PGlite + pg_ivm 1.13",
				results,
				predicateChecks: [
					"unrelated insertion stays empty",
					"matching insertion becomes nonempty",
					"matching deletion becomes empty",
				],
				scope:
					"SQL receipt invalidation and violation maintenance; JS schedules execution; full receipt sync outside timed invalidation",
			},
			null,
			2,
		) + "\n",
	);
	console.log(
		JSON.stringify({
			edits: results.length,
			predicateChecks: 3,
			matchedCleanExecution: true,
		}),
	);
} finally {
	await db.close();
}
