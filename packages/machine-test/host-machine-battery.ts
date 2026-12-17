import {
	type BatteryCaseDefinition,
	type BatteryIsolation,
	reportBattery,
} from "./battery.ts";
import type { ExecutionSchedule } from "./execution-planner.ts";
import { machineCaseOutcomes } from "./machine-report.ts";
import {
	planSolverExecution,
	type SolverExecutionOptions,
} from "./solver-execution-planner.ts";
import {
	type CompiledMachineCases,
	compileMachineCases,
	enumerateMachineCases,
	type MachineCase,
	type MachineExecutionReport,
	type TestMachine,
} from "./test-machine.ts";

const resources = {
	openFuel: 2,
	checkpointFuel: 1,
	checkpointSize: 1,
	storageBudget: 0,
};

function independentFuel(test: CompiledMachineCases["cases"][number]) {
	return test.steps.reduce(
		(sum, step) => sum + step.fuel,
		resources.openFuel + test.checkFuel,
	);
}

export async function planHostMachines(
	catalog: { machines: readonly TestMachine[]; cases: readonly MachineCase[] },
	options: {
		seed: string;
		workers: number;
		generatedFuelBudget: number;
		executable?: SolverExecutionOptions["executable"];
		requiredCase?: string;
		obligationWeight?: (id: string) => number;
	},
) {
	const compiled = compileMachineCases(catalog.machines, catalog.cases);
	const mandatory = compiled.cases.filter((test) =>
		test.selection === "mandatory"
	);
	const requiredCases = compiled.cases.filter((test) =>
		test.selection === "mandatory" || test.id === options.requiredCase
	).map((test) => test.id);
	const obligations = [
		...new Set(compiled.cases.flatMap((test) => test.covers)),
	]
		.map((id) => ({ id, weight: options.obligationWeight?.(id) ?? 1 }));
	const plan = await planSolverExecution(
		{
			cases: compiled.cases,
			obligations,
			workers: options.workers,
			resources,
			requiredCases,
		},
		{
			generatedFuelBudget: options.generatedFuelBudget,
			seed: options.seed,
			executable: options.executable,
		},
	);
	const mandatoryIndependentFuel = mandatory.reduce(
		(sum, test) => sum + independentFuel(test),
		0,
	);
	return { compiled, plan, mandatoryIndependentFuel };
}

export function reportHostMachines(
	{ compiled, plan }: {
		compiled: CompiledMachineCases;
		plan: ExecutionSchedule;
	},
	cases: readonly MachineCase[],
	execution: MachineExecutionReport,
	options: { seed: string; host: string; isolation: BatteryIsolation },
) {
	const definitions: BatteryCaseDefinition[] = compiled.cases.map((test) => ({
		id: test.id,
		title: test.id,
		origin: test.selection === "mandatory" ? "authored" : "generated",
		host: options.host,
		isolation: options.isolation,
		planningCost: independentFuel(test),
		obligations: test.covers,
		reuse: "explicit",
	}));
	const selected = new Set(plan.cases);
	return reportBattery(definitions, {
		seed: options.seed,
		filter: (test) => selected.has(test.id),
		requiredObligations: [
			...new Set(
				compiled.cases.filter((test) => test.selection === "mandatory").flatMap(
					(test) => test.covers,
				),
			),
		],
	}, machineCaseOutcomes(plan, cases, execution));
}

export function hostCatalog(
	machines: TestMachine[],
	cases: MachineCase[],
	filter?: string,
) {
	const mandatory = cases.filter((test) =>
		test.selection === "mandatory" && (!filter || test.id === filter)
	);
	if (filter && !mandatory.length) {
		throw Error(`Unknown acceptance CASE_FILTER: ${filter}`);
	}
	const active = new Set(mandatory.map((test) => test.machine));
	const selectedMachines = machines.filter((machine) =>
		!filter || active.has(machine.id)
	);
	const generated = selectedMachines.flatMap((machine) =>
		enumerateMachineCases(machine, { maxDepth: 6, maxCases: 32 })
	);
	return {
		machines: selectedMachines,
		cases: [
			...mandatory,
			...cases.filter((test) =>
				test.selection === "budgeted" && (!filter || active.has(test.machine))
			),
			...generated,
		],
		omittedAuthored: cases.filter((test) =>
			test.selection === "mandatory" && !mandatory.includes(test)
		).map(
			(test) => test.id,
		),
		bounds: { maxDepth: 6, maxCasesPerMachine: 32 },
	};
}

export function hostGeneratedFuel(value: string | undefined): number {
	if (value === undefined) return 8;
	if (
		!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value))
	) throw Error("Invalid HOST_GENERATED_FUEL");
	return Number(value);
}

export function hostWorkers(value: string | undefined): number {
	if (value === undefined) return 3;
	if (
		!/^[1-9][0-9]*$/.test(value) || !Number.isSafeInteger(Number(value))
	) throw Error("Invalid HOST_WORKERS");
	return Number(value);
}
