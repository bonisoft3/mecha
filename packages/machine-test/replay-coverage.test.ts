import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { type AppReducer, type Artifact, coverAppReducer } from "./app.ts";
import { coverSqlReducer } from "./app-sql.ts";
import {
	type Coverage,
	coverFromCases,
	firstDifference,
	type Reducer,
	replayCoverage,
	replayReducerCases,
	selectReplayCases,
	type TestCase,
} from "./cases.ts";
import { parseReportJson, reportJson } from "./history.ts";
import { ReducerSession } from "./reducer-session.ts";
import { ForkableDatabase } from "./snapshot.ts";
import { dirtyTrackerSql, observeTables } from "./sql.ts";

const SPEC: Reducer = {
	name: "counter",
	fuel: 1000,
	initial: "idle",
	initialize: { input: { type: "object", fields: {} } },
	state: {
		type: "object",
		fields: { phase: { type: "string", maxLength: 8 } },
	},
	events: {
		go: { tier: "mecha", payload: { type: "object", fields: {} } },
	},
	states: {
		idle: {
			final: false,
			on: { go: { target: "done", reduce: "go" } },
		},
		done: { final: true, on: {} },
	},
};

function execute(stepFn: (input: { phase?: string; event?: string }) => unknown) {
	return (input: unknown) => {
		const req = input as { state?: { phase: string }; event?: { kind: string } | null };
		if (!req.event) {
			return Promise.resolve({ kind: "accepted", state: { phase: "idle" }, trace: [] });
		}
		const state = req.state ?? { phase: "idle" };
		return Promise.resolve(stepFn({ phase: state.phase, event: req.event.kind }));
	};
}

Deno.test("reducer verification shares prefixes without masking conflicting outcomes", async () => {
	let calls = 0;
	const exec = execute(({ phase }) => {
		calls++;
		return { kind: "accepted", state: { phase: phase + "!" }, trace: [] };
	});
	const identity = { machine: SPEC.name, code: "c1" };
	const root = await ReducerSession.initialize(SPEC, exec, {});
	const recording = await root.fork();
	try {
		const initial = await root.observe();
		const stimulus = { kind: "event" as const, event: "go", payload: {} };
		const prefix = { stimulus, outcome: await recording.step(stimulus) };
		const suffix = { stimulus, outcome: await recording.step(stimulus) };
		const test: TestCase = { version: 1, ...identity, initial, steps: [prefix, suffix] };
		const branch = structuredClone(test);
		branch.steps[1].stimulus = { ...stimulus, payload: { other: true } };
		calls = 0;
		await replayReducerCases(root, [test, branch, structuredClone(test), { ...test, steps: [prefix] }], identity);
		assertEquals(calls, 3);
		const conflict = structuredClone(test);
		conflict.steps[1].outcome = prefix.outcome;
		await assertRejects(() => replayReducerCases(root, [test, conflict], identity), Error, "diverged at step 1");
		const empty = { ...test, steps: [] };
		await assertRejects(
			() => replayReducerCases(root, [test, { ...empty, code: "other" }], identity),
			Error, "code identity differs",
		);
		await assertRejects(
			() => replayReducerCases(root, [{ ...empty, initial: { ...initial, phase: "other" } }], identity),
			Error, "initial observation differs",
		);
		assertEquals(await root.observe(), initial);
	} finally {
		await recording.close();
		await root.close();
	}
});

