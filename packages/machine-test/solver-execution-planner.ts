import {
	type ExecutionPlan,
	type ExecutionPlanInput,
} from "./execution-planner.ts";
import {
	type ExecutionBudget,
	planBudgetedExecution,
} from "./budgeted-execution-planner.ts";
import {
	type NativeZ3Executable,
	planNativeExecution,
} from "./native-execution-planner.ts";
export type ExecutionSolverProvenance = {
	backend: "native";
	executable: string;
	version: string;
};
export type SolverExecutionInput = Omit<ExecutionPlanInput, "fuelBudget"> & {
	fuelBudget?: number;
};
export type SolverExecutionPlan =
	| (Extract<ExecutionPlan, { status: "sat" }> & {
		solver: ExecutionSolverProvenance;
		budget?: ExecutionBudget;
	})
	| {
		status: "unsat" | "unknown";
		phase?: "mandatory" | "joint";
		solver: ExecutionSolverProvenance;
	};
export type SolverExecutionOptions = {
	executable?: NativeZ3Executable;
	generatedFuelBudget?: number;
	budgetedPoolLimit?: number;
	seed?: string;
	native?: { environment: string; version: string };
};

export async function resolveNativeZ3(
	options: { environment: string; version: string },
): Promise<NativeZ3Executable> {
	const configured = Deno.env.get(options.environment);
	if (configured !== undefined) {
		return { path: configured, version: options.version };
	}
	const result = await new Deno.Command("mise", {
		args: [
			"which",
			"z3",
			"--tool",
			`github:Z3Prover/z3@z3-${options.version}`,
		],
		stdout: "piped",
		stderr: "piped",
	}).output();
	const path = new TextDecoder().decode(result.stdout).trim();
	const error = new TextDecoder().decode(result.stderr).trim();
	if (!result.success || error) {
		throw Error(`cannot resolve pinned native Z3: ${error || path}`);
	}
	return { path, version: options.version };
}

async function solve(
	input: ExecutionPlanInput,
	solver: ExecutionSolverProvenance,
): Promise<SolverExecutionPlan> {
	return await planNativeExecution({
		path: solver.executable,
		version: solver.version,
	}, input);
}

async function solveBudgeted(
	input: SolverExecutionInput,
	solver: ExecutionSolverProvenance,
	options: Pick<
		SolverExecutionOptions,
		"generatedFuelBudget" | "budgetedPoolLimit" | "seed"
	>,
): Promise<SolverExecutionPlan> {
	const { generatedFuelBudget, budgetedPoolLimit, seed } = options;
	if (generatedFuelBudget === undefined) {
		if (budgetedPoolLimit !== undefined) {
			throw Error("budgetedPoolLimit requires generatedFuelBudget");
		}
		if (input.fuelBudget === undefined) {
			throw Error("execution plan requires a fuel budget");
		}
		return await solve({ ...input, fuelBudget: input.fuelBudget }, solver);
	}
	if (input.fuelBudget !== undefined) {
		throw Error(
			"generated fuel budget and total fuel budget are mutually exclusive",
		);
	}
	if (input.objective !== undefined && input.objective !== "fuel") {
		throw Error("budgeted execution requires the fuel objective");
	}
	const { fuelBudget: _, requiredCases, objective: _objective, ...problem } =
		input;
	const mandatory = new Set(requiredCases);
	const plan = await planBudgetedExecution({
		...problem,
		cases: input.cases.map((test) => ({
			...test,
			selection: mandatory.has(test.id) ? "mandatory" : "budgeted",
		})),
		generatedFuelBudget,
		budgetedPoolLimit,
		seed,
	}, (candidate) => solve(candidate, solver));
	return { ...plan, solver };
}

export function caseIndependentFuel(
	test: Pick<ExecutionPlanInput["cases"][number], "steps" | "checkFuel">,
	openFuel: number,
): number {
	return test.steps.reduce(
		(sum, step) => sum + step.fuel,
		openFuel + test.checkFuel,
	);
}

export function coverObligations(
	cases: readonly Pick<ExecutionPlanInput["cases"][number], "covers">[],
	weight: (id: string) => number = () => 1,
): ExecutionPlanInput["obligations"] {
	return [...new Set(cases.flatMap((test) => test.covers))].map((id) => ({
		id,
		weight: weight(id),
	}));
}

export function requireSatPlan(
	plan: SolverExecutionPlan,
	context: string,
): Extract<SolverExecutionPlan, { status: "sat" }> {
	if (plan.status !== "sat") throw Error(`${context}: ${plan.status}`);
	return plan;
}

export async function planCoveredExecution(
	input: Omit<SolverExecutionInput, "obligations"> & {
		obligations?: ExecutionPlanInput["obligations"];
		obligationWeight?: (id: string) => number;
	},
	options: SolverExecutionOptions,
): Promise<SolverExecutionPlan> {
	const { obligations, obligationWeight, ...rest } = input;
	return await planSolverExecution(
		{
			...rest,
			obligations: obligations ??
				coverObligations(input.cases, obligationWeight),
		},
		options,
	);
}

export async function planSolverExecution(
	input: SolverExecutionInput,
	options: SolverExecutionOptions,
): Promise<SolverExecutionPlan> {
	const native = options.native ?? {
		environment: "MECHA_Z3_EXECUTABLE",
		version: "4.15.4",
	};
	const executable = options.executable ?? await resolveNativeZ3(native);
	const solver: ExecutionSolverProvenance = {
		backend: "native",
		executable: executable.path,
		version: executable.version,
	};
	const plan = await solveBudgeted(input, solver, options);
	return plan;
}
