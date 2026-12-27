import { rowRaces } from "./row-races.ts";
import { machineInputs } from "./app-inputs.ts";
import { coverRow } from "./app-row.ts";
import { raceKey, RowSession, rowClockSql } from "./row-session.ts";
import { ensureRow, seedRows } from "./row-fixture.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { boundaryBudget } from "./boundary-pairs.ts";
import { assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1.0.11";
import { reachedPrefix } from "./guard-battery.ts";
import { resolveNativeZ3 } from "./solver-execution-planner.ts";
import { integerBoundaries } from "./integer-boundaries.ts";
import type { MachineSession, Reducer, TestCase } from "./cases.ts";
import { checkReplayEvidence, checkSqlApp, coverageSql, parseCheckSqlCliArgs, runCheckSqlCli, uncoveredGaps } from "./check-sql.ts";
import { pin as pglitePin } from "../mecha-pglite/fetch.ts";
import { join } from "node:path";
import { cp } from "node:fs/promises";
import { fileURLToPath } from "node:url";

Deno.test("partial fixtures leave generated fields to SQL and reject unknown overrides", async () => {
	const db = await ForkableDatabase.create();
	try {
		const entities = { Cup: { table: "cup", fields: [
			{ name: "id", pk: true, type: "uuid" },
			{ name: "year", required: true, type: "int32" },
			{ name: "title", required: true, type: "string" },
			{ name: "season", required: true, type: "int32", generated: "year + 1" },
			{ name: "legacy", required: true, retired: true, type: "string" },
		] } };
		await db.use(async d => {
			await d.exec(`
				CREATE SCHEMA machine_test;
				CREATE FUNCTION machine_clock() RETURNS timestamptz LANGUAGE sql AS 'SELECT clock_timestamp()';
				CREATE TABLE cup(id uuid PRIMARY KEY, year int, title text NOT NULL, created_at timestamptz DEFAULT machine_clock(),
					season int GENERATED ALWAYS AS (year + 1) STORED);
				CREATE VIEW machine_test.fixture_cup(year) AS VALUES (2025), (2024);
			`);
			const fill = async () => {
				await d.transaction(tx => seedRows(tx, entities));
				return (await d.query("SELECT * FROM cup ORDER BY year")).rows;
			};
			const rows = await fill();
			assertEquals((await d.query("SELECT season FROM cup ORDER BY year")).rows, [{ season: 2025 }, { season: 2026 }]);
			await d.exec(`TRUNCATE cup; CREATE OR REPLACE VIEW machine_test.fixture_cup AS SELECT n AS year FROM generate_series(2024,2025) n`);
			assertEquals(await fill(), rows);
			await d.exec("CREATE OR REPLACE VIEW machine_test.fixture_cup AS SELECT 2024 AS year, 5 AS typo");
			await assertRejects(fill, Error, "Unknown fixture field cup.typo");
			await d.exec("ALTER VIEW machine_test.fixture_cup RENAME COLUMN typo TO season");
			await assertRejects(fill, Error, "Unwritable fixture field cup.season");
		});
	} finally {
		await db.close();
	}
});

Deno.test("coverage builds pgroll columns with their defaults, nullability and checks", async () => {
	const db = await ForkableDatabase.create();
	try {
		const add = (name: string, type: string, value: string, table = "game") => ({
			add_column: { table, column: { name, type, default: value, nullable: false } },
		});
		const sql = coverageSql("01_game.json", { operations: [
			{ sql: { up: "CREATE TABLE game(id int); INSERT INTO game VALUES (1); CREATE TABLE analysis(id int)" } },
			{ add_column: { table: "game", column: {
				name: "depth", type: "integer", default: "0", nullable: false,
				check: { name: "depth_check", constraint: "depth BETWEEN 0 AND 20" },
			} } },
			add("white_army", "text", "'heroes'"), add("black_army", "text", "'skeletons'"),
			add("saga", "text", "''"), add("rewarded", "boolean", "false", "analysis"),
			{ add_column: { table: "analysis", column: { name: "score", type: "integer", default: "0" } } },
			{ add_column: { table: "analysis", column: { name: "note", type: "text", nullable: true } } },
		] });
		await db.use(async (d) => {
			await d.exec(sql);
			assertEquals((await d.query("SELECT depth, white_army, black_army, saga FROM game")).rows,
				[{ depth: 0, white_army: "heroes", black_army: "skeletons", saga: "" }]);
			assertEquals((await d.query("INSERT INTO analysis DEFAULT VALUES RETURNING rewarded")).rows, [{ rewarded: false }]);
			assertEquals((await d.query("INSERT INTO analysis(note) VALUES (NULL) RETURNING note")).rows, [{ note: null }]);
			await assertRejects(() => d.exec("INSERT INTO analysis(score) VALUES (NULL)"), Error, "not-null");
			await assertRejects(() => d.exec("UPDATE game SET depth = 21"), Error, "depth_check");
			await assertRejects(() => d.exec("UPDATE game SET saga = NULL"), Error, "not-null");
		});
	} finally {
		await db.close();
	}
});

Deno.test("coverage refuses unsupported pgroll operations by file and operation", () => {
	for (const op of [{ drop_column: {} }, { add_column: { table: "game", column: { name: "x", type: "text", unique: true } } }]) {
		assertThrows(() => coverageSql("02_game.json", { operations: [op] }), Error, `02_game.json: ${Object.keys(op)[0]}`);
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
	const executable = await resolveNativeZ3({ environment: "MECHA_Z3_EXECUTABLE", version: "4.15.4" });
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

Deno.test("uncoveredGaps filters default-budget checks to reached supported invoke arrows", () => {
	const makeCase = (phase: string, accepted: string[] = []): TestCase => ({
		version: 1,
		machine: "NoticeMachine",
		code: "v1",
		initial: { phase, state: {}, timers: [] },
		steps: accepted.map((next) => ({
			stimulus: { kind: "event", event: "advance", payload: {} },
			outcome: { kind: "accepted", trace: [], observation: { phase: next, state: {}, timers: [] } },
		})),
	});
	const result = {
		gaps: [
			'["pending","invoke:done",0]',
			'["pending","invoke:error",0]',
			'["unreached","invoke:done",0]',
			'["branched","invoke:done",0]',
			'["pending","retry",0]',
		],
		unsupported: ['["branched","invoke:done",0]'],
		roots: [{ coverage: { cases: [makeCase("pending", ["branched"])] } }],
	};
	assertEquals(uncoveredGaps(result, false), [
		'["pending","invoke:done",0]',
		'["pending","invoke:error",0]',
	]);
	assertEquals(uncoveredGaps(result, true), result.gaps);
	assertEquals(
		uncoveredGaps({ ...result, unsupported: ["automatic arrows require separate delivery"] }, false),
		[],
	);
	assertEquals(
		uncoveredGaps({ gaps: ['["idle","go",0]'], roots: [{ coverage: { cases: [makeCase("idle")] } }] }, false),
		[],
	);
});

Deno.test("checkSqlApp tours invoke:done and invoke:error under default fuel when rows are seeded", async () => {
	const tmp = await Deno.makeTempDir({ prefix: "check-sql-invoke-" });
	try {
		const digest = (await pglitePin()).split("@sha256:")[1];
		const distDir = fileURLToPath(new URL("../mecha-pglite/dist", import.meta.url));
		await Deno.mkdir(join(tmp, ".pronto/development"), { recursive: true });
		await cp(distDir, join(tmp, `.pronto/development/mecha-pglite-${digest.slice(0, 16)}`), { recursive: true, dereference: true });
		await Deno.mkdir(join(tmp, ".pronto/shell"), { recursive: true });
		await Deno.mkdir(join(tmp, ".pronto/database/migrations"), { recursive: true });
		await Deno.mkdir(join(tmp, ".pronto/airlock"), { recursive: true });
		await Deno.mkdir(join(tmp, "tests"), { recursive: true });

		await Deno.writeTextFile(join(tmp, ".pronto/cluster.json"), JSON.stringify({}));
		await Deno.writeTextFile(join(tmp, ".pronto/shell/index.json"), JSON.stringify({
			migrations: [".pronto/database/migrations/010_app.sql"],
		}));
		const effect = {
			table: "notice",
			field: "status",
			state: "pending",
			onDone: "sent",
			onError: "failed",
			row: ["id"],
			key: ["id"],
			idempotent: true,
			attempts: 3,
			handler: "effects/send-notice.js",
		};
		await Deno.writeTextFile(join(tmp, ".pronto/airlock/effects.json"), JSON.stringify({
			effects: { "send-notice": effect },
		}));
		await Deno.writeTextFile(join(tmp, ".pronto/check-inputs.json"), JSON.stringify({
			version: 1,
			reducers: {},
			effects: { "send-notice": effect },
			entities: {
				notice: {
					table: "notice",
					durability: "server",
					fields: [
						{ name: "id", type: "text", pk: true },
						{ name: "status", type: "text", required: true },
					],
				},
			},
			machines: {
				NoticeMachine: {
					name: "NoticeMachine",
					entity: "notice",
					field: "status",
					initial: "pending",
					states: {
						pending: { invoke: { src: "send-notice", onDone: "sent", onError: "failed" } },
						sent: { type: "final" },
						failed: { type: "final" },
					},
				},
			},
		}));
		await Deno.writeTextFile(join(tmp, ".pronto/database/migrations/010_app.sql"), `
			CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT clock_timestamp() $$;
			CREATE TABLE notice (id text PRIMARY KEY, status text NOT NULL);
			CREATE OR REPLACE FUNCTION notice_status_machine() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				RETURN NEW;
			END;
			$$;
			CREATE TRIGGER trg_notice_status_machine BEFORE UPDATE ON notice
				FOR EACH ROW EXECUTE FUNCTION notice_status_machine();
		`);
		await Deno.writeTextFile(join(tmp, "tests/mecha-seed.sql"), `
			INSERT INTO notice (id, status) VALUES ('n1', 'pending');
			INSERT INTO airlock.external_effect_ledger (key, effect, row, input)
			VALUES ('send-notice:n1', 'send-notice', '{"id":"n1"}'::jsonb, '{}'::jsonb);
		`);

		const root = fileURLToPath(new URL("../../../../", import.meta.url));
		const report = await checkSqlApp(
			tmp,
			join(root, "plugins/pronto"),
			join(root, "plugins/omnishell"),
			{},
			{ offline: true, seed: "invoke-default" },
		);
		const notice = report.rowReports.find((r) => r.machine === "NoticeMachine");
		assertEquals(notice?.errors, []);
		assertEquals(notice?.gaps, []);
		assertEquals(notice?.covered, ['["pending","invoke:done",0]', '["pending","invoke:error",0]']);
		assertEquals(notice ? uncoveredGaps(notice, false) : ["missing"], []);

		const path = join(tmp, "tests/mecha-seed.sql");
		await Deno.writeTextFile(path, (await Deno.readTextFile(path)) + `
-- mecha:checkpoint NoticeMachine
UPDATE airlock.external_effect_ledger SET outcome='{"kind":"done","target":"sent","data":{"ticket":"from-seed"}}'
WHERE key='send-notice:n1';
UPDATE notice SET status='sent' WHERE id='n1';
INSERT INTO airlock.external_effect_ledger (key, effect, row, input, outcome)
VALUES ('send-notice:n2', 'send-notice', '{"id":"n2"}','{}','{"kind":"done","target":"sent","data":{"ticket":"other"}}');
`);
		const check = (options: Parameters<typeof checkSqlApp>[4]) =>
			checkSqlApp(tmp, join(root, "plugins/pronto"), join(root, "plugins/omnishell"), {}, { offline: true, seed: "fixture", ...options });
		const normal = (await check({ generatedFuelBudget: 4096 })).rowReports[0];
		assertEquals(normal.roots.length, 1);
		assertEquals(normal.covered, []);
		const full = await check({ generatedFuelBudget: Number.MAX_SAFE_INTEGER });
		const earlier = full.rowReports[0].roots.find(r => r.checkpoint === 0)!;
		assertEquals(earlier.coverage.failures, []);
		assertEquals(earlier.coverage.cases.flatMap(c => c.steps.flatMap(({ stimulus: s }) =>
			s.kind === "event" && s.event === "invoke:done" ? [s.payload] : [])), [{ ticket: "from-seed" }]);
		assertEquals(full.rowReports[0].covered, notice!.covered);
		const again = (await check({ replay: full })).rowReports[0];
		assertEquals(again.errors, []);
		assertEquals(again.roots.map(r => r.checkpoint), [undefined, 0]);
		assertEquals(again.roots.flatMap(r => r.coverage.failures), []);
		assertEquals(again.covered, notice!.covered);
	} finally {
		await Deno.remove(tmp, { recursive: true });
	}
});

Deno.test("parseCheckSqlCliArgs validates --reducer-report and --replay combinations", () => {
	assertEquals(
		parseCheckSqlCliArgs(["app", "pronto", "omnishell", "out.json", "--offline", "--reducer-report", "cov.json"]),
		{
			app: "app",
			pronto: "pronto",
			omnishell: "omnishell",
			output: "out.json",
			witnesses: undefined,
			native: false,
			replayPath: undefined,
			reducerReportPath: "cov.json",
			offline: true,
		},
	);
	assertEquals(
		parseCheckSqlCliArgs(["app", "pronto", "omnishell", "out.json", "--native", "--replay=local.json"]),
		{
			app: "app",
			pronto: "pronto",
			omnishell: "omnishell",
			output: "out.json",
			witnesses: undefined,
			native: true,
			replayPath: "local.json",
		},
	);
	assertThrows(
		() => parseCheckSqlCliArgs(["app", "pronto", "omnishell", "out.json", "--native", "--reducer-report", "cov.json"]),
		Error,
		"--reducer-report cannot be combined",
	);
	assertThrows(
		() => parseCheckSqlCliArgs(["app", "pronto", "omnishell", "out.json", "--replay", "local.json", "--reducer-report=cov.json"]),
		Error,
		"--reducer-report cannot be combined",
	);
	assertThrows(
		() => parseCheckSqlCliArgs(["app", "pronto", "omnishell", "out.json", "--reducer-report"]),
		Error,
		"--reducer-report requires a report path",
	);
});

Deno.test("check-sql CLI fails loudly when --replay or --reducer-report is missing", async () => {
	const dir = await Deno.makeTempDir();
	try {
		const missingReplay = `${dir}/missing-local-coverage.json`;
		await assertRejects(
			() => runCheckSqlCli([dir, dir, dir, `${dir}/out.json`, "--native", "--replay", missingReplay]),
			Error,
			"missing-local-coverage.json",
		);
		const missingReducer = `${dir}/missing-reducer-coverage.json`;
		await assertRejects(
			() => runCheckSqlCli([dir, dir, dir, `${dir}/out.json`, "--reducer-report", missingReducer]),
			Error,
			"missing-reducer-coverage.json",
		);
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test("RowSession treats PostgREST PT4xx trigger refusals as rejected and rethrows PT5xx", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(`
				CREATE OR REPLACE FUNCTION public.machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT timestamptz '2020-01-01 00:00:00+00' $$;
				${rowClockSql(0)}
				CREATE TABLE orders (id text PRIMARY KEY, status text NOT NULL);
				INSERT INTO orders (id, status) VALUES ('o1', 'quoted');
				CREATE FUNCTION orders_status_machine() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN
					IF NEW.status = 'opening' THEN
						RAISE EXCEPTION 'an order opens with its delivery' USING ERRCODE = 'PT400';
					ELSIF NEW.status = 'broken' THEN
						RAISE EXCEPTION 'internal fault' USING ERRCODE = 'PT500';
					END IF;
					RETURN NEW;
				END $$;
				CREATE TRIGGER trg_orders_status_machine BEFORE UPDATE ON orders
					FOR EACH ROW EXECUTE FUNCTION orders_status_machine();
			`)
		);
		const spec: Reducer = {
			name: "OrderMachine",
			fuel: 1,
			initial: "quoted",
			state: { type: "object", fields: {} },
			states: {
				quoted: {
					final: false,
					on: {
						open: [{ target: "opening" }],
						fail: [{ target: "broken" }],
					},
				},
				opening: { final: true, on: {} },
				broken: { final: true, on: {} },
			},
			events: {
				open: { tier: "mecha", payload: { type: "object", fields: { candidate: { type: "integer", min: 0, max: 0 } } } },
				fail: { tier: "mecha", payload: { type: "object", fields: { candidate: { type: "integer", min: 0, max: 0 } } } },
			},
		};
		const session = new RowSession(db, spec, "orders", "status", { id: "o1" }, "postgres");
		const rejected = await session.step({ kind: "event", event: "open", payload: { candidate: 0 } });
		assertEquals(rejected.kind, "rejected");
		assertEquals(rejected.observation.phase, "quoted");
		await assertRejects(
			() => session.step({ kind: "event", event: "fail", payload: { candidate: 0 } }),
			Error,
			"internal fault",
		);
	} finally {
		await db.close();
	}
});

Deno.test("legacy machine inputs retain cases and code without a Pronto directory", async () => {
	const app = await Deno.makeTempDir();
	try {
		await Deno.mkdir(app + "/.pronto");
		const path = app + "/.pronto/check-inputs.json";
		const declaration = { name: "play" }, compiled = { source: "step" }, cases = { move: [{}] };
		await Deno.writeTextFile(app + "/.pronto/mecha-reducers.json", JSON.stringify({ play: compiled }));
		await Deno.writeTextFile(path, JSON.stringify({
			version: 1, reducers: { play: declaration }, reducerCases: { play: cases }, machines: { job: {} },
		}));
		const result = await machineInputs(app);
		assertEquals(result.rows, ["job"]);
		assertEquals(result.reducers.play.declaration.name, declaration.name);
		assertEquals(result.reducers.play.compiled.source, compiled.source);
		assertEquals(result.reducers.play.cases, cases);
		await Deno.writeTextFile(path, '{"version":1}');
		await assertRejects(() => machineInputs(app), Error, "invalid v1");
		await Deno.writeTextFile(path, '{"version":2}');
		await assertRejects(() => machineInputs(app), Error, "--pronto");
	} finally {
		await Deno.remove(app, { recursive: true });
	}
});

// Regression: a step's rows took gen_random_uuid() and now(), so the native
// replay of a PGlite recording diverged on every row a step inserted. Each
// root branch mints from machine_uuid() and reads machine_clock() from zero.
Deno.test("each root branch mints the same ids and reads the same time", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`CREATE FUNCTION machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT transaction_timestamp()';
			CREATE FUNCTION machine_uuid() RETURNS uuid LANGUAGE sql VOLATILE AS 'SELECT gen_random_uuid()';
			CREATE TABLE notice(id uuid PRIMARY KEY DEFAULT machine_uuid(), at timestamptz NOT NULL DEFAULT machine_clock(), n integer)`));
		const minted = async () => {
			const branch = await db.fork();
			try {
				await branch.use(d => d.exec(rowClockSql(1000)));
				await branch.use(d => d.exec("INSERT INTO notice(n) VALUES (1), (2)"));
				return (await branch.use(d => d.query<{ id: string; at: Date }>("SELECT id, at FROM notice ORDER BY n"))).rows
					.map(r => [r.id, new Date(r.at).toISOString()]);
			} finally {
				await branch.close();
			}
		};
		const recorded = await minted();
		assertEquals(await minted(), recorded);
		assertEquals(new Set(recorded.map(([id]) => id)).size, 2);
		assertEquals(recorded.map(([, at]) => at), ["1970-01-01T00:00:01.000Z", "1970-01-01T00:00:01.000Z"]);
	} finally {
		await db.close();
	}
});

