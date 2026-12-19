import assert from "node:assert/strict";
import {
	type BudgetedExecutionInput,
	planBudgetedExecution,
} from "./budgeted-execution-planner.ts";
import {
	compileExecution,
	type ExecutionPlan,
	type ExecutionPlanInput,
} from "./execution-planner.ts";
import { planNativeExecution } from "./native-execution-planner.ts";
import { planSolverExecution } from "./solver-execution-planner.ts";

const path = Deno.env.get("NATIVE_Z3_EXECUTABLE");
const version = Deno.env.get("NATIVE_Z3_VERSION");
if (!path || !version) throw Error("set native Z3 variables");
const solve = async (problem: ExecutionPlanInput) => {
	const { solver: _, ...plan } = await planNativeExecution(
		{ path, version },
		problem,
	);
	return plan;
};

type Case = BudgetedExecutionInput["cases"][number];
function testCase(
	id: string,
	selection: Case["selection"],
	steps: [string, number][],
	checkFuel = 1,
): Case {
	return {
		id,
		selection,
		steps: steps.map(([key, fuel]) => ({ key, fuel })),
		covers: [id],
		checkFuel,
	};
}
function input(cases: Case[], generatedFuelBudget = 0): BudgetedExecutionInput {
	return {
		cases,
		obligations: cases.map(({ id }) => ({ id, weight: 1 })),
		resources: {
			openFuel: 3,
			checkpointFuel: 1,
			checkpointSize: 1,
			storageBudget: 1,
		},
		workers: 2,
		generatedFuelBudget,
	};
}

Deno.test("mandatory execution and marginal exploration share one verified schedule", async (t) => {
	const compare = (problem: BudgetedExecutionInput) =>
		planBudgetedExecution(problem, solve);
	await t.step(
		"zero exploration budget still executes the authored assertion",
		async () => {
			const authored = testCase("authored", "mandatory", [["root", 5]], 2);
			const alternative = {
				...testCase("alternative", "budgeted", [["root", 5]], 0),
				covers: ["authored", "alternative"],
			};
			const plan = await compare(input([authored, alternative]));
			assert.equal(plan.status, "sat");
			if (plan.status !== "sat") return;
			assert.deepEqual(plan.cases, ["authored", "alternative"]);
			assert.equal(plan.operations.assertions, 2);
			assert.deepEqual(plan.budget, {
				mandatoryFuel: 10,
				generatedFuel: 0,
				totalFuel: 10,
				generatedFuelBudget: 0,
			});
		},
	);
	await t.step(
		"a generated descendant pays only its additional transition and assertion",
		async () => {
			const cases = [
				testCase("authored", "mandatory", [["root", 5]]),
				testCase("generated", "budgeted", [["root", 5], ["tail", 2]]),
			];
			for (const budget of [0, 2, 3]) {
				const plan = await compare(input(cases, budget));
				assert.equal(plan.status, "sat");
				if (plan.status !== "sat") continue;
				assert.equal(plan.cases.includes("generated"), budget >= 3);
				assert.equal(plan.budget.mandatoryFuel, 9);
				assert.equal(plan.budget.generatedFuel, budget >= 3 ? 3 : 0);
				assert.equal(plan.operations.opens, 1);
			}
		},
	);
	await t.step(
		"cross-policy checkpoint savings participate in selection",
		async () => {
			const cases = [
				testCase("authored", "mandatory", [["root", 5], ["a", 1]]),
				testCase("generated", "budgeted", [["root", 5], ["b", 2]]),
			];
			for (const budget of [6, 7]) {
				const plan = await compare(input(cases, budget));
				assert.equal(plan.status, "sat");
				if (plan.status !== "sat") continue;
				assert.equal(plan.cases.includes("generated"), budget === 7);
				assert.equal(plan.budget.mandatoryFuel, 10);
				assert.equal(plan.budget.generatedFuel, budget === 7 ? 7 : 0);
				assert.equal(plan.snapshots.length, budget === 7 ? 1 : 0);
			}
		},
	);
	await t.step(
		"mandatory allowance minimizes fuel before parallel makespan",
		async () => {
			const problem = input([
				testCase("a0", "mandatory", [["a", 10], ["a0", 0]], 0),
				testCase("a1", "mandatory", [["a", 10], ["a1", 0]], 0),
				testCase("b0", "mandatory", [["b", 5], ["b0", 20]], 0),
				testCase("b1", "mandatory", [["b", 5], ["b1", 20]], 0),
				testCase("generated", "budgeted", [["g", 1]], 0),
			]);
			problem.resources = {
				...problem.resources,
				openFuel: 0,
				checkpointFuel: 0,
			};
			const plan = await compare(problem);
			assert.equal(plan.status, "sat");
			if (plan.status !== "sat") return;
			assert.equal(plan.budget.mandatoryFuel, 60);
			assert.equal(plan.budget.totalFuel, 60);
			assert.equal(plan.cases.includes("generated"), false);
			const ordinary = await solve({
				...problem,
				cases: problem.cases.slice(0, 4),
				requiredCases: ["a0", "a1", "b0", "b1"],
				fuelBudget: 100,
			});
			assert.equal(ordinary.status, "sat");
			if (ordinary.status === "sat") assert.equal(ordinary.fuel, 65);
			const onlyMandatory = await compare({
				...problem,
				cases: problem.cases.slice(0, 4),
				generatedFuelBudget: 10,
			});
			assert.equal(onlyMandatory.status, "sat");
			if (onlyMandatory.status === "sat") {
				assert.equal(onlyMandatory.budget.totalFuel, 60);
				assert.equal(onlyMandatory.budget.generatedFuel, 0);
			}
		},
	);
	await t.step(
		"required generated coverage remains subject to its budget",
		async () => {
			const problem = input([
				testCase("authored", "mandatory", [["a", 5]]),
				testCase("generated", "budgeted", [["b", 5]]),
			]);
			problem.obligations = problem.obligations.map((o) => ({
				...o,
				required: true,
			}));
			assert.deepEqual(await compare(problem), {
				status: "unsat",
				phase: "joint",
			});
		},
	);
	await t.step(
		"empty mandatory baseline charges all generated work",
		async () => {
			const plan = await compare(
				input([testCase("generated", "budgeted", [["a", 5]])], 9),
			);
			assert.equal(plan.status, "sat");
			if (plan.status === "sat") {
				assert.deepEqual(plan.budget, {
					mandatoryFuel: 0,
					generatedFuel: 9,
					totalFuel: 9,
					generatedFuelBudget: 9,
				});
			}
		},
	);
	await t.step(
		"combined fuel overflow fails instead of rounding",
		async () => {
			const problem = input([
				testCase(
					"authored",
					"mandatory",
					[["a", Number.MAX_SAFE_INTEGER]],
					0,
				),
			], 1);
			problem.resources = { ...problem.resources, openFuel: 0 };
			await assert.rejects(
				() => planBudgetedExecution(problem, solve),
				/combined fuel budget/,
			);
		},
	);
});

