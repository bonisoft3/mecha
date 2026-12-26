import assert from "node:assert/strict";
import {
	appPlan,
	exerciseScenario,
	planFrontier,
	readScenarios,
	type Scenario,
} from "./app-plan.ts";
import { corpusHost, type MachineSession, type TestCase } from "./cases.ts";

const path = Deno.env.get("MECHA_Z3_EXECUTABLE");
if (!path) throw Error("set MECHA_Z3_EXECUTABLE");
const executable = {
	path,
	version: "4.15.4",
};
Deno.test("exploration cannot crowd out a pinned failure or authored oracle", async () => {
	const work = [
		{ id: "mandatory", origin: "authored" as const, fuel: 3 },
		{ id: "pin", origin: "corpus" as const, fuel: 1 },
		...["a", "b", "c"].map((id) => ({
			id,
			origin: "generated" as const,
			optional: true,
			fuel: 2,
		})),
	];
	const run = (budget: number) =>
		planFrontier(work, "repeat", budget, executable);
	assert.deepEqual(
		(await run(0)).cases.filter((t) => t.selected).map((t) => t.id),
		["mandatory", "pin"],
	);
	const funded = await run(2);
	assert.deepEqual(funded, await run(2));
	assert.equal(funded.cases.filter((t) => t.selected).length, 3);
	assert.equal(funded.budget?.generatedFuel, 2);
	assert.equal(
		(await run(Number.MAX_SAFE_INTEGER)).cases.filter((t) => t.selected).length,
		5,
	);
	await assert.rejects(
		planFrontier([{ ...work[0], optional: true }], "bad"),
		/only generated/,
	);
});
const test: Scenario = {
	id: "close",
	host: "reducer",
	machine: "order",
	given: { phase: "open" },
	steps: [{
		input: { kind: "event", event: "close", payload: {} },
		expect: {
			kind: "accepted",
			observation: { phase: "closed", timers: [], state: { paid: true } },
		},
	}],
};
const initial = {
	phase: "open",
	state: { paid: true },
	timers: [],
	environment: { viewers: [] },
};
function root(paid = true) {
	let closes = 0;
	const session: MachineSession = {
		async observe() {
			return initial;
		},
		async step() {
			return {
				kind: "accepted",
				trace: [],
				observation: {
					...initial,
					phase: "closed",
					state: { paid, other: 42 },
				},
			};
		},
		async fork() {
			return session;
		},
		async close() {
			closes++;
		},
	};
	return { session, closes: () => closes };
}
Deno.test("partial observations check business state and release failed forks", async () => {
	const bad = root(false);
	await assert.rejects(
		exerciseScenario(test, bad.session, "code"),
		/close step 1/,
	);
	assert.equal(bad.closes(), 1);
	const t = await exerciseScenario(test, root().session, "code");
	assert.equal(corpusHost(t), "reducer");
	assert.equal(
		corpusHost({ ...t, initial: { ...initial, environment: { actors: [] } } }),
		"sql",
	);
	assert.equal(
		corpusHost({ ...t, screen: { name: "x", region: "#y", field: "z" } }),
		"screen",
	);
});
Deno.test("SQL scenarios match partial rows and retain exact row text for replay", async () => {
	const row = '{"plan":{"reply":"Olá","other":42},"paid":true}';
	const sql = { ...test, host: "sql" as const, given: { state: { paid: true } } };
	const session = {
		...root().session,
		async observe() { return { ...initial, state: row }; },
		async step() {
			const result = await root().session.step(test.steps[0].input);
			return { ...result, observation: { ...result.observation, state: row } };
		},
	};
	const run = (state: unknown) => exerciseScenario({
		...sql, steps: [{ ...test.steps[0], expect: {
			kind: "accepted", observation: { ...initial, phase: "closed", state },
		} }],
	}, session, "code");
	const receipt = await run({ plan: { reply: "Olá" } });
	assert.equal(receipt.initial.state, row);
	assert.equal(receipt.steps[0].outcome.observation.state, row);
	await run(row);
	await assert.rejects(run({ plan: { reply: "wrong" } }), /close step 1/);
	await assert.rejects(run({ missing: null }), /close step 1/);
	await assert.rejects(exerciseScenario(test, session, "code"), /step 1/);
});

