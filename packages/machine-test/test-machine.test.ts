import { browserConcurrency, hostCatalog } from "./host-machine-battery.ts";
import { machineCaseOutcomes } from "./machine-report.ts";
import assert from "node:assert/strict";
import {
	compileExecution,
	type ExecutionPlanInput,
} from "./execution-planner.ts";
import {
	compileMachineCases,
	enumerateMachineCases,
	executeMachineSchedule,
	type MachineAdapter,
	type MachineCase,
	MachineExecutionError,
	type TestMachine,
} from "./test-machine.ts";

const machine: TestMachine = {
	id: "counter",
	input: { count: 0, scope: "reader" },
	initial: "empty",
	states: {
		empty: { assertions: [{ oracle: "count", params: 0, fuel: 1 }] },
		one: { assertions: [{ oracle: "count", params: 1, fuel: 2 }] },
		two: { assertions: [{ oracle: "count", params: 2, fuel: 3 }] },
	},
	transitions: [
		{ id: "first", from: "empty", to: "one", operation: { add: 1 }, fuel: 4 },
		{ id: "second", from: "one", to: "two", operation: { add: 1 }, fuel: 5 },
	],
};
const authored: MachineCase = {
	id: "authored-prefix",
	machine: "counter",
	path: ["first"],
	selection: "mandatory",
	covers: ["authored-behavior"],
	assertions: [{ oracle: "count", params: 1, fuel: 2 }],
};
const generated: MachineCase = {
	id: "generated-descendant",
	machine: "counter",
	path: ["first", "second"],
	selection: "budgeted",
	covers: ["second-arrow"],
	assertions: [{ oracle: "count", params: 2, fuel: 3 }],
};
function prepare(cases: readonly MachineCase[] = [authored, generated]) {
	const compiled = compileMachineCases([machine], cases);
	const input: ExecutionPlanInput = {
		cases: compiled.cases,
		obligations: [...new Set(compiled.cases.flatMap((test) => test.covers))]
			.map((
				id,
			) => ({ id, weight: 1 })),
		resources: {
			openFuel: 7,
			checkpointFuel: 10,
			checkpointSize: 1,
			storageBudget: 0,
		},
		workers: 1,
		fuelBudget: 100,
	};
	const schedule = compileExecution(input, {
		cases: cases.map((test) => test.id),
		snapshots: [],
		assignments: { [compiled.cases[0].steps[0].key]: 0 },
	});
	return { compiled, schedule };
}
function counter(log: string[]): MachineAdapter {
	let count = -1;
	return {
		open(definition) {
			log.push("open");
			count = (definition.input as { count: number }).count;
		},
		transition(operation, transition) {
			log.push(transition.id);
			count += (operation as { add: number }).add;
		},
		assert(oracle) {
			log.push(`count:${oracle.params}`);
			assert.equal(count, oracle.params);
		},
		close() {
			log.push("close");
		},
	};
}

Deno.test("authored prefix checks execute before the generated continuation and share real operations", async () => {
	const { compiled, schedule } = prepare();
	const log: string[] = [];
	const result = await executeMachineSchedule(
		schedule,
		compiled,
		() => counter(log),
	);
	assert.deepEqual(log, [
		"open",
		"count:0",
		"first",
		"count:1",
		"count:1",
		"second",
		"count:2",
		"count:2",
		"close",
	]);
	assert.deepEqual(schedule.operations, {
		opens: 1,
		deliveries: 3,
		checkpoints: 0,
		assertions: 2,
	});
	assert.equal(schedule.fuel, 27);
	assert(compiled.cases[0].covers.includes('transition:["counter","first"]'));
	assert(compiled.cases[1].covers.includes('transition:["counter","second"]'));
	assert.deepEqual(result.selected, [authored.id, generated.id]);
	assert.deepEqual(result.omitted, []);
	assert.deepEqual(
		result.receipt.actions.flatMap((event) =>
			event.action.kind === "check" ? [event.action.case] : []
		),
		[authored.id, generated.id],
	);
});

Deno.test("machine compilation rejects discontinuities, unknown states and non-data operations", () => {
	assert.throws(
		() => compileMachineCases([machine], [{ ...authored, path: ["second"] }]),
		/discontinuous/,
	);
	assert.throws(
		() => compileMachineCases([machine], [{ ...authored, path: ["missing"] }]),
		/unknown transition/,
	);
	assert.throws(
		() => compileMachineCases([{ ...machine, initial: "missing" }], [authored]),
		/unknown initial/,
	);
	assert.throws(
		() =>
			compileMachineCases([{
				...machine,
				transitions: [{ ...machine.transitions[0], fuel: -1 }],
			}], [authored]),
		/fuel/,
	);
	assert.throws(
		() =>
			compileMachineCases([{ ...machine, input: (() => 1) as never }], [
				authored,
			]),
		/JSON data/,
	);
});

Deno.test("fixture identities and semantic changes prevent unsafe prefix sharing", () => {
	const first = compileMachineCases([machine], [authored]);
	const second = compileMachineCases([{
		...machine,
		input: { count: 0, scope: "other reader" },
	}], [authored]);
	assert.notEqual(first.cases[0].steps[0].key, second.cases[0].steps[0].key);
	const reordered = compileMachineCases([{
		...machine,
		input: { scope: "reader", count: 0 },
	}], [authored]);
	assert.deepEqual(first.cases[0].steps, reordered.cases[0].steps);
	const changed = compileMachineCases([{
		...machine,
		transitions: [{ ...machine.transitions[0], operation: { add: 2 } }],
	}], [authored]);
	assert.notEqual(first.cases[0].steps[1].key, changed.cases[0].steps[1].key);
});

