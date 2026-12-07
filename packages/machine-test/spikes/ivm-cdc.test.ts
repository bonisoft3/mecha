import assert from "node:assert/strict";
import { startNative } from "../native.ts";
import { ForkableDatabase } from "../snapshot.ts";
import { workerdFactory } from "../workerd.ts";
import { loadIncrementalViews } from "../../incremental-views/runtime.ts";
import type { TestDatabase } from "../database.ts";
import {
	decodeNotifications,
	decodeWal,
	judge,
	type Notification,
	notifySql,
	readWitnesses,
	type Transaction,
} from "./ivm-cdc.ts";
const image =
	"bonitao/mecha-database:0.32.0@sha256:d7d02fd5cf54cdc8533aef6618d359a86a8c5056177cbde4585ff19e60d92159";
const fixture = await Deno.readTextFile(
	new URL("./ivm-cdc.sql", import.meta.url),
);
const rls = await Deno.readTextFile(
	new URL("../../../services/database/rls/rls.sql", import.meta.url),
);
const start = rls.indexOf("CREATE TABLE IF NOT EXISTS mecha.txn_trace (");
const end = rls.indexOf("INSERT INTO mecha.rls_exempt VALUES", start);
assert(start >= 0 && end > start);
const tracing = "CREATE SCHEMA mecha;\n" + rls.slice(start, end) + `
CREATE TRIGGER mark_payment BEFORE INSERT OR UPDATE OR DELETE ON payment
  FOR EACH STATEMENT EXECUTE FUNCTION mecha.mark_txn();`;
const trace = (n: number) =>
	`00-${"1".repeat(32)}-${n.toString(16).padStart(16, "0")}-01`;
const history = new Map(
	Array.from({ length: 20 }, (_, i) => [trace(i + 1), `step/${i + 1}`]),
);
const change = "UPDATE payment SET status='captured' WHERE id='b';";
const repair = "UPDATE payment SET status='pending' WHERE id='b';";
const write = (db: TestDatabase, step: number, sql: string, rollback = false) =>
	db.use(async (d) => {
		try {
			await d.exec(
				`LOAD 'pg_ivm'; BEGIN; SET LOCAL mecha.traceparent='${
					trace(step)
				}'; ${sql} ${rollback ? "ROLLBACK" : "COMMIT"};`,
			);
		} catch (error) {
			await d.exec("ROLLBACK");
			throw error;
		}
	});
type Capture = { finish(): Promise<Transaction[]>; close(): Promise<void> };
type Attach = (db: TestDatabase) => Promise<Capture>;
async function scenarios(base: TestDatabase, attach: Attach) {
	const evidence = [];
	for (
		const mode of [
			"repaired-later",
			"repaired-before-commit",
			"rolled-back",
			"initially-invalid",
		] as const
	) {
		const db = await base.fork();
		let capture: Capture | undefined;
		try {
			if (mode === "initially-invalid") await write(db, 1, change);
			const initial = await readWitnesses(db);
			capture = await attach(db);
			if (mode === "repaired-later") {
				await write(db, 2, change);
				await write(db, 3, repair);
			}
			if (mode === "repaired-before-commit") {
				await write(db, 4, change + repair + change + repair);
			}
			if (mode === "rolled-back") await write(db, 5, change, true);
			if (mode === "initially-invalid") await write(db, 6, repair);
			const transactions = await capture.finish();
			const result = judge(mode, initial, transactions, history);
			assert.deepEqual(await readWitnesses(db), []);
			assert.deepEqual(result.final, []);
			if (mode === "repaired-later") {
				assert.equal(result.failures.length, 1);
				assert.equal(result.failures[0].history, "step/2");
				assert.deepEqual(result.failures[0].witness, {
					order_id: "order-1",
					left_id: "a",
					right_id: "b",
				});
				assert.equal(result.failures[0].writes.length, 1);
				assert.equal(transactions.filter((t) => t.changes.length).length, 2);
			} else if (mode === "initially-invalid") {
				assert.equal(result.failures.length, 1);
				assert.equal(result.failures[0].xid, null);
			} else {
				assert.deepEqual(result.failures, []);
				if (mode === "repaired-before-commit") {
					assert.equal(transactions.flatMap((t) => t.changes).length, 4);
				}
				if (mode === "rolled-back") assert.deepEqual(transactions, []);
			}
			// The collector owns the evidence before a disposable branch disappears.
			evidence.push({
				mode,
				...result,
				rawChanges: transactions.flatMap((t) => t.changes).length,
			});
		} finally {
			if (capture) await capture.close();
			await db.close();
		}
	}
	assert.deepEqual(await readWitnesses(base), []);
	assert.equal(evidence.flatMap((e) => e.failures).length, 2);
	console.log(JSON.stringify(evidence));
}
Deno.test("IVM violation history from native WAL survives repair and respects commit, rollback and forks", async () => {
	const host = await startNative(image, { logicalReplication: true });
	try {
		await host.database.use((d) => d.exec(fixture + tracing));
		await scenarios(host.database, async (db) => {
			const slot = "oracle_" + crypto.randomUUID().replaceAll("-", "");
			await db.use((d) =>
				d.exec(
					"CREATE PUBLICATION oracle_cdc FOR TABLE payment, duplicate_capture, mecha.txn_trace",
				)
			);
			const tables = await db.use((d) =>
				d.query<{ tablename: string }>(
					"SELECT tablename FROM pg_publication_tables WHERE pubname='oracle_cdc'",
				)
			);
			assert(tables.rows.some((r) => r.tablename === "duplicate_capture"));
			await db.use((d) =>
				d.query(
					"SELECT pg_create_logical_replication_slot($1,'test_decoding')",
					[slot],
				)
			);
			return {
				finish: async () =>
					decodeWal(
						(await db.use((d) =>
							d.query<{ xid: string; data: string }>(
								"SELECT xid::text,data FROM pg_logical_slot_get_changes($1,NULL,NULL,'skip-empty-xacts','1')",
								[slot],
							)
						)).rows,
					),
				close: async () => {
					await db.use((d) =>
						d.query("SELECT pg_drop_replication_slot($1)", [slot])
					);
				},
			};
		});
	} finally {
		await host.close();
	}
});
Deno.test("IVM violation history from PGlite notifications survives COW forks and repair", async () => {
	const factory = await workerdFactory(
		new URL("../../pglite-workerd/dist/", import.meta.url),
		{},
	);
	const base = await ForkableDatabase.create(
		{},
		async (options) => await loadIncrementalViews(await factory(options)),
	);
	try {
		await base.use((d) => d.exec(fixture + tracing + notifySql));
		await scenarios(base, async (database) => {
			const db = database as ForkableDatabase;
			const events: Notification[] = [];
			const stop = await db.use((d) =>
				d.listen("oracle_cdc", (payload) => {
					events.push(JSON.parse(payload));
				})
			);
			return {
				finish: async () => decodeNotifications(events),
				close: async () => {
					await stop();
				},
			};
		});
	} finally {
		await base.close();
	}
});

