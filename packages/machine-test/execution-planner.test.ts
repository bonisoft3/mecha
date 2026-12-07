import assert from "node:assert/strict";
import {
	compileExecution,
	evaluateExecution,
	type ExecutionPlanInput,
	type ExecutionSchedule,
} from "./execution-planner.ts";
import { planNativeExecution } from "./native-execution-planner.ts";

const path = Deno.env.get("NATIVE_Z3_EXECUTABLE");
const version = Deno.env.get("NATIVE_Z3_VERSION");
if (!path || !version) throw Error("set native Z3 variables");
const solve = (input: ExecutionPlanInput) =>
	planNativeExecution({ path, version }, input);

type Case = ExecutionPlanInput["cases"][number];
function testCase(id: string, steps: [string, number][], checkFuel = 1): Case {
	return {
		id,
		steps: steps.map(([key, fuel]) => ({ key, fuel })),
		covers: [id],
		checkFuel,
	};
}
function input(cases: Case[], required = true): ExecutionPlanInput {
	return {
		cases,
		obligations: cases.map(({ id }) => ({ id, weight: 1, required })),
		resources: {
			openFuel: 3,
			checkpointFuel: 1,
			checkpointSize: 1,
			storageBudget: 2,
		},
		workers: 2,
		fuelBudget: 1000,
	};
}
function candidates(problem: ExecutionPlanInput) {
	const children = new Map<string, Set<string>>();
	for (const test of problem.cases) {
		for (let depth = 1; depth < test.steps.length; depth++) {
			const prefix = JSON.stringify(
				test.steps.slice(0, depth).map((step) => step.key),
			);
			const keys = children.get(prefix) ?? new Set<string>();
			keys.add(test.steps[depth].key);
			children.set(prefix, keys);
		}
	}
	return [...children].filter(([, keys]) => keys.size > 1).map(([id]) => id);
}
function tuple(
	plan: { score: number; workerFuel: number[]; fuel: number; storage: number },
) {
	return [-plan.score, Math.max(...plan.workerFuel), plan.fuel, plan.storage];
}
function less(left: number[], right: number[]) {
	const index = left.findIndex((value, i) => value !== right[i]);
	return index >= 0 && left[index] < right[index];
}
function exhaustive(problem: ExecutionPlanInput) {
	const prefixes = candidates(problem);
	let best: number[] | undefined;
	for (let mask = 0; mask < 2 ** problem.cases.length; mask++) {
		const chosen = problem.cases.filter((_, i) => mask & (1 << i));
		const groups = [...new Set(chosen.map((test) => test.steps[0].key))];
		for (
			let snapshotsMask = 0;
			snapshotsMask < 2 ** prefixes.length;
			snapshotsMask++
		) {
			const snapshots = prefixes.filter((_, i) => snapshotsMask & (1 << i));
			if (
				snapshots.some((prefix) =>
					!chosen.some((test) =>
						test.steps.some((_, i) =>
							JSON.stringify(
								test.steps.slice(0, i + 1).map((step) => step.key),
							) === prefix
						)
					)
				)
			) continue;
			for (
				let assignment = 0;
				assignment < problem.workers ** groups.length;
				assignment++
			) {
				const assignments = Object.fromEntries(
					groups.map((
						group,
						i,
					) => [
						group,
						Math.floor(assignment / problem.workers ** i) % problem.workers,
					]),
				);
				const result = compileExecution(problem, {
					cases: chosen.map((test) => test.id),
					snapshots,
					assignments,
				});
				if (!result.feasible) continue;
				const objective = tuple(result);
				if (!best || less(objective, best)) best = objective;
			}
		}
	}
	return best;
}

