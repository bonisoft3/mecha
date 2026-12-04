import { assertEquals, assertRejects } from "@std/assert";
import { Admission } from "./admission.ts";
import { compile } from "../compute/workers.ts";
import { admitAll } from "./handler.ts";

const input = (source: string, endowments: string[] = []): { file: string; compiled: object; endowments: string[] } => ({
  file: "handler.js",
  compiled: compile("handler.js", source),
  endowments,
});

Deno.test("reused admission workers keep globals and declared capabilities inside each compartment", async () => {
  using admission = new Admission();
  assertEquals(await admission.run(input("export const issue = typeof TextEncoder;", ["TextEncoder"])), ["issue"]);
  for (const global of ["Deno", "process", "fetch"]) {
    assertEquals(await admission.run(input(`if (typeof ${global} !== "undefined") throw Error("host capability leaked"); export const issue = 1;`)), ["issue"]);
  }
  const fresh = input("let n = 0; if (++n !== 1) throw Error('retained state'); export const issue = n;");
  assertEquals(await admission.run(fresh), ["issue"]);
  assertEquals(await admission.run(fresh), ["issue"]);
  await assertRejects(() => admission.run(input("const encoder = new TextEncoder(); export const issue = encoder;")), Error, "not endowed");
  await assertRejects(() => admission.run(fresh), Error, "not endowed");
});

Deno.test("a spinning admission is terminated at its deadline and the batch stays closed", async () => {
  using admission = new Admission();
  await admission.run(input("export const issue = 1;"));
  await assertRejects(() => admission.run(input("while (true) {} export const issue = 1;"), 100), Error, "gave no answer");
  await assertRejects(() => admission.run(input("export const issue = 1;")), Error, "gave no answer");
});

Deno.test("closing an admission settles the active request", async () => {
  using admission = new Admission();
  const rejected = assertRejects(() => admission.run(input("while (true) {} export const issue = 1;")), Error, "Admission is closed");
  admission.close();
  await rejected;
});

Deno.test("bulk admission preserves manifest order, refuses a bad contract, and stops at the first refusal", async () => {
  const dir = await Deno.makeTempDir();
  const NativeWorker = globalThis.Worker;
  const live = new Set<Worker>();
  let created = 0;
  globalThis.Worker = class extends NativeWorker {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      super(specifier, options);
      live.add(this);
      created++;
    }
    override terminate() {
      live.delete(this);
      super.terminate();
    }
  };
  try {
    const effects = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`e${i}`, {
      table: "payment",
      field: "status",
      state: "charging",
      onDone: "settled",
      onError: "failed",
      row: ["id"],
      key: ["id"],
      idempotent: true,
      attempts: 5,
      handler: `e${i}.js`,
    }]));
    for (const effect of Object.values(effects)) await Deno.writeTextFile(`${dir}/${effect.handler}`, "export const issue = () => ({done: 1});");
    const manifest = `${dir}/effects.json`;
    await Deno.writeTextFile(manifest, JSON.stringify({ effects }));
    assertEquals(Object.keys((await admitAll(manifest, dir)).handlers), Object.keys(effects));
    assertEquals(created, 1);
    assertEquals(live.size, 0);
    await Deno.writeTextFile(`${dir}/e2.js`, "export const extra = 1;");
    await Deno.remove(`${dir}/e3.js`);
    await assertRejects(() => admitAll(manifest, dir), Error, "effect e2:");
    assertEquals(created, 2);
    assertEquals(live.size, 0);
  } finally {
    for (const worker of live) worker.terminate();
    globalThis.Worker = NativeWorker;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("unbounded guest microtasks fail their own admission", async () => {
  using admission = new Admission();
  await admission.run(input("export const issue = 1;"));
  await assertRejects(
    () => admission.run(input("const spin = () => Promise.resolve().then(spin); spin(); export const issue = 1;"), 100),
    Error,
    "gave no answer",
  );
});

Deno.test("an unhandled guest rejection rejects admission instead of escaping to the host", async () => {
  using admission = new Admission();
  await assertRejects(() => admission.run(input("Promise.reject(new Error('orphaned rejection')); export const issue = 1;")), Error, "orphaned rejection");
  await assertRejects(() => admission.run(input("export const issue = 1;")), Error, "orphaned rejection");
});

Deno.test("worker errors before or between admissions close the batch and retain their cause", async () => {
  const NativeWorker = globalThis.Worker;
  let worker: Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(specifier: string | URL, options?: WorkerOptions) {
      super(specifier, options);
      worker = this;
    }
  };
  try {
    for (const initialized of [false, true]) {
      using admission = new Admission();
      if (initialized) await admission.run(input("export const issue = 1;"));
      const error = new ErrorEvent("error", { message: "late worker failure", cancelable: true });
      worker!.dispatchEvent(error);
      assertEquals(error.defaultPrevented, true);
      await assertRejects(
        () => admission.run(input("export const issue = 1;")),
        Error,
        initialized ? "handler.js: late worker failure" : "worker startup: late worker failure",
      );
    }
  } finally {
    globalThis.Worker = NativeWorker;
  }
});
