/// <reference lib="deno.worker" />
// The worker a computation's module runs in. The host starts it with no
// permissions, and realm.ts locks the realm down. The module
// runs in a Compartment whose global holds the language (language.ts) and
// nothing of the host, and imports nothing: a computation is one file.
// What is left is a pure function's world: the inputs the host hands in,
// frozen, and whatever the module computes from them. The language is
// main.ts's.
//
// The host trusts nothing that comes back: it checks every message as data.

import "./realm.ts";
import { compartment } from "./compartment.ts";

const EXPORTS = ["finish", "plan", "queries", "reads"];

type Loaded = { file: string; source: object; endowments: unknown };
type Module = {
  reads: unknown;
  queries: unknown;
  queryStages?: unknown;
  plan: (inputs: unknown, seed: number, outputs: unknown) => unknown;
  finish: (inputs: unknown, outputs: unknown) => unknown;
};
let loaded: Loaded | undefined;
let module: Module | undefined;
let inputs: unknown;
let seed: number;

async function instantiate({ file, source, endowments }: Loaded): Promise<Module> {
  const { namespace } = await compartment(file, source, endowments, "a computation").import(file);
  const names = Object.keys(namespace).sort();
  if (names.filter((name) => name !== "queryStages").join() !== EXPORTS.join()) {
    throw new TypeError(`${file} must export exactly ${EXPORTS.join(", ")}; it exports ${names.join(", ")}`);
  }
  if (typeof namespace.plan !== "function" || typeof namespace.finish !== "function") {
    throw new TypeError(`${file}: plan and finish must be functions`);
  }
  return namespace as Module;
}

// One request, one reply: {source, file, endowments} loads the module, compiled by the
// host (workers.ts), and answers its reads and queries; {inputs, seed} answers
// plan's jobs before any ran in a fresh Compartment; {outputs, plan: true} its
// jobs given those outputs; {outputs} finish's sinks. A throw is answered as
// {error}, its stack naming the file.
addEventListener("message", async (event) => {
  const { data } = event as MessageEvent;
  try {
    if ("source" in data) {
      loaded = { file: data.file, source: data.source, endowments: data.endowments };
      const declared = await instantiate(loaded);
      module = undefined;
      inputs = undefined;
      postMessage({ reads: declared.reads, queries: declared.queries, ...(Object.hasOwn(declared, "queryStages") ? { queryStages: declared.queryStages } : {}) });
    } else if ("inputs" in data) {
      if (!loaded) throw new Error("computation module not loaded");
      module = await instantiate(loaded);
      inputs = harden(data.inputs);
      seed = data.seed;
      postMessage({ jobs: await module.plan(inputs, seed, harden([])) });
    } else if (data.plan) {
      if (!module || inputs === undefined) throw new Error("missing computation inputs");
      postMessage({ jobs: await module.plan(inputs, seed, harden(data.outputs)) });
    } else {
      if (!module || inputs === undefined) throw new Error("missing computation inputs");
      const current = inputs;
      inputs = undefined;
      postMessage({ out: await module.finish(current, harden(data.outputs)) });
    }
  } catch (e) {
    postMessage({ error: e instanceof Error ? e.stack ?? e.message : String(e) });
  }
});
