import type { ExecutionPlanInput, ExecutionStep } from "./execution-planner.ts";
import {
	planSolverExecution,
	type SolverExecutionOptions,
} from "./solver-execution-planner.ts";

export type PlanningCase = {
	id: string;
	steps: readonly ExecutionStep[];
	traces: readonly string[];
	oracles: readonly string[];
};

export type CasePlanOptions = SolverExecutionOptions & {
	fuelBudget?: number;
	requiredCases?: readonly string[];
	storageBudget?: number;
};

export function casePlanInput(
	candidates: readonly PlanningCase[],
	workers: number,
	options: CasePlanOptions = {},
): ExecutionPlanInput {
	if (options.generatedFuelBudget !== undefined) {
		if (options.fuelBudget !== undefined) {
			throw Error(
				"generated fuel budget and total fuel budget are mutually exclusive",
			);
		}
		if (
			!Number.isSafeInteger(options.generatedFuelBudget) ||
			options.generatedFuelBudget < 0
		) {
			throw Error("invalid generated fuel budget");
		}
	}
	const ids = new Set(candidates.map((test) => test.id));
	const required = new Set(options.requiredCases ?? ids);
	for (const id of required) {
		if (!ids.has(id)) throw Error(`unknown required case ${id}`);
	}
	const resources = {
		openFuel: 20,
		checkpointFuel: 1,
		checkpointSize: 1,
		storageBudget: options.storageBudget ?? 64,
	};
	const obligations = new Map<
		string,
		ExecutionPlanInput["obligations"][number]
	>();
	const cases = candidates.map((test) => {
		const own = `case:${test.id}`;
		const traces = test.traces.map((trace) => `trace:${trace}`);
		const oracles = test.oracles.map((oracle) => `oracle:${test.id}:${oracle}`);
		obligations.set(own, {
			id: own,
			weight: 1,
			required: required.has(test.id),
		});
		for (const id of traces) {
			obligations.set(id, { id, weight: 8, required: false });
		}
		for (const id of oracles) {
			obligations.set(id, { id, weight: 1, required: required.has(test.id) });
		}
		return {
			id: test.id,
			steps: test.steps,
			covers: [own, ...traces, ...oracles],
			checkFuel: oracles.length + traces.length,
		};
	});
	return {
		cases,
		obligations: [...obligations.values()],
		resources,
		workers,
		objective: "fuel",
		...(options.generatedFuelBudget !== undefined
			? { requiredCases: [...required] }
			: {}),
		fuelBudget: options.fuelBudget ?? cases.reduce(
			(sum, test) =>
				sum + resources.openFuel + test.checkFuel +
				test.steps.reduce((n, step) => n + step.fuel, 0),
			0,
		),
	};
}

export async function planCases(
	candidates: readonly PlanningCase[],
	workers: number,
	options: CasePlanOptions = {},
) {
	const input = casePlanInput(candidates, workers, options);
	const { fuelBudget, ...problem } = input;
	const request = options.generatedFuelBudget === undefined
		? { ...problem, fuelBudget }
		: problem;
	const plan = await planSolverExecution(request, options);
	if (plan.status !== "sat") {
		throw Error(`case planning failed: ${plan.status}`);
	}
	return {
		input: plan.budget
			? {
				...input,
				fuelBudget: plan.budget.mandatoryFuel + plan.budget.generatedFuelBudget,
			}
			: input,
		plan,
	};
}
