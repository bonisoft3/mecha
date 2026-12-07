import {
  type AuthoredWorkerInit,
  type AuthoredWorkerJob,
  collectDenoSuites,
  type CollectedDenoSuite,
  denoSuiteCases,
} from "./battery-deno.ts";
import { type BatteryCaseOutcome, runBatteryCase } from "./battery.ts";
import { serveWorker } from "./worker-pool.ts";

serveWorker<
  AuthoredWorkerInit,
  AuthoredWorkerJob,
  BatteryCaseOutcome[],
  ReadonlyMap<string, readonly CollectedDenoSuite[]>
>({
  async initialize(init) {
    const suites = new Map<string, readonly CollectedDenoSuite[]>();
    for (const module of init.modules) {
      suites.set(module, await collectDenoSuites(module));
    }
    return suites;
  },
  async run(job, suites) {
    const moduleSuites = suites.get(job.module);
    if (!moduleSuites) {
      throw new Error(`worker did not load Deno suite module: ${job.module}`);
    }
    const suite = moduleSuites.find((candidate) =>
      candidate.options.id === job.suiteId
    );
    if (!suite) {
      throw new Error(
        `worker module does not declare Deno suite: ${job.suiteId}`,
      );
    }
    const cases = new Map(denoSuiteCases(suite).map((test) => [test.id, test]));
    const outcomes: BatteryCaseOutcome[] = [];
    for (const id of job.caseIds) {
      const test = cases.get(id);
      if (!test) {
        throw new Error(
          `worker suite ${job.suiteId} does not declare battery case: ${id}`,
        );
      }
      outcomes.push(await runBatteryCase(test));
    }
    return outcomes;
  },
  close() {},
});