Deno.test("replayCoverage verifies 0-case roots and matching multi-step cases", async () => {
	const exec = execute(({ phase }) =>
		phase === "idle"
			? {
				kind: "accepted",
				state: { phase: "done" },
				trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
			}
			: { kind: "rejected", reason: "done" }
	);
	const root = await ReducerSession.initialize(SPEC, exec, {});
	try {
		const empty = await replayCoverage(SPEC, root, [], { machine: "counter", code: "c1" });
		assertEquals(empty.covered, []);
		assertEquals(empty.failures, []);
		assertEquals(empty.attempts, 0);

		const initial = await root.observe();
		const fork = await root.fork();
		try {
			const stepOutcome = await fork.step({ kind: "event", event: "go", payload: {} });
			const report = await replayCoverage(SPEC, root, [{
				version: 1,
				machine: "counter",
				code: "c1",
				initial,
				steps: [{ stimulus: { kind: "event", event: "go", payload: {} }, outcome: stepOutcome }],
			}], { machine: "counter", code: "c1" });
			assertEquals(report.attempts, 1);
			assertEquals(report.failures, []);
			assertEquals(report.covered, ['["idle","go",0]']);
			assertEquals(report.gaps, []);
			const roundTripped = parseReportJson<{ coverage: Coverage }>(reportJson({ coverage: report }));
			assertEquals(roundTripped.coverage.cases.length, 1);
			const replayed = await replayCoverage(SPEC, root, roundTripped.coverage.cases, { machine: "counter", code: "c1" });
			assertEquals(replayed.attempts, 1);
			assertEquals(replayed.failures, []);
			assertEquals(replayed.covered, ['["idle","go",0]']);
			assertEquals(replayed.gaps, []);
		} finally {
			await fork.close();
		}
	} finally {
		await root.close();
	}
});

Deno.test("replayCoverage records step divergence instead of passing silently", async () => {
	const goodExec = execute(() => ({
		kind: "accepted",
		state: { phase: "done" },
		trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
	}));
	const goodRoot = await ReducerSession.initialize(SPEC, goodExec, {});
	const initial = await goodRoot.observe();
	const fork = await goodRoot.fork();
	const stepOutcome = await fork.step({ kind: "event", event: "go", payload: {} });
	await fork.close();
	await goodRoot.close();

	const divergedExec = execute(() => ({ kind: "rejected", reason: "diverged" }));
	const badRoot = await ReducerSession.initialize(SPEC, divergedExec, {});
	try {
		const report = await replayCoverage(SPEC, badRoot, [{
			version: 1,
			machine: "counter",
			code: "c1",
			initial,
			steps: [{ stimulus: { kind: "event", event: "go", payload: {} }, outcome: stepOutcome }],
		}], { machine: "counter", code: "c1" });
		assertEquals(report.attempts, 1);
		assertEquals(report.covered, []);
		assertEquals(report.failures.length, 1);
		assertEquals(report.failures[0].trace.length, 0);
		assertEquals(report.failures[0].stimulus, { kind: "event", event: "go", payload: {} });
		assertEquals(report.failures[0].error.includes("replay diverged at step 0 at $."), true);
	} finally {
		await badRoot.close();
	}
});

Deno.test("selectReplayCases minimizes redundant tips while keeping arrow and rejection coverage", () => {
	const spec: Reducer = {
		...SPEC,
		events: {
			step1: { tier: "mecha", payload: { type: "object", fields: {} } },
			step2: { tier: "mecha", payload: { type: "object", fields: {} } },
		},
		states: {
			idle: {
				final: false,
				on: {
					step1: { target: "mid", reduce: "step1" },
				},
			},
			mid: {
				final: false,
				on: {
					step2: { target: "done", reduce: "step2" },
				},
			},
			done: { final: true, on: {} },
		},
	};
	const step1Trace = { state: "idle", key: "step1", index: 0, from: "idle", to: "mid" };
	const step2Trace = { state: "mid", key: "step2", index: 0, from: "mid", to: "done" };
	const obs = (phase: string) => ({ phase, state: { phase }, timers: [] });
	const makeCase = (
		steps: TestCase["steps"],
	): TestCase => ({
		version: 1,
		machine: "counter",
		code: "c1",
		initial: obs("idle"),
		steps,
	});
	const acc1 = {
		stimulus: { kind: "event" as const, event: "step1", payload: {} },
		outcome: { kind: "accepted" as const, observation: obs("mid"), trace: [step1Trace] },
	};
	const acc2 = {
		stimulus: { kind: "event" as const, event: "step2", payload: {} },
		outcome: { kind: "accepted" as const, observation: obs("done"), trace: [step2Trace] },
	};
	const rejAShort = {
		stimulus: { kind: "event" as const, event: "step2", payload: {} },
		outcome: { kind: "rejected" as const, reason: "wrong phase", observation: obs("idle"), trace: [] },
	};
	const rejALong = {
		stimulus: { kind: "event" as const, event: "step2", payload: {} },
		outcome: { kind: "rejected" as const, reason: "wrong phase", observation: obs("mid"), trace: [] },
	};
	const rejB = {
		stimulus: { kind: "event" as const, event: "step1", payload: {} },
		outcome: { kind: "rejected" as const, reason: "already done", observation: obs("done"), trace: [] },
	};

	const c0Subset = makeCase([acc1]);
	const c1Superset = makeCase([acc1, acc2]);
	const c2LongRejA = makeCase([acc1, rejALong]);
	const c3ShortRejA = makeCase([rejAShort]);
	const c4RejB = makeCase([acc1, acc2, rejB]);

	const selected = selectReplayCases(spec, [c0Subset, c1Superset, c2LongRejA, c3ShortRejA, c4RejB]);
	assertEquals(selected, [c1Superset, c3ShortRejA, c4RejB]);
});

