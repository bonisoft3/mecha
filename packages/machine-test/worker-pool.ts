import { Piscina } from "npm:piscina@5.4.0";

export type WorkerPoolRunOptions = { signal?: AbortSignal };

// Physical threads may run several logical lanes. Never replan around host load.
export function workerCapacity(
  limit: number,
  cpus: number,
  available: number,
): number {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw Error("invalid worker limit");
  }
  return Math.min(
    limit,
    Math.max(1, cpus),
    Math.max(1, Math.floor(available / (768 * 1024 ** 2))),
  );
}

export function batteryWorkers(limit: number): number {
  const canRead =
    Deno.permissions.querySync({ name: "sys", kind: "systemMemoryInfo" })
      .state === "granted";
  return workerCapacity(
    limit,
    navigator.hardwareConcurrency,
    canRead ? Deno.systemMemoryInfo().available : 0,
  );
}

export async function createWorkerPool<Init, Job, Result>(
  { url, size, init, signal }: {
    url: URL;
    size: number;
    init: Init;
    signal?: AbortSignal;
  },
) {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(size) || size < 1) {
    throw Error("invalid worker count");
  }
  const pool = new Piscina<Job, Result>({
    filename: url.href,
    workerData: init,
    minThreads: size,
    maxThreads: size,
    atomics: "disabled",
  });
  let failure: Error | undefined;
  let closing: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  const active = new Set<Promise<Result[]>>();

  // An idle pool can abort before anyone is waiting on run() or close().
  function destroy() {
    return stopped ??= pool.destroy().catch((error: unknown) => {
      failure = new AggregateError(
        failure ? [failure, error] : [error],
        "worker pool teardown failed",
      );
    });
  }

  // Piscina normally replaces failed workers and continues the queue. A battery
  // has one verdict, so any failed task invalidates the entire batch.
  function stop(reason: unknown) {
    if (failure) return;
    failure = reason instanceof Error ? reason : new Error(String(reason));
    destroy();
    signal?.removeEventListener("abort", abort);
  }
  const abort = () => stop(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  pool.on("error", stop);

  return {
    async run(
      jobs: readonly Job[],
      options: WorkerPoolRunOptions = {},
    ): Promise<Result[]> {
      if (!failure && closing) throw Error("worker pool is closed");
      const cancel = () => stop(options.signal?.reason);
      if (options.signal?.aborted) cancel();
      if (failure) {
        await stopped;
        throw failure;
      }
      options.signal?.addEventListener("abort", cancel, { once: true });
      const batch = Promise.all(jobs.map((job) => pool.run(job)));
      active.add(batch);
      try {
        const results = await batch;
        if (failure) throw failure;
        return results;
      } catch (error) {
        stop(error);
        await stopped;
        throw failure;
      } finally {
        active.delete(batch);
        options.signal?.removeEventListener("abort", cancel);
      }
    },
    close() {
      return closing ??= (async () => {
        try {
          await Promise.allSettled(active);
          await destroy();
          if (failure) throw failure;
        } finally {
          signal?.removeEventListener("abort", abort);
        }
      })();
    },
  };
}