Deno.test("joint execution planner matches replay and exhaustive objectives", async (t) => {
	await t.step(
		"first child stays live; parent and identical paths share its engine",
		async () => {
			const problem = input([
				testCase("parent", [["seed", 8]]),
				testCase("left", [["seed", 8], ["left", 1]]),
				testCase("same-parent", [["seed", 8]]),
				testCase("right", [["seed", 8], ["right", 2]]),
			]);
			problem.resources.openFuel = 20;
			const plan = await solve(problem);
			assert.equal(plan.status, "sat");
			if (plan.status !== "sat") return;
			assert.deepEqual(plan.cases, problem.cases.map((test) => test.id));
			assert.equal(plan.fuel, 56);
			assert.deepEqual(plan.operations, {
				opens: 2,
				deliveries: 3,
				checkpoints: 1,
				assertions: 4,
			});
			const actions = plan.workers.flatMap((worker) =>
				worker.groups.flatMap((group) => group.actions)
			);
			assert.deepEqual(actions.map((action) => action.kind), [
				"open",
				"step",
				"check",
				"check",
				"snapshot",
				"step",
				"check",
				"close",
				"open",
				"restore",
				"step",
				"check",
				"close",
			]);
			assert.deepEqual(evaluateExecution(problem, plan), {
				fuel: plan.fuel,
				score: plan.score,
				storage: plan.storage,
				workerFuel: plan.workerFuel,
				operations: plan.operations,
				feasible: true,
			});
			const repeated = await solve(problem);
			assert.deepEqual(repeated, plan);
		},
	);
	await t.step(
		"nested checkpoints restore only prefixes already captured",
		async () => {
			const problem = input([
				testCase("ab", [["a", 8], ["b", 6]]),
				testCase("abc", [["a", 8], ["b", 6], ["c", 1]]),
				testCase("abd", [["a", 8], ["b", 6], ["d", 2]]),
				testCase("ae", [["a", 8], ["e", 3]]),
			]);
			const plan = await solve(problem);
			assert.equal(plan.status, "sat");
			if (plan.status !== "sat") return;
			assert.deepEqual(plan.snapshots.map((snapshot) => snapshot.id), [
				'["a"]',
				'["a","b"]',
			]);
			assert.equal(plan.fuel, 35);
			assert.deepEqual(plan.operations, {
				opens: 3,
				deliveries: 5,
				checkpoints: 2,
				assertions: 4,
			});
		},
	);
	await t.step(
		"checkpoint placement minimizes worker peak before total fuel",
		async () => {
			const problem = input([
				testCase("a-left", [["a", 4], ["left", 6]], 0),
				testCase("a-right", [["a", 4], ["right", 6]], 0),
				testCase("b-left", [["b", 6], ["left", 1]], 0),
				testCase("b-right", [["b", 6], ["right", 1]], 0),
			]);
			problem.resources.openFuel = 7;
			problem.resources.storageBudget = 1;
			const plan = await solve(problem);
			assert.equal(plan.status, "sat");
			if (plan.status !== "sat") return;
			assert.deepEqual(plan.snapshots.map((snapshot) => snapshot.id), [
				'["a"]',
			]);
			assert.deepEqual(plan.workerFuel, [31, 28]);
			assert.equal(plan.fuel, 59);
			assert.deepEqual(
				plan.workers.map((worker) => worker.groups.map((group) => group.id)),
				[["a"], ["b"]],
			);
			const single = await solve({ ...problem, workers: 1 });
			assert.equal(single.status, "sat");
			if (single.status !== "sat") return;
			assert.equal(single.fuel, 57);
			assert.equal(single.workers.length, 1);
			assert.deepEqual(single.snapshots.map((snapshot) => snapshot.id), [
				'["b"]',
			]);
		},
	);
	await t.step(
		"selection, storage and assignments match tiny exhaustive search across hard budgets",
		async () => {
			const base = input([
				testCase("abc", [["a", 5], ["b", 3], ["c", 1]]),
				testCase("abd", [["a", 5], ["b", 3], ["d", 2]], 2),
				testCase("ae", [["a", 5], ["e", 3]]),
				testCase("z", [["z", 4]]),
				testCase("ab", [["a", 5], ["b", 3]]),
			], false);
			base.obligations = base.obligations.map((obligation, i) => ({
				...obligation,
				weight: [3, 4, 1, 2, 1][i],
			}));
			for (const workers of [1, 2]) {
				for (const storageBudget of [0, 1, 2]) {
					for (const fuelBudget of [0, 10, 20, 30, 45]) {
						const problem = {
							...base,
							workers,
							fuelBudget,
							resources: { ...base.resources, storageBudget },
						};
						const expected = exhaustive(problem),
							actual = await solve(problem);
						assert.equal(actual.status, expected ? "sat" : "unsat");
						if (actual.status === "sat") {
							assert.deepEqual(
								tuple(actual),
								expected,
								JSON.stringify({ workers, storageBudget, fuelBudget }),
							);
						}
					}
				}
			}
		},
	);
	await t.step(
		"unconstrained storage preserves the exhaustive optimum",
		async () => {
			const base = input([
				testCase("abc", [["a", 5], ["b", 3], ["c", 1]]),
				testCase("abd", [["a", 5], ["b", 3], ["d", 2]], 2),
				testCase("ae", [["a", 5], ["e", 3]]),
				testCase("z", [["z", 4]]),
			]);
			for (const checkpointFuel of [0, 1, 4, 20]) {
				for (const checkpointSize of [0, 1]) {
					const problem = {
						...base,
						resources: { ...base.resources, checkpointFuel, checkpointSize },
					};
					const plan = await solve(problem);
					assert.equal(plan.status, "sat");
					if (plan.status === "sat") {
						assert.deepEqual(tuple(plan), exhaustive(problem));
					}
				}
			}
		},
	);
	await t.step(
		"required obligations and storage are hard constraints",
		async () => {
			const problem = input([
				testCase("left", [["seed", 8], ["left", 1]]),
				testCase("right", [["seed", 8], ["right", 1]]),
			]);
			problem.fuelBudget = 19;
			assert.equal((await solve(problem)).status, "sat");
			assert.equal(
				(await solve({ ...problem, fuelBudget: 18 })).status,
				"unsat",
			);
			assert.equal(
				(await solve({
					...problem,
					resources: { ...problem.resources, storageBudget: 0 },
				})).status,
				"unsat",
			);
			assert.equal(
				(await solve({
					...problem,
					obligations: [...problem.obligations, {
						id: "missing",
						weight: 1,
						required: true,
					}],
				})).status,
				"unsat",
			);
		},
	);
	await t.step(
		"empty batteries and zero costs remain deterministic",
		async () => {
			const empty = await solve(input([]));
			assert.equal(empty.status, "sat");
			if (empty.status !== "sat") return;
			assert.deepEqual(empty.workerFuel, [0, 0]);
			assert.deepEqual(empty.cases, []);
			const problem = input([testCase("zero", [["zero", 0]], 0)], false);
			problem.resources.openFuel = 0;
			problem.fuelBudget = 0;
			problem.obligations = [{ id: "zero", weight: 0 }];
			const result = await solve(problem);
			assert.equal(result.status, "sat");
			if (result.status === "sat") assert.deepEqual(result.cases, []);
		},
	);
});

