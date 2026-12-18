import { coverRow } from "./app-row.ts";
import { ensureRow } from "./row-fixture.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { reachedPrefix } from "./guard-battery.ts";
import { resolveNativeZ3 } from "./solver-execution-planner.ts";
import { integerBoundaries } from "./integer-boundaries.ts";
import type { MachineSession, Reducer, TestCase } from "./cases.ts";
import { checkReplayEvidence, replayMigrations } from "./check-sql.ts";

Deno.test("checked coverage provisions the proof database before checking access and running a reducer", async () => {
	const app = await Deno.makeTempDir();
	const db = await ForkableDatabase.create();
	try {
		await Deno.mkdir(`${app}/.pronto/database`, { recursive: true });
		await Deno.writeTextFile(`${app}/.pronto/database/provision.sql`, `
			CREATE ROLE app_user NOLOGIN;
			CREATE ROLE authenticator LOGIN NOINHERIT;
			GRANT app_user TO authenticator;
			ALTER ROLE app_user SET statement_timeout = '5s';
			GRANT USAGE ON SCHEMA public TO app_user;`);
		const roles = { name: "001_roles.sql", sql: `DO $access$
			BEGIN
				IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'authenticator' AND rolcanlogin)
					OR NOT pg_has_role('authenticator', 'app_user', 'MEMBER') THEN
					RAISE EXCEPTION 'the database differs from the access model this release declares';
				END IF;
			END $access$;` };
		await replayMigrations(db, app, [roles, { name: "005_counter.sql", sql: `
			CREATE TABLE counter (value integer);
			INSERT INTO counter VALUES (0);
			CREATE FUNCTION increment() RETURNS integer LANGUAGE sql AS $$
				UPDATE counter SET value = value + 1 RETURNING value
			$$;
			GRANT SELECT, UPDATE ON counter TO app_user;` }]);
		await db.use(async (d) => {
			await d.exec("SET ROLE app_user");
			assertEquals((await d.query("SELECT increment() AS value")).rows, [{ value: 1 }]);
			await d.exec("RESET ROLE");
		});
		// A generated migration ignores the old provision.sql. A subsequent checked
		// replay on a cluster with existing roles must still detect a missing grant.
		await replayMigrations(db, app, [{ name: "001_roles.sql", sql: "REVOKE app_user FROM authenticator" }]);
		await assertRejects(
			() => replayMigrations(db, app, [roles], true),
			Error,
			"the database differs from the access model this release declares",
		);
	} finally {
		await db.close();
		await Deno.remove(app, { recursive: true });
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
				throw Error("sequential boundary cases must use the ephemeral branch");
			},
			async forkEphemeral() {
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

Deno.test("pinned rows restore each recorded clock before comparing the root", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`CREATE TABLE job(id integer PRIMARY KEY, status text);
			INSERT INTO job VALUES (1, 'done')`));
		const machine = { name: "Job", entity: "job", field: "status", initial: "done", states: { done: { type: "final" } } };
		const job = { table: "job", fields: [{ name: "id", pk: true }, { name: "status" }] };
		const pins = [1000, 2000].map((now): TestCase => ({
			version: 1, machine: "Job", code: "previous", steps: [],
			initial: { phase: "done", state: '{"id": 1, "status": "done"}', timers: [], environment: { now, role: "service" } },
		}));
		const report = await coverRow(db, machine, { job }, "current", undefined, "fixture", true, pins);
		assertEquals(report.errors, []);
		assertEquals(report.roots.flatMap(r => r.coverage.failures), []);
		assertEquals(report.roots.flatMap(r => r.coverage.cases.map(c => c.initial)), pins.map(c => c.initial));
	} finally {
		await db.close();
	}
});
