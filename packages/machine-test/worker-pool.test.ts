import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { Piscina } from "npm:piscina@5.4.0";
import { createWorkerPool, workerCapacity } from "./worker-pool.ts";

type Init = { prefix: string; counters?: SharedArrayBuffer; fail?: boolean };
type Job =
  | { kind: "value"; value: number }
  | { kind: "hold"; value: number }
  | { kind: "fail" }
  | { kind: "crash" };

const fixture = new URL("./worker-pool.fixture.ts", import.meta.url);

function counters(): { buffer: SharedArrayBuffer; values: Int32Array } {
  const buffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 4);
  return { buffer, values: new Int32Array(buffer) };
}

async function waitFor(
  counters: Int32Array,
  index: number,
  minimum: number,
): Promise<void> {
  while (Atomics.load(counters, index) < minimum) {
    await Atomics.waitAsync(counters, index, Atomics.load(counters, index))
      .value;
  }
}

function release(counters: Int32Array): void {
  Atomics.store(counters, 3, 1);
  Atomics.notify(counters, 3);
}

async function create(init: Init, size = 2) {
  return await createWorkerPool<Init, Job, string>({
    url: fixture,
    size,
    init,
  });
}

Deno.test("physical worker limits preserve one lane and respect CPU, memory and job caps", () => {
  const MiB = 1024 ** 2;
  assertEquals(workerCapacity(8, 8, 0), 1);
  assertEquals(workerCapacity(8, 8, 1536 * MiB), 2);
  assertEquals(workerCapacity(8, 4, 8192 * MiB), 4);
  assertEquals(workerCapacity(3, 8, 8192 * MiB), 3);
});

Deno.test("worker pool bounds concurrency and preserves input order", async () => {
  const shared = counters();
  const pool = await create({ prefix: "result-", counters: shared.buffer });
  try {
    const result = pool.run([
      { kind: "hold", value: 3 },
      { kind: "hold", value: 1 },
      { kind: "hold", value: 2 },
      { kind: "hold", value: 0 },
    ]);
    await waitFor(shared.values, 2, 2);
    assertEquals(Atomics.load(shared.values, 0), 2);
    assertEquals(Atomics.load(shared.values, 1), 2);
    assertEquals(Atomics.load(shared.values, 2), 2);
    release(shared.values);
    assertEquals(await result, [
      "result-3",
      "result-1",
      "result-2",
      "result-0",
    ]);
  } finally {
    await pool.close();
  }
});

Deno.test("worker initialization failures terminate the whole pool", async () => {
  await assertRejects(
    async () =>
      (await create({ prefix: "", fail: true })).run([{
        kind: "value",
        value: 1,
      }]),
    Error,
    "fixture initialization failed",
  );
  await assertRejects(
    () =>
      createWorkerPool<unknown, Job, string>({
        url: fixture,
        size: 2,
        init: () => undefined,
      }),
    Error,
  );
  const controller = new AbortController();
  controller.abort(new Error("pre-aborted"));
  await assertRejects(
    () =>
      createWorkerPool<Init, Job, string>({
        url: fixture,
        size: 2,
        init: { prefix: "" },
        signal: controller.signal,
      }),
    Error,
    "pre-aborted",
  );
});

Deno.test("job and worker crashes reject work and permanently close the pool", async (context) => {
  await context.step("job failure", async () => {
    const pool = await create({ prefix: "" });
    await assertRejects(
      () => pool.run([{ kind: "fail" }]),
      Error,
      "fixture job failed",
    );
    await assertRejects(
      () => pool.run([{ kind: "value", value: 1 }]),
      Error,
      "fixture job failed",
    );
    await assertRejects(() => pool.close(), Error, "fixture job failed");
  });
  await context.step("uncloneable job", async () => {
    const pool = await create({ prefix: "" });
    await assertRejects(
      () =>
        pool.run([
          {
            kind: "value",
            value: 1,
            cannotClone: () => undefined,
          } as unknown as Job,
        ]),
      Error,
    );
    await assertRejects(
      () => pool.run([{ kind: "value", value: 1 }]),
      Error,
    );
  });
  await context.step("uncaught worker error", async () => {
    const pool = await create({ prefix: "" });
    await assertRejects(
      () => pool.run([{ kind: "crash" }]),
      Error,
      "fixture crashed",
    );
    await assertRejects(
      () => pool.run([{ kind: "value", value: 1 }]),
      Error,
      "fixture crashed",
    );
  });
});

Deno.test("aborting a run cancels queued and active work and closes the pool", async () => {
  const shared = counters();
  const pool = await create({ prefix: "", counters: shared.buffer });
  const controller = new AbortController();
  const running = pool.run(
    [
      { kind: "hold", value: 1 },
      { kind: "hold", value: 2 },
      { kind: "hold", value: 3 },
    ],
    { signal: controller.signal },
  );
  await waitFor(shared.values, 2, 2);
  controller.abort(new Error("test abort"));
  await assertRejects(() => running, Error, "test abort");
  await assertRejects(
    () => pool.run([{ kind: "value", value: 4 }]),
    Error,
    "test abort",
  );
  await assertRejects(() => pool.close(), Error, "test abort");
});

Deno.test("pre-aborted batches wait for worker teardown before rejecting", async () => {
  const destroy = Piscina.prototype.destroy;
  let completed = 0;
  Piscina.prototype.destroy = async function () {
    await destroy.call(this);
    completed++;
  };
  try {
    const pool = await create({ prefix: "" }, 1);
    const signal = AbortSignal.abort(new Error("already cancelled"));
    await assertRejects(() => pool.run([], { signal }), Error, "already cancelled");
    assertEquals(completed, 1);
    await assertRejects(() => pool.close(), Error, "already cancelled");
    assertEquals(completed, 1);
  } finally {
    Piscina.prototype.destroy = destroy;
  }
});

Deno.test("an abort releases a close waiting for active work", async () => {
  const shared = counters();
  const pool = await create({ prefix: "", counters: shared.buffer }, 1);
  const controller = new AbortController();
  const running = pool.run([{ kind: "hold", value: 1 }], {
    signal: controller.signal,
  });
  await waitFor(shared.values, 2, 1);
  const closing = pool.close();
  controller.abort(new Error("close abort"));
  await assertRejects(() => running, Error, "close abort");
  await assertRejects(() => closing, Error, "close abort");
});

Deno.test("an unprintable abort reason still closes the pool", async () => {
  const pool = await create({ prefix: "" });
  const controller = new AbortController();
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const running = pool.run([{ kind: "value", value: 1 }], {
    signal: controller.signal,
  });
  controller.abort(circular);
  await assertRejects(() => running, Error, "[object Object]");
  await assertRejects(() => pool.close(), Error, "[object Object]");
});

Deno.test("close is idempotent and waits for active work before terminating workers", async () => {
  const shared = counters();
  const pool = await create({ prefix: "", counters: shared.buffer }, 1);
  const running = pool.run([{ kind: "hold", value: 7 }]);
  await waitFor(shared.values, 2, 1);
  const first = pool.close();
  const second = pool.close();
  release(shared.values);
  assertEquals(await running, ["7"]);
  await first;
  await second;
  await assertRejects(
    () => pool.run([{ kind: "value", value: 8 }]),
    Error,
    "closed",
  );
});