Deno.test("endpoint failure retains the trace and closes the adapter without executing descendants", async () => {
	const { compiled, schedule } = prepare([{
		...authored,
		assertions: [{ oracle: "count", params: 99, fuel: 2 }],
	}, generated]);
	const log: string[] = [];
	await assert.rejects(
		() => executeMachineSchedule(schedule, compiled, () => counter(log)),
		(error: unknown) => {
			assert(error instanceof MachineExecutionError);
			assert(
				error.report.receipt.actions.some((event) =>
					event.action.kind === "check" && event.action.case === authored.id &&
					event.status === "failed"
				),
			);
			assert(
				error.report.receipt.actions.some((event) =>
					event.action.kind === "close" && event.status === "passed" &&
					event.cleanup
				),
			);
			assert.equal(
				error.report.observations.filter((event) => event.status === "failed")
					.length,
				1,
			);
			return true;
		},
	);
	assert.deepEqual(log, [
		"open",
		"count:0",
		"first",
		"count:1",
		"count:99",
		"close",
	]);
});

Deno.test("unsupported checkpoints and omitted mandatory cases fail before opening a worker", async () => {
	const { compiled, schedule } = prepare();
	let opens = 0;
	const factory = () => {
		opens++;
		return counter([]);
	};
	await assert.rejects(
		() =>
			executeMachineSchedule(
				{ ...schedule, snapshots: [{ id: "unsupported", steps: [] }] },
				compiled,
				factory,
			),
		/does not support snapshots/,
	);
	await assert.rejects(
		() =>
			executeMachineSchedule(
				{ ...schedule, cases: [generated.id] },
				compiled,
				factory,
			),
		/mandatory/,
	);
	await assert.rejects(
		() =>
			executeMachineSchedule(
				{
					...schedule,
					workers: [{
						id: 0,
						groups: [{
							...schedule.workers[0].groups[0],
							actions: [{ kind: "open" }, {
								kind: "restore",
								prefix: "unsupported",
							}],
						}],
					}],
				},
				compiled,
				factory,
			),
		/does not support snapshots/,
	);
	assert.equal(opens, 0);
});

Deno.test("failed fixture initialization is closed and reports both initialization and cleanup errors", async () => {
	const { compiled, schedule } = prepare([authored]);
	let closes = 0;
	await assert.rejects(() =>
		executeMachineSchedule(schedule, compiled, () => ({
			...counter([]),
			open() {
				throw Error("fixture rejected");
			},
			close() {
				closes++;
				throw Error("cleanup rejected");
			},
		})), (error: unknown) => {
		assert(error instanceof MachineExecutionError);
		assert.deepEqual(
			error.report.receipt.actions.filter((event) => event.status === "failed")
				.map((
					event,
				) => event.error),
			["fixture rejected", "cleanup rejected"],
		);
		return true;
	});
	assert.equal(closes, 1);
});

Deno.test("generated walks are deterministic, bounded and retain their true transition obligations", () => {
	const cyclic: TestMachine = {
		...machine,
		transitions: [...machine.transitions, {
			id: "reset",
			from: "two",
			to: "empty",
			operation: { add: -2 },
			fuel: 2,
		}],
	};
	const cases = enumerateMachineCases(cyclic, { maxDepth: 100, maxCases: 4 });
	assert.deepEqual(cases.map((test) => test.path), [
		["first"],
		["first", "second"],
		["first", "second", "reset"],
		["first", "second", "reset", "first"],
	]);
	assert.equal(cases[3].covers.length, 3);
	assert(cases.every((test) => test.selection === "budgeted"));
	assert.equal(
		enumerateMachineCases(cyclic, { maxDepth: 2, maxCases: 100 }).length,
		2,
	);
	assert.deepEqual(
		enumerateMachineCases(cyclic, { maxDepth: 100, maxCases: 0 }),
		[],
	);
	assert.throws(
		() => enumerateMachineCases(cyclic, { maxDepth: -1, maxCases: 2 }),
		/maximum depth/,
	);
});

Deno.test("adapter factory failure is recorded against its first scheduled case", async () => {
	const { compiled, schedule } = prepare();
	const primary = Object.freeze(new Error("adapter factory failed"));
	await assert.rejects(() =>
		executeMachineSchedule(schedule, compiled, () => {
			throw primary;
		}), (error) => {
		assert.ok(error instanceof MachineExecutionError);
		const outcomes = machineCaseOutcomes(
			schedule,
			[authored, generated],
			error.report,
		);
		assert.deepEqual(outcomes.map((test) => test.status), [
			"failed",
			"blocked",
		]);
		assert.equal(
			outcomes[0].history.errors[0].message,
			"adapter factory failed",
		);
		return true;
	});
});

Deno.test("host exploration includes machines without authored cases unless a case is selected", () => {
	const other = { ...machine, id: "other" };
	const catalog = hostCatalog([machine, other], []);
	assert.deepEqual(catalog.machines, [machine, other]);
	assert(catalog.cases.some((test) => test.machine === other.id));
	assert.deepEqual(hostCatalog([machine, other], [authored], authored.id).machines, [machine]);
});

Deno.test("the browser host leaves room for software rendering", () => {
	assert.deepEqual([1, 2, 3, 4, 8].map(browserConcurrency), [1, 1, 1, 2, 4]);
	for (const invalid of [0, -1, NaN, 1.5]) {
		assert.throws(() => browserConcurrency(invalid), /CPU budget/);
	}
});