Deno.test("ForkableDatabase.rollbackFork rolls back writes, failed savepoints, role, session GUCs and sequence state", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(
				"CREATE ROLE app_user NOLOGIN; CREATE TABLE items(id int PRIMARY KEY); CREATE TABLE seq_items(id int GENERATED ALWAYS AS IDENTITY, label text); CREATE SEQUENCE custom_seq START 1; SELECT setval('custom_seq', 100, false); GRANT INSERT ON items TO app_user; SET TIME ZONE 'UTC';",
			)
		);

		const first = await db.rollbackFork();
		try {
			await first.use((d) =>
				d.transaction(async (tx) => {
					await tx.exec("SET LOCAL ROLE app_user;");
					await tx.query("SELECT set_config('request.jwt.claims', $1, true)", ['{"sub":"u1"}']);
					await tx.exec("INSERT INTO items VALUES (1);");
				})
			);
			const seqFirst = await first.use((d) =>
				d.query<{ id: number }>("INSERT INTO seq_items(label) VALUES ('a') RETURNING id")
			);
			assertEquals(seqFirst.rows[0].id, 1);
			const customFirst = await first.use((d) =>
				d.query<{ v: string }>("SELECT nextval('custom_seq')::text AS v")
			);
			assertEquals(customFirst.rows[0].v, "100");
			const check = await first.use((d) =>
				d.query<{ u: string; c: string; tz: string; n: string }>(
					"SELECT current_user AS u, current_setting('request.jwt.claims', true) AS c, current_setting('TimeZone') AS tz, (SELECT count(*)::text FROM items) AS n",
				)
			);
			assertEquals(check.rows[0], { u: "postgres", c: "", tz: "UTC", n: "1" });

			let threw = false;
			try {
				await first.use((d) =>
					d.transaction(async (tx) => {
						await tx.exec("INSERT INTO items VALUES (2);");
						throw new Error("boom");
					})
				);
			} catch (error) {
				threw = String(error).includes("boom");
			}
			assertEquals(threw, true);
			const afterErr = await first.use((d) =>
				d.query<{ n: string }>("SELECT count(*)::text AS n FROM items")
			);
			assertEquals(afterErr.rows[0].n, "1");
		} finally {
			await first.close();
		}

		const second = await db.rollbackFork();
		try {
			const clean = await second.use((d) =>
				d.query<{ tz: string; n: string }>(
					"SELECT current_setting('TimeZone') AS tz, (SELECT count(*)::text FROM items) AS n",
				)
			);
			assertEquals(clean.rows[0], { tz: "UTC", n: "0" });
			const seqSecond = await second.use((d) =>
				d.query<{ id: number }>("INSERT INTO seq_items(label) VALUES ('b') RETURNING id")
			);
			assertEquals(seqSecond.rows[0].id, 1);
			const customSecond = await second.use((d) =>
				d.query<{ v: string }>("SELECT nextval('custom_seq')::text AS v")
			);
			assertEquals(customSecond.rows[0].v, "100");
		} finally {
			await second.close();
		}
	} finally {
		await db.close();
	}
});

