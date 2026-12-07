import { serveWorker } from "./worker-pool.ts";

type Init = { prefix: string; counters?: SharedArrayBuffer; fail?: boolean };
type Job =
  | { kind: "value"; value: number }
  | { kind: "hold"; value: number }
  | { kind: "fail" }
  | { kind: "crash" };

serveWorker<Init, Job, string, Init>({
  initialize(init) {
    if (init.fail) throw new Error("fixture initialization failed");
    return init;
  },
  async run(job, state) {
    if (job.kind === "fail") throw new Error("fixture job failed");
    if (job.kind === "crash") {
      queueMicrotask(() => {
        throw new Error("fixture crashed");
      });
      return "unreachable";
    }
    if (job.kind === "hold") {
      if (!state.counters) throw new Error("holding job needs counters");
      const counters = new Int32Array(state.counters);
      const active = Atomics.add(counters, 0, 1) + 1;
      while (active > Atomics.load(counters, 1)) {
        const maximum = Atomics.compareExchange(
          counters,
          1,
          Atomics.load(counters, 1),
          active,
        );
        if (maximum >= active) break;
      }
      Atomics.add(counters, 2, 1);
      Atomics.notify(counters, 2);
      await Atomics.waitAsync(counters, 3, 0).value;
      Atomics.sub(counters, 0, 1);
    }
    return `${state.prefix}${job.value}`;
  },
  close() {},
});