Deno.test("budget policy validates before solving and preserves incomplete solver results", async () => {
	let calls = 0;
	const unknown = (): Promise<ExecutionPlan> => {
		calls++;
		return Promise.resolve({ status: "unknown" });
	};
	const problem = input([testCase("a", "mandatory", [["root", 1]])]);
	await assert.rejects(
		() =>
			planBudgetedExecution({ ...problem, generatedFuelBudget: -1 }, unknown),
		/generated fuel budget/,
	);
	await assert.rejects(
		() =>
			planBudgetedExecution({
				...problem,
				cases: [{
					...problem.cases[0],
					selection: "other" as Case["selection"],
				}],
			}, unknown),
		/selection policy/,
	);
	await assert.rejects(
		() =>
			planBudgetedExecution({
				...problem,
				cases: [...problem.cases, problem.cases[0]],
			}, unknown),
		/duplicate case/,
	);
	assert.equal(calls, 0);
	assert.deepEqual(await planBudgetedExecution(problem, unknown), {
		status: "unknown",
		phase: "mandatory",
	});
	assert.equal(calls, 1);
	let phase = 0;
	const jointProblem = input([
		testCase("a", "mandatory", [["root", 1]]),
		testCase("b", "budgeted", [["root", 1]]),
	], 1);
	const jointUnknown = await planBudgetedExecution(jointProblem, (p) => {
		if (phase++ === 1) return Promise.resolve({ status: "unknown" });
		return Promise.resolve({
			status: "sat",
			...compileExecution(p, {
				cases: ["a"],
				snapshots: [],
				assignments: { root: 0 },
			}),
		});
	});
	assert.deepEqual(jointUnknown, { status: "unknown", phase: "joint" });
	const invalid = compileExecution({
		...problem,
		fuelBudget: 100,
		requiredCases: ["a"],
	}, { cases: [], snapshots: [], assignments: {} });
	assert.equal(invalid.feasible, false);
});