Deno.test("coverFromCases re-records host observations and stops a sequence at clean rejection", async () => {
	const sourceExec = execute(({ phase }) =>
		phase === "idle"
			? {
				kind: "accepted",
				state: { phase: "done" },
				trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
			}
			: { kind: "rejected", reason: "done" }
	);
	const sourceRoot = await ReducerSession.initialize(SPEC, sourceExec, {});
	const sourceObs = await sourceRoot.observe();
	const sourceFork = await sourceRoot.fork();
	const step0 = await sourceFork.step({ kind: "event", event: "go", payload: {} });
	await sourceFork.close();
	await sourceRoot.close();

	// Target host rejects the first step so a 2-step seed stops after step 0 without throwing.
	const targetExec = execute(() => ({ kind: "rejected", reason: "blocked_on_host" }));
	const targetRoot = await ReducerSession.initialize(SPEC, targetExec, {});
	try {
		const twoStepSeed: TestCase = {
			version: 1,
			machine: "counter",
			code: "c1",
			initial: sourceObs,
			steps: [
				{ stimulus: { kind: "event", event: "go", payload: {} }, outcome: step0 },
				{ stimulus: { kind: "event", event: "go", payload: {} }, outcome: step0 },
			],
		};
		const seeded = await coverFromCases(SPEC, targetRoot, [twoStepSeed], {
			machine: "counter",
			code: "sql-code",
		});
		assertEquals(seeded.attempts, 1);
		assertEquals(seeded.failures, []);
		assertEquals(seeded.covered, []);
		assertEquals(seeded.cases.length, 1);
		assertEquals(seeded.cases[0].code, "sql-code");
		assertEquals(seeded.cases[0].steps.length, 1);
		assertEquals(seeded.cases[0].steps[0].outcome.kind, "rejected");
		assertEquals(seeded.cases[0].steps[0].outcome.reason, "blocked_on_host");
		assertEquals(seeded.gaps, [{
			arrow: '["idle","go",0]',
			reason: "rejected by host: blocked_on_host",
		}]);
	} finally {
		await targetRoot.close();
	}
});

Deno.test("coverFromCases retries an alternative seed case when the minimal case is rejected by host", async () => {
	const spec: Reducer = {
		...SPEC,
		events: {
			go: {
				tier: "mecha",
				payload: {
					type: "object",
					fields: { ok: { type: "boolean" } },
				},
			},
		},
	};
	const acceptedTrace = [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }];
	const obsIdle = { phase: "idle", state: { phase: "idle" }, timers: [] };
	const obsDone = { phase: "done", state: { phase: "done" }, timers: [] };
	const blockedShortest: TestCase = {
		version: 1,
		machine: "counter",
		code: "c1",
		initial: obsIdle,
		steps: [{
			stimulus: { kind: "event", event: "go", payload: { ok: false } },
			outcome: { kind: "accepted", trace: acceptedTrace, observation: obsDone },
		}],
	};
	const workingLonger: TestCase = {
		version: 1,
		machine: "counter",
		code: "c1",
		initial: obsIdle,
		steps: [
			{
				stimulus: { kind: "event", event: "go", payload: { ok: true } },
				outcome: { kind: "accepted", trace: acceptedTrace, observation: obsDone },
			},
			{
				stimulus: { kind: "event", event: "go", payload: { ok: true } },
				outcome: { kind: "rejected", reason: "done", trace: [], observation: obsDone },
			},
		],
	};

	const targetRoot = await ReducerSession.initialize(spec, (input) => {
		const req = input as { state?: { phase: string }; event?: { payload?: { ok?: boolean } } | null };
		if (!req.event) return Promise.resolve({ kind: "accepted", state: { phase: "idle" }, trace: [] });
		if (req.state?.phase === "idle" && req.event.payload?.ok) {
			return Promise.resolve({ kind: "accepted", state: { phase: "done" }, trace: acceptedTrace });
		}
		return Promise.resolve({ kind: "rejected", reason: req.state?.phase === "idle" ? "host_guard" : "done" });
	}, {});
	try {
		const seeded = await coverFromCases(spec, targetRoot, [blockedShortest, workingLonger], {
			machine: "counter",
			code: "sql-code",
		});
		assertEquals(seeded.attempts, 2);
		assertEquals(seeded.failures, []);
		assertEquals(seeded.covered, ['["idle","go",0]']);
		assertEquals(seeded.gaps, []);
	} finally {
		await targetRoot.close();
	}
});

