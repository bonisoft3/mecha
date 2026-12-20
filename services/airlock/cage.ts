/// <reference lib="deno.worker" />
// The worker an effect's handler runs in: compute's realm (../compute/realm.ts),
// no permissions, and a Compartment holding the language and nothing of the
// host. What the handler gets past the language is three arguments: the
// input the interpreter froze into the ledger; a sink whose `fetch` takes a path,
// which crosses here as a message so the host decides where it goes
// (handler.ts); and the values of the secrets the effect declares, read by the
// host and never written to the ledger. The sink's `key` is the ledger key,
// which the host also sends as the request's Idempotency-Key; its `origin`, the
// door's, for a sink that calls or links back; its `at`, the instant the
// ledger recorded the run as begun, the one clock a handler reads; and its `blob` reads a
// content-addressed blob the host checks against its key (blobs.ts), so the
// input carries keys and never bytes. A handler that signs does so itself, with
// Crypto where its effect declares it.

import "../compute/realm.ts";
import { compartment } from "../compute/compartment.ts";

type Module = {
  issue: (input: unknown, sink: unknown, secrets: unknown, flags: unknown) => unknown;
  reconcile?: (input: unknown, sink: unknown, secrets: unknown) => unknown;
};
let module: Module;


// A host call in flight waits on the reply carrying its id.
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let nextId = 0;

function ask(message: Record<string, unknown>, as: (answer: unknown) => unknown = (a) => a) {
  const id = nextId++;
  try {
    postMessage({ ...message, id });
  } catch (e) {
    // A value no structured clone carries (a function, a symbol) never reaches
    // the host to be checked there; refused here as the host refuses what it
    // checks, a TypeError, and as a rejection, as the edge airlock's sink is.
    if (!(e instanceof Error && e.name === "DataCloneError")) throw e;
    const what = "fetch" in message ? "sink.fetch: the body or headers hold" : "sink.blob: the key is";
    return Promise.reject(new TypeError(`${what} a value that cannot be sent, such as a function or a symbol: ${e.message}`));
  }
  return new Promise((resolve, reject) => pending.set(id, { resolve, reject })).then((r) => harden(as(r)));
}

function sink(key: string, origin: string | undefined, at: string | undefined) {
  return harden({
    key,
    // Asked of a release that names none, a link back would point nowhere.
    get origin() {
      if (origin === undefined) throw new Error(`${key}: this release names no origin`);
      return origin;
    },
    get at() {
      if (at === undefined) throw new Error(`${key}: this call names no start`);
      return at;
    },
    fetch(path: unknown, init: unknown = {}) {
      const { method = "GET", body, headers, timeoutMs } = (init ?? {}) as { method?: unknown; body?: unknown; headers?: unknown; timeoutMs?: unknown };
      return ask({ fetch: { path, method, body, headers, timeoutMs } });
    },
    // A Blob, the platform's immutable handle for bytes: hardened in one step,
    // where a Uint8Array is walked byte by byte (SES's make-hardener) and
    // stays writable all the same.
    blob(key: unknown) {
      return ask({ blob: key }, (bytes) => new Blob([bytes as Uint8Array<ArrayBuffer>]));
    },
  });
}

// {source, file, endowments} loads the module and answers its exports' names; {call,
// input, key, secrets, origin, at} runs issue or reconcile and answers {result}; {id,
// answer} and {id, failure, typeError?} settle a fetch, a TypeError's as one. A
// throw is answered as {error}.
addEventListener("message", async (event) => {
  const { data } = event as MessageEvent;
  if ("answer" in data || "failure" in data) {
    const waiter = pending.get(data.id);
    if (waiter === undefined) throw new Error(`no host call ${data.id} is waiting`);
    pending.delete(data.id);
    if ("answer" in data) waiter.resolve(data.answer);
    else waiter.reject(data.typeError ? new TypeError(data.failure) : new Error(data.failure));
    return;
  }
  try {
    if ("source" in data) {
      const { namespace } = await compartment(data.file, data.source, data.endowments, "a handler").import(data.file);
      module = namespace as Module;
      // A guest's unbounded microtasks must fail its own admission, not starve the next handler.
      if (data.admission) await new Promise((resolve) => setTimeout(resolve, 0));
      postMessage({ exports: Object.keys(namespace).sort() });
    } else {
      const fn = module[data.call as "issue" | "reconcile"];
      if (typeof fn !== "function") throw new TypeError(`the handler exports no ${data.call} function`);
      const args = [harden(data.input), sink(data.key, data.origin, data.at), harden(data.secrets)] as const;
      const result = data.call === "issue" ? await module.issue(...args, harden(data.flags)) : await module.reconcile!(...args);
      postMessage({ result });
    }
  } catch (e) {
    postMessage({ error: e instanceof Error ? e.stack ?? e.message : String(e) });
  }
});
