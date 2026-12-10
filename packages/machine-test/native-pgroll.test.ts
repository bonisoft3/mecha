// The native replay runs the pgroll set through pgroll, as migrate.sh does.
//
//   deno test --config deno.json --allow-read --allow-env --allow-net=127.0.0.1 --allow-run=docker native-pgroll.test.ts
//
// Writes nothing: the binary goes between containers as a tar stream.
//
// Needs docker: a database container and the pinned pgroll image's binary.
import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { startNative } from "./native.ts";
import { NativePgroll } from "./native-pgroll.ts";

const POSTGRES =
	"postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";

// One raw-SQL migration and one operation only pgroll runs, in the order the
// release replays them (raw files first, then the pgroll set by name).
const raw = {
	operations: [{
		sql: { up: "CREATE TABLE item (id int PRIMARY KEY, name text)" },
	}],
};
const addColumn = {
	operations: [{
		add_column: {
			table: "item",
			column: { name: "rank", type: "integer", nullable: true },
		},
	}],
};

Deno.test("a native replay applies raw and native pgroll operations through pgroll", async () => {
	const host = await startNative(POSTGRES);
	try {
		await host.database.use((d) =>
			d.exec("CREATE TABLE before_pgroll (id int)")
		);
		const pgroll = await NativePgroll.start(host.container, host.database);
		await pgroll.apply("01_item.json", raw);
		await pgroll.apply("02_rank.json", addColumn);
		const columns = await host.database.use((d) =>
			d.query<{ column_name: string }>(
				"SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'item' ORDER BY column_name",
			)
		);
		assertEquals(columns.rows.map((r) => r.column_name), ["id", "name", "rank"]);
		const ledger = await host.database.use((d) =>
			d.query<{ name: string }>(
				"SELECT name FROM pgroll.migrations WHERE migration_type = 'pgroll' AND done ORDER BY name COLLATE \"C\"",
			)
		);
		assertEquals(ledger.rows.map((r) => r.name), ["01_item", "02_rank"]);
		// The schema the raw migrations built is the baseline, and survives.
		const baseline = await host.database.use((d) =>
			d.query<{ name: string }>(
				"SELECT name FROM pgroll.migrations WHERE migration_type = 'baseline'",
			)
		);
		assertEquals(baseline.rows.map((r) => r.name), ["00_initdb"]);
		const kept = await host.database.use((d) =>
			d.query("SELECT to_regclass('public.before_pgroll') IS NOT NULL AS ok")
		);
		assertEquals(kept.rows, [{ ok: true }]);
	} finally {
		await host.close();
	}
});

Deno.test("a pgroll failure names the migration and pgroll's error", async () => {
	const host = await startNative(POSTGRES);
	try {
		const pgroll = await NativePgroll.start(host.container, host.database);
		const error = await assertRejects(() =>
			pgroll.apply("01_bad.json", {
				operations: [{
					add_column: {
						table: "missing",
						column: { name: "c", type: "text", nullable: true },
					},
				}],
			})
		);
		assert(error instanceof Error);
		assert(error.message.startsWith("migration 01_bad.json failed in pgroll:"));
		assert(/missing/.test(error.message), error.message);
	} finally {
		await host.close();
	}
});
