import type { ScheduledWorkerJob } from "./planned-worker-pool.ts";

export default function run(job: ScheduledWorkerJob<{ id: string }>) {
	return job.candidates.map((candidate) => candidate.id);
}
