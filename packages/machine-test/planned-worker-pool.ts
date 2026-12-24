import type { ExecutionGroup, ExecutionSchedule } from "./execution-planner.ts";
import { batteryWorkers, createWorkerPool, type WorkerPoolRunOptions } from "./worker-pool.ts";

export type PlannedWorkerPool<Case, Report> = {
	run(
		candidates: readonly Case[],
		schedule: ExecutionSchedule,
		options?: WorkerPoolRunOptions,
	): Promise<{
		selected: Case[];
		jobs: ScheduledWorkerJob<Case>[];
		reports: Report[];
	}>;
	close(): Promise<void>;
};

export type ScheduledWorkerJob<Case> = {
	candidates: Case[];
	groups: ExecutionGroup[];
};

export async function createPlannedWorkerPool<
	Init,
	Case extends { id: string },
	Report,
>(
	options: {
		url: URL;
		workers: number;
		init: Init;
		signal?: AbortSignal;
	},
): Promise<PlannedWorkerPool<Case, Report>> {
	const pool = await createWorkerPool<
		Init,
		ScheduledWorkerJob<Case>,
		Report
	>({
		url: options.url,
		size: batteryWorkers(options.workers),
		init: options.init,
		signal: options.signal,
	});
	return {
		async run(candidates, schedule, runOptions = {}) {
			const byId = new Map(
				candidates.map((candidate) => [candidate.id, candidate]),
			);
			if (byId.size !== candidates.length) {
				throw Error("duplicate worker candidate");
			}
			const caseIds = new Set(schedule.cases);
			if (caseIds.size !== schedule.cases.length) {
				throw Error("duplicate selected case");
			}
			for (const id of caseIds) {
				if (!byId.has(id)) throw Error(`unknown selected case ${id}`);
			}
			const selected = candidates.filter((candidate) =>
				caseIds.has(candidate.id)
			);
			const assigned = new Set<string>();
			const jobs = schedule.workers.filter((worker) => worker.groups.length)
				.map((worker) => {
					const ids = new Set<string>();
					for (const group of worker.groups) {
						for (const action of group.actions) {
							if (action.kind !== "check") continue;
							if (!caseIds.has(action.case)) {
								throw Error(`unselected worker case ${action.case}`);
							}
							if (assigned.has(action.case)) {
								throw Error(`duplicate worker case ${action.case}`);
							}
							ids.add(action.case);
							assigned.add(action.case);
						}
					}
					return {
						candidates: selected.filter((candidate) => ids.has(candidate.id)),
						groups: worker.groups,
					};
				});
			if (assigned.size !== caseIds.size) {
				throw Error("selected case has no worker check");
			}
			return { selected, jobs, reports: await pool.run(jobs, runOptions) };
		},
		close: () => pool.close(),
	};
}
