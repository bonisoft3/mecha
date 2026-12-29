// A deployment's runtime configuration: pronto's config.json (its
// #Deployments), a complete section per deployment. The running one is the
// section PRONTO_DEPLOYMENT names, which every runtime is told: none infers
// it. Read in layers: the file the image was built with, the section, and the
// environment filling the references its reader expands (expand.ts).

import { ORIGIN, type Outcome } from "./reentry.ts";
import { expand, expandString, type Json } from "./expand.ts";

/** An effect's sink in a deployment: an origin, a bridge or the AI gateway
 * with the URL its daprd endpoint dials, a bridge the deployment does not run,
 * or none. */
export type Sink =
  | { origin: string }
  | { bridge: string; url: string }
  | { bridge: string; deployed: false }
  | { ai: string; tier: string; url: string }
  | null;

type Section = { readonly [key: string]: Json | Sink };

export type Config = { deployments: { readonly [name: string]: Section } };

/** One deployment's configuration. */
export type Deployment = { name: string; section: Section; effects: Record<string, Sink> };

const object = (v: unknown): v is Section => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseConfig(text: string, at: string): Config {
  const c = JSON.parse(text) as unknown;
  if (!object(c) || Object.keys(c).join(",") !== "deployments" || !object(c.deployments) || !Object.values(c.deployments).every(object)) {
    throw new Error(`${at} is not {deployments}: generate the app`);
  }
  return c as unknown as Config;
}

const sink = (s: unknown, at: string): Sink => {
  const keys = object(s) ? Object.keys(s).sort().join(",") : "";
  const strings = (...ks: string[]) => ks.every((k) => typeof (s as Section)[k] === "string");
  if (
    s === null || (keys === "origin" && strings("origin")) || (keys === "bridge,url" && strings("bridge", "url")) ||
    (keys === "bridge,deployed" && strings("bridge") && (s as Section).deployed === false) || (keys === "ai,tier,url" && strings("ai", "tier", "url"))
  ) return s as Sink;
  throw new Error(`${at} is no sink: {origin}, {bridge, url}, {bridge, deployed: false}, {ai, tier, url} or null`);
};

/** The section `name` names; where a runtime runs one target alone, a
 * deployment on it. */
export function deploymentNamed(config: Config, name: string | undefined, target?: string): Deployment {
  const known = Object.entries(config.deployments).filter(([, d]) => target === undefined || d.target === target).map(([n]) => n);
  const among = `${target === undefined ? "" : `the deployments on ${target}, `}${known.join(", ")}`;
  if (name === undefined || name === "") throw new Error(`PRONTO_DEPLOYMENT is not set: name one of ${among}`);
  if (!Object.hasOwn(config.deployments, name)) throw new Error(`PRONTO_DEPLOYMENT names ${name}, which config.json does not: one of ${among}`);
  if (!known.includes(name)) throw new Error(`PRONTO_DEPLOYMENT names ${name}, which runs on ${config.deployments[name].target}, not ${target}: one of ${among}`);
  const section = config.deployments[name];
  const effects = section.effects ?? {};
  if (!object(effects)) throw new Error(`deployment ${name}'s effects are not an object`);
  return { name, section, effects: Object.fromEntries(Object.entries(effects).map(([n, s]) => [n, sink(s, `deployment ${name}'s effect ${n}`)])) };
}

/** The outcome of an effect the deployment does not reach, or null where it
 * does: a permanent failure, settled without a handler or sink call, so it
 * spends no run and leaves no dead letter. */
export function notDeployed(deployment: Deployment, effect: string, onError: string): Outcome | null {
  if (deployment === undefined) throw new Error(`effect ${effect}: the airlock is told no deployment, which settles it by its sink`);
  if (!Object.hasOwn(deployment.effects, effect)) throw new Error(`deployment ${deployment.name} names no sink for effect ${effect}: generate the app`);
  const s = deployment.effects[effect];
  if (s !== null && !("deployed" in s)) return null;
  const data = { ...(s === null ? {} : { bridge: s.bridge }), deployment: deployment.name, reason: "not deployed" };
  return { target: onError, kind: "failed", data, reconciled: false };
}

/** The most a deployment may run at once: Graphile's pool and the airlock's
 * hold ten connections each. */
export const MAX_CONCURRENCY = 10;

/** How many jobs the deployment's airlock runs at once: one unless its
 * section says. */
export function concurrencyOf(deployment: Deployment): number {
  const airlock = deployment.section.airlock as { concurrency?: unknown } | undefined;
  if (airlock === undefined) return 1;
  const n = object(airlock) && Object.keys(airlock).join() === "concurrency" ? airlock.concurrency : undefined;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_CONCURRENCY) {
    throw new Error(`deployment ${deployment.name}'s airlock is not {concurrency}, an integer from 1 to ${MAX_CONCURRENCY}: generate the app`);
  }
  return n;
}

/** Whether the deployment calls the effect's sink: one it does not reach it
 * settles not deployed, and reads none of its keys. */
export function reaches(deployment: Deployment, effect: string): boolean {
  if (!Object.hasOwn(deployment.effects, effect)) throw new Error(`deployment ${deployment.name} names no sink for effect ${effect}: generate the app`);
  const s = deployment.effects[effect];
  return s !== null && !("deployed" in s);
}

