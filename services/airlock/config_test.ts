import { assertEquals, assertThrows } from "@std/assert";
import { concurrencyOf, type Config, deploymentNamed, endpoints, expandedSink, identityOf, load, notDeployed, parseConfig, reaches } from "./config.ts";

// The shape pronto's #Deployments emits: a complete section per deployment,
// the dev one reaching a stand-in that production reaches at its origin.
const config: Config = {
  deployments: {
    dev: { tier: "dev", target: "compose", effects: { rate: { origin: "https://rates.example" }, charge: { bridge: "acquirer", url: "${BRIDGE_ACQUIRER_URL:-http://acquirer:3000}" }, mail: { bridge: "mail", deployed: false } } },
    live: { tier: "production", target: "docker", effects: { rate: { origin: "https://rates.example" }, charge: { origin: "https://api.acquirer.example" }, mail: null } },
  },
};

// A file holding a shared part, a schema digest or a mounted layer's is one
// an older generate wrote: each section is the whole of its deployment now.
Deno.test("config.json is its deployments' sections alone", () => {
  assertEquals(parseConfig(JSON.stringify(config), "config.json"), config);
  for (const stale of [{ ...config, shared: {} }, { ...config, schema: "s1" }, { deployments: [] }, { deployments: { dev: [] } }, {}]) {
    assertThrows(() => parseConfig(JSON.stringify(stale), "config.json"), Error, "config.json is not {deployments}: generate the app");
  }
});

Deno.test("a deployment is the section its name names", () => {
  const dev = deploymentNamed(config, "dev");
  assertEquals(dev.name, "dev");
  assertEquals(dev.section.tier, "dev");
  assertEquals(Object.keys(dev.effects).sort(), ["charge", "mail", "rate"]);
  assertEquals(deploymentNamed(config, "live").effects.charge, { origin: "https://api.acquirer.example" });
});

// A runtime told no deployment ran dev's, stand-ins and fake keys, wherever
// it was started: every runtime is told its deployment by name.
Deno.test("a deployment unnamed, or named one config.json does not hold, is refused, naming those it does", () => {
  assertThrows(() => deploymentNamed(config, undefined), Error, "PRONTO_DEPLOYMENT is not set: name one of dev, live");
  assertThrows(() => deploymentNamed(config, ""), Error, "PRONTO_DEPLOYMENT is not set: name one of dev, live");
  assertThrows(() => deploymentNamed(config, "staging"), Error, "PRONTO_DEPLOYMENT names staging, which config.json does not: one of dev, live");
});

// The docker appliance ran whatever deployment it was named, the dev one
// with its stand-ins among them.
Deno.test("a runtime of one target runs only a deployment on it", () => {
  assertEquals(deploymentNamed(config, "live", "docker").name, "live");
  assertThrows(() => deploymentNamed(config, "dev", "docker"), Error, "PRONTO_DEPLOYMENT names dev, which runs on compose, not docker: one of the deployments on docker, live");
  assertThrows(() => deploymentNamed(config, undefined, "docker"), Error, "PRONTO_DEPLOYMENT is not set: name one of the deployments on docker, live");
});

Deno.test("a sink of no known shape is refused, naming the effect", () => {
  const odd = { deployments: { dev: { effects: { charge: { bridge: "acquirer" } } } } };
  assertThrows(() => deploymentNamed(odd, "dev"), Error, "deployment dev's effect charge is no sink");
});