// Regression: the held clock read its table as the caller, so a default that
// reads machine_clock() refused an insert under any role but the owner, which
// production's grant admits.
Deno.test("a held clock answers a default under the roles that insert", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`CREATE ROLE app_user;
			CREATE FUNCTION machine_clock() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT transaction_timestamp()';
			CREATE FUNCTION machine_uuid() RETURNS uuid LANGUAGE sql VOLATILE AS 'SELECT gen_random_uuid()';
			REVOKE ALL ON FUNCTION machine_clock(), machine_uuid() FROM PUBLIC;
			GRANT EXECUTE ON FUNCTION machine_clock(), machine_uuid() TO app_user;
			CREATE TABLE notice(id uuid PRIMARY KEY DEFAULT machine_uuid(), at timestamptz NOT NULL DEFAULT machine_clock(), n integer);
			GRANT SELECT, INSERT ON notice TO app_user`));
		const branch = await db.fork();
		try {
			await branch.use(d => d.exec(rowClockSql(1000)));
			const at = await branch.use(async d => {
				await d.exec("SET ROLE app_user; INSERT INTO notice(n) VALUES (1)");
				const rows = (await d.query<{ at: Date }>("SELECT at FROM notice")).rows;
				await d.exec("RESET ROLE");
				return rows.map(r => new Date(r.at).toISOString());
			});
			assertEquals(at, ["1970-01-01T00:00:01.000Z"]);
		} finally {
			await branch.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("a later trigger cannot silently override the last Cortex target", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`
			${rowClockSql(0)}
			CREATE TABLE progress (id text PRIMARY KEY, status text NOT NULL);
			INSERT INTO progress VALUES ('p1', 'drafting'), ('p2', 'drafting'), ('p3', 'drafting');
			CREATE TABLE machine_test.cortex_trace (
				id serial, relation text, field text, row_key jsonb, state text, key text, index int, target text
			);
			CREATE FUNCTION advance() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.id = 'p3' THEN RETURN NEW; END IF;
				INSERT INTO machine_test.cortex_trace (relation, field, row_key, state, key, index, target)
				VALUES ('progress', 'status', to_jsonb(NEW.id), OLD.status, 'finish', 0, NEW.status);
				IF NEW.id = 'p2' THEN
					INSERT INTO machine_test.cortex_trace (relation, field, row_key, state, key, index, target)
					VALUES ('progress', 'status', to_jsonb(NEW.id), NEW.status, 'always', 0, 'partial');
					NEW.status := 'partial';
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER trg_progress_status_machine BEFORE UPDATE ON progress
				FOR EACH ROW EXECUTE FUNCTION advance();
			CREATE FUNCTION sync_progress() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				NEW.status := 'partial';
				RETURN NEW;
			END $$;
			CREATE TRIGGER zz_sync_progress BEFORE UPDATE ON progress
				FOR EACH ROW WHEN (NEW.id <> 'p3') EXECUTE FUNCTION sync_progress();
		`));
		const spec: Reducer = {
			name: "Progress", fuel: 1, initial: "drafting", events: {},
			state: { type: "object", fields: {} },
			states: {
				drafting: { final: false, on: { finish: { target: "done" } } },
				done: { final: false, on: {} },
				partial: { final: true, on: {} },
			},
		};
		const finish = (id: string) => new RowSession(db, spec, "progress", "status", { id }, "postgres", [], false, true, true)
			.step({ kind: "event", event: "finish", payload: { candidate: 0 } });
		await assertRejects(() => finish("p3"), Error, 'Cortex expected drafting, stored progress.status is done for key "p3"');
		const settled = await finish("p2");
		assertEquals(settled.observation.phase, "partial");
		assertEquals(settled.trace.map(t => t.key), ["finish"]);
		await assertRejects(
			() => finish("p1"),
			Error,
			"Progress.finish: Cortex expected done, stored progress.status is partial",
		);
	} finally {
		await db.close();
	}
});