const absolute = (url: string) => {
  const u = URL.parse(url);
  return u !== null && (u.protocol === "http:" || u.protocol === "https:");
};

/** One effect's sink with its references expanded from `env`: an origin an
 * https origin without a path, a bridge's or the gateway's URL an absolute
 * http(s) one. A refusal names the effect and the unexpanded value, never what
 * it expanded to, which may be a secret's. */
export function expandedSink(effect: string, sink: Sink, env: { readonly [name: string]: string | undefined }): Sink {
  if (sink === null || "deployed" in sink) return sink;
  const field = "origin" in sink ? "origin" : "url";
  const template = "origin" in sink ? sink.origin : sink.url;
  const value = expandString(template, env, `effects.${effect}.${field}`);
  if ("origin" in sink) {
    if (!ORIGIN.test(value)) throw new Error(`effect ${effect}'s origin ${template} expands to no https origin without a path`);
    return { origin: value };
  }
  if (!absolute(value)) throw new Error(`effect ${effect}'s url ${template} expands to no absolute http(s) URL`);
  return { ...sink, url: value };
}

/** What the deployment's section says of sign-in, its broker expanded from
 * `env` and held to an https origin without a path; none where the section
 * carries no identity. `passkeys` is stated only where it is `enrolled`,
 * `step-up`, or `off`. A refusal names the deployment and the setting, never
 * what the broker expanded to, which may be a secret's. */
export function identityOf(deployment: Deployment, env: { readonly [name: string]: string | undefined }): { providers: string[]; broker?: string; passkeys?: "enrolled" | "step-up" | "off"; exchange?: Json } | undefined {
  const id = deployment.section.identity as { [key: string]: unknown } | undefined;
  if (id === undefined) return undefined;
  const at = `deployment ${deployment.name}'s identity`;
  const { providers, broker: template, passkeys, exchange, ...rest } = object(id) ? id : { providers: undefined, broker: undefined, passkeys: undefined, exchange: undefined };
  if (
    !object(id) || Object.keys(rest).length > 0 || !Array.isArray(providers) || !providers.every((p) => typeof p === "string") ||
    (template !== undefined && typeof template !== "string") ||
    (passkeys !== undefined && passkeys !== "enrolled" && passkeys !== "step-up" && passkeys !== "off") ||
    (exchange !== undefined && !object(exchange))
  ) throw new Error(`${at} is not {providers, broker?, passkeys?: "enrolled" | "step-up" | "off", exchange?}: generate the app`);
  if (passkeys === "enrolled" && providers.length === 0) throw new Error(`${at} enrolls passkeys and offers no provider to make an account through: generate the app`);
  if (passkeys === "step-up" && providers.length === 0) throw new Error(`${at} restricts passkeys to step-up and offers no provider to sign in through: generate the app`);
  if (passkeys === "off" && providers.length === 0) throw new Error(`${at} turns passkeys off and offers no provider to sign in through: generate the app`);
  const mode: { passkeys?: "enrolled" | "step-up" | "off" } = passkeys === undefined ? {} : { passkeys };
  // An exchange's keys may name the variable a deployment's secret sits in.
  const exchanged = exchange === undefined ? {} : { exchange: expand(exchange as Json, env, `${at}.exchange`) };
  if (template === undefined) return { providers: [...providers], ...mode, ...exchanged };
  const broker = expandString(template, env, `${at}.broker`);
  if (!ORIGIN.test(broker)) throw new Error(`${at}.broker expands to no https origin without a path`);
  return { providers: [...providers], broker, ...mode, ...exchanged };
}

/** A call's body to the AI gateway: the handler's, whose own tier routes it,
 * since one effect may call several (a drawing's cheap sketch and heavy
 * finish); a body naming none takes the tier the deployment's sink names,
 * which a layer may set. A body-less call (a model listing) names no tier. */
export function tieredBody(effect: string, tier: string, body: unknown): unknown {
  if (body === undefined) return body;
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(`effect ${effect} calls the AI gateway, whose body is a JSON object, not ${Array.isArray(body) ? "an array" : typeof body}`);
  }
  return "tier" in body ? body : { ...body, tier };
}

/** The airlock daprd's HTTPEndpoint per effect the deployment reaches, by
 * file name, from effects whose references are expanded. JSON, which daprd
 * reads as the YAML it is. */
export function endpoints(effects: Record<string, Sink>): Record<string, string> {
  return Object.fromEntries(Object.entries(effects).flatMap(([name, s]) => {
    if (s === null || "deployed" in s) return [];
    const baseUrl = "origin" in s ? s.origin : s.url;
    return [[`${name}.yaml`, JSON.stringify({ apiVersion: "dapr.io/v1alpha1", kind: "HTTPEndpoint", metadata: { name }, spec: { baseUrl } }) + "\n"]];
  }));
}

/** The running deployment: the section PRONTO_DEPLOYMENT names of the file
 * at `builtIn`, on `target` where one is given. */
export async function load(builtIn: string, env: { readonly [name: string]: string | undefined }, target?: string): Promise<Deployment> {
  return deploymentNamed(parseConfig(await Deno.readTextFile(builtIn), builtIn), env.PRONTO_DEPLOYMENT, target);
}
