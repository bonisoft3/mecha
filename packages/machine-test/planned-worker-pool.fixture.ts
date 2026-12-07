import { serveWorker } from "./worker-pool.ts";
import type { ScheduledWorkerJob } from "./planned-worker-pool.ts";
serveWorker<null, ScheduledWorkerJob<{ id: string }>, string[], null>({
	initialize: () => null,
	run: (job) => job.candidates.map((candidate) => candidate.id),
	close() {},
});