Deno.test("coverFromCases fails loudly on contract violations and attributes thrown gap reasons", async () => {
	const obsIdle = { phase: "idle", state: { phase: "idle" }, timers: [] };
	const obsDone = { phase: "done", state: { phase: "done" }, timers: [] };
	const seedCase: TestCase = {
		version: 1,
		machine: "counter",
		code: "c1",
		initial: obsIdle,
		steps: [{
			stimulus: { kind: "event", event: "go", payload: {} },
			outcome: {
				kind: "accepted",
				trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
				observation: obsDone,
			},
		}],
	};

	const undeclaredRoot = await ReducerSession.initialize(
		SPEC,
		execute(() => ({
			kind: "accepted",
			state: { phase: "done" },
			trace: [{ state: "idle", key: "bogus", index: 0, from: "idle", to: "done" }],
		})),
		{},
	);
	try {
		const res = await coverFromCases(SPEC, undeclaredRoot, [seedCase], { machine: "counter", code: "sql" });
		assertEquals(res.failures.length, 1);
		assertEquals(res.failures[0].error.includes("host traced undeclared arrow"), true);
		assertEquals(res.gaps[0].reason.includes("host threw during execution:"), true);
	} finally {
		await undeclaredRoot.close();
	}

	const committedRefusalRoot = await ReducerSession.initialize(
		SPEC,
		execute(() => ({
			kind: "rejected",
			reason: "nope",
			trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
		})),
		{},
	);
	try {
		const res = await coverFromCases(SPEC, committedRefusalRoot, [seedCase], { machine: "counter", code: "sql" });
		assertEquals(res.failures.length, 1);
		assertEquals(res.failures[0].error, "refused step reported committed arrows");
	} finally {
		await committedRefusalRoot.close();
	}
});

Deno.test("replayCoverage records only the executed prefix in failure trace", async () => {
	const stepSpec: Reducer = {
		...SPEC,
		events: {
			go: { tier: "mecha", payload: { type: "object", fields: {} } },
			finish: { tier: "mecha", payload: { type: "object", fields: {} } },
		},
		states: {
			idle: { final: false, on: { go: { target: "mid", reduce: "go" } } },
			mid: { final: false, on: { finish: { target: "done", reduce: "finish" } } },
			done: { final: true, on: {} },
		},
	};
	const goodExec = execute(({ phase }) =>
		phase === "idle"
			? {
				kind: "accepted",
				state: { phase: "mid" },
				trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "mid" }],
			}
			: {
				kind: "accepted",
				state: { phase: "done" },
				trace: [{ state: "mid", key: "finish", index: 0, from: "mid", to: "done" }],
			}
	);
	const goodRoot = await ReducerSession.initialize(stepSpec, goodExec, {});
	const initial = await goodRoot.observe();
	const fork = await goodRoot.fork();
	const step0 = await fork.step({ kind: "event", event: "go", payload: {} });
	const step1 = await fork.step({ kind: "event", event: "finish", payload: {} });
	await fork.close();
	await goodRoot.close();

	const divergedRoot = await ReducerSession.initialize(
		stepSpec,
		execute(({ phase }) =>
			phase === "idle"
				? {
					kind: "accepted",
					state: { phase: "mid" },
					trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "mid" }],
				}
				: { kind: "rejected", reason: "diverged" }
		),
		{},
	);
	try {
		const report = await replayCoverage(stepSpec, divergedRoot, [{
			version: 1,
			machine: "counter",
			code: "c1",
			initial,
			steps: [
				{ stimulus: { kind: "event", event: "go", payload: {} }, outcome: step0 },
				{ stimulus: { kind: "event", event: "finish", payload: {} }, outcome: step1 },
			],
		}], { machine: "counter", code: "c1" });
		assertEquals(report.failures.length, 1);
		assertEquals(report.failures[0].trace.length, 1);
		assertEquals(report.failures[0].trace[0].stimulus, { kind: "event", event: "go", payload: {} });
		assertEquals(report.failures[0].stimulus, { kind: "event", event: "finish", payload: {} });
	} finally {
		await divergedRoot.close();
	}
});

