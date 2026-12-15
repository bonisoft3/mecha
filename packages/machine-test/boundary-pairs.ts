import {
	canonicalEqual,
	type MachineSession,
	type Observation,
	type Outcome,
	type Stimulus,
	type TestCase,
} from "./cases.ts";
import { batterySeed } from "./seed.ts";
import { planSolverExecution, type SolverExecutionOptions } from "./solver-execution-planner.ts";
export type BoundaryResult = {
	id: string;
	fuel: number | null;
	status: "unreachable" | "unfunded" | "ran";
	cases?: TestCase[];
};

export type BoundaryOptions = {
	remaining: number;
	seed: string;
	executable?: SolverExecutionOptions["executable"];
};

export function boundaryBudget(
	fuel: number | string = Deno.env.get("MECHA_GENERATED_FUEL") ?? 4096,
	seed = batterySeed().seed,
) {
	const limit = fuel === "max" ? Number.MAX_SAFE_INTEGER : Number(fuel);
	if (!Number.isSafeInteger(limit) || limit < 0) throw Error("invalid generated fuel budget");
	return { fuel: limit, seed };
}

async function selectBoundaries(
	candidates: { id: string; fuel: number | null }[],
	{ remaining, seed, executable }: BoundaryOptions,
) {
	const eligible = candidates.filter((c) => c.fuel !== null && c.fuel <= remaining);
	const selected = new Set<string>();
	if (eligible.length) {
		const plan = await planSolverExecution({
			cases: eligible.map((c) => ({
				id: c.id,
				steps: [{ key: c.id, fuel: c.fuel! }],
				covers: [c.id],
				checkFuel: 0,
			})),
			obligations: eligible.map((c) => ({ id: c.id, weight: 1 })),
			resources: { openFuel: 0, checkpointFuel: 0, checkpointSize: 0, storageBudget: 0 },
			workers: 1,
		}, { seed, executable, generatedFuelBudget: remaining });
		if (plan.status !== "sat") throw Error(`boundary selection: ${plan.status}`);
		for (const id of plan.cases) selected.add(id);
	}
	return selected;
}

export type PairCandidate = {
	id: string;
	phase: string;
	prefix?: Stimulus[];
	inputs: [Stimulus, Stimulus];
};
export type PairSession = Pick<MachineSession, "observe" | "step" | "close"> & { code?: string };
export async function runBoundaryPairs<C extends PairCandidate>(
	machine: string,
	code: string,
	candidates: C[],
	open: () => Promise<PairSession>,
	options: BoundaryOptions,
	source?: BoundaryResult[],
	deliver: (
		candidate: C,
		session: PairSession,
		reached: Observation,
		stimulus: Stimulus,
		second: boolean,
	) => Promise<Outcome> = (_candidate, session, _reached, stimulus) => session.step(stimulus),
): Promise<BoundaryResult[]> {
	// Discovery and replay each open one session per neighbor and deliver its complete route.
	const priced = candidates.map((c) => ({ ...c, fuel: c.prefix ? 4 * (2 + c.prefix.length) : null }));
	const selected = source
		? new Set(source.filter((entry) => entry.status === "ran").map((entry) => entry.id))
		: await selectBoundaries(priced, options);
	const report: BoundaryResult[] = [];
	for (const candidate of priced) {
		const { id, prefix, fuel } = candidate;
		if (!prefix || !selected.has(id)) {
			report.push({ id, fuel, status: prefix ? "unfunded" : "unreachable" });
			continue;
		}
		if (fuel === null || fuel > options.remaining) throw Error(`${id}: boundary exceeds remaining fuel`);

		const cases: TestCase[] = [];
		const recorded = source?.find((entry) => entry.id === id);
		for (const [index, input] of candidate.inputs.entries()) {
			const stored = recorded?.cases?.[index];
			const inputs: Stimulus[] = [...prefix, input];
			const route = stored?.steps.map((step) => step.stimulus) ?? inputs;
			if (recorded && (!stored || !canonicalEqual(route, inputs))) throw Error(`${id}: replay inputs differ`);
			const session = await open();
			try {
				const initial = await session.observe();
				const identity = session.code ?? code;
				if (cases.length && (!canonicalEqual(cases[0].initial, initial) || cases[0].code !== identity)) {
					throw Error(`${id}: pair starts from different roots`);
				}
				if (stored && (!canonicalEqual(stored.initial, initial) || stored.code !== identity)) {
					throw Error(`${id}: replay root differs`);
				}
				const test: TestCase = { version: 1, machine, code: identity, initial, steps: [] };
				let reached = initial;
				for (const [i, stimulus] of route.entries()) {
					const last = i === prefix.length;
					if (last && reached.phase !== candidate.phase) {
						throw Error(`${id}: prefix reached ${reached.phase}`);
					}
					const outcome = last
						? await deliver(candidate, session, reached, stimulus, index === 1)
						: await session.step(stimulus);
					if (!last && outcome.kind !== "accepted") throw Error(`${id}: prefix refused`);
					if (stored && !canonicalEqual(outcome, stored.steps[i].outcome)) {
						throw Error(`${id}: replay diverged at step ${i}`);
					}
					test.steps.push({ stimulus, outcome });
					reached = outcome.observation;
				}
				cases.push(test);
			} finally {
				await session.close();
			}
		}
		options.remaining -= fuel;
		report.push({ id, fuel, status: "ran", cases });
	}
	if (source && !canonicalEqual(report, source)) {
		throw Error(`${machine}: boundary replay inventory differs`);
	}
	return report;
}
