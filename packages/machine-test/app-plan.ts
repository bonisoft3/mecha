import {
	planCoveredExecution,
	requireSatPlan,
	type SolverExecutionOptions,
} from "./solver-execution-planner.ts";
import { batterySeed } from "./seed.ts";
import {
	canonicalEqual,
	corpusHost,
	type MachineSession,
	type Observation,
	type Outcome,
	replay,
	type ScreenTarget as Screen,
	type Stimulus,
	type TestCase,
} from "./cases.ts";

type Work = {
	id: string;
	fuel: number;
	origin: "generated" | "authored" | "corpus";
	optional?: boolean;
};

// The next frontier depends on observations from this one. Independent forks
// cannot share a prefix, even when their input bytes happen to agree.
export async function planFrontier(
	work: Work[],
	seed: string,
	allowance = 0,
	executable?: SolverExecutionOptions["executable"],
) {
	if (!Number.isSafeInteger(allowance) || allowance < 0) {
		throw Error("invalid generated fuel budget");
	}
	const seen = new Set<string>();
	const requiredCases: string[] = [];
	let totalFuel = 0;
	let limit = 0;
	let mandatoryFuel = 0;
	for (const t of work) {
		if (typeof t.id !== "string" || !t.id.length) {
			throw Error("invalid case identity");
		}
		if (seen.has(t.id)) throw Error("duplicate battery case");
		seen.add(t.id);
		if (t.optional && t.origin !== "generated") {
			throw Error("only generated work may be optional");
		}
		if (!Number.isSafeInteger(t.fuel) || t.fuel < 0) {
			throw Error("invalid step fuel");
		}
		totalFuel += t.fuel;
		if (!Number.isSafeInteger(totalFuel)) {
			throw Error("invalid aggregate fuel");
		}
		if (t.optional) limit += t.fuel;
		else {
			mandatoryFuel += t.fuel;
			requiredCases.push(t.id);
		}
	}
	const budget = Math.min(limit, allowance);
	if (
		work.length === 0 ||
		requiredCases.length === work.length ||
		(budget === 0 && work.every((t) => !t.optional || t.fuel > 0)) ||
		limit <= allowance
	) {
		const pickAll = limit <= allowance;
		const generatedFuel = pickAll ? limit : 0;
		return {
			seed,
			solver: executable?.version ?? "4.15.4",
			budget: {
				mandatoryFuel,
				generatedFuel,
				totalFuel: mandatoryFuel + generatedFuel,
				generatedFuelBudget: budget,
			},
			cases: work.map((t) => ({ ...t, selected: pickAll || !t.optional })),
		};
	}
	const plan = requireSatPlan(
		await planCoveredExecution({
			cases: work.map((t) => ({
				id: t.id,
				steps: [{ key: t.id, fuel: t.fuel }],
				covers: [t.id],
				checkFuel: 0,
			})),
			resources: {
				openFuel: 0,
				checkpointFuel: 0,
				checkpointSize: 0,
				storageBudget: 0,
			},
			workers: 1,
			requiredCases,
		}, { seed, executable, generatedFuelBudget: budget }),
		"battery planning",
	);
	const selected = new Set(plan.cases);
	return {
		seed,
		solver: plan.solver.version,
		budget: plan.budget,
		cases: work.map((t) => ({ ...t, selected: selected.has(t.id) })),
	};
}

export type Scenario = {
	id: string;
	host: "reducer" | "sql" | "screen";
	machine: string;
	screen?: Screen;
	given: Partial<Observation>;
	steps: {
		input: Stimulus;
		expect: Partial<Outcome> & { kind: Outcome["kind"] };
	}[];
};
const named = (v: unknown) => typeof v === "string" && v.trim().length > 0;
const object = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v);
export async function readScenarios(app: string): Promise<Scenario[]> {
	const file = app + "/tests/machine-scenarios.json";
	let data: string;
	try {
		data = await Deno.readTextFile(file);
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) return [];
		throw error;
	}
	const tests: Scenario[] = JSON.parse(data);
	if (!Array.isArray(tests)) throw Error(file + ": expected an array");
	const ids = new Set<string>();
	for (const t of tests) {
		if (
			!named(t?.id) || ids.has(t.id) || !named(t.machine) ||
			!["reducer", "sql", "screen"].includes(t.host) ||
			(t.host === "screen"
				? !named(t.screen?.name) || !named(t.screen?.region) ||
					!named(t.screen?.field)
				: t.screen !== undefined) ||
			!object(t.given) || !Object.keys(t.given).length ||
			!Array.isArray(t.steps) || !t.steps.length ||
			t.steps.some((s) =>
				!named(s?.input?.event) || !["event", "timer"].includes(s.input.kind) ||
				(s.input.kind === "event" && !("payload" in s.input)) ||
				(t.host === "screen" && s.input.kind !== "event") ||
				!["accepted", "rejected"].includes(s.expect?.kind)
			)
		) throw Error(file + ": invalid or duplicate scenario " + t?.id);
		ids.add(t.id);
	}
	return tests;
}

