import { workerData } from "node:worker_threads";

type Init = { prefix: string; counters?: SharedArrayBuffer; fail?: boolean };
type Job =
  | { kind: "value"; value: number }
  | { kind: "hold"; value: number }
  | { kind: "fail" }
  | { kind: "crash" };

const state: Init = workerData;
if (state.fail) throw new Error("fixture initialization failed");
export default async function run(job: Job) {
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
}
