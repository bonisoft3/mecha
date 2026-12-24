import type { AuthoredRunner, AuthoredWorkerInit, AuthoredWorkerJob } from "./battery-deno.ts";
import type { BatteryCaseOutcome } from "./battery.ts";
import { batteryWorkers, createWorkerPool } from "./worker-pool.ts";

export const runAuthored: AuthoredRunner = async (jobs, limit = jobs.length) => {
	const pool = await createWorkerPool<AuthoredWorkerInit, AuthoredWorkerJob, BatteryCaseOutcome[]>({
		url: new URL("./authored-worker.ts", import.meta.url),
		size: batteryWorkers(Math.min(limit, jobs.length)),
		init: { modules: [...new Set(jobs.map((job) => job.module))] },
	});
	try {
		return await pool.run(jobs);
	} finally {
		await pool.close();
	}
};