Deno.test("a deployment is read from the file its image was built with", async () => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/config.json`, JSON.stringify(config));
  assertEquals((await load(`${dir}/config.json`, { PRONTO_DEPLOYMENT: "live" }, "docker")).name, "live");
  await Deno.remove(dir, { recursive: true });
});

Deno.test("a bridge the deployment does not run, or no sink, settles not deployed; anything else is called", () => {
  const dev = deploymentNamed(config, "dev");
  assertEquals(notDeployed(dev, "charge", "failed"), null);
  assertEquals(notDeployed(dev, "rate", "failed"), null);
  assertEquals(notDeployed(dev, "mail", "failed"), { target: "failed", kind: "failed", data: { bridge: "mail", deployment: "dev", reason: "not deployed" }, reconciled: false });
  assertEquals(notDeployed(deploymentNamed(config, "live"), "mail", "failed")?.data, { deployment: "live", reason: "not deployed" });
  assertThrows(() => notDeployed(dev, "refund", "failed"), Error, "deployment dev names no sink for effect refund");
  // A driver that built the airlock without its deployment read undefined at
  // the first call instead of failing.
  assertThrows(() => notDeployed(undefined as never, "charge", "failed"), Error, "the airlock is told no deployment");
});

Deno.test("an endpoint per reached effect, at its origin, its bridge's URL or the gateway's", () => {
  const files = endpoints({
    charge: { bridge: "acquirer", url: "http://127.0.0.1:3000/actions/pay" },
    rate: { origin: "https://rates.example" },
    draft: { ai: "text", tier: "cheap", url: "http://tsbifrost:8090" },
    mail: { bridge: "mail", deployed: false },
    none: null,
  });
  assertEquals(Object.keys(files).sort(), ["charge.yaml", "draft.yaml", "rate.yaml"]);
  assertEquals(JSON.parse(files["charge.yaml"]), { apiVersion: "dapr.io/v1alpha1", kind: "HTTPEndpoint", metadata: { name: "charge" }, spec: { baseUrl: "http://127.0.0.1:3000/actions/pay" } });
  assertEquals(JSON.parse(files["rate.yaml"]).spec.baseUrl, "https://rates.example");
  assertEquals(JSON.parse(files["draft.yaml"]).spec.baseUrl, "http://tsbifrost:8090");
});

const render = async (env: Record<string, string>, section: Config = config, target?: string) => {
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/config.json`, JSON.stringify(section));
  // What a previous start rendered for another configuration.
  await Deno.mkdir(`${dir}/out`);
  await Deno.writeTextFile(`${dir}/out/stale.yaml`, JSON.stringify({ spec: { baseUrl: "https://stale.example" } }));
  const run = await new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-config", `--allow-read`, `--allow-write=${dir}/out`, "--allow-env", new URL("./render.ts", import.meta.url).pathname, `${dir}/config.json`, `${dir}/out`, ...(target === undefined ? [] : [target])],
    env, clearEnv: true, stdout: "piped", stderr: "piped",
  }).output();
  const files = run.success ? Object.fromEntries(await Array.fromAsync(Deno.readDir(`${dir}/out`), async (f) => [f.name, JSON.parse(await Deno.readTextFile(`${dir}/out/${f.name}`)).spec.baseUrl])) : {};
  await Deno.remove(dir, { recursive: true });
  return { success: run.success, stderr: new TextDecoder().decode(run.stderr), files };
};

Deno.test("render writes the running deployment's endpoints, its references filled from the environment", async () => {
  assertEquals((await render({ PRONTO_DEPLOYMENT: "dev" })).files, { "charge.yaml": "http://acquirer:3000", "rate.yaml": "https://rates.example" });
  assertEquals((await render({ PRONTO_DEPLOYMENT: "dev", BRIDGE_ACQUIRER_URL: "http://127.0.0.1:8081" })).files["charge.yaml"], "http://127.0.0.1:8081");
  assertEquals((await render({ PRONTO_DEPLOYMENT: "live" })).files, { "charge.yaml": "https://api.acquirer.example", "rate.yaml": "https://rates.example" });
});

Deno.test("render refuses a deployment on another target than the one its runtime names", async () => {
  const run = await render({ PRONTO_DEPLOYMENT: "dev" }, config, "docker");
  assertEquals(run.success, false);
  assertEquals(run.stderr.includes("PRONTO_DEPLOYMENT names dev, which runs on compose, not docker"), true, run.stderr);
  assertEquals((await render({ PRONTO_DEPLOYMENT: "live" }, config, "docker")).files["charge.yaml"], "https://api.acquirer.example");
});

Deno.test("render stops on a reference the environment does not fill, naming it and where it is read", async () => {
  const unset: Config = { ...config, deployments: { live: { effects: { charge: { origin: "${ACQUIRER_ORIGIN}" } } } } };
  const run = await render({ PRONTO_DEPLOYMENT: "live" }, unset);
  assertEquals(run.success, false);
  assertEquals(run.stderr.includes("ACQUIRER_ORIGIN is not set (effects.charge.origin)"), true, run.stderr);
  assertEquals((await render({ PRONTO_DEPLOYMENT: "staging" })).stderr.includes("PRONTO_DEPLOYMENT names staging"), true);
  assertEquals((await render({})).stderr.includes("PRONTO_DEPLOYMENT is not set: name one of dev, live"), true);
});

// A daprd restarted on a configuration that no longer reaches an effect kept
// serving the endpoint its last start rendered.
Deno.test("render writes the directory it is given afresh, leaving nothing an earlier start rendered", async () => {
  assertEquals(Object.keys((await render({ PRONTO_DEPLOYMENT: "dev" })).files).sort(), ["charge.yaml", "rate.yaml"]);
});

Deno.test("only an effect whose sink is called is reached", () => {
  const dev = deploymentNamed(config, "dev");
  assertEquals(["charge", "rate", "mail"].map((n) => reaches(dev, n)), [true, true, false]);
  assertEquals(reaches(deploymentNamed(config, "live"), "mail"), false);
});