Deno.test("Cortex tours and replays ledger settlements through the last automatic hop", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`
			CREATE FUNCTION machine_clock() RETURNS timestamptz LANGUAGE sql AS $$ SELECT now() $$;
			CREATE SCHEMA airlock;
			CREATE TABLE airlock.external_effect_ledger(key text PRIMARY KEY, outcome jsonb, settled_at timestamptz);
			INSERT INTO airlock.external_effect_ledger(key) VALUES ('send:n1');
			CREATE SCHEMA machine_test;
			CREATE TABLE machine_test.cortex_trace (
				id serial, relation text, field text, row_key jsonb, state text, key text, index int, target text
			);
			INSERT INTO machine_test.cortex_trace (relation, field, row_key, state, key, index, target)
				VALUES ('notice', 'status', '"n1"', 'pending', 'invoke:error', 0, 'failed');
			CREATE TABLE notice(id text PRIMARY KEY, status text);
			INSERT INTO notice VALUES ('n1', 'pending');
			CREATE FUNCTION settle() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				INSERT INTO machine_test.cortex_trace (relation, field, row_key, state, key, index, target)
				VALUES ('notice', 'status', to_jsonb(NEW.id), OLD.status,
					CASE WHEN NEW.status = 'sent' THEN 'invoke:done' ELSE 'invoke:error' END, 0, NEW.status);
				IF NEW.status = 'sent' THEN
					INSERT INTO machine_test.cortex_trace (relation, field, row_key, state, key, index, target)
					VALUES ('notice', 'status', to_jsonb(NEW.id), 'sent', 'facts.archive', 0, 'archived');
					NEW.status := 'archived';
				END IF;
				RETURN NEW;
			END $$;
			CREATE TRIGGER trg_notice_status_machine BEFORE UPDATE ON notice FOR EACH ROW EXECUTE FUNCTION settle();
		`));
		const machine = {
			name: "Notice", entity: "notice", field: "status", initial: "pending", cortex: {},
			states: {
				pending: { invoke: { src: "send", onDone: "sent", onError: "failed" } },
				sent: { on: { "facts.archive": "archived" } },
				archived: { type: "final" }, failed: { type: "final" },
			},
		};
		const notice = { table: "notice", fields: [{ name: "id", pk: true }, { name: "status" }] };
		const send = {
			table: "notice", field: "status", state: "pending", onDone: "sent", onError: "failed",
			row: ["id"], key: ["id"], idempotent: true, attempts: 3, handler: "send.js",
		};
		const run = (source?: Awaited<ReturnType<typeof coverRow>>) =>
			coverRow(db, machine, { notice }, "fixture", source, "seed", true, [], undefined, null, undefined, undefined, false, { send });
		const report = await run();
		const coverage = report.roots[0].coverage;
		assertEquals(coverage.failures, []);
		assertEquals(report.covered, ['["pending","invoke:done",0]', '["pending","invoke:error",0]']);
		const results = coverage.cases.flatMap(c => c.steps.map(s => s.outcome));
		assertEquals(results.map(o => o.trace.length), [1, 1]);
		assertEquals(results.map(o => o.observation.phase).sort(), ["archived", "failed"]);
		const replay = await run(report);
		assertEquals(replay.roots[0].coverage.failures, []);
		assertEquals(replay.covered, report.covered);
	} finally {
		await db.close();
	}
});

