import {
	casePlanInput,
	type CasePlanOptions,
	planCases,
} from "./case-planning.ts";
type CortexStep =
	& { id: string }
	& ({ sql: string } | { effect: string } | {
		provider: { maxPasses: number; maxDispatches: number };
	});
type CortexCase = {
	id: string;
	seed: readonly CortexStep[];
	steps: readonly CortexStep[];
	requires: readonly unknown[];
	assertions: readonly { id: string }[];
};

export function cortexStepFuel(step: CortexCase["steps"][number]): number {
	if ("sql" in step) return 1;
	if ("provider" in step) {
		const { maxPasses, maxDispatches } = step.provider;
		if (
			!Number.isSafeInteger(maxPasses) || maxPasses < 1 ||
			!Number.isSafeInteger(maxDispatches) || maxDispatches < 1
		) throw new Error(`${step.id}: provider work needs finite positive bounds`);
		return maxPasses + 4 * maxDispatches;
	}
	return 4;
}

export type { ExecutionSolverProvenance as CortexSolverProvenance } from "./solver-execution-planner.ts";
export type CortexPlanOptions = CasePlanOptions;

function planningCase(test: CortexCase) {
	return {
		id: test.id,
		steps: [...test.seed, ...test.steps].map((step) => ({
			key: JSON.stringify(step),
			fuel: cortexStepFuel(step),
		})),
		traces: test.requires.map((trace) => JSON.stringify(trace)),
		oracles: test.assertions.map((oracle) => oracle.id),
	};
}

export function cortexPlanInput(
	candidates: readonly CortexCase[],
	workers: number,
	options: CortexPlanOptions = {},
) {
	return casePlanInput(candidates.map(planningCase), workers, options);
}

export function planCortexCases(
	candidates: readonly CortexCase[],
	workers: number,
	options: CortexPlanOptions = {},
) {
	return planCases(candidates.map(planningCase), workers, {
		native: { environment: "CORTEX_Z3_EXECUTABLE", version: "4.15.4" },
		...options,
	});
}