Deno.test("coverSqlReducer preserves reducer discovery failures when seeded via execute", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(`
				CREATE SCHEMA hybrid_counter;
				CREATE TABLE hybrid_counter.instance (id uuid PRIMARY KEY, state jsonb NOT NULL, revision bigint NOT NULL);
				CREATE TABLE hybrid_counter.member (instance_id uuid NOT NULL, actor uuid NOT NULL, seat text NOT NULL);
				CREATE FUNCTION hybrid_counter.spawn(id uuid, payload jsonb, participants jsonb) RETURNS void LANGUAGE plpgsql AS $$
				BEGIN
					INSERT INTO hybrid_counter.instance VALUES (id, '{"phase":"idle"}'::jsonb, 0);
					INSERT INTO hybrid_counter.member VALUES (id, (participants->>'a')::uuid, 'a');
				END $$;
				CREATE FUNCTION hybrid_counter.engine(input jsonb) RETURNS jsonb LANGUAGE sql AS $$
					SELECT '{"kind":"accepted","state":{"phase":"done"},"trace":[{"state":"idle","key":"go","index":0,"from":"idle","to":"done"}]}'::jsonb
				$$;
				CREATE FUNCTION hybrid_counter.dispatch(id uuid, actor uuid, command text, request jsonb, tier text) RETURNS jsonb LANGUAGE plpgsql AS $$
				DECLARE answer jsonb;
				BEGIN
					answer := hybrid_counter.engine('{}'::jsonb);
					UPDATE hybrid_counter.instance SET state = answer->'state', revision = revision + 1 WHERE hybrid_counter.instance.id = dispatch.id;
					RETURN answer;
				END $$;
			`)
		);
		const appSpec: AppReducer = { ...SPEC, version: 1 };
		const artifact: Artifact = { source: "", engine: { sha256: "e1" } };
		const result = await coverSqlReducer(db, appSpec, artifact, {
			roots: [{ payload: {}, seats: ["a"] }],
			serverOnly: true,
			execute: (input) => {
				const req = input as { initialize?: boolean; event?: { kind: string } | null };
				if (req.initialize) return Promise.resolve({ state: { phase: "idle" } });
				throw new Error("reducer transition blew up");
			},
		});
		assertEquals(result.roots.length, 1);
		assertEquals(result.roots[0].coverage.failures.length >= 1, true);
		assertEquals(
			result.roots[0].coverage.failures.every((f) =>
				f.error.includes("reducer transition blew up")
			),
			true,
		);
	} finally {
		await db.close();
	}
});

Deno.test("dirtyTrackerSql scopes observeTables to modified tables and dependent views across rollbackForks", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(`
				CREATE TABLE base_items(id int PRIMARY KEY, label text);
				CREATE TABLE other_items(id int PRIMARY KEY);
				CREATE VIEW derived_items AS SELECT id, label FROM base_items;
				INSERT INTO base_items VALUES (1, 'seed');
			`)
		);
		await db.use((d) =>
			d.exec(dirtyTrackerSql(["base_items", "other_items", "derived_items"]))
		);

		assertEquals(
			await db.use((d) =>
				observeTables(d, ["base_items", "other_items", "derived_items"], { dirtyOnly: true })
			),
			{},
		);

		const first = await db.rollbackFork();
		try {
			await first.use((d) => d.exec("INSERT INTO base_items VALUES (2, 'added');"));
			const observed = await first.use((d) =>
				observeTables(d, ["base_items", "other_items", "derived_items"], { dirtyOnly: true })
			);
			assertEquals(Object.keys(observed).sort(), ["base_items", "derived_items"]);
			assertEquals(observed.base_items.length, 2);
			assertEquals(observed.derived_items.length, 2);
		} finally {
			await first.close();
		}

		assertEquals(
			await db.use((d) =>
				observeTables(d, ["base_items", "other_items", "derived_items"], { dirtyOnly: true })
			),
			{},
		);
	} finally {
		await db.close();
	}
});