Deno.test("newest-row probes require a matching partition and a deterministic tie break", () => {
	const entity = { table: "notice", fields: [
		{ name: "id", pk: true, type: "uuid" },
		{ name: "topic", required: true }, { name: "sent_at", required: true, type: "timestamp" },
	] };
	const stale = "NOT (NEW.id = (SELECT id FROM notice WHERE topic = NEW.topic ORDER BY sent_at DESC, id DESC LIMIT 1))";
	const plan = (guard: string) => rowRaces({
		name: "Notice", entity: "notice", field: "status", initial: "pending",
		states: { waiting: { after: { 50: [{ guard, target: "expired" }, "waiting"] } } },
	}, entity);
	assertEquals(plan(stale).get(raceKey("waiting", "xstate.after.50.waiting"))?.arrow, '["waiting","after:50",0]');
	for (const other of ["NEW.other", "NEW.topic OR true", "NEW.topic AND active"]) {
		assertEquals(plan(stale.replace("NEW.topic", other)).size, 0);
	}
	assertEquals(plan(stale.replace(", id DESC", "")).size, 0);
	assertEquals(plan(stale.replace("FROM notice", "FROM archive")).size, 0);
});

Deno.test("guarded outcomes sharing a target require distinct SQL witnesses and replay", async () => {
	const guard = "NOT (NEW.id = (SELECT id FROM notice WHERE topic = NEW.topic ORDER BY sent_at DESC, id DESC LIMIT 1))";
	const id = "00000000-0000-4000-8000-000000000001";
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`
			CREATE FUNCTION machine_clock() RETURNS timestamptz LANGUAGE sql AS $$ SELECT now() $$;
			CREATE SCHEMA airlock;
			CREATE TABLE airlock.external_effect_ledger(key text PRIMARY KEY, outcome jsonb, settled_at timestamptz);
			INSERT INTO airlock.external_effect_ledger(key) VALUES ('send:${id}');
			CREATE TABLE notice(id uuid PRIMARY KEY, status text, topic text NOT NULL, sent_at timestamptz NOT NULL);
			INSERT INTO notice VALUES ('${id}', 'pending', 'updates', machine_clock());
			CREATE FUNCTION settle() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE outcome jsonb;
BEGIN
    IF OLD."status" = 'pending' THEN
      SELECT l.outcome INTO STRICT outcome FROM airlock.external_effect_ledger l WHERE key='send:${id}';
      IF NEW."status" = 'sent' AND outcome->>'kind' = 'done' AND (${guard}) IS TRUE THEN
        RETURN NEW;
      END IF;
      IF NEW."status" = 'sent' AND outcome->>'kind' = 'done' AND (outcome->'data'->>'mode' = 'fast') IS TRUE THEN
        RETURN NEW;
      END IF;
      IF NEW."status" = 'sent' AND outcome->>'kind' = 'done' THEN
        RETURN NEW;
      END IF;
    END IF;
    RETURN NEW;
END $$;
			CREATE TRIGGER trg_notice_status_machine BEFORE UPDATE ON notice FOR EACH ROW EXECUTE FUNCTION settle();
		`));
		const machine = {
			name: "Notice", entity: "notice", field: "status", initial: "pending",
			states: {
				pending: { invoke: { src: "send", onDone: [
					{ target: "sent", guard },
					{ target: "sent", guard: "outcome->'data'->>'mode' = 'fast'" }, "sent",
				], onError: "failed" } },
				sent: { type: "final" }, failed: { type: "final" },
			},
		};
		const notice = { table: "notice", fields: [
			{ name: "id", pk: true, type: "uuid" }, { name: "status" },
			{ name: "topic", required: true }, { name: "sent_at", required: true, type: "timestamp" },
		] };
		const send = {
			table: "notice", field: "status", state: "pending", onDone: "sent", onError: "failed",
			row: ["id"], key: ["id"], idempotent: true, attempts: 3, handler: "send.js",
		};
		const run = (source?: Awaited<ReturnType<typeof coverRow>>) =>
			coverRow(db, machine, { notice }, "fixture", source, "seed", true, [], undefined, null, undefined, undefined, !source, { send });
		const report = await run();
		assertEquals(report.roots[0].coverage.failures, []);
		assertEquals(report.covered, ['["pending","invoke:done",0]', '["pending","invoke:done",1]', '["pending","invoke:done",2]', '["pending","invoke:error",0]']);
		const probes = report.roots[0].coverage.cases.flatMap(c => c.steps).filter(s => s.stimulus.newerSibling);
		assertEquals(probes.map(s => s.outcome.trace[0].index), [0]);
		assertEquals(await db.use(async d => (await d.query("SELECT * FROM notice")).rows.length), 1);
		const replay = await run(report);
		assertEquals(replay.roots[0].coverage.failures, []);
		assertEquals(replay.covered, report.covered);
	} finally {
		await db.close();
	}
});

