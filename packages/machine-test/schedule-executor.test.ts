import assert from "node:assert/strict";
import type { ExecutionSchedule } from "./execution-planner.ts";
import {
	executeSchedule,
	ScheduleExecutionError,
} from "./schedule-executor.ts";

function causes(error: unknown): Error[] {
	if (error instanceof ScheduleExecutionError) return causes(error.cause);
	if (error instanceof AggregateError) return error.errors.flatMap(causes);
	return error instanceof Error ? [error] : [Error(String(error))];
}

function schedule(
	actions: ExecutionSchedule["workers"][number]["groups"][number]["actions"],
): ExecutionSchedule {
	return {
		cases: [],
		snapshots: [{ id: "prefix", steps: [] }],
		workers: [{ id: 0, groups: [{ id: "group", actions }] }],
	};
}

Deno.test("restores by opening the retained image without opening a predecessor", async () => {
	const log: string[] = [];
	const receipt = await executeSchedule(
		schedule([
			{ kind: "open" },
			{ kind: "step", key: "seed" },
			{ kind: "snapshot", prefix: "prefix" },
			{ kind: "close" },
			{ kind: "open" },
			{ kind: "restore", prefix: "prefix" },
			{ kind: "check", case: "case" },
			{ kind: "close" },
		]),
		{
			createWorker: () => undefined,
			open: (_, __, image) => log.push(`open:${image ?? "root"}`),
			close: () => log.push("close"),
			step: () => log.push("step"),
			check: () => log.push("check"),
			snapshots: { capture: () => 0 },
		},
	);
	assert.deepEqual(log, [
		"open:root",
		"step",
		"close",
		"open:0",
		"check",
		"close",
	]);
	assert.deepEqual(
		receipt.actions.map((event) => [event.action.kind, event.restore]),
		[
			["open", undefined],
			["step", undefined],
			["snapshot", undefined],
			["close", undefined],
			["open", "prefix"],
			["check", undefined],
			["close", undefined],
		],
	);
});

Deno.test("snapshot images belong to the group that captured them", async () => {
	const plan = schedule([
		{ kind: "open" },
		{ kind: "snapshot", prefix: "prefix" },
		{ kind: "close" },
	]);
	plan.workers[0].groups.push({
		id: "other",
		actions: [{ kind: "open" }, { kind: "restore", prefix: "prefix" }],
	});
	const log: string[] = [];
	await assert.rejects(
		() =>
			executeSchedule(plan, {
				createWorker: () => undefined,
				open: () => log.push("open"),
				close: () => log.push("close"),
				step: () => undefined,
				check: () => undefined,
				snapshots: { capture: () => "image" },
			}),
		/unavailable checkpoint/,
	);
	assert.deepEqual(log, ["open", "close"]);
});

Deno.test("failed opens are closed and retain both execution errors", async () => {
	await assert.rejects(
		() =>
			executeSchedule(schedule([{ kind: "open" }]), {
				createWorker: () => undefined,
				open: () => {
					throw Error("open rejected");
				},
				close: () => {
					throw Error("close rejected");
				},
				step: () => undefined,
				check: () => undefined,
				snapshots: { capture: () => "image" },
			}),
		(error: unknown) => {
			assert(error instanceof ScheduleExecutionError);
			assert.deepEqual(
				error.receipt.actions.map((event) => [
					event.action.kind,
					event.status,
					event.cleanup ?? false,
				]),
				[["open", "failed", false], ["close", "failed", true]],
			);
			assert.deepEqual(
				causes(error).map((item) => item.message),
				["open rejected", "close rejected"],
			);
			return true;
		},
	);
});

Deno.test("cleans every live worker before reporting their aggregate failures", async () => {
	const log: string[] = [];
	const plan: ExecutionSchedule = {
		cases: [],
		snapshots: [],
		workers: [0, 1].map((id) => ({
			id,
			groups: [{
				id: `group-${id}`,
				actions: [{ kind: "open" }, { kind: "step", key: "fail" }],
			}],
		})),
	};
	await assert.rejects(
		() =>
			executeSchedule(plan, {
				createWorker: (worker) => worker,
				open: (worker) => log.push(`open:${worker}`),
				close: (worker) => log.push(`close:${worker}`),
				step: (worker) => {
					throw Error(`step:${worker}`);
				},
				check: () => undefined,
			}),
		(error: unknown) => {
			assert(error instanceof ScheduleExecutionError);
			assert.equal(
				error.receipt.actions.filter((event) => event.cleanup).length,
				2,
			);
			assert.deepEqual(
				causes(error).map((item) => item.message).sort(),
				["step:0", "step:1"],
			);
			return true;
		},
	);
	assert.deepEqual(log.sort(), ["close:0", "close:1", "open:0", "open:1"]);
});

Deno.test("receipt errors retain frozen and primitive primary causes", async () => {
	const frozen = Object.freeze(Error("frozen failure"));
	for (const thrown of [frozen, "primitive failure"] as const) {
		await assert.rejects(
			() =>
				executeSchedule(schedule([{ kind: "open" }]), {
					createWorker: () => undefined,
					open: () => {
						throw thrown;
					},
					close: () => undefined,
					step: () => undefined,
					check: () => undefined,
					snapshots: { capture: () => "image" },
				}),
			(error: unknown) => {
				assert(error instanceof ScheduleExecutionError);
				assert.equal(error.cause, thrown);
				assert.equal(error.receipt.actions[0].status, "failed");
				return true;
			},
		);
	}
});

Deno.test("a concurrency limit keeps every planned worker and its receipt", async () => {
	const plan = schedule([{ kind: "open" }, { kind: "close" }]);
	plan.snapshots = [];
	plan.workers = [0, 1, 2, 3, 4].map((id) => ({
		id,
		groups: [{ id: String(id), actions: plan.workers[0].groups[0].actions }],
	}));
	const original = structuredClone(plan);
	for (const concurrency of [1, 2, 8]) {
		let active = 0;
		let high = 0;
		const receipt = await executeSchedule(plan, {
			concurrency,
			createWorker: (id) => id,
			open() {
				high = Math.max(high, ++active);
			},
			close() {
				active--;
			},
			step: () => assert.fail(),
			check: () => assert.fail(),
		});
		assert.equal(active, 0);
		assert.equal(high, Math.min(concurrency, plan.workers.length));
		assert.deepEqual(
			receipt.actions.filter((event) => event.action.kind === "close")
				.map((event) => event.worker).sort(),
			[0, 1, 2, 3, 4],
		);
		assert.deepEqual(plan, original);
	}
});

Deno.test("queued workers run after a failed worker finishes cleanup", async () => {
	const plan = schedule([{ kind: "open" }, { kind: "close" }]);
	plan.snapshots = [];
	plan.workers.push({ ...plan.workers[0], id: 1 });
	const log: string[] = [];
	await assert.rejects(() => executeSchedule(plan, {
		concurrency: 1,
		createWorker: (id) => id,
		open(id) {
			log.push(`open:${id}`);
			if (id === 0) throw Error("open rejected");
		},
		async close(id) {
			await Promise.resolve();
			log.push(`close:${id}`);
		},
		step: () => assert.fail(),
		check: () => assert.fail(),
	}), /open rejected/);
	assert.deepEqual(log, ["open:0", "close:0", "open:1", "close:1"]);
});