Deno.test("coverSqlReducer reuses a matching seedReport without calling execute and rejects mismatched code", async () => {
	const db = await ForkableDatabase.create();
	try {
		await db.use((d) =>
			d.exec(`
				CREATE SCHEMA hybrid_counter;
				CREATE TABLE hybrid_counter.instance (id uuid PRIMARY KEY, state jsonb NOT NULL, revision bigint NOT NULL);
				CREATE TABLE hybrid_counter.member (instance_id uuid NOT NULL, actor uuid NOT NULL, seat text NOT NULL);
				CREATE FUNCTION hybrid_counter.spawn(id uuid, payload jsonb, participants jsonb) RETURNS void LANGUAGE plpgsql AS $$
				BEGIN
					INSERT INTO hybrid_counter.instance VALUES (id, '{"phase":"idle"}'::jsonb, 0);
					INSERT INTO hybrid_counter.member VALUES (id, (participants->>'a')::uuid, 'a');
				END $$;
				CREATE FUNCTION hybrid_counter.engine(input jsonb) RETURNS jsonb LANGUAGE sql AS $$
					SELECT '{"kind":"accepted","state":{"phase":"done"},"trace":[{"state":"idle","key":"go","index":0,"from":"idle","to":"done"}]}'::jsonb
				$$;
				CREATE FUNCTION hybrid_counter.dispatch(id uuid, actor uuid, command text, request jsonb, tier text) RETURNS jsonb LANGUAGE plpgsql AS $$
				DECLARE answer jsonb;
				BEGIN
					answer := hybrid_counter.engine('{}'::jsonb);
					UPDATE hybrid_counter.instance SET state = answer->'state', revision = revision + 1 WHERE hybrid_counter.instance.id = dispatch.id;
					RETURN answer;
				END $$;
			`)
		);
		const appSpec: AppReducer = { ...SPEC, version: 1 };
		const artifact: Artifact = { source: "", engine: { sha256: "e1" } };
		const seedReport = await coverAppReducer(appSpec, artifact, (input) => {
			const req = input as { initialize?: boolean; event?: { kind: string } | null };
			if (req.initialize) return Promise.resolve({ state: { phase: "idle" } });
			if (req.event?.kind === "go") {
				return Promise.resolve({
					kind: "accepted",
					state: { phase: "done" },
					trace: [{ state: "idle", key: "go", index: 0, from: "idle", to: "done" }],
				});
			}
			return Promise.resolve({ kind: "rejected", reason: "unexpected" });
		}, { roots: [{ payload: {}, seats: ["a"] }] });

		const result = await coverSqlReducer(db, appSpec, artifact, {
			seedReport,
			serverOnly: true,
			execute: () => {
				throw new Error("execute must not be called when seedReport is provided");
			},
		});
		assertEquals(result.errors, []);
		assertEquals(result.covered, seedReport.covered);
		assertEquals(result.gaps, []);
		assertEquals(result.roots.length, 1);

		await assertRejects(
			() => coverSqlReducer(db, appSpec, artifact, {
				seedReport: { ...seedReport, code: "stale" },
				serverOnly: true,
			}),
			Error,
			"seed report code mismatch",
		);
	} finally {
		await db.close();
	}
});

Deno.test("a refused replay names the first field that moved", () => {
	const recorded = { rows: { notification: [{ id: "a", created_at: "2026-12-20T20:01:07" }] }, phase: "done" };
	const replayed = { phase: "done", rows: { notification: [{ created_at: "2026-12-20T20:18:49", id: "a" }] } };
	assertEquals(
		firstDifference(recorded, replayed),
		'$.rows.notification[0].created_at: recorded "2026-12-20T20:01:07", replayed "2026-12-20T20:18:49"',
	);
	assertEquals(firstDifference(recorded, structuredClone(recorded)), undefined);
	assertEquals(firstDifference({ a: [1] }, { a: [1, 2] }), "$.a[1]: recorded undefined, replayed 2");
});
