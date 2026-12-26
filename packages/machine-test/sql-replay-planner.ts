import {
	arrowId,
	canonicalEqual,
	corpusHost,
	corpusKey,
	type EventCases,
	type ReplayPlanner,
	type TestCase,
} from "./cases.ts";
import type { CompiledCase } from "./execution-planner.ts";
import {
	planSolverExecution,
	type SolverExecutionOptions,
} from "./solver-execution-planner.ts";

export function verifySqlReplayCorpus(
	corpus: readonly TestCase[],
	reports: readonly {
		machine: string;
		roots: readonly { coverage: { cases: readonly TestCase[] } }[];
	}[],
): void {
	const pins = new Map<string, TestCase>();
	const machines = new Set<string>();
	for (const pin of corpus) {
		if (corpusHost(pin) !== "sql") continue;
		if (pin.version !== 1) {
			throw Error(`unsupported corpus version ${pin.version}`);
		}
		const key = corpusKey(pin);
		const previous = pins.get(key);
		if (previous && !canonicalEqual(previous.steps, pin.steps)) {
			throw Error(`conflicting pinned SQL history for ${pin.machine}`);
		}
		pins.set(key, pin);
		machines.add(pin.machine);
	}
	if (!pins.size) return;
	const found = new Set<string>();
	for (const report of reports) {
		if (!machines.has(report.machine)) continue;
		for (const root of report.roots) {
			for (const test of root.coverage.cases) {
				const key = corpusKey(test);
				const pin = pins.get(key);
				if (!pin) continue;
				if (!canonicalEqual(test.steps, pin.steps)) {
					throw Error(
						`SQL replay source differs from a pinned observation for ${report.machine}`,
					);
				}
				found.add(key);
			}
		}
	}
	for (const [key, pin] of pins) {
		if (!found.has(key)) {
			throw Error(
				`SQL replay source is missing a pinned history for ${pin.machine}`,
			);
		}
	}
}

export function sqlReplayPlanner(
	corpus: readonly TestCase[],
	authored: EventCases = {},
	options: Pick<SolverExecutionOptions, "executable"> = {},
): ReplayPlanner {
	const pinned = new Set(corpus.map(corpusKey));
	return async (declared, cases) => {
		const arrows = new Set(declared);
		const candidates = new Map<string, CompiledCase>();
		const obligations = new Set<string>();
		for (const [i, test] of cases.entries()) {
			const covers = new Set<string>();
			if (!test.steps.length) covers.add(`initial:${i}`);
			for (const { stimulus, outcome } of test.steps) {
				// Both sides of a clock boundary matter even when they take the same arrow.
				if (stimulus.at !== undefined) covers.add(`clock:${i}`);
				if (outcome.kind === "rejected" && outcome.trace.length) {
					throw Error(
						`SQL replay case ${i}: refused step reported committed arrows`,
					);
				}
				for (const trace of outcome.trace) {
					const arrow = arrowId(trace);
					if (!arrows.has(arrow)) {
						throw Error(`SQL replay case ${i}: undeclared arrow ${arrow}`);
					}
					covers.add(`arrow:${arrow}`);
				}
				if (outcome.kind === "rejected") {
					covers.add(`rejected:${outcome.reason ?? ""}`);
				} else if (!outcome.trace.length) {
					covers.add(
						JSON.stringify(["untraced", stimulus.kind, stimulus.event]),
					);
				}
				if (
					stimulus.kind === "event" &&
					authored[stimulus.event]?.some((payload) =>
						canonicalEqual(payload, stimulus.payload)
					)
				) {
					covers.add(`authored:${i}`);
				}
			}
			if (pinned.size && pinned.has(corpusKey(test))) covers.add(`corpus:${i}`);
			for (const obligation of covers) obligations.add(obligation);
			const signature = JSON.stringify([...covers].sort());
			// A SQL replay forks from the root for each witness. Equivalent coverage
			// costs one fork plus its deliveries and cannot share a live prefix.
			const deliveries = test.steps.length;
			const previous = candidates.get(signature);
			if (!previous || deliveries < previous.steps[0].fuel) {
				const id = String(i);
				candidates.set(signature, {
					id,
					steps: [{ key: id, fuel: deliveries }],
					covers: [...covers],
					checkFuel: 0,
				});
			}
		}
		const compiled = [...candidates.values()];
		const plan = await planSolverExecution({
			cases: compiled,
			obligations: [...obligations].map((id) => ({
				id,
				weight: 1,
				required: true,
			})),
			resources: {
				openFuel: 1,
				checkpointFuel: 0,
				checkpointSize: 1,
				storageBudget: 0,
			},
			workers: 1,
			fuelBudget: compiled.reduce(
				(total, test) => total + 1 + test.steps[0].fuel,
				0,
			),
			objective: "fuel",
		}, options);
		if (plan.status !== "sat") {
			throw Error(`native SQL replay planning ${plan.status}`);
		}
		return {
			indices: plan.cases.map(Number),
			solver: plan.solver.version,
			fuel: plan.fuel,
		};
	};
}
