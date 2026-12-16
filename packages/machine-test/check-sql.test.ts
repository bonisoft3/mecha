import { ensureRow } from "./row-fixture.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { reachedPrefix } from "./guard-battery.ts";
import { resolveNativeZ3 } from "./solver-execution-planner.ts";
import { integerBoundaries } from "./integer-boundaries.ts";
import type { MachineSession, Reducer, TestCase } from "./cases.ts";
import { checkReplayEvidence, coverageOperation } from "./check-sql.ts";
import { pgrollScript, pgrollSql } from "../pglite-workerd/scripts.ts";

Deno.test("coverage applies completed columns in order without changing the release migration", async () => {
	const operations = [
		{ sql: { up: "CREATE TABLE game(id integer); INSERT INTO game VALUES (1)" } },
		{ add_column: { table: "game", column: {
			name: "depth", type: "integer", default: "3", nullable: false,
			check: { name: "depth_range", constraint: "depth BETWEEN 1 AND 5" },
		} } },
		{ add_column: { table: "game", column: {
			name: "group", type: "text", default: "'first'", nullable: true,
		} } },
		{ sql: { up: `INSERT INTO game(id, "group") VALUES (2, NULL)` } },
	];
	const sql = pgrollSql("columns", { operations: operations.map(coverageOperation) });
	assertEquals(pgrollScript("columns", { operations }).sql, null);
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(sql));
		assertEquals(await db.use(async d => (await d.query("SELECT * FROM game ORDER BY id")).rows), [
			{ id: 1, depth: 3, group: "first" }, { id: 2, depth: 3, group: null },
		]);
		await assertRejects(() => db.use(d => d.exec("INSERT INTO game(depth) VALUES (6)")), Error, "depth_range");
		await assertRejects(() => db.use(d => d.exec("INSERT INTO game(depth) VALUES (NULL)")), Error, "not-null");
	} finally {
		await db.close();
	}
});

Deno.test("coverage refuses a whole migration when an operation needs pgroll", () => {
	const column = { name: "depth", type: "integer", default: "3", nullable: false };
	for (const op of [
		{ add_column: { table: "game", column, up: "id + 1" } },
		{ add_column: { table: "game", column: { ...column, unique: true } } },
		{ add_column: { table: "game", column: { ...column, check: { name: "missing_expression" } } } },
		{ drop_column: { table: "game", column: "depth" } },
	]) {
		const operations = [{ sql: { up: "SELECT 1" } }, op].map(coverageOperation);
		assertEquals(pgrollScript("unsupported", { operations }).sql, null);
	}
});

Deno.test("native replay preserves source failures and per-root evidence", () => {
	const source = {
		machine: "match",
		covered: ["start"],
		errors: [],
		roots: [
			{
				coverage: {
					covered: ["start"],
					failures: [{
						trace: [],
						stimulus: { kind: "timer" as const, event: "timeout" },
						error: "source diverged",
					}],
				},
			},
			{ coverage: { covered: ["start"], failures: [] } },
		],
	};
	const replay = {
		...source,
		errors: [] as string[],
		roots: [{ coverage: { covered: [], failures: [] } }, source.roots[1]],
	};
	checkReplayEvidence(source, replay);
	assertEquals(replay.errors, [
		"source root 0: source diverged",
		"root 0: replay did not reproduce start",
	]);
});

Deno.test("a guard uses the shortest accepted prefix from its own root", () => {
	const initial = { phase: "open", state: {}, timers: [] };
	const history = (phases: string[], refused = false): TestCase => ({
		version: 1,
		machine: "account",
		code: "v1",
		initial,
		steps: phases.map((phase, i) => ({
			stimulus: { kind: "event", event: phase, payload: {} },
			outcome: {
				kind: refused && i === 0 ? "rejected" : "accepted",
				trace: [],
				observation: { ...initial, phase },
			},
		})),
	});
	const cases = [history(["ready"], true), history(["pending", "ready"]), history(["ready"])];
	assertEquals(reachedPrefix("ready", "open", { cases }), [cases[2].steps[0].stimulus]);
	assertEquals(reachedPrefix("ready", "open", { cases: cases.slice(0, 1) }), undefined);
	assertEquals(reachedPrefix("open", "open", { cases }), []);
});