Deno.test("a mandatory scenario needs a matching real root and a unique id", async () => {
	const app = await Deno.makeTempDir();
	try {
		await Deno.mkdir(app + "/tests");
		const write = (tests: unknown[]) =>
			Deno.writeTextFile(
				app + "/tests/machine-scenarios.json",
				JSON.stringify(tests),
			);
		await write([test, test]);
		await assert.rejects(readScenarios(app), /duplicate/);
		await write([test]);
		await assert.rejects(
			appPlan(app, "reducer", [], [], []),
			/unknown reducer/,
		);
		const pin: TestCase = {
			version: 1,
			machine: "order",
			code: "old",
			initial,
			steps: [],
		};
		const battery = await appPlan(
			app,
			"reducer",
			["order"],
			[pin],
			[],
			"repeat",
			executable,
		);
		assert.throws(() => battery.finish(), /close/);
		const r = root();
		await battery.root("order", r.session, "code");
		await battery.root("order", r.session, "code");
		assert.equal(r.closes(), 1);
		assert.equal(battery.finish().scenarios.close.steps.length, 1);
		assert.deepEqual(battery.corpus, [pin]);

		await write([
			{ ...test, host: "sql" },
			{
				...test,
				id: "not-on-sql",
				host: "reducer",
				machine: "order",
				steps: [{
					input: { kind: "event", event: "invoke:error", payload: {} },
					expect: { kind: "accepted" },
				}],
			},
			{
				...test,
				id: "confirm-payment",
				host: "sql",
				machine: "payment",
				steps: [...test.steps, {
					input: { kind: "event", event: "invoke:done", payload: {} },
					expect: { kind: "accepted" },
				}],
			},
		]);
		const sql = await appPlan(
			app,
			"sql",
			["payment", "order"],
			[],
			[],
			"repeat",
			executable,
		);
		assert.deepEqual([...sql.invocations], ["payment"]);
	} finally {
		await Deno.remove(app, { recursive: true });
	}
});

Deno.test("a discovered throw retains the original history and a smaller reproducer", async () => {
	const { minimizeFailures } = await import("./cases.ts");
	const { session } = root();
	const step = session.step;
	const stimulus = { kind: "event" as const, event: "fail", payload: {} };
	const input = test.steps[0].input;
	const trace = [{ stimulus: input, outcome: await step(input) }];
	session.step = async (s) => {
		if (s.event === "fail") throw Error("regression");
		return step(s);
	};
	const coverage: import("./cases.ts").Coverage = {
		declared: [],
		covered: [],
		gaps: [],
		cases: [],
		attempts: 2,
		failures: [{ trace, stimulus, error: "Error: regression" }],
	};
	await minimizeFailures(session, coverage);
	assert.deepEqual(coverage.failures[0].minimized, []);
	assert.equal(coverage.failures[0].trace.length, 1);
});

Deno.test("planFrontier and selectBoundaries validate inputs before solver-free fast paths", async () => {
	const { selectBoundaries } = await import("./boundary-pairs.ts");
	const missingSolver = { path: "/missing/z3", version: "4.15.4" };
	await assert.rejects(
		() => planFrontier([], "s", -1, missingSolver),
		/generated fuel budget/,
	);
	await assert.rejects(
		() => planFrontier([], "s", 1.5, missingSolver),
		/generated fuel budget/,
	);
	await assert.rejects(
		() => planFrontier([{ id: "", origin: "authored", fuel: 1 }], "s", 10, missingSolver),
		/case identity/,
	);
	await assert.rejects(
		() => planFrontier([{ id: "a", origin: "authored", fuel: -1 }], "s", 10, missingSolver),
		/step fuel/,
	);
	await assert.rejects(
		() => planFrontier([{ id: "a", origin: "generated", optional: true, fuel: 1.5 }], "s", 10, missingSolver),
		/step fuel/,
	);
	await assert.rejects(
		() =>
			planFrontier([
				{ id: "a", origin: "authored", fuel: 1 },
				{ id: "a", origin: "authored", fuel: 1 },
			], "s", 10, missingSolver),
		/duplicate battery case/,
	);
	await assert.rejects(
		() =>
			planFrontier([
				{ id: "a", origin: "authored", fuel: Number.MAX_SAFE_INTEGER },
				{ id: "b", origin: "authored", fuel: 1 },
			], "s", 0, missingSolver),
		/aggregate fuel/,
	);
	await assert.rejects(
		() =>
			selectBoundaries([
				{ id: "a", fuel: -1 },
				{ id: "b", fuel: 1 },
			], { remaining: 10, seed: "s", executable: missingSolver }),
		/step fuel/,
	);
	await assert.rejects(
		() =>
			selectBoundaries([
				{ id: "a", fuel: 1 },
				{ id: "a", fuel: 1 },
			], { remaining: 10, seed: "s", executable: missingSolver }),
		/duplicate battery case/,
	);
	const picked = await selectBoundaries([
		{ id: "a", fuel: 2 },
		{ id: "b", fuel: 3 },
	], { remaining: 10, seed: "s", executable: missingSolver });
	assert.deepEqual([...picked], ["a", "b"]);
});
