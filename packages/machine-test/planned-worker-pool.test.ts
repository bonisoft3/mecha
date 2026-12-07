import assert from "node:assert/strict";
import { createPlannedWorkerPool } from "./planned-worker-pool.ts";
import type { ExecutionSchedule } from "./execution-planner.ts";

Deno.test("planned workers receive only their assigned candidates", async () => {
	const candidates = [{ id: "b" }, { id: "a2" }, { id: "omitted" }, {
		id: "a",
	}];
	const schedule: ExecutionSchedule = {
		cases: ["a", "a2", "b"],
		snapshots: [],
		workers: [
			{
				id: 0,
				groups: [{
					id: "a",
					actions: [{ kind: "check", case: "a" }, {
						kind: "check",
						case: "a2",
					}],
				}],
			},
			{ id: 1, groups: [{ id: "b", actions: [{ kind: "check", case: "b" }] }] },
		],
	};
	const pool = await createPlannedWorkerPool<null, { id: string }, string[]>({
		url: new URL("./planned-worker-pool.fixture.ts", import.meta.url),
		workers: 2,
		init: null,
	});
	try {
		const result = await pool.run(candidates, schedule);
		assert.deepEqual(result.selected.map((test) => test.id), ["b", "a2", "a"]);
		assert.deepEqual(result.reports, [["a2", "a"], ["b"]]);
		const duplicate = structuredClone(schedule);
		duplicate.workers[1].groups[0].actions.push({ kind: "check", case: "a" });
		await assert.rejects(
			() => pool.run(candidates, duplicate),
			/duplicate worker case/,
		);
		await assert.rejects(
			() =>
				pool.run(candidates, {
					...schedule,
					cases: [...schedule.cases, "missing"],
				}),
			/unknown selected case/,
		);
		await assert.rejects(
			() =>
				pool.run(candidates, {
					...schedule,
					cases: [...schedule.cases, "omitted"],
				}),
			/no worker check/,
		);
	} finally {
		await pool.close();
	}
});