function matches(value: unknown, expected: unknown): boolean {
	return object(expected)
		? object(value) &&
			Object.entries(expected).every(([k, v]) =>
				Object.hasOwn(value, k) && matches(value[k], v)
			)
		: canonicalEqual(value, expected);
}

// SQL row receipts keep PostgreSQL's JSON text for exact replay.
function forMatch(t: Scenario, actual: Observation, expected?: Partial<Observation>): Observation {
	if (t.host === "sql" && object(expected?.state) && typeof actual.state === "string") {
		return { ...actual, state: JSON.parse(actual.state) };
	}
	return actual;
}

type Session = Pick<MachineSession, "observe" | "step" | "close"> & {
	code?: string;
};
export async function exerciseScenario(
	t: Scenario,
	session: Session,
	code: string,
): Promise<TestCase> {
	try {
		const initial = await session.observe();
		if (!matches(forMatch(t, initial, t.given), t.given)) {
			throw Error(t.id + ": initial observation differs");
		}
		const result: TestCase = {
			version: 1,
			machine: t.machine,
			...(t.screen && { screen: t.screen }),
			code: session.code ?? code,
			initial,
			steps: [],
		};
		for (const [i, { input, expect }] of t.steps.entries()) {
			const outcome = await session.step(input);
			const observation = forMatch(t, outcome.observation, expect.observation);
			if (!matches({ ...outcome, observation }, expect)) {
				throw Error(
					`${t.id} step ${i + 1}: expected ${
						JSON.stringify(expect)
					}, observed ${JSON.stringify(outcome)}`,
				);
			}
			result.steps.push({ stimulus: input, outcome });
		}
		return result;
	} finally {
		await session.close();
	}
}

export async function appPlan<G extends { id: string }>(
	app: string,
	host: Scenario["host"],
	machines: string[],
	corpus: TestCase[],
	guards: G[],
	seed = batterySeed().seed,
	executable?: SolverExecutionOptions["executable"],
) {
	const scenarios = (await readScenarios(app)).filter((t) => t.host === host);
	const pins = corpus.filter((t) => corpusHost(t) === host);
	for (const t of [...pins, ...scenarios]) {
		if (host !== "screen" && !machines.includes(t.machine)) {
			throw Error(`unknown ${host} machine ${t.machine}`);
		}
	}
	const work: Work[] = [
		...machines.map((machine) => ({
			id: "tour:" + machine,
			origin: "generated" as const,
			fuel: 1,
		})),
		...guards.map((g) => ({
			id: "guard:" + g.id,
			origin: "authored" as const,
			fuel: 2,
		})),
		...pins.map((t, i) => ({
			id: "corpus:" + i,
			origin: "corpus" as const,
			fuel: 1 + t.steps.length,
		})),
		...scenarios.map((t) => ({
			id: "scenario:" + t.id,
			origin: "authored" as const,
			fuel: 1 + t.steps.length,
		})),
	];
	const plan = work.length
		? await planFrontier(work, seed, 0, executable)
		: { seed, cases: [] };
	const selected = new Set(
		plan.cases.filter((t) => t.selected).map((t) => t.id),
	);
	const pending = new Map(
		scenarios.filter((t) => selected.has("scenario:" + t.id)).map(
			(t) => [t.id, t],
		),
	);
	const evidence: Record<string, TestCase> = Object.create(null);
	const selectedPins = pins.filter((_, i) => selected.has("corpus:" + i));
	return {
		plan,
		machines: machines.filter((name) => selected.has("tour:" + name)),
		corpus: selectedPins,
		guards: guards.filter((g) => selected.has("guard:" + g.id)),
		invocations: new Set(
			[...pending.values()].filter((scenario) =>
				scenario.steps.some(({ input }) =>
					input.kind === "event" &&
					(input.event === "invoke:done" || input.event === "invoke:error")
				)
			).map((scenario) => scenario.machine),
		),
		pending: (machine: string) =>
			[...pending.values()].some((t) => t.machine === machine),
		async root(machine: string, root: MachineSession, code: string) {
			for (const t of pending.values()) {
				if (t.machine !== machine || !matches(forMatch(t, await root.observe(), t.given), t.given)) {
					continue;
				}
				evidence[t.id] = await exerciseScenario(t, await root.fork(), code);
				pending.delete(t.id);
			}
		},
		async screens(open: (screen: Screen) => Promise<Session>) {
			for (const test of selectedPins) {
				const session = await open(test.screen!);
				try {
					await replay(test, session, test);
				} finally {
					await session.close();
				}
			}
			for (const t of pending.values()) {
				evidence[t.id] = await exerciseScenario(t, await open(t.screen!), "");
				pending.delete(t.id);
			}
		},
		finish() {
			if (pending.size) {
				throw Error(
					"no matching root for mandatory scenarios: " +
						[...pending.keys()].join(", "),
				);
			}
			return { plan, scenarios: evidence };
		},
	};
}
export type AppPlan = Awaited<ReturnType<typeof appPlan>>;