// An origin's reference set empty rendered baseUrl "", and an http one a
// vendor's key went to in the clear; neither is told by its value, which may
// be a secret's.
Deno.test("an expanded sink is an https origin or an absolute URL, refused naming the effect and its reference, never the value", () => {
  assertEquals(expandedSink("charge", { origin: "${ACQUIRER_ORIGIN}" }, { ACQUIRER_ORIGIN: "https://api.acquirer.example" }), { origin: "https://api.acquirer.example" });
  assertEquals(expandedSink("charge", { bridge: "acquirer", url: "${URL:-http://acquirer:3000}/actions/pay" }, {}), { bridge: "acquirer", url: "http://acquirer:3000/actions/pay" });
  assertEquals(expandedSink("mail", { bridge: "mail", deployed: false }, {}), { bridge: "mail", deployed: false });
  assertEquals(expandedSink("mail", null, {}), null);
  for (const value of ["", "http://secret-host.example", "https://secret-host.example/path"]) {
    const e = assertThrows(() => expandedSink("charge", { origin: "${ACQUIRER_ORIGIN}" }, { ACQUIRER_ORIGIN: value }), Error, "effect charge's origin ${ACQUIRER_ORIGIN} expands to no https origin without a path");
    assertEquals(value !== "" && e.message.includes(value), false, e.message);
  }
  assertThrows(() => expandedSink("draft", { ai: "text", tier: "cheap", url: "${TSBIFROST_URL}" }, { TSBIFROST_URL: "tsbifrost:8090" }), Error, "effect draft's url ${TSBIFROST_URL} expands to no absolute http(s) URL");
});

Deno.test("a deployment runs one effect at a time unless its section says", () => {
  const running = (airlock?: unknown) => concurrencyOf({ name: "live", effects: {}, section: airlock === undefined ? {} : { airlock: airlock as never } });
  assertEquals(running(), 1);
  assertEquals(running({ concurrency: 4 }), 4);
  for (const bad of [null, {}, 4, { concurrency: 0 }, { concurrency: 11 }, { concurrency: 1.5 }, { concurrency: "4" }, { concurrency: 4, lanes: 2 }]) {
    assertThrows(() => running(bad), Error, "deployment live's airlock is not {concurrency}, an integer from 1 to 10: generate the app");
  }
});

Deno.test("render refuses a sink its environment expands to no URL", async () => {
  const unset: Config = { ...config, deployments: { live: { effects: { charge: { origin: "${ACQUIRER_ORIGIN}" } } } } };
  const run = await render({ PRONTO_DEPLOYMENT: "live", ACQUIRER_ORIGIN: "" }, unset);
  assertEquals(run.success, false);
  assertEquals(run.stderr.includes("effect charge's origin ${ACQUIRER_ORIGIN} expands to no https origin without a path"), true, run.stderr);
});

// The edge release refused a broker that expanded to no https origin by
// quoting what it expanded to, which may be a secret's: the refusal names the
// deployment and the setting, as an expanded sink's does.
Deno.test("a deployment's broker expands from the environment and is refused naming the deployment and setting, never the value", () => {
  const signing = (identity: unknown) => deploymentNamed({ deployments: { staging: { tier: "sandbox", target: "cloudflare", identity } as never } }, "staging");
  const brokered = signing({ providers: ["email"], broker: "${BROKER}" });
  assertEquals(identityOf(brokered, { BROKER: "https://id.example.test" }), { providers: ["email"], broker: "https://id.example.test" });
  assertEquals(identityOf(signing({ providers: [] }), {}), { providers: [] });
  assertEquals(identityOf(deploymentNamed(config, "live"), {}), undefined);
  for (const value of ["http://secret-host.test", "https://secret-host.test/path", "not a url"]) {
    const e = assertThrows(() => identityOf(brokered, { BROKER: value }), Error, "deployment staging's identity.broker expands to no https origin without a path");
    assertEquals(e.message.includes(value), false);
  }
  assertThrows(() => identityOf(brokered, {}), Error, "BROKER is not set (deployment staging's identity.broker)");
  assertEquals(identityOf(signing({ providers: ["google"], passkeys: "step-up" }), {}), { providers: ["google"], passkeys: "step-up" });
  assertThrows(() => identityOf(signing({ providers: [], passkeys: "step-up" }), {}), Error, "deployment staging's identity restricts passkeys to step-up and offers no provider to sign in through");
  assertEquals(identityOf(signing({ providers: ["google"], passkeys: "off" }), {}), { providers: ["google"], passkeys: "off" });
  assertThrows(() => identityOf(signing({ providers: [], passkeys: "off" }), {}), Error, "deployment staging's identity turns passkeys off and offers no provider to sign in through");
  assertThrows(() => identityOf(signing({ providers: "email" }), {}), Error, "deployment staging's identity is not {providers, broker?, passkeys?: \"enrolled\" | \"step-up\" | \"off\", exchange?}");
});

Deno.test("a deployment's exchange keys expand from the environment, refused naming the setting when unset", () => {
  const exchanging = deploymentNamed({ deployments: { staging: { tier: "sandbox", target: "cloudflare", identity: { providers: [], exchange: { onfly: { keys: [{ alg: "HS256", key: "${ONFLY_SECRET}" }] } } } } as never } }, "staging");
  assertEquals(identityOf(exchanging, { ONFLY_SECRET: "s" }), { providers: [], exchange: { onfly: { keys: [{ alg: "HS256", key: "s" }] } } });
  assertThrows(() => identityOf(exchanging, {}), Error, "ONFLY_SECRET is not set (deployment staging's identity.exchange.onfly.keys[0].key)");
});