Deno.test("execution preflight rejects invalid identities, costs and resource bounds", () => {
	const base = input([testCase("one", [["a", 1]])]);
	const validate = (problem: ExecutionPlanInput) =>
		compileExecution(problem, { cases: [], snapshots: [], assignments: {} });
	assert.throws(() => validate({ ...base, workers: 0 }), /workers/);
	assert.throws(() => validate({ ...base, workers: 1.5 }), /workers/);
	assert.throws(() => validate({ ...base, fuelBudget: -1 }), /fuel budget/);
	assert.throws(
		() =>
			validate({
				...base,
				resources: { ...base.resources, checkpointFuel: NaN },
			}),
		/checkpointFuel/,
	);
	assert.throws(
		() => validate({ ...base, cases: [...base.cases, base.cases[0]] }),
		/duplicate case/,
	);
	assert.throws(
		() =>
			validate({
				...base,
				obligations: [...base.obligations, base.obligations[0]],
			}),
		/duplicate obligation/,
	);
	assert.throws(
		() => validate({ ...base, cases: [{ ...base.cases[0], steps: [] }] }),
		/empty case paths/,
	);
	assert.throws(
		() => validate({ ...base, cases: [{ ...base.cases[0], checkFuel: -1 }] }),
		/check fuel/,
	);
	assert.throws(
		() =>
			validate({ ...base, cases: [{ ...base.cases[0], covers: ["missing"] }] }),
		/coverage/,
	);
	assert.throws(
		() =>
			validate({
				...base,
				cases: [...base.cases, { ...testCase("two", [["a", 2]]), covers: [] }],
			}),
		/inconsistent shared step/,
	);
	assert.throws(
		() =>
			validate({
				...base,
				cases: [{
					...base.cases[0],
					steps: [{ key: "a", fuel: Number.MAX_SAFE_INTEGER }],
				}],
			}),
		/aggregate fuel/,
	);
});

Deno.test("independent evaluator rejects wrong histories and cross-worker checkpoint use", () => {
	const problem = input([
		testCase("left", [["seed", 8], ["left", 1]]),
		testCase("right", [["seed", 8], ["right", 1]]),
	]);
	const plan = compileExecution(problem, {
		cases: ["left", "right"],
		snapshots: ['["seed"]'],
		assignments: { seed: 0 },
	});
	const mutate = (change: (schedule: ExecutionSchedule) => void) => {
		const schedule = structuredClone(plan);
		change(schedule);
		return () => evaluateExecution(problem, schedule);
	};
	assert.throws(
		mutate((schedule) => {
			const action = schedule.workers[0].groups[0].actions.find((action) =>
				action.kind === "check"
			);
			if (action?.kind === "check") action.case = "right";
		}),
		/invalid case check/,
	);
	assert.throws(
		mutate((schedule) => {
			schedule.workers[0].groups[0].actions[0] = {
				kind: "restore",
				prefix: '["seed"]',
			};
		}),
		/invalid checkpoint restore/,
	);
	assert.throws(
		mutate((schedule) => {
			schedule.workers[1].groups.push(
				structuredClone(schedule.workers[0].groups[0]),
			);
		}),
		/invalid execution group/,
	);
	assert.throws(
		mutate((schedule) => {
			schedule.workers[0].groups[0].actions.pop();
		}),
		/engine remains open/,
	);
	assert.throws(
		() =>
			compileExecution(problem, {
				cases: ["left"],
				snapshots: [],
				assignments: { seed: 2 },
			}),
		/capacity/,
	);
});
