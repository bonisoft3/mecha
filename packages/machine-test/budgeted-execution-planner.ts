import {
	compileExecution,
	evaluateExecution,
	type ExecutionPlan,
	type ExecutionPlanInput,
} from "./execution-planner.ts";
import { deriveStream } from "./seed.ts";

export type BudgetedExecutionInput =
	& Omit<
		ExecutionPlanInput,
		"cases" | "fuelBudget" | "requiredCases" | "objective"
	>
	& {
		cases: readonly (ExecutionPlanInput["cases"][number] & {
			selection: "mandatory" | "budgeted";
		})[];
		generatedFuelBudget: number;
		budgetedPoolLimit?: number;
		seed?: string;
	};

export type ExecutionBudget = {
	mandatoryFuel: number;
	generatedFuel: number;
	totalFuel: number;
	generatedFuelBudget: number;
};

export type BudgetedExecutionPlan =
	| (Extract<ExecutionPlan, { status: "sat" }> & { budget: ExecutionBudget })
	| { status: "unsat" | "unknown"; phase: "mandatory" | "joint" };

function integer(value: number, name: string) {
	if (!Number.isSafeInteger(value) || value < 0) throw Error(`invalid ${name}`);
}

function verify(
	input: ExecutionPlanInput,
	plan: Extract<ExecutionPlan, { status: "sat" }>,
) {
	const evaluated = evaluateExecution(input, plan);
	if (!evaluated.feasible || evaluated.fuel !== plan.fuel) {
		throw Error("budgeted execution plan verification failed");
	}
}

export async function planBudgetedExecution(
	input: BudgetedExecutionInput,
	solve: (input: ExecutionPlanInput) => Promise<ExecutionPlan>,
): Promise<BudgetedExecutionPlan> {
	integer(input.generatedFuelBudget, "generated fuel budget");
	if (
		input.budgetedPoolLimit !== undefined &&
		(!Number.isSafeInteger(input.budgetedPoolLimit) ||
			input.budgetedPoolLimit < 1)
	) {
		throw Error("invalid budgeted pool limit");
	}
	if (
		input.cases.some((test) =>
			test.selection !== "mandatory" && test.selection !== "budgeted"
		)
	) {
		throw Error("invalid execution selection policy");
	}
	const mandatory = input.cases.filter((test) =>
		test.selection === "mandatory"
	);
	const problem: ExecutionPlanInput = {
		cases: input.cases.map(({ selection: _, ...test }) => test),
		obligations: input.obligations,
		resources: input.resources,
		workers: input.workers,
		fuelBudget: Number.MAX_SAFE_INTEGER,
		requiredCases: mandatory.map((test) => test.id),
	};
	compileExecution(problem, { cases: [], snapshots: [], assignments: {} });
	const baselineInput: ExecutionPlanInput = {
		...problem,
		cases: problem.cases.filter((test) =>
			problem.requiredCases!.includes(test.id)
		),
		obligations: input.obligations.map((obligation) => ({
			...obligation,
			required: false,
		})),
		objective: "fuel",
	};
	// A makespan-first baseline could spend extra mandatory fuel and subsidize exploration.
	const baseline: ExecutionPlan = mandatory.length === 0
		? {
			status: "sat",
			...compileExecution(baselineInput, { cases: [], snapshots: [], assignments: {} }),
		}
		: await solve(baselineInput);
	if (baseline.status !== "sat") {
		return { status: baseline.status, phase: "mandatory" };
	}
	if (mandatory.length > 0) verify(baselineInput, baseline);
	const fuelBudget = baseline.fuel + input.generatedFuelBudget;
	integer(fuelBudget, "combined fuel budget");
	const seed = input.seed;
	const requiredObligations = new Set(
		problem.obligations.filter((obligation) => obligation.required).map((
			obligation,
		) => obligation.id),
	);
	const mandatorySet = new Set(problem.requiredCases);
	const optionalCases = problem.cases.filter((test) => !mandatorySet.has(test.id));
	const pinned = optionalCases.filter((test) =>
		test.covers.some((id) => requiredObligations.has(id))
	);
	const pool = optionalCases.filter((test) =>
		!test.covers.some((id) => requiredObligations.has(id))
	);
	const limit = input.budgetedPoolLimit;
	const trimmed = limit !== undefined && pool.length > limit;
	const sampled = trimmed
		? (seed !== undefined
			? deriveStream(seed, "candidates").shuffle(pool)
			: pool).slice(0, limit)
		: pool;
	const jointCases = trimmed
		? [
			...problem.cases.filter((test) => mandatorySet.has(test.id)),
			...pinned,
			...sampled,
		]
		: problem.cases;
	const coveredByJoint = trimmed
		? new Set(jointCases.flatMap((test) => test.covers))
		: undefined;
	const jointObligations = coveredByJoint
		? problem.obligations.filter((obligation) =>
			obligation.required || coveredByJoint.has(obligation.id)
		)
		: problem.obligations;
	const jointInput: ExecutionPlanInput = {
		...problem,
		cases: jointCases,
		obligations: seed === undefined
			? jointObligations
			: jointObligations.map((obligation) =>
				!obligation.required && obligation.weight > 0
					? {
						...obligation,
						weight: obligation.weight * 100 +
							deriveStream(seed, "weights", obligation.id).int(0, 99),
					}
					: obligation
			),
		fuelBudget,
		objective: "fuel",
	};
	if (
		optionalCases.length === 0 ||
		(input.generatedFuelBudget === 0 && pinned.length === 0 && optionalCases.every((test) => test.checkFuel > 0))
	) {
		const assignments = Object.fromEntries(
			baseline.workers.flatMap((w) => w.groups.map((g) => [g.id, w.id])),
		);
		const evaluated = compileExecution(jointInput, {
			cases: baseline.cases,
			snapshots: baseline.snapshots.map((s) => s.id),
			assignments,
		});
		if (!evaluated.feasible) return { status: "unsat", phase: "joint" };
		return {
			status: "sat",
			...evaluated,
			budget: {
				mandatoryFuel: baseline.fuel,
				generatedFuel: 0,
				totalFuel: baseline.fuel,
				generatedFuelBudget: input.generatedFuelBudget,
			},
		};
	}
	const joint = await solve(jointInput);
	if (joint.status !== "sat") return { status: joint.status, phase: "joint" };
	verify(jointInput, joint);
	return {
		...joint,
		budget: {
			mandatoryFuel: baseline.fuel,
			generatedFuel: Math.max(0, joint.fuel - baseline.fuel),
			totalFuel: joint.fuel,
			generatedFuelBudget: input.generatedFuelBudget,
		},
	};
}