Deno.test("IVM end-of-battery checking and per-commit recomputation find the same repaired failures", async () => {
	const factory = await workerdFactory(
		new URL("../../pglite-workerd/dist/", import.meta.url),
		{},
	);
	const query = fixture.match(/\$query\$([\s\S]*?)\$query\$/)![1];
	const commits = 200, measurements = [];
	for (const seedRows of [10000, 100000]) {
		const base = await ForkableDatabase.create(
			{},
			async (options) => await loadIncrementalViews(await factory(options)),
		);
		try {
			await base.use((d) =>
				d.exec(
					fixture + tracing + `
      INSERT INTO payment SELECT 'seed-' || i, 'seed-order-' || i, 'captured' FROM generate_series(1,${seedRows}) i;`,
				)
			);
			for (const incremental of [false, true]) {
				const db = await base.fork();
				let stop: (() => Promise<void>) | undefined;
				try {
					const events: Notification[] = [];
					if (incremental) {
						await db.use((d) => d.exec(notifySql));
						stop = await db.use((d) =>
							d.listen("oracle_cdc", (payload) => {
								events.push(JSON.parse(payload));
							})
						);
					} else {await db.use((d) =>
							d.exec("DROP TABLE duplicate_capture CASCADE")
						);}
					const commands = Array.from(
						{ length: commits },
						(_, i) =>
							`BEGIN; SET LOCAL mecha.traceparent='${trace(i + 1)}';
          ${i % 2 === 0 ? change : repair} COMMIT;
          ${
								incremental
									? ""
									: `SELECT count(*)::integer AS violations FROM (${query}) witnesses;`
							}`,
					).join("\n");
					const start = performance.now();
					const answers = await db.use((d) => d.exec(commands));
					const executionMs = performance.now() - start;
					const checking = performance.now();
					if (incremental) {
						const links = new Map(
							Array.from(
								{ length: commits },
								(_, i) => [trace(i + 1), `step/${i + 1}`],
							),
						);
						const evidence = judge(
							"benchmark",
							[],
							decodeNotifications(events),
							links,
						);
						assert.equal(evidence.failures.length, commits / 2);
						assert.deepEqual(evidence.final, []);
					} else {
						const observed = answers.flatMap((r) => r.rows).filter((r) =>
							Object.hasOwn(r as object, "violations")
						) as { violations: number }[];
						assert.equal(observed.length, commits);
						assert.equal(
							observed.reduce((n, r) => n + r.violations, 0),
							commits / 2,
						);
					}
					measurements.push({
						strategy: incremental ? "ivm-cdc" : "full-query-per-commit",
						seedRows: seedRows + 2,
						commits,
						executionMs,
						checkingMs: performance.now() - checking,
						cdcEvents: events.length,
					});
				} finally {
					if (stop) await stop();
					await db.close();
				}
			}
		} finally {
			await base.close();
		}
	}
	console.log(JSON.stringify(measurements));
});

Deno.test("an incomplete CDC transaction or missing history link cannot certify the invariant", () => {
	assert.throws(
		() => decodeWal([{ xid: "1", data: "BEGIN 1" }]),
		/before commit/,
	);
	assert.throws(
		() =>
			judge("branch", [], [{
				xid: "1",
				trace: "",
				changes: [{
					op: "INSERT",
					row: { order_id: "order-1", left_id: "a", right_id: "b" },
				}],
				writes: [],
			}], history),
		/no test history link/,
	);
});
