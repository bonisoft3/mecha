import assert from "node:assert/strict";
import type { ExecutionPlanInput } from "./execution-planner.ts";
import {
	planNativeExecution,
	queryNativeZ3,
} from "./native-execution-planner.ts";

const path = Deno.env.get("NATIVE_Z3_EXECUTABLE");
const version = Deno.env.get("NATIVE_Z3_VERSION");
if (!path || !version) {
	throw Error("set both NATIVE_Z3_EXECUTABLE and NATIVE_Z3_VERSION");
}

function fixture(required: boolean): ExecutionPlanInput {
	const paths: [string, number][][] = [
		[["a", 5], ["b", 3], ["c", 1]],
		[["a", 5], ["b", 3], ["d", 2]],
		[["a", 5], ["e", 3]],
		[["z", 4]],
		[["a", 5], ["b", 3]],
	];
	const cases = paths.map((steps, i) => ({
		id: String(i),
		steps: steps.map(([key, fuel]) => ({ key, fuel })),
		covers: [String(i)],
		checkFuel: i === 1 ? 2 : 1,
	}));
	return {
		cases,
		obligations: cases.map((test, i) => ({
			id: test.id,
			weight: [3, 4, 1, 2, 1][i],
			required,
		})),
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

Deno.test(
	"native Z3 serializes and evaluates coverage sums beyond the call stack",
	async () => {
		const obligations = Array.from({ length: 12000 }, (_, i) => ({
			id: `obligation_${i}`,
			weight: 1,
			required: false,
		}));
		const plan = await planNativeExecution({ path: path!, version: version! }, {
			...fixture(false),
			cases: [{
				id: "deep-score",
				steps: [{ key: "single-step", fuel: 1 }],
				covers: obligations.map((obligation) => obligation.id),
				checkFuel: 1,
			}],
			obligations,
			workers: 1,
		});
		assert.equal(plan.status, "sat");
		assert.equal(plan.score, obligations.length);
	},
);

Deno.test("native Z3 uses canonical case order in a large portfolio", async () => {
	const plan = await planNativeExecution({ path: path!, version: version! }, {
		cases: Array.from({ length: 64 }, (_, i) => ({
			id: `case_${i}`,
			steps: [{ key: `step_${i}`, fuel: 1 }],
			covers: i === 58 || i === 63 ? ["choice"] : [],
			checkFuel: 0,
		})),
		obligations: [{ id: "choice", weight: 1 }],
		resources: {
			openFuel: 0,
			checkpointFuel: 0,
			checkpointSize: 0,
			storageBudget: 0,
		},
		workers: 1,
		fuelBudget: 1,
		objective: "fuel",
	});
	assert.equal(plan.status, "sat");
	if (plan.status === "sat") assert.deepEqual(plan.cases, ["case_58"]);
});

Deno.test(
	"native Z3 executes planner boundaries without Worker side effects",
	async (t) => {
		const originalWorker = globalThis.Worker;
		const executable = { path: path!, version: version! };
		const solve = async (input: ExecutionPlanInput) => {
			const worker = globalThis.Worker;
			const native = await planNativeExecution(executable, input);
			assert.equal(globalThis.Worker, worker);
			assert.deepEqual(native.solver, {
				backend: "native",
				executable: path,
				version,
			});
			return native;
		};
		await t.step(
			"empty and missing required coverage are explicit",
			async () => {
				const empty = await solve({
					...fixture(false),
					cases: [],
					obligations: [],
				});
				assert.equal(empty.status, "sat");
				if (empty.status === "sat") {
					assert.deepEqual(empty.cases, []);
					assert.deepEqual(empty.workerFuel, [0, 0]);
				}
				const base = fixture(false);
				assert.equal(
					(await solve({
						...base,
						obligations: [...base.obligations, {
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
			"large fuel and score retain exact outcomes",
			async () => {
				const base = fixture(false);
				const fuel = await solve({
					...base,
					resources: { ...base.resources, openFuel: 2 ** 32 },
					fuelBudget: 2 ** 33,
				});
				assert.equal(fuel.status, "sat");
				if (fuel.status === "sat") {
					assert.equal(fuel.fuel, 4_294_967_309);
					assert.equal(fuel.score, 5);
				}
				const score = await solve({
					...base,
					obligations: base.obligations.map((obligation) => ({
						...obligation,
						weight: 2 ** 32,
					})),
				});
				assert.equal(score.status, "sat");
				if (score.status === "sat") {
					assert.equal(score.score, 21_474_836_480);
				}
			},
		);
		await t.step(
			"version mismatch fails instead of substituting another backend",
			async () => {
				await assert.rejects(
					planNativeExecution(
						{ ...executable, version: "0.0.0" },
						fixture(false),
					),
					/version mismatch/,
				);
			},
		);
		assert.equal(globalThis.Worker, originalWorker);
	},
);

Deno.test("native Z3 cleans up pipes and child handles on early exit or large invalid scripts", async () => {
	await assert.rejects(
		() => queryNativeZ3(path!, "(exit)", new Map()),
		/native Z3 exited before solver status/,
	);
	await assert.rejects(
		() => queryNativeZ3(path!, "(assert bogus)\n".repeat(10_000), new Map()),
		/invalid native Z3 status/,
	);
});

Deno.test("native solver requires an explicit executable and version", async () => {
	await assert.rejects(
		planNativeExecution({ path: "z3", version: "5.3.3" }, fixture(false)),
		/absolute executable/,
	);
	await assert.rejects(
		planNativeExecution(
			{ path: "/missing/z3", version: "latest" },
			fixture(false),
		),
		/exact version/,
	);
	await assert.rejects(
		planNativeExecution(
			{ path: "/missing/z3", version: "5.3.3" },
			fixture(false),
		),
		Deno.errors.NotFound,
	);
});
