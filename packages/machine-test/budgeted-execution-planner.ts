import {
	compileExecution,
	evaluateExecution,
	type ExecutionPlan,
	type ExecutionPlanInput,
} from "./execution-planner.ts";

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
	const baseline = await solve(baselineInput);
	if (baseline.status !== "sat") {
		return { status: baseline.status, phase: "mandatory" };
	}
	verify(baselineInput, baseline);
	const fuelBudget = baseline.fuel + input.generatedFuelBudget;
	integer(fuelBudget, "combined fuel budget");
	const jointInput: ExecutionPlanInput = {
		...problem,
		fuelBudget,
		objective: "fuel",
	};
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