Deno.test("planSolverExecution rejects conflicting options and preserves unsat phase", async () => {
	const executable = { path: path!, version: version! };
	const base = {
		cases: [{
			id: "a",
			steps: [{ key: "root", fuel: 5 }],
			covers: ["a"],
			checkFuel: 1,
		}],
		obligations: [{ id: "a", weight: 1, required: true }],
		resources: {
			openFuel: 3,
			checkpointFuel: 1,
			checkpointSize: 1,
			storageBudget: 0,
		},
		workers: 1,
	};
	await assert.rejects(
		() => planSolverExecution(base, { executable }),
		/requires a fuel budget/,
	);
	await assert.rejects(
		() =>
			planSolverExecution({ ...base, fuelBudget: 10 }, {
				executable,
				generatedFuelBudget: 0,
			}),
		/mutually exclusive/,
	);
	await assert.rejects(
		() =>
			planSolverExecution({ ...base, objective: "makespan" }, {
				executable,
				generatedFuelBudget: 0,
			}),
		/requires the fuel objective/,
	);
	const unsat = await planSolverExecution(base, {
		executable,
		generatedFuelBudget: 0,
	});
	assert.equal(unsat.status, "unsat");
	assert.equal(unsat.phase, "joint");
});

Deno.test("seeded exploration jitters non-mandatory weights deterministically without shifting mandatory fuel", async () => {
	const cases = [
		testCase("m", "mandatory", [["root", 5]]),
		testCase("e1", "budgeted", [["root", 5], ["tail1", 2]]),
		testCase("e2", "budgeted", [["root", 5], ["tail2", 2]]),
		testCase("e3", "budgeted", [["root", 5], ["tail3", 2]]),
		testCase("e4", "budgeted", [["root", 5], ["tail4", 2]]),
	];
	const baseProblem = input(cases, 3);
	const picked = new Set<string>();
	for (const seed of ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"]) {
		const first = await planBudgetedExecution({ ...baseProblem, seed }, solve);
		const second = await planBudgetedExecution({ ...baseProblem, seed }, solve);
		assert.deepEqual(first, second);
		assert.equal(first.status, "sat");
		if (first.status !== "sat") continue;
		assert.equal(first.budget.mandatoryFuel, 9);
		const chosen = first.cases.find((id) => id !== "m");
		assert.ok(chosen);
		picked.add(chosen);
	}
	assert.ok(picked.size >= 2, `expected distinct seeds to rotate budgeted picks, got ${[...picked]}`);
});

Deno.test("planSolverExecution forwards seed and budgetedPoolLimit while preserving required obligations", async () => {
	const executable = { path: path!, version: version! };
	const mandatory = testCase("m", "mandatory", [["root", 5]]);
	const reqTarget = { ...testCase("req_opt", "budgeted", [["root", 5], ["req", 2]]), covers: ["req_opt", "needed"] };
	const pool = Array.from({ length: 10 }, (_, i) => testCase(`e${i}`, "budgeted", [["root", 5], [`tail${i}`, 2]]));
	const baseInput = {
		cases: [mandatory, reqTarget, ...pool].map(({ selection: _, ...rest }) => rest),
		obligations: [
			{ id: "m", weight: 1, required: true },
			{ id: "needed", weight: 1, required: true },
			{ id: "req_opt", weight: 1, required: false },
			...pool.map((c) => ({ id: c.id, weight: 1, required: false })),
		],
		resources: { openFuel: 3, checkpointFuel: 1, checkpointSize: 1, storageBudget: 1 },
		workers: 2,
		requiredCases: ["m"],
	};

	const seen = new Set<string>();
	for (const seed of ["s1", "s2", "s3", "s4", "s5", "s6"]) {
		const opts = { executable, generatedFuelBudget: 10, budgetedPoolLimit: 2, seed };
		const first = await planSolverExecution(baseInput, opts);
		const second = await planSolverExecution(baseInput, opts);
		assert.deepEqual(first, second);
		assert.equal(first.status, "sat");
		if (first.status !== "sat") continue;
		assert.equal(first.budget?.mandatoryFuel, 9);
		assert.ok(first.cases.includes("req_opt"));
		for (const id of first.cases) {
			if (id !== "m" && id !== "req_opt") seen.add(id);
		}
	}
	assert.ok(seen.size >= 3, `expected sampled pool to rotate across seeds, got ${[...seen]}`);

	for (const budgetedPoolLimit of [0, -1, 1.5]) {
		await assert.rejects(
			() => planSolverExecution(baseInput, { executable, generatedFuelBudget: 3, budgetedPoolLimit }),
			/invalid budgeted pool limit/,
		);
	}
	await assert.rejects(
		() => planSolverExecution({ ...baseInput, fuelBudget: 20 }, { executable, budgetedPoolLimit: 2 }),
		/budgetedPoolLimit requires generatedFuelBudget/,
	);
});