Deno.test("an integer boundary buys both neighbors and both SQL prefixes together", async () => {
	const count = { type: "integer", min: 1, max: 3 } as const;
	const spec: Reducer = {
		name: "counter",
		fuel: 100,
		initial: "idle",
		state: { type: "object", fields: { count } },
		events: {
			open: { tier: "mecha", payload: { type: "object", fields: {} } },
			set: { tier: "mecha", payload: { type: "object", fields: { count } } },
		},
		states: {
			idle: { final: false, on: { open: { target: "ready" } } },
			ready: { final: false, on: { set: { target: "ready" } } },
			closed: { final: false, on: { set: { target: "closed" } } },
		},
	};
	const initial = { phase: "idle", state: { count: 1 }, timers: [] };
	const ready = { ...initial, phase: "ready" };
	const prefix: TestCase = {
		version: 1,
		machine: spec.name,
		code: "v1",
		initial,
		steps: [{
			stimulus: { kind: "event", event: "open", payload: {} },
			outcome: { kind: "accepted", trace: [], observation: ready },
		}],
	};
	let delivered = 0;
	let admitInvalid = false;
	function open(): MachineSession {
		let observation = initial;
		return {
			async observe() {
				return observation;
			},
			async fork() {
				return open();
			},
			async close() {},
			async step(input) {
				delivered++;
				if (input.kind !== "event") throw Error("unexpected timer");
				if (input.event === "open") observation = ready;
				else {
					const { count: value } = input.payload as { count: number };
					if (!admitInvalid && (value < count.min || value > count.max)) {
						throw Error("mecha counter: payload.count: invalid integer");
					}
					observation = { ...ready, state: { count: value } };
				}
				return { kind: "accepted", trace: [], observation };
			},
		};
	}
	const executable = await resolveNativeZ3({ environment: "NATIVE_Z3_EXECUTABLE", version: "4.15.4" });
	const run = (fuel: number, source?: Awaited<ReturnType<typeof integerBoundaries>>) =>
		integerBoundaries(spec, open(), "v1", { cases: [prefix] }, {
			remaining: fuel,
			seed: "regression",
			executable,
		}, source);
	for (const budget of [0, 11]) {
		const skipped = await run(budget);
		assertEquals(skipped.map((c) => [c.status, c.fuel]), [
			["unfunded", 12],
			["unfunded", 12],
			["unreachable", null],
			["unreachable", null],
		]);
		assertEquals(delivered, 0);
	}
	const planned = await run(12);
	const [pair] = planned.filter((c) => c.status === "ran");
	assertEquals(delivered, 4);
	assertEquals(pair.cases?.map((test) => test.steps[1].outcome.kind), ["accepted", "rejected"]);
	assertEquals(await run(12), planned);
	assertEquals(await run(12, planned), planned);
	const corrupt = structuredClone(planned);
	corrupt.find((c) => c.status === "ran")!.cases![0].steps[1].outcome.reason = "different host observation";
	await assertRejects(() => run(12, corrupt), Error, "replay diverged at step 1");
	admitInvalid = true;
	await assertRejects(() => run(12), Error, "allowed an out-of-range integer");
});

Deno.test("the app boundary allowance defaults to 4096 and accepts a zero override", () => {
	const key = "MECHA_GENERATED_FUEL";
	const previous = Deno.env.get(key);
	try {
		Deno.env.delete(key);
		assertEquals(boundaryBudget(undefined, "fixture").fuel, 4096);
		Deno.env.set(key, "0");
		assertEquals(boundaryBudget(undefined, "fixture").fuel, 0);
	} finally {
		if (previous === undefined) Deno.env.delete(key);
		else Deno.env.set(key, previous);
	}
});

Deno.test("maximum fuel builds a reproducible root through foreign keys and SQL constraints", async () => {
	const seed = "fixture";
	assertEquals(boundaryBudget("max", seed), { fuel: Number.MAX_SAFE_INTEGER, seed });
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`CREATE TABLE parent(id uuid PRIMARY KEY);
			CREATE TABLE job(id uuid PRIMARY KEY, owner uuid NOT NULL REFERENCES parent,
				level integer CHECK(level IN (2, 3)), qty bigint CHECK(qty > 0), status text CHECK(status='waiting'))`));
		const parent = { table: "parent", fields: [{ name: "id", type: "uuid", pk: true }] };
		const job = { table: "job", fields: [
			{ name: "id", type: "uuid", pk: true },
			{ name: "owner", type: "uuid", required: true, ref: "parent" },
			{ name: "level", type: "int32", required: true },
			{ name: "qty", type: "int64", required: true },
			{ name: "status", type: "text", required: true },
		], cel: { enums: { level: ["2", "3"] }, bounds: { qty: { intMin: 1 } } } };
		const keys = [];
		for (let run = 0; run < 2; run++) {
			const fork = await db.fork();
			try {
				keys.push(await fork.use(d => ensureRow(d, { job, parent }, job, seed, [], { status: "waiting" })));
			} finally {
				await fork.close();
			}
		}
		assertEquals(keys[0], keys[1]);
		assertEquals(await db.use(async d => (await d.query("SELECT * FROM job")).rows), []);
	} finally {
		await db.close();
	}
});
