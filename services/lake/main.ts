// The lake writer: Vector's http sink posts validated batches here, and each
// one commits into the DuckLake `events` table. README.md is the contract.

import { batchFault, type Event, fault } from "./event.ts";
import { CatalogUnavailable, Lake } from "./lake.ts";

export const PORT = 8700;

export type Config = { catalog: string; data: string; maintainEveryMs: number; retainSeconds: number };

export function config(env: Record<string, string | undefined>): Config {
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is required`);
    return value;
  };
  const every = need("LAKE_MAINTAIN_EVERY");
  if (!/^[1-9][0-9]*$/.test(every)) throw new Error(`LAKE_MAINTAIN_EVERY must be whole seconds, not ${every}`);
  const retain = need("LAKE_RETAIN_SNAPSHOTS");
  if (!/^(0|[1-9][0-9]*)$/.test(retain)) throw new Error(`LAKE_RETAIN_SNAPSHOTS must be whole seconds, not ${retain}`);
  const data = need("LAKE_DATA").replace(/\/+$/, "");
  if (!data) throw new Error("LAKE_DATA must name a directory below the root");
  return {
    catalog: need("LAKE_CATALOG"),
    data,
    maintainEveryMs: Number(every) * 1000,
    retainSeconds: Number(retain),
  };
}

/** A batch is Vector's, merged from many requests, and Vector does not retry
 * a 400: an event its decoder passed and the writer refuses is dropped and
 * logged, and the rest commit. */
export function handler(lake: Lake, log: (...data: unknown[]) => void = console.error): (req: Request) => Promise<Response> {
  return async (req) => {
    const { pathname } = new URL(req.url);
    if (req.method === "GET" && pathname === "/health") {
      return (await lake.healthy()) ? new Response(null, { status: 200 }) : unavailable();
    }
    const audit = pathname === "/audit";
    if (req.method !== "POST" || (!audit && pathname !== "/batch")) return new Response("not found", { status: 404 });
    let body: unknown;
    try {
      body = JSON.parse(await req.text());
    } catch (e) {
      if (e instanceof SyntaxError) return new Response(e.message, { status: 400 });
      throw e;
    }
    if (audit) body = { batch: [body] };
    const wrong = batchFault(body);
    if (wrong !== undefined) return new Response(wrong, { status: 400 });
    const batch = (body as { batch: unknown[] }).batch;
    const events: Event[] = [];
    const dropped: string[] = [];
    batch.forEach((raw, i) => {
      const bad = fault(raw, `batch[${i}]`, audit);
      if (bad === undefined) events.push(raw as Event);
      else dropped.push(bad);
    });
    if (audit && dropped.length) return new Response(dropped[0], { status: 400 });
    if (dropped.length) log(`dropped ${dropped.length} of ${batch.length} events Vector delivered:`, dropped.join("; "));
    if (!events.length) return new Response(null, { status: 204 });
    try {
      await lake.insert(events, audit);
    } catch (e) {
      if (!(e instanceof CatalogUnavailable)) throw e;
      log(e.message);
      return unavailable();
    }
    return new Response(null, { status: 204 });
  };
}

const unavailable = () => new Response("catalog unavailable", { status: 503 });

/** Runs `task` every `ms`, one run at a time. A run that meets an unavailable
 * catalog is logged and the next run retries; any other failure goes to `die`
 * and no run follows. */
export function maintainEvery(
  task: () => Promise<void>,
  ms: number,
  log: (...data: unknown[]) => void = console.error,
  die: (cause: unknown) => void = (cause) => {
    throw cause;
  },
): Disposable {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const tick = async () => {
    try {
      await task();
    } catch (e) {
      if (!(e instanceof CatalogUnavailable)) return die(e);
      log("lake maintenance met an unavailable catalog; the next run retries:", e.message);
    }
    if (!stopped) timer = setTimeout(tick, ms);
  };
  timer = setTimeout(tick, ms);
  return {
    [Symbol.dispose]() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

if (import.meta.main) {
  const { catalog, data, maintainEveryMs, retainSeconds } = config(Deno.env.toObject());
  const lake = await Lake.open(catalog, data);
  maintainEvery(() => lake.maintain(retainSeconds), maintainEveryMs);
  Deno.serve({ port: PORT, hostname: "0.0.0.0" }, handler(lake));
}