Deno.test("a fact-only chart replays a generated root and credits only the branch dispatched", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use(d => d.exec(`
			CREATE SCHEMA machine_test;
			CREATE TABLE machine_test.cortex_trace (
				id serial, relation text, field text, row_key jsonb, state text, key text, index int, target text
			);
			CREATE TABLE notice(id text PRIMARY KEY, status text);
			CREATE FUNCTION machine_test.seed_notice() RETURNS void LANGUAGE sql AS $$
				INSERT INTO notice VALUES ('n1','waiting')
			$$;
			CREATE FUNCTION check_notice() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RETURN NEW; END $$;
			CREATE TRIGGER trg_notice_status_machine BEFORE UPDATE ON notice FOR EACH ROW EXECUTE FUNCTION check_notice();
			CREATE SCHEMA cortex_runtime;
			CREATE FUNCTION cortex_runtime.dispatch_notice(text,text,jsonb) RETURNS void LANGUAGE plpgsql AS $$
			BEGIN
				IF $1 = 'n1' AND $2 = 'facts.sent' AND $3->>'mode' = 'fast' THEN
					UPDATE notice SET status='sent' WHERE id=$1;
					INSERT INTO machine_test.cortex_trace (relation,field,row_key,state,key,index,target)
					VALUES ('notice','status',to_jsonb($1),'waiting',$2,0,'sent');
				END IF;
			END $$;
		`));
		const machine = {
			name: "Notice", entity: "notice", field: "status", initial: "waiting",
			cortex: { id: "notice", sourceEvents: ["facts.sent"] },
			states: {
				waiting: { on: { "facts.sent": [
					{ target: "sent", guard: "cortex_payload->>'mode' = 'fast'" },
					{ target: "sent", guard: "cortex_payload->>'mode' = 'slow'" },
				] } },
				sent: { type: "final" },
			},
		};
		const notice = { table: "notice", fields: [{ name: "id", pk: true }, { name: "status" }] };
		const run = (source?: Awaited<ReturnType<typeof coverRow>>) =>
			coverRow(db, machine, { notice }, "fixture", source, "seed", true, [], undefined, null, undefined, undefined, !source);
		const report = await run();
		assertEquals(report.errors, []);
		assertEquals(report.roots[0].coverage.failures, []);
		assertEquals(report.covered, ['["waiting","facts.sent",0]']);
		assertEquals(report.gaps, ['["waiting","facts.sent",1]']);
		const replay = await run(report);
		assertEquals(replay.roots[0].coverage.failures, []);
		assertEquals(replay.covered, report.covered);
	} finally {
		await db.close();
	}
});
