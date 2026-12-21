// What a cluster refuses of the steps its database runs at initdb, which
// services its change feed brings, and where it places the airlock.
//
//   deno test --no-config --no-lock --allow-read --allow-write --allow-env --allow-run=cue,nu cluster_test.ts

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { ENDOWABLE } from "./services/compute/language.ts";

const MECHA = fileURLToPath(new URL(".", import.meta.url));

type Effect = { name: string; origin?: string; bridge?: string; ai?: "text" | "image"; tier?: "cheap" | "heavy"; handler?: string; secrets?: string[]; simulator?: true; deployed?: false };
type Bridge = { name: string; container: string; port?: number; action?: string; targets?: string[]; instance_type?: string; simulator?: boolean | Record<string, unknown>; appliance?: Record<string, unknown> };
type State = {
  migrations: string[];
  pipelines: { name: string; file: string; group?: string }[];
  schedules: string[];
  computations: { name: string; file: string; to: string[]; wasm: string[]; onComplete?: string; risingwave?: string }[];
  duckstreamEngine?: "duckdb-snapshot" | "risingwave";
  effects?: Effect[];
  pgroll?: Record<string, { operations: unknown[] }>;
  pgrollDir?: string;
  bridges?: Bridge[];
};

const cluster = (state: Partial<State>, capabilities: Record<string, unknown>, meta: Record<string, unknown> = {}) => {
  const given: State = { migrations: [], pipelines: [], schedules: [], computations: [], ...state };
  // Effects name their sinks in a consumer's config.json.
  const config = state.effects?.length ? { config: "config.json" } : {};
  return `#Cluster & {meta: {app: "t", images: [string]~(Image,_): name: Image, bounds: {authStatementMs: 5000, tickerCallMs: 35000}} & ${JSON.stringify({ ...config, ...meta })}, state: ${JSON.stringify(given)}, capabilities: ${JSON.stringify(capabilities)}}`;
};

/** `field` of a cluster given `state` and `capabilities`, as `cue export` answers it. */
async function exported(state: Partial<State>, field: string, capabilities: Record<string, unknown> = {}, meta: Record<string, unknown> = {}) {
  return await evaluated(`(${cluster(state, capabilities, meta)}).${field}`);
}

/** `field` of the cluster lowered into a bayt project named `p`. */
async function lowered(state: Partial<State>, field: string) {
  return await evaluated(`(#Runtime & {project: "p", cluster: ${cluster(state, {})}}).${field}`);
}

async function evaluated(expression: string) {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", expression],
    cwd: MECHA,
    stdout: "piped",
    stderr: "piped",
  }).output();
  const text = (b: Uint8Array) => new TextDecoder().decode(b);
  return { ok: out.success, value: out.success ? JSON.parse(text(out.stdout)) : undefined, stderr: text(out.stderr) };
}

const copied = (state: Partial<State>) => exported(state, "surface.targets.database.dockerfile.copy[0].srcs");

Deno.test("database guards accept a single refusal or ordered nonempty checks", async () => {
  for (const guard of [
    { sql: "true", reason: "busy" },
    { checks: [{ sql: "true", reason: "guest" }, { sql: "false", reason: "busy" }] },
  ]) {
    const got = await evaluated(`#MachineSetup.guards & {admit: ${JSON.stringify(guard)}}`);
    assert.equal(got.ok, true, got.stderr);
    assert.deepEqual(got.value.admit, guard);
  }
  for (const guard of [
    { checks: [] },
    { checks: [{ sql: "true", reason: "Invalid" }] },
    { checks: [{ sql: "true" }] },
    { sql: "true", reason: "busy", checks: [{ sql: "false", reason: "guest" }] },
  ]) {
    const got = await evaluated(`#MachineSetup.guards & {admit: ${JSON.stringify(guard)}}`);
    assert.equal(got.ok, false, JSON.stringify(guard));
  }
});

Deno.test("a computation alone gets a durable CDC consumer without a clock", async () => {
  const got = await exported({
    duckstreamEngine: "duckdb-snapshot",
    computations: [{ name: "c", file: "c.js", to: ["sink"], wasm: [] }],
  }, "surface.targets");
  assert.equal(got.ok, true, got.stderr);
  assert.equal(got.value.clock, undefined);
  assert.equal(got.value.risingwave, undefined);
  assert.equal(got.value.compute.compose.environment.DUCKSTREAM_ENGINE, "${DUCKSTREAM_ENGINE:-duckdb-snapshot}");
  assert.equal(got.value.ticker, undefined);
  assert.equal(got.value.launch.compose.depends_on.transform.condition, "service_started");
  assert.equal(got.value.launch.compose.depends_on.conduit.condition, "service_healthy");
  assert.equal(got.value.compute.compose.depends_on.conduit.condition, "service_healthy");
  assert.equal(got.value.compute.compose.environment.CDC_SLOT, "t_conduit_slot");
  assert.ok(got.value.redis);
  assert.ok(got.value.conduit);
  assert.deepEqual(got.value.transform.dockerfile.cmd, [
    "streams",
    "--no-api",
    "-r",
    "/cdc-trace.yaml",
    "/durable-retry.yaml",
    "/compute-events.yaml",
  ]);
  assert.equal(
    got.value.transform.compose.environment.COMPUTE_GROUP,
    "t-compute",
  );
  // Compute opens its port after its bootstrap run; an invalidation delivered
  // before that is refused and spends the consumer's bounded retries.
  assert.equal(
    got.value.transform.compose.depends_on.compute.condition,
    "service_healthy",
  );
  assert.equal(got.value.launch.compose.depends_on.compute.condition, "service_healthy");
  assert.deepEqual(got.value.compute.compose.healthcheck.test, ["CMD", "portcheck", "--port", "9997"]);
  assert.match(got.value.transform.dockerfile.epilogue[0], /label: cdc_trace_join/);
  assert.match(got.value.transform.dockerfile.epilogue[1], /durable retry at start/);
  assert.match(
    got.value.transform.dockerfile.epilogue[2],
    /client_id: compute/,
  );
  assert.equal(
    "every" in
      JSON.parse(got.value.compute.compose.environment.COMPUTATIONS)[0],
    false,
  );
});

Deno.test("compute configuration carries only declared completion RPCs and refuses invalid identifiers", async () => {
  const computation = { name: "chances", file: "chances.js", to: ["chance"], wasm: [] };
  const field = "surface.targets.compute.compose.environment.COMPUTATIONS";
  const plain = await exported({ computations: [computation] }, field);
  assert.equal(plain.ok, true, plain.stderr);
  assert.equal("onComplete" in JSON.parse(plain.value)[0], false);
  for (const onComplete of ["capture_team_odds_history", "_" + "a".repeat(62)]) {
    const declared = await exported({ computations: [{ ...computation, onComplete }] }, field);
    assert.equal(declared.ok, true, declared.stderr);
    assert.equal(JSON.parse(declared.value)[0].onComplete, onComplete);
  }
  for (const onComplete of ["", "Capture", "rpc/capture", "capture-name", "a".repeat(64)]) {
    const refused = await exported({ computations: [{ ...computation, onComplete }] }, field);
    assert.equal(refused.ok, false, onComplete);
    assert.match(refused.stderr, /onComplete: invalid value/);
    assert.equal((await exported({ computations: [{ ...computation, onComplete }] }, "state.computations")).ok, false, onComplete);
  }
});

// The refusals below are only refusals if this passes.
Deno.test("steps that each hold digits of their own are copied as given", async () => {
  const migrations = ["m/000_a.sql", "m/004_b.sql", "fixtures/020_c.sql"];
  const got = await copied({ migrations });
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value, migrations);
});

// Postgres globs the initdb directory under en_US.utf8, which skips
// punctuation, so it ran 002a_rls.sql before 002_grants.sql while the replay,
// sorting by byte, applied them the other way round. Names that open with
// three digits no other step holds are ordered by those digits under both.
Deno.test("a step whose name does not open with three digits and `_` is refused", async () => {
  for (const name of ["m/002a_x.sql", "m/identity.sql", "m/02_x.sql"]) {
    const got = await copied({ migrations: [name] });
    assert.equal(got.ok, false, name);
    assert.match(got.stderr, /out of bound/, name);
  }
});

Deno.test("two steps holding the same digits are refused", async () => {
  const got = await copied({ migrations: ["m/004_a.sql", "n/004_b.sql"] });
  assert.equal(got.ok, false);
  assert.match(got.stderr, /_initdb\."004": conflicting values/);
});

Deno.test("a step taking the digits of a step mecha places is refused", async () => {
  const floor = await copied({ migrations: ["m/003_x.sql"] });
  assert.equal(floor.ok, false);
  assert.match(floor.stderr, /_initdb\."003": conflicting values/);

  const scheduled = await copied({ migrations: ["m/800_x.sql"], schedules: ["tick"] });
  assert.equal(scheduled.ok, false);
  assert.match(scheduled.stderr, /_initdb\."800": conflicting values/);
});

// GolAberto's own steps hold 010 through 047, the schedule's old 020 among them.
Deno.test("a schedule leaves the low hundreds to the caller's steps", async () => {
  const got = await copied({ migrations: ["m/020_x.sql", "m/021_y.sql"], schedules: ["tick"] });
  assert.equal(got.ok, true, got.stderr);
});

const FEED = ["conduit", "mesh-events", "redis", "transform"];

/** The change feed's services a cluster runs, and the ones its launch waits on. */
async function feed(state: Partial<State>, capabilities: Record<string, boolean> = {}) {
  const targets = await exported(state, "surface.targets", capabilities);
  assert.equal(targets.ok, true, targets.stderr);
  const t = targets.value as Record<string, { compose?: { depends_on?: Record<string, unknown> } }>;
  const waited = Object.keys(t.launch.compose?.depends_on ?? {});
  return { run: FEED.filter((n) => n in t), waited: FEED.filter((n) => waited.includes(n)) };
}

// truco's conduit crash-looped: it has a database and no pipeline, so the
// feed's publication named no table and conduit refused its source.
Deno.test("a cluster given neither a pipeline nor a schedule runs no change feed", async () => {
  assert.deepEqual(await feed({}), { run: [], waited: [] });
});

Deno.test("a ticker needs a change feed only when a stream consumes its ticks", async () => {
  const schedules = ["tick"];
  assert.deepEqual(await feed({ schedules }), { run: [], waited: [] });
  assert.deepEqual(await feed({ schedules, pipelines: [{ name: "p", file: "p.yaml", group: "p" }] }), { run: FEED, waited: FEED });
  const got = await exported({ schedules }, "capabilities", { capture: true });
  assert.equal(got.ok, false);
  assert.match(got.stderr, /capabilities\.capture: conflicting values/);
});

Deno.test("a cluster given a pipeline refuses the change feed off", async () => {
  const got = await exported({ pipelines: [{ name: "p", file: "p.yaml", group: "p" }] }, "capabilities", { capture: false });
  assert.equal(got.ok, false);
  assert.match(got.stderr, /capabilities\.capture: conflicting values/);
});

const AIRLOCK = ["airlock", "airlock-mesh"];
const PROBE: Effect = { name: "probe", origin: "https://sink.example.test" };

type Targets = Record<string, {
  dockerfile: { cmd?: unknown; entrypoint?: string[]; copy?: { srcs: string[]; dst: string; from?: unknown }[] };
  compose: { depends_on?: Record<string, unknown>; environment?: Record<string, string>; networks?: unknown };
}>;

async function targets(state: Partial<State>, meta: Record<string, unknown> = {}): Promise<Targets> {
  const got = await evaluated(`(${cluster(state, {}, meta)}).surface.targets`);
  assert.equal(got.ok, true, got.stderr);
  return got.value;
}

// The airlock exists only where a program declares an effect, as the ticker
// exists only where one declares a schedule: placed anywhere else it would be
// a worker listening for jobs nobody enqueues, and the steps a database that
// never claims a ledger runs for nothing.
Deno.test("a cluster with no effect places no airlock, no steps of its own and no networks", async () => {
  for (const state of [{}, { schedules: ["tick"] }, { pipelines: [{ name: "p", file: "p.yaml", group: "p" }] }]) {
    const t = await targets(state);
    assert.deepEqual(AIRLOCK.filter((n) => n in t), [], JSON.stringify(state));
    assert.deepEqual(Object.keys(t.launch.compose.depends_on ?? {}).filter((n) => n.startsWith("airlock")), []);
    const dsts = (t.database.dockerfile.copy ?? []).map((c) => c.dst);
    assert.deepEqual(dsts.filter((d) => /\/01[12]_/.test(d)), []);
    assert.equal((await exported(state, "surface.networks")).ok, false, "no networks to declare");
  }
});

Deno.test("an effect places the airlock and its daprd, and the ticker and clock to wake them, and launch waits on them", async () => {
  const t = await targets({ effects: [PROBE] });
  assert.deepEqual(AIRLOCK.filter((n) => n in t), AIRLOCK);
  assert.deepEqual(t.launch.compose.depends_on?.airlock, { condition: "service_healthy" });
  assert.deepEqual(t.launch.compose.depends_on?.clock, { condition: "service_started" });
  assert.equal("airlock-clock" in t, false, "the worker hears an enqueue at its commit; the platform's ticker wakes a cluster asleep");
  assert.equal(t.ticker.compose.environment?.WAKE_URLS, "http://airlock:9997/healthz");
  assert.equal((await targets({ schedules: ["tick"] })).ticker.compose.environment?.WAKE_URLS, "");
  assert.equal((await targets({ schedules: ["tick"], effects: [PROBE] })).ticker.compose.environment?.WAKE_URLS, "http://airlock:9997/healthz");
  assert.deepEqual(Object.keys(t.airlock.compose.environment ?? {}).sort(), ["AIRLOCK_DIR", "DATABASE_URL", "MESH_URL", "ORIGIN", "PRONTO_DEPLOYMENT"]);
  assert.deepEqual(t.airlock.dockerfile.cmd, [
    "run", "--frozen", "--unstable-worker-options", "--allow-net=database:5432,airlock-mesh:3500,0.0.0.0:9997",
    "--allow-read", "--allow-env", "--allow-sys", "main.ts",
  ]);
  assert.deepEqual(t.airlock.dockerfile.copy, [
    { srcs: ["services/airlock/effects.json"], dst: "/airlock/effects.json" },
    { srcs: ["config.json"], dst: "/airlock/config.json" },
    { srcs: ["effects/probe.js"], dst: "/airlock/effects/probe.js" },
  ]);
  // The Deno base lacks system roots, so daprd needs its mesh image's CA bundle for HTTPS sinks.
  assert.deepEqual(t["airlock-mesh"].dockerfile.copy, [
    { srcs: ["/daprd"], dst: "/daprd", from: { name: "mesh" } },
    { srcs: ["/etc/ssl/certs/ca-certificates.crt"], dst: "/etc/ssl/certs/ca-certificates.crt", from: { name: "mesh" } },
    { srcs: ["/app/airlock/dapr.yaml"], dst: "/dapr/config.yaml", from: { name: "airlock" } },
    { srcs: ["config.json"], dst: "/airlock/config.json" },
  ]);
  const meshStart = (t["airlock-mesh"].dockerfile.entrypoint ?? []).join(" ");
  assert.match(meshStart, /render\.ts \/airlock\/config\.json \/dapr\/airlock\/effects compose && exec \/daprd /);
  assert.ok(meshStart.includes("--config /dapr/config.yaml"));
  assert.equal(t["airlock-mesh"].compose.environment?.AIRLOCK_ORIGINS, "https://sink.example.test");
  const staged = (t.database.dockerfile.copy ?? []).filter((c) => c.from !== undefined);
  // The schedule table rides inside 012 (bayt.cue), ahead of a caller's steps.
  assert.deepEqual(staged.map((c) => [c.srcs, c.dst]), [
    [["/usr/share/mecha/initdb/899_role_passwords.sh"], "/docker-entrypoint-initdb.d/899_role_passwords.sh"],
    [["/usr/share/mecha/initdb/011_graphile_worker.sql"], "/docker-entrypoint-initdb.d/011_graphile_worker.sql"],
    [["/usr/share/mecha/initdb/012_airlock.sql"], "/docker-entrypoint-initdb.d/012_airlock.sql"],
    [["/usr/share/mecha/initdb/013_airlock_job_key.sql"], "/docker-entrypoint-initdb.d/013_airlock_job_key.sql"],
  ]);
  const networks = await exported({ effects: [PROBE] }, "surface.networks");
  assert.deepEqual(networks.value, { airlock: { internal: true }, "airlock-out": { internal: true }, "airlock-wake": { internal: true }, "airlock-egress": {} });
});

// Every other service stands on the default network, so none of the airlock's
// may: one there could call the daprd's bindings API, which performs an effect
// with no claim and no ledger row.
Deno.test("the airlock reaches the world only through its daprd, which goes out on a network nothing else joins", async () => {
  const got = await lowered({ effects: [PROBE] }, "targets");
  assert.equal(got.ok, true, got.stderr);
  const t = got.value as Targets;
  const on = (n: string) => t[n].compose.networks as Record<string, { aliases: string[] }>;
  const joined = (nw: string) => Object.keys(t).filter((n) => nw in on(n)).sort();
  assert.deepEqual(on("airlock"), { airlock: { aliases: ["airlock"] }, "airlock-wake": { aliases: ["airlock"] } });
  // The ticker's wake reaches the airlock's health port on a network the two hold alone.
  assert.deepEqual(on("ticker"), { default: { aliases: ["ticker"] }, "airlock-wake": { aliases: ["ticker"] } });
  assert.deepEqual(joined("airlock-wake"), ["airlock", "ticker"]);
  assert.deepEqual(on("airlock-mesh"), {
    airlock: { aliases: ["airlock-mesh"] },
    "airlock-out": { aliases: ["airlock-mesh"] },
    "airlock-egress": { aliases: ["airlock-mesh"] },
  });
  assert.deepEqual(on("database"), { default: { aliases: ["database"] }, airlock: { aliases: ["database"] } });
  for (const n of ["crud", "caddy", "electric", "launch"]) assert.deepEqual(on(n), { default: { aliases: [n] } }, n);
  assert.deepEqual(joined("airlock-egress"), ["airlock-mesh"]);
  assert.deepEqual(joined("default").filter((n) => n.startsWith("airlock")), []);
});

Deno.test("a step taking the airlock's digits is refused only where an effect is declared", async () => {
  for (const m of ["m/011_x.sql", "m/012_x.sql"]) {
    assert.equal((await copied({ migrations: [m] })).ok, true, m);
    const got = await copied({ migrations: [m], effects: [PROBE] });
    assert.equal(got.ok, false, m);
    assert.match(got.stderr, /_initdb\."01[12]": conflicting values/, m);
  }
});

// The airlock's daprd sits on the cluster's default network. A service's name
// there, or an address, is refused by its spelling; a name that resolves
// inward is not seen by spelling, and is the record's residual.
Deno.test("an origin that is not an https DNS name of two labels or more is refused", async () => {
  for (const origin of [
    "http://api.pay.example", "https://api.pay.example/v1", "https://database", "https://database:5432",
    "https://10.0.0.1", "https://[::1]", "https://user@api.pay.example", "https://API.pay.example",
  ]) {
    const got = await exported({ effects: [{ name: "x", origin }] }, "surface.targets");
    assert.equal(got.ok, false, origin);
  }
});

Deno.test("an effect whose name is not a DNS label is refused", async () => {
  for (const name of ["Pay", "-pay", "pay_x", "pay-"]) {
    const got = await exported({ effects: [{ name, origin: PROBE.origin }] }, "surface.targets");
    assert.equal(got.ok, false, name);
  }
});

Deno.test("a key a simulator takes has a default, since no account stands behind it", async () => {
  const t = await targets({ effects: [{ ...PROBE, simulator: true, secrets: ["SIMULATED_KEY"] }, { ...PROBE, name: "other", secrets: ["REAL_KEY"] }] });
  assert.equal(t.airlock.compose.environment?.SIMULATED_KEY, "${SIMULATED_KEY:-simulator}");
  assert.equal(t.airlock.compose.environment?.REAL_KEY, "${REAL_KEY:?REAL_KEY is required: an effect declares it}");
});

Deno.test("a secret reaches the airlock as a required variable, with no default, once however many effects name it", async () => {
  const t = await targets({ effects: [{ ...PROBE, secrets: ["PROBE_KEY", "SHARED_KEY"] }, { ...PROBE, name: "other", secrets: ["SHARED_KEY"] }] });
  assert.equal(t.airlock.compose.environment?.PROBE_KEY, "${PROBE_KEY:?PROBE_KEY is required: an effect declares it}");
  assert.equal(t.airlock.compose.environment?.SHARED_KEY, "${SHARED_KEY:?SHARED_KEY is required: an effect declares it}");
  for (const secret of ["probe_key", "1KEY", ""]) {
    const got = await exported({ effects: [{ ...PROBE, secrets: [secret] }] }, "surface.targets");
    assert.equal(got.ok, false, secret);
  }
});

// A release tells a secret from the airlock's wiring by name, so one named as
// the wiring would be written into a manifest as wiring.
Deno.test("an effect's secret is never named as the airlock's own environment", async () => {
  for (const secret of ["BLOB_URL", "PORT", "ORIGIN", "PRONTO_DEPLOYMENT", "AIRLOCK_DIR", "MESH_URL", "DATABASE_URL", "PGPASSWORD", "PGOPTIONS", "AIRLOCK_APP_DIR", "BAYT_LOCAL_WORK_DIR", "SAYT_PLATFORM", "HTTPS_PROXY", "DENO_DIR", "LD_PRELOAD", "PATH"]) {
    const got = await exported({ effects: [{ ...PROBE, secrets: [secret] }] }, "surface.targets");
    assert.equal(got.ok, false, secret);
  }
});

// A shell left naming a release's deployment sent the local stack's effects
// to that deployment's vendors: launch on the host inherits the caller's
// environment, and render.ts ran the deployment it named.
Deno.test("the local stack's airlock and its daprd run the dev deployment, whatever the caller's environment names", async () => {
  const t = await targets({ effects: [PROBE] });
  for (const n of ["airlock", "airlock-mesh"]) assert.equal(t[n].compose.environment?.PRONTO_DEPLOYMENT, "dev", n);
  assert.match((t["airlock-mesh"].dockerfile.entrypoint ?? []).join(" "), /render\.ts \/airlock\/config\.json \/dapr\/airlock\/effects compose && exec \/daprd /);
  const host = await exported({ effects: [PROBE] }, `surface.targets["airlock-mesh"].entrypoint.do`);
  assert.ok(String(host.value).includes("render.ts') 'config.json' ($dir | path join 'airlock' 'effects') compose;"), host.value);
});

// An effect's endpoint renders into a directory of its own, made afresh at
// each start: one the deployment no longer reaches stayed behind and daprd
// kept serving it.
Deno.test("the daprd loads its fixed resources and the effects' endpoints from directories of their own", async () => {
  const t = await targets({ effects: [PROBE] });
  const start = (t["airlock-mesh"].dockerfile.entrypoint ?? []).join(" ");
  assert.ok(start.includes("--resources-path /dapr/airlock --resources-path /dapr/airlock/effects"), start);
  const host = String((await exported({ effects: [PROBE] }, `surface.targets["airlock-mesh"].entrypoint.do`)).value);
  assert.ok(host.includes("--resources-path ($dir | path join 'airlock') --resources-path ($dir | path join 'airlock' 'effects')"), host);
});

// A dev section's reference to a variable compose's daprd was never handed
// rendered its default in compose while the host honoured it.
Deno.test("the daprd takes each variable the dev deployment's configuration names from the caller, where the stack sets none", async () => {
  const t = await targets({ effects: [PROBE] }, { configEnv: ["ACQUIRER_ORIGIN", "TSBIFROST_URL"] });
  const env = t["airlock-mesh"].compose.environment ?? {};
  assert.equal(env.ACQUIRER_ORIGIN, "${ACQUIRER_ORIGIN:-}");
  assert.equal(env.TSBIFROST_URL, undefined, "a variable the stack sets is its own");
  assert.equal(t.airlock.compose.environment?.ACQUIRER_ORIGIN, undefined, "the airlock reads no sink");
});

// A dev start stopped for the key of an effect the dev deployment settles not
// deployed, whose bridge has no simulator.
Deno.test("a key of an effect the dev deployment does not reach is not required of the local stack", async () => {
  const t = await targets({ effects: [{ ...PROBE, secrets: ["PROBE_KEY"] }, { ...PROBE, name: "other", secrets: ["UNREACHED_KEY"], deployed: false }] });
  assert.equal(t.airlock.compose.environment?.PROBE_KEY, "${PROBE_KEY:?PROBE_KEY is required: an effect declares it}");
  assert.equal(t.airlock.compose.environment?.UNREACHED_KEY, undefined);
});

// The container itself is its simulator, as for a runner whose SMTP
// server a test points inside the stack.
const MAIL: Bridge = { name: "mail", container: "smtp", simulator: true };
const CONFIRM: Effect = { name: "confirm", bridge: "mail" };
const activepiecesConfig = { image: {name: "img"}, source: "activepieces/integrations", secrets: ["SMTP_AUTH_JSON"] };
const activepiecesTarget = (config = activepiecesConfig) => `(#ActivepiecesContainer & ${JSON.stringify(config)}).target`;
const withContainers = (state: Partial<State>, containers: string) => `(${cluster(state, {})} & {surface: targets: ${containers}})`;
const runtimeWith = (state: Partial<State>, containers: string, field = "targets") =>
  evaluated(`(#Runtime & {project: "p", cluster: ${withContainers(state, containers)}}).${field}`);

Deno.test("Activepieces is an ordinary container serving an Airlock bridge", async () => {
  const got = await runtimeWith({effects: [PROBE, CONFIRM], bridges: [MAIL]}, `{smtp: ${activepiecesTarget()}}`);
  assert.equal(got.ok, true, got.stderr);
  const t = got.value;
  const bridge = t.smtp;
  assert.equal(bridge.dockerfile.workdir, "/app");
  assert.deepEqual(bridge.srcs.globs, ["activepieces/integrations/**"]);
  assert.equal(bridge.dockerfile.cmd, undefined);
  assert.deepEqual(bridge.compose.networks, {"airlock-out": {aliases: ["smtp"]}, "bridge-mail-egress": {aliases: ["smtp"]}});
  const networks = await exported({ effects: [PROBE, CONFIRM], bridges: [MAIL] }, "surface.networks");
  assert.deepEqual(networks.value["bridge-mail-egress"], {});
  assert.deepEqual(bridge.compose.environment, {
    ACTIVEPIECES_MANIFEST: "/app/manifest.json",
    ACTIVEPIECES_REGISTRY: "/app/registry.ts",
    PORT: "8080",
    SMTP_AUTH_JSON: "${SMTP_AUTH_JSON:?SMTP_AUTH_JSON is required by the integration hatch}",
  });
  assert.equal(t["airlock-mesh"].compose.environment.AIRLOCK_BRIDGES, "mail");
  assert.deepEqual(t["airlock-mesh"].compose.depends_on["p-smtp"], { condition: "service_started" });
  assert.ok(t["airlock-mesh"].deps.includes(":smtp:outs"));
  assert.equal(t["airlock-mesh"].compose.environment.AIRLOCK_ORIGINS, "https://sink.example.test");
});

Deno.test("the local stack runs a bridge only as its simulator", async () => {
  // A simulator replaces the fields it names and keeps the rest of the
  // container: its name, port, environment and bridge networks.
  const stub = await runtimeWith(
    {effects: [CONFIRM], bridges: [{ name: "mail", container: "smtp", simulator: {dockerfile: {from: {name: "stub@sha256:fixture"}}} }]},
    `{smtp: {dockerfile: from: name: "real@sha256:fixture", compose: environment: {PORT: "8080"}}}`,
  );
  assert.equal(stub.ok, true, stub.stderr);
  assert.equal(stub.value.smtp.dockerfile.from.name, "stub@sha256:fixture");
  assert.deepEqual(stub.value.smtp.compose.environment, {PORT: "8080"});
  assert.deepEqual(stub.value.smtp.compose.networks, {"airlock-out": {aliases: ["smtp"]}, "bridge-mail-egress": {aliases: ["smtp"]}});
  // Without a simulator the real container never starts locally: none wired,
  // none waited on, though the release's container is declared.
  const bare = await runtimeWith({effects: [PROBE, CONFIRM], bridges: [{ name: "mail", container: "smtp" }]}, `{smtp: ${activepiecesTarget()}}`);
  assert.equal(bare.ok, true, bare.stderr);
  assert.equal(bare.value.smtp, undefined);
  assert.equal(bare.value["airlock-mesh"].compose.environment.AIRLOCK_BRIDGES, "");
  assert.deepEqual(bare.value["airlock-mesh"].compose.depends_on, {});
});

// `simulator: {}` ran the real container under a simulator's name: one that
// states no image is refused, and a container that is its own simulator says
// `simulator: true`, the one other form.
Deno.test("a simulator is the container itself or an image of its own, never neither", async () => {
  const smtp = `{smtp: {dockerfile: from: name: "real@sha256:fixture", compose: environment: {PORT: "8080"}}}`;
  const stub = {dockerfile: {from: {name: "stub@sha256:fixture"}}};
  for (const bridge of [{simulator: {}}, {simulator: false}, {simulator: stub, standIn: true}]) {
    const got = await runtimeWith({effects: [CONFIRM], bridges: [{ name: "mail", container: "smtp", ...bridge } as unknown as Bridge]}, smtp);
    assert.equal(got.ok, false, JSON.stringify(bridge));
  }
  const own = await runtimeWith({effects: [CONFIRM], bridges: [MAIL]}, smtp);
  assert.equal(own.ok, true, own.stderr);
  assert.equal(own.value.smtp.dockerfile.from.name, "real@sha256:fixture");
  assert.equal(own.value["airlock-mesh"].compose.environment.AIRLOCK_BRIDGES, "mail");
});

Deno.test("Activepieces container requires valid secret names", async () => {
  for (const secret of ["smtp_auth", "1KEY", ""]) {
    const got = await evaluated(activepiecesTarget({...activepiecesConfig, secrets: [secret]}));
    assert.equal(got.ok, false, secret);
  }
});

Deno.test("a custom acquisition container gets the bridge role without mail configuration or implicit database access", async () => {
  const state = {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", port: 9090, simulator: true}]};
  const got = await runtimeWith(state, `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture", cmd: ["crawl"]}, compose: environment: {CALLBACK_TOKEN: "restricted"}}}`);
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value.crawler.dockerfile.cmd, ["crawl"]);
  assert.deepEqual(got.value.crawler.compose.environment, {CALLBACK_TOKEN: "restricted"});
  assert.deepEqual(got.value.crawler.compose.networks, {"airlock-out": {aliases: ["crawler"]}, "bridge-crawl-egress": {aliases: ["crawler"]}});
  assert.deepEqual(got.value["airlock-mesh"].compose.depends_on["p-crawler"], {condition: "service_started"});
  const explicit = await runtimeWith(state, `{crawler: {dockerfile: from: name: "crawler", compose: networks: ["callbacks"]}}`);
  assert.equal(explicit.ok, true, explicit.stderr);
  assert.deepEqual(explicit.value.crawler.compose.networks.callbacks, {aliases: ["crawler"]});
});

// Cloudflare ships the container's own image, so the real container is built
// here without the docker appliance's form, and a container that only pulls
// its image is refused: the publish would have nothing to build.
Deno.test("a bridge on cloudflare builds its real container and needs a Dockerfile", async () => {
  const state = {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], simulator: true}]};
  const got = await runtimeWith(state, `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture", cmd: ["crawl"]}, compose: environment: {CALLBACK_TOKEN: "restricted"}}}`);
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value["crawler-appliance"].dockerfile.cmd, ["crawl"]);
  assert.equal(got.value["crawler-appliance"].compose.manual, true);
  const pulled = await runtimeWith(state, `{crawler: {dockerfile: from: null, compose: image: "ghcr.io/example/crawler:1"}}`);
  assert.equal(pulled.ok, false);
  assert.match(pulled.stderr, /builds no image from a Dockerfile/);
  const crawler = `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture", cmd: ["crawl"]}, compose: {}}}`;
  const sized = await runtimeWith(
    {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], instance_type: "standard-1", simulator: true}]},
    crawler,
  );
  assert.equal(sized.ok, true, sized.stderr);
  const unsized = await runtimeWith(
    {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", instance_type: "standard-1", simulator: true}]},
    crawler,
  );
  assert.equal(unsized.ok, false);
  assert.match(unsized.stderr, /sets instance_type.*without naming cloudflare/);
  const unknownTier = await runtimeWith(
    {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], instance_type: "jumbo", simulator: true}]},
    crawler,
  );
  assert.equal(unknownTier.ok, false);
});

// The appliance target kept the container's `entrypoint.after` without the
// waits' deps, which bayt refuses, and dropped `compose.environment`, which
// the cloudflare publish reads from the compose file bayt renders for it.
Deno.test("a bridge's real container keeps its entrypoint and environment and none of the stack's waits", async () => {
  const state = {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], simulator: true}]};
  const got = await runtimeWith(state, `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture", cmd: ["crawl"]}, entrypoint: {do: "crawl", env: {MODE: "live"}, after: {database: "healthy"}}, expose: http: {port: 8080, env: "PORT"}, compose: {environment: {CALLBACK_TOKEN: "restricted"}, build: args: {PROFILE: "release"}, depends_on: {database: {condition: "service_healthy"}}}}}`);
  assert.equal(got.ok, true, got.stderr);
  const appliance = got.value["crawler-appliance"];
  assert.equal(appliance.entrypoint.after, undefined);
  assert.deepEqual(appliance.entrypoint.env, {MODE: "live"});
  assert.equal(appliance.expose.http.env, "PORT");
  // The build args ride along: bayt renders them into the compose file the
  // publish forwards as the image's build variables.
  assert.deepEqual(appliance.compose, {manual: true, environment: {CALLBACK_TOKEN: "restricted"}, build: {args: {PROFILE: "release"}}});
  assert.equal(appliance.deps, undefined);
});

Deno.test("a container on cloudflare states its process in its Dockerfile, not in compose", async () => {
  const state = {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], simulator: true}]};
  for (const compose of [`command: ["crawl"]`, `entrypoint: ["/bin/crawl"]`]) {
    const got = await runtimeWith(state, `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture"}, compose: {${compose}}}}`);
    assert.equal(got.ok, false, compose);
    assert.match(got.stderr, /compose.command or compose.entrypoint/);
  }
  const docker = await runtimeWith({...state, bridges: [{name: "crawl", container: "crawler", targets: ["docker"], appliance: {srcs: ["/bin/crawl"], command: ["/bin/crawl"], port: 8090}}]}, `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture"}, compose: {command: ["crawl"]}}}`);
  assert.equal(docker.ok, true, docker.stderr);
});

// Two bridges on one container unified two ports onto its one `expose`, and
// on cloudflare built two containers from one image.
Deno.test("bridges share a container on one port, and on cloudflare a container is one bridge's", async () => {
  const effects = [{name: "fetch", bridge: "crawl"}, {name: "scan", bridge: "scrape"}];
  const crawler = `{crawler: {dockerfile: {from: name: "crawler@sha256:fixture"}, compose: {}}}`;
  const shared = await runtimeWith({effects, bridges: [{name: "crawl", container: "crawler", simulator: true}, {name: "scrape", container: "crawler"}]}, crawler);
  assert.equal(shared.ok, true, shared.stderr);
  const ports = await runtimeWith({effects, bridges: [{name: "crawl", container: "crawler", simulator: true}, {name: "scrape", container: "crawler", port: 8081}]}, crawler);
  assert.equal(ports.ok, false);
  assert.match(ports.stderr, /on different ports/);
  const cloudflare = await runtimeWith({effects, bridges: [{name: "crawl", container: "crawler", targets: ["cloudflare"], simulator: true}, {name: "scrape", container: "crawler"}]}, crawler);
  assert.equal(cloudflare.ok, false);
  assert.match(cloudflare.stderr, /which cloudflare runs as one bridge's container/);
});

Deno.test("a bridge cannot refer to an absent, removed or unbuilt container", async () => {
  for (const containers of ["{}", "{smtp: null}", "{smtp: {compose: {}}}"]) {
    const got = await runtimeWith({effects: [CONFIRM], bridges: [MAIL]}, containers);
    assert.equal(got.ok, false, containers);
  }
});

Deno.test("bridge references require DNS labels and a valid port", async () => {
  for (const bridge of [{...MAIL, name: "Mail"}, {...MAIL, container: "bad/name"}, {...MAIL, port: 0}, {...MAIL, port: 65536}]) {
    const got = await exported({effects: [CONFIRM], bridges: [bridge]}, "surface.targets");
    assert.equal(got.ok, false, JSON.stringify(bridge));
  }
});

Deno.test("an effect reaches one origin or one declared bridge, never both and never an undeclared one", async () => {
  for (const [effects, bridges] of [
    [[{ name: "confirm", bridge: "smtp" }], [MAIL]],
    [[{ name: "confirm", bridge: "mail", origin: PROBE.origin }], [MAIL]],
    [[{ name: "confirm" }], [MAIL]],
  ] as [Effect[], Bridge[]][]) {
    const got = await exported({ effects, bridges }, "surface.targets");
    assert.equal(got.ok, false, JSON.stringify(effects));
  }
});

// Two languages hold one list: what the cages can endow (language.ts) and what
// a declaration may name (#CageEndowments).
Deno.test("a declaration may name exactly what the cages can endow", async () => {
  const out = await new Deno.Command("cue", { args: ["eval", ".:cluster", "-e", "#CageEndowments", "--out", "json"], cwd: MECHA, stdout: "piped" }).output();
  assert.deepEqual(JSON.parse(new TextDecoder().decode(out.stdout)).sort(), [...ENDOWABLE].sort());
});

// The ticker writes as `service` on the token's role claim, so crud verifies
// the token wherever something wakes; the auth plane itself stays a choice.
Deno.test("a cluster that wakes has crud verify the service token, without the auth plane", async () => {
  for (const state of [{ effects: [PROBE] }, { schedules: ["tick"] }]) {
    const t = await targets(state);
    assert.equal(t.crud.compose.environment?.PGRST_JWT_SECRET, "${PGRST_JWT_SECRET:-mecha-dev-secret-please-override-32ch}");
    assert.equal(t.auth, undefined);
  }
  const quiet = await targets({});
  assert.equal(quiet.crud.compose.environment?.PGRST_JWT_SECRET, undefined);
});

Deno.test("a cluster given an effect refuses the data plane off", async () => {
  const got = await exported({ effects: [PROBE] }, "capabilities", { server: false });
  assert.equal(got.ok, false);
  assert.match(got.stderr, /capabilities\.server: conflicting values/);
});

// Electric is run as released: a flag is a behaviour nothing here has
// weighed against the premises the shape gate states (services/auth/main.ts).
Deno.test("electric runs with no feature flags", async () => {
  const got = await exported({}, "surface.targets.electric.compose.environment", { server: true });
  assert.equal(got.ok, true, got.stderr);
  assert.equal("ELECTRIC_FEATURE_FLAGS" in got.value, false);
  assert.equal(typeof got.value.ELECTRIC_SECRET, "string");
});

// electric's password is the deployment's: the schema leaves it unset, so a
// Kubernetes operator's secret is not overwritten when migrations run, and the
// database's initdb sets it from the variable electric's URL carries. initdb
// trusts only loopback, so a password the two disagreed on would refuse
// electric's connection.
Deno.test("electric's password reaches the role and its URL from one variable", async () => {
  const got = await exported({}, "surface.targets", { server: true });
  assert.equal(got.ok, true, got.stderr);
  const password = got.value.database.compose.environment.ELECTRIC_PASSWORD;
  assert.match(password, /^\$\{ELECTRIC_PASSWORD:-/);
  assert.equal(
    got.value.electric.compose.environment.DATABASE_URL,
    `postgresql://electric:${password}@database:5432/\${POSTGRES_DB:-t}?sslmode=disable`,
  );
  const placed = got.value.database.dockerfile.copy.filter((c: { dst: string }) => c.dst.endsWith("/899_role_passwords.sh"));
  assert.deepEqual(placed.map((c: { srcs: string[] }) => c.srcs), [["/usr/share/mecha/initdb/899_role_passwords.sh"]]);
  // PostgREST's login, set by the same step: one variable for the role and the
  // URL, or crud's first connection is refused. It is not postgres, whose
  // login would apply no token role's statement_timeout.
  const authenticator = got.value.database.compose.environment.AUTHENTICATOR_PASSWORD;
  assert.match(authenticator, /^\$\{AUTHENTICATOR_PASSWORD:-/);
  assert.equal(
    got.value.crud.compose.environment.PGRST_DB_URI,
    `postgres://authenticator:${authenticator}@database:5432/\${POSTGRES_DB:-t}`,
  );
  assert.equal(got.value.crud.compose.environment.PGRST_DB_AGGREGATES_ENABLED, "true");
});

Deno.test("the database publishes its port on loopback only", async () => {
  const got = await exported({}, "surface.targets.database.compose.ports");
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value, ["127.0.0.1::5432"]);
});

Deno.test("initdb guards receive the HMAC secret independently of CRUD verification mode", async () => {
  const secret = "${PGRST_JWT_SECRET:-mecha-dev-secret-please-override-32ch}";
  const cases: [Partial<State>, Record<string, unknown>, string | undefined][] = [
    [{ schedules: ["tick"] }, { server: true }, secret],
    [{}, { server: true }, undefined],
    [{}, { server: true, issuers: true }, "${PGRST_JWKS:-" + secret + "}"],
  ];
  for (const [state, capabilities, crudKey] of cases) {
    const got = await exported(state, "surface.targets", capabilities);
    assert.equal(got.ok, true, got.stderr);
    assert.equal(got.value.database.compose.environment.PGRST_JWT_SECRET, secret);
    assert.equal(got.value.crud.compose.environment.PGRST_JWT_SECRET, crudKey);
  }
});

Deno.test("a caller step on the electric password's digits is refused", async () => {
  const got = await exported({ migrations: ["m/899_late.sql"] }, "surface.targets.database", { server: true });
  assert.equal(got.ok, false);
  assert.match(got.stderr, /_initdb\."899": conflicting values/);
});

// An app that takes mecha's images by name builds on these pins in every
// checkout, so one that could move under it, without a release version and
// a digest, is refused.
async function pinOf(pin: string, service = "database") {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", `(#Published & {${service}: ${JSON.stringify(pin)}}).${service}`],
    cwd: MECHA,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
}
const digest = "sha256:" + "a".repeat(64);

Deno.test("a pin naming a release and a digest is taken", async () => {
  const got = await pinOf(`bonitao/mecha-database:0.2.0@${digest}`);
  assert.equal(got.ok, true, got.stderr);
});

Deno.test("a pin without a digest is refused", async () => {
  const got = await pinOf("bonitao/mecha-database:0.2.0");
  assert.equal(got.ok, false);
  assert.match(got.stderr, /database: invalid value/);
});

Deno.test("a pin by a tag that is not a release is refused", async () => {
  const got = await pinOf(`bonitao/mecha-database:latest@${digest}`);
  assert.equal(got.ok, false);
  assert.match(got.stderr, /database: invalid value/);
});

Deno.test("a pin under another service's key is refused", async () => {
  const got = await pinOf(`bonitao/mecha-auth:0.2.0@${digest}`);
  assert.equal(got.ok, false);
  assert.match(got.stderr, /database: invalid value/);
});

// A release tagged with a prerelease version publishes one.
Deno.test("a pin naming a prerelease is taken", async () => {
  const got = await pinOf(`bonitao/mecha-database:0.3.0-rc.1@${digest}`);
  assert.equal(got.ok, true, got.stderr);
});

Deno.test("a pin under a key that names no image is refused", async () => {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", `(#Published & {"mesh-image": "bonitao/mecha-mesh-image:0.2.0@${digest}"})`],
    cwd: MECHA,
    stderr: "piped",
  }).output();
  assert.equal(out.success, false);
});

Deno.test("a lake pin must name the lake image", async () => {
  const lake = await pinOf(`bonitao/mecha-lake:0.2.0@${digest}`, "lake");
  assert.equal(lake.ok, true, lake.stderr);
  const wrong = await pinOf(`bonitao/mecha-compute:0.2.0@${digest}`, "lake");
  assert.equal(wrong.ok, false);
  assert.match(wrong.stderr, /lake: invalid value/);
});

Deno.test("the release builds exactly the published images", async () => {
  const out = await new Deno.Command("cue", { args: ["export", ".:cluster", "-e", "[for s in #Images {s}, for s in #EventsImages {s}]"], cwd: MECHA, stdout: "piped" }).output();
  assert.equal(out.success, true);
  const images: string[] = JSON.parse(new TextDecoder().decode(out.stdout));
  const cd = await Deno.readTextFile(`${MECHA}.github/workflows/cd.yml`);
  const matrix = cd.match(/^\s+service: (\[.*\])$/m);
  assert.ok(matrix, "cd.yml lists its services as one inline matrix");
  assert.deepEqual(matrix[1].slice(1, -1).split(",").map((s) => s.trim()), images);
});

Deno.test("the standalone Activepieces Dockerfile matches the shared build recipe", async () => {
  const out = await new Deno.Command("cue", {
    args: ["export", "./services/activepieces:activepieces", "-e", "Dockerfile", "--out", "text"],
    cwd: MECHA, stdout: "piped", stderr: "piped",
  }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  const dockerfile = new TextDecoder().decode(out.stdout);
  assert.equal(dockerfile, await Deno.readTextFile(`${MECHA}services/activepieces/Dockerfile`));
});

// The migration runner is the database image run as a runner: pgroll and the
// script ship there, so one image serves both and one pin names it.
Deno.test("the migrate runner takes the database image", async () => {
  const cluster = `#Cluster & {meta: {app: "t", images: [string]: name: "img", bounds: {authStatementMs: 5000, tickerCallMs: 35000}}, state: {migrations: [], pipelines: [], schedules: [], pgroll: {"01_a": {operations: []}}}}`;
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", `{from: (${cluster}).surface.targets.migrate.dockerfile.from, entrypoint: (${cluster}).surface.targets.migrate.dockerfile.entrypoint}`],
    cwd: MECHA, stdout: "piped", stderr: "piped",
  }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  assert.deepEqual(JSON.parse(new TextDecoder().decode(out.stdout)), { from: { name: "img" }, entrypoint: ["/migrate.sh"] });
});

Deno.test("materialized migrations keep engine payloads out of the build request", async () => {
  const pgroll = { "01_engine": { operations: [{ sql: { up: `SELECT '${"x".repeat(32_768)}';`, onComplete: true } }] } };
  const state = { pgroll, pgrollDir: "services/database/pgroll" };
  const got = await lowered(state, "targets.migrate");
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value.srcs.globs, ["services/database/pgroll/01_engine.json"]);
  assert.deepEqual(got.value.dockerfile.copy, [{ srcs: ["services/database/pgroll/01_engine.json"], dst: "/pgroll/" }]);
  assert.deepEqual(got.value.dockerfile.epilogue, []);
  assert.ok(JSON.stringify(got.value).length < 4096);

  const inline = await exported({ pgroll }, "surface.targets.migrate.dockerfile.epilogue");
  assert.equal(inline.ok, true, inline.stderr);
  assert.match(inline.value[0], /base64 -d/);

  const invalid = await exported({ pgrollDir: state.pgrollDir, pgroll: { "01_engine": { operations: [{ unknown_operation: {} }] } } }, "state.pgroll");
  assert.equal(invalid.ok, false, "selecting files must still validate the declared migration grammar");
});

// The schedule table is initdb's alone: a volume older than the cluster's
// first schedule lacks it, and the runner is told to refuse that volume.
Deno.test("a schedule makes the migrate runner require its table", async () => {
  const env = async (schedules: string[]) => {
    const cluster = `#Cluster & {meta: {app: "t", images: [string]: name: "img", bounds: {authStatementMs: 5000, tickerCallMs: 35000}}, state: {migrations: [], pipelines: [], schedules: ${JSON.stringify(schedules)}, pgroll: {"01_a": {operations: []}}}}`;
    const out = await new Deno.Command("cue", {
      args: ["export", ".:cluster", "-e", `(${cluster}).surface.targets.migrate.compose.environment`],
      cwd: MECHA, stdout: "piped", stderr: "piped",
    }).output();
    assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
    return JSON.parse(new TextDecoder().decode(out.stdout));
  };
  assert.equal((await env(["tick"])).REQUIRED_TABLES, "schedule");
  assert.equal((await env([])).REQUIRED_TABLES, undefined);
});

// The blob store is rclone's own image: the bucket made and the server
// started by its entrypoint, no image of mecha's.
Deno.test("the blob store runs rclone's own image", async () => {
  const got = await exported({}, "surface.targets[\"rclone-s3\"].dockerfile", { blobs: true });
  assert.equal(got.ok, true, got.stderr);
  assert.match(got.value.from.name, /^rclone\/rclone:[0-9.]+@sha256:[0-9a-f]{64}$/);
  assert.match(got.value.entrypoint.join(" "), /mkdir -p .*RCLONE_LOCAL_BUCKET.* && exec rclone serve s3/);
});

Deno.test("a cluster requires the core published images; Activepieces, pglite-workerd, and duckdb-workerd stay outside #Cluster.meta.images", async () => {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", "{images: [for k, _ in #Cluster.meta.images {k}], published: #Images}"],
    cwd: MECHA, stdout: "piped", stderr: "piped",
  }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  const { images, published } = JSON.parse(new TextDecoder().decode(out.stdout));
  assert.deepEqual([...images].sort(), published.filter((s: string) => s !== "activepieces" && s !== "pglite" && s !== "duckdb-workerd").sort());
  assert.deepEqual([...published].sort(), ["activepieces", "airlock", "auth", "clock", "compute", "conduit", "database", "duckdb-workerd", "extensions", "mesh", "pglite", "ticker"]);
});

Deno.test("#MechaPglite is a valid pinned release image", async () => {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", "#MechaPglite", "--out", "text"],
    cwd: MECHA, stdout: "piped", stderr: "piped",
  }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  assert.match(new TextDecoder().decode(out.stdout).trim(), /^bonitao\/mecha-pglite:[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?@sha256:[0-9a-f]{64}$/);
});

Deno.test("#DuckdbWorkerd is a valid pinned release image", async () => {
  const out = await new Deno.Command("cue", {
    args: ["export", ".:cluster", "-e", "#DuckdbWorkerd", "--out", "text"],
    cwd: MECHA, stdout: "piped", stderr: "piped",
  }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  assert.match(new TextDecoder().decode(out.stdout).trim(), /^bonitao\/mecha-duckdb-workerd:[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?@sha256:[0-9a-f]{64}$/);
});

// A provider's settings are the deployment's, over defaults the program may
// give; one turned on whose client nobody gives fails at the auth service's
// start (services/auth/oidc.ts).
Deno.test("a sign-in provider turns auth on and reaches it as one the deployment turns on, and an unknown one is refused", async () => {
  const on = await exported({}, "surface.targets.auth.compose.environment", { signIn: { google: {} } });
  assert.equal(on.ok, true, on.stderr);
  assert.equal(on.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-}");
  // The rest are the deployment's to set or leave, an issuer in Google's place among them.
  assert.equal(on.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-}");
  assert.equal(on.value.OIDC_GOOGLE_AUTHORIZE_PARAMS, "${OIDC_GOOGLE_AUTHORIZE_PARAMS:-}");
  const off = await exported({}, "surface.targets.auth.compose.environment", { auth: true });
  assert.equal(off.ok, true, off.stderr);
  assert.equal("OIDC_GOOGLE_CLIENT_ID" in off.value, false);
  assert.equal((await exported({}, "capabilities", { signIn: { google: {} }, auth: false })).ok, false);
  assert.equal((await exported({}, "capabilities", { signIn: { myspace: {} } })).ok, false);
});

// A cluster outside pronto turned its providers on from OIDC_PROVIDERS, a
// second source beside config.json: every auth service reads its
// deployment's section, mecha's own config.json where its consumer gives none.
Deno.test("auth reads its deployment's section of config.json: the consumer's, else mecha's own of its sign-in", async () => {
  for (const env of [
    await exported({}, "surface.targets.auth.compose.environment", { signIn: { google: {} } }),
    await exported({}, "surface.targets.auth.compose.environment", { signIn: { google: {} } }, { config: "config.json" }),
  ]) {
    assert.equal(env.ok, true, env.stderr);
    assert.deepEqual([env.value.PRONTO_CONFIG, env.value.PRONTO_DEPLOYMENT, "OIDC_PROVIDERS" in env.value], ["/auth/config.json", "dev", false]);
  }
  const own = await exported({}, "surface.targets.auth", { signIn: { google: {}, bluesky: {} } });
  assert.equal(own.ok, true, own.stderr);
  const body = '{"deployments":{"dev":{"identity":{"providers":["google","bluesky"]}}}}';
  assert.equal(own.value.dockerfile.epilogue[0], `COPY <<'CONFIG' /auth/config.json\n${body}\nCONFIG`);
  assert.equal(own.value.srcs, undefined);
  assert.match(own.value.entrypoint.do, new RegExp(`'${body.replace(/[[\]{}]/g, "\\$&")}' \\| save -f \\$config; with-env \\{PRONTO_CONFIG: \\$config\\}`));
  const given = await exported({}, "surface.targets.auth", { auth: true }, { config: "config.json" });
  assert.equal(given.ok, true, given.stderr);
  assert.deepEqual(given.value.dockerfile.copy, [{ srcs: ["config.json"], dst: "/auth/config.json" }]);
  assert.deepEqual(given.value.srcs.globs, ["config.json"]);
  assert.match(given.value.entrypoint.do, /let config = \('config\.json' \| path expand\); with-env \{PRONTO_CONFIG: \$config\}/);
});

Deno.test("a provider's program defaults stand until the deployment sets its own, and a secret is never one", async () => {
  const google = { issuer: "http://localhost:28443", internal: "http://host.docker.internal:28443", client: "origin", scope: "openid", params: "provider=google" };
  const env = await exported({}, "surface.targets.auth.compose.environment", { signIn: { google } });
  assert.equal(env.ok, true, env.stderr);
  assert.equal(env.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-origin}");
  assert.equal(env.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-http://localhost:28443}");
  assert.equal(env.value.OIDC_GOOGLE_INTERNAL, "${OIDC_GOOGLE_INTERNAL:-http://host.docker.internal:28443}");
  assert.equal(env.value.OIDC_GOOGLE_SCOPE, "${OIDC_GOOGLE_SCOPE:-openid}");
  assert.equal(env.value.OIDC_GOOGLE_AUTHORIZE_PARAMS, "${OIDC_GOOGLE_AUTHORIZE_PARAMS:-provider=google}");
  assert.equal(env.value.OIDC_GOOGLE_CLIENT_SECRET, "${OIDC_GOOGLE_CLIENT_SECRET:-}");
  // compose would read a `$` or `}` in a default as its own syntax.
  for (const bad of [{ secret: "shh" }, { scope: "openid ${HOME}" }, { params: "a=}" }]) {
    assert.equal((await exported({}, "capabilities", { signIn: { google: bad } })).ok, false, JSON.stringify(bad));
  }
});

Deno.test("compute readiness preserves the startup allowance for each sequential native program", async () => {
  for (const duckstreamEngine of ["duckdb-snapshot", "risingwave"] as const) {
    for (const count of [1, 2]) {
      const computations = Array.from({ length: count }, (_, i) => ({ name: `analytics_${i}`, file: `program_${i}.js`, risingwave: `program_${i}.json`, to: [`metric_${i}`], wasm: [] }));
      const got = await exported({ duckstreamEngine, computations }, "surface.targets.compute.compose.healthcheck");
      assert.equal(got.ok, true, got.stderr);
      assert.equal(got.value.start_period, `${duckstreamEngine === "risingwave" ? 30 * count : 15}m`);
      assert.deepEqual(got.value.test, ["CMD", "portcheck", "--port", "9997"]);
    }
  }
});

Deno.test("RisingWave deployment selects its pinned internal service and ships the descriptor for either engine", async () => {
  for (const duckstreamEngine of ["duckdb-snapshot", "risingwave"] as const) {
    const got = await exported({ duckstreamEngine, computations: [{ name: "analytics", file: "duckstream/program.js", risingwave: "duckstream/risingwave.json", to: ["metric"], wasm: [] }] }, "surface.targets");
    assert.equal(got.ok, true, got.stderr);
    const { compute, risingwave, transform } = got.value;
    assert.equal(compute.entrypoint.env.DUCKSTREAM_ENGINE, "${DUCKSTREAM_ENGINE:-duckdb-snapshot}");
    assert.match(transform.entrypoint.do, /\$cdir \| path join 'events.yaml'/);
    assert.deepEqual(JSON.parse(transform["process-compose"].env.CDC_GROUPS), ["t-compute"]);
    assert.deepEqual(JSON.parse(transform.entrypoint.env.CDC_GROUPS), duckstreamEngine === "risingwave" ? [] : ["t-compute"]);
    assert.equal(compute.compose.environment.DUCKSTREAM_ENGINE, "${DUCKSTREAM_ENGINE:-" + duckstreamEngine + "}");
    // A host bind becomes /monorepo inside nested CI and Docker Desktop refuses it.
    assert.deepEqual(compute.compose.volumes, ["/state"]);
    assert.equal(compute.compose.environment.COMPUTE_STATE_DIR, "/state");
    assert.equal(compute.entrypoint.env.COMPUTE_STATE_DIR, undefined);
    assert.equal(JSON.parse(compute.compose.environment.COMPUTATIONS)[0].risingwave, "/app/computations/analytics.risingwave.json");
    assert.ok(compute.srcs.globs.includes("duckstream/risingwave.json"));
    assert.ok(compute.dockerfile.copy.some((copy: { srcs: string[]; dst: string }) => copy.srcs[0] === "duckstream/risingwave.json" && copy.dst === "/app/computations/analytics.risingwave.json"));
    assert.match(transform.dockerfile.epilogue[1], /durable retry at start/);
    assert.match(transform.dockerfile.epilogue[2], /client_id: compute/);
    if (duckstreamEngine === "risingwave") {
      assert.equal(risingwave.dockerfile.from.name, "risingwavelabs/risingwave:v3.1.1@sha256:b869358fa704250d25045d3575145ca59cfb67a558a08fa4f8fd375874c24d63");
      assert.deepEqual(risingwave.dockerfile.entrypoint, ["/usr/local/bin/risingwave-entry.sh"]);
      assert.deepEqual(risingwave.dockerfile.cmd, [
        "standalone",
        "--config-path", "/etc/risingwave/risingwave.toml",
        "--meta-opts=--listen-addr 127.0.0.1:5690 --advertise-addr 127.0.0.1:5690 --backend sqlite --sql-endpoint /root/.risingwave/metadata.db --state-store hummock+fs:///root/.risingwave/state_store --data-directory hummock_001",
        "--compute-opts=--listen-addr 127.0.0.1:5688 --meta-address http://127.0.0.1:5690 --total-memory-bytes 1879048192 --role both --parallelism 1",
        "--frontend-opts=--listen-addr 0.0.0.0:4566 --meta-addr http://127.0.0.1:5690 --frontend-total-memory-bytes 268435456",
        "--compactor-opts=--listen-addr 127.0.0.1:6660 --meta-address http://127.0.0.1:5690 --compactor-total-memory-bytes 1073741824 --compactor-meta-cache-memory-bytes 67108864 --compaction-worker-threads-number 1",
      ]);
      assert.ok(risingwave.dockerfile.epilogue.some((line: string) => line.includes("PRAGMA journal_mode=WAL")), "SQLite meta store must enable WAL before RisingWave opens it");
      assert.ok(risingwave.dockerfile.epilogue.some((line: string) => line.includes("default_parallelism = 1")), "ephemeral RisingWave must bound streaming actor parallelism");
      assert.ok(risingwave.dockerfile.epilogue.some((line: string) => line.includes("actor_runtime_worker_threads_num = 4")), "single-actor fragments still need multi-threaded Tokio execution across JNI and local SST I/O");
      assert.ok(risingwave.dockerfile.epilogue.some((line: string) => line.includes("streaming_read_attempt_timeout_ms = 15000")), "local Hummock object-store reads must tolerate container I/O contention");
      assert.ok(risingwave.dockerfile.epilogue.includes("ENV JAVA_TOOL_OPTIONS=-Xmx512m"), "connector JVM heap must be bounded in local containers");
      assert.ok(risingwave.dockerfile.epilogue.some((line: string) => line.includes("clean_all_foreground_jobs_on_recovery = false")), "recovery must not discard recoverable foreground backfills");
      assert.ok(!risingwave.dockerfile.epilogue.some((line: string) => line.includes("min_sst_retention_time_sec")), "short SST GC grace rejects long-running compactions; retain RisingWave's default");
      assert.deepEqual(risingwave.compose.volumes, ["/root/.risingwave"]);
      assert.deepEqual(risingwave.compose.healthcheck.test, ["CMD", "portcheck", "--port", "4566"]);
      assert.equal(risingwave.compose.ports, undefined);
      assert.equal(compute.compose.depends_on.risingwave.condition, "service_healthy");
      assert.equal(compute.compose.environment.RISINGWAVE_URL, "http://risingwave:4566");
      assert.deepEqual(transform.dockerfile.cmd, ["streams", "--no-api"]);
      assert.equal(transform.compose.manual, true);
      assert.equal(got.value.conduit.compose.manual, true);
      assert.equal(transform.compose.environment.COMPUTE_GROUP, undefined);
    } else {
      assert.equal(risingwave, undefined);
      assert.equal(compute.compose.depends_on.risingwave, undefined);
      assert.equal(compute.compose.environment.RISINGWAVE_URL, undefined);
      assert.deepEqual(transform.dockerfile.cmd, ["streams", "--no-api", "-r", "/cdc-trace.yaml", "/durable-retry.yaml", "/compute-events.yaml"]);
      assert.equal(transform.compose.environment.COMPUTE_GROUP, "t-compute");
    }
  }
});

Deno.test("an AI effect or capability turns on the tsbifrost gateway on airlock-out", async () => {
  const got = await exported(
    { effects: [{ name: "draft", ai: "text", tier: "cheap" }] },
    "surface.targets",
    { ai: { text: ["device", "cheap", "heavy"], image: ["device", "cheap", "heavy"] } },
  );
  assert.equal(got.ok, true, got.stderr);
  assert.ok(got.value.tsbifrost, "tsbifrost target emitted when AI is used");
  assert.equal(got.value.tsbifrost.compose.environment.TSBIFROST_PORT, "8090");
  // AI_TARGET and AI_MODELS chose its models apart from its deployment's:
  // they are the dev deployment's section of the config.json its image holds,
  // over the defaults of the stack it runs in.
  assert.equal(got.value.tsbifrost.compose.environment.AI_TARGET, undefined);
  assert.equal(got.value.tsbifrost.compose.environment.AI_MODELS, undefined);
  assert.equal(got.value.tsbifrost.compose.environment.PRONTO_DEPLOYMENT, "dev");
  assert.equal(got.value.tsbifrost.compose.environment.PRONTO_CONFIG, "/airlock/config.json");
  assert.equal(got.value.tsbifrost.compose.environment.SAYT_PLATFORM, "compose");
  assert.equal(got.value.tsbifrost.compose.environment.AI_HOST_TEXT_CHEAP, "${AI_HOST_TEXT_CHEAP:-}");
  assert.deepEqual(got.value.tsbifrost.dockerfile.copy, [{ srcs: ["config.json"], dst: "/airlock/config.json" }]);
  // Codex: a dev model naming its environment reached a gateway never handed
  // the variable, which called the default whatever the launch set.
  const named = await exported(
    { effects: [{ name: "draft", ai: "text", tier: "cheap" }] },
    "surface.targets.tsbifrost.compose.environment",
    { ai: { text: ["cheap"] } },
    { config: "config.json", aiEnv: ["TEXT_MODEL", "PRONTO_DEPLOYMENT"] },
  );
  assert.equal(named.ok, true, named.stderr);
  assert.equal(named.value.TEXT_MODEL, "${TEXT_MODEL:-}");
  assert.equal(named.value.PRONTO_DEPLOYMENT, "dev");
  assert.equal(got.value.tsbifrost.compose.environment.CF_ACCOUNT_ID, "${CF_ACCOUNT_ID:-}");
  assert.equal(got.value.tsbifrost.compose.environment.CF_API_TOKEN, "${CF_API_TOKEN:-}");
  assert.equal(got.value.tsbifrost.compose.environment.GEMINI_API_KEY, "${GEMINI_API_KEY:-}");
  assert.equal(got.value.tsbifrost.compose.environment.GOOGLE_API_KEY, "${GOOGLE_API_KEY:-}");
  assert.equal(got.value.tsbifrost.compose.environment.OPENAI_API_KEY, "${OPENAI_API_KEY:-}");
  assert.deepEqual(got.value.tsbifrost.compose.networks, ["airlock-out", "default", "airlock-egress"]);
  assert.ok(got.value["airlock-mesh"].compose.depends_on.tsbifrost, "airlock-mesh depends on tsbifrost");
  assert.match(got.value["airlock-mesh"].compose.environment.AIRLOCK_BRIDGES, /\btsbifrost\b/);
});

Deno.test("an explicit tenancy baseline replaces the image floor once", async () => {
  const baseline = "services/database/migrations/003_rls.sql";
  const generated = await copied({ migrations: [baseline, "m/004_types.sql"] });
  assert.equal(generated.ok, true, generated.stderr);
  assert.deepEqual(generated.value, [baseline, "m/004_types.sql"]);
  const duplicate = await copied({ migrations: [baseline, baseline] });
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.stderr, /duplicate migration/);
  const collision = await copied({ migrations: [baseline, "other/003_rls.sql"] });
  assert.equal(collision.ok, false);
  assert.match(collision.stderr, /_initdb\."003": conflicting values/);
});

// Every docker app's appliance compiled the same toolchain in a stage of its
// own, its server headers pinned apart from the server it ran: one image now,
// against the appliance's one PostgreSQL major.
Deno.test("the appliance's extensions build once, against the appliance's own PostgreSQL", async () => {
  const out = await new Deno.Command("cue", { args: ["export", ".:cluster", "-e", "#AppliancePostgres"], cwd: MECHA, stdout: "piped" }).output();
  assert.equal(out.success, true);
  const major: string = JSON.parse(new TextDecoder().decode(out.stdout));
  const build = await Deno.readTextFile(`${MECHA}.bayt/Dockerfile.extensions-build`);
  for (const s of [`postgresql-server-dev-${major}`, `/usr/lib/postgresql/${major}/bin/pg_config`, "github.com/plv8/pljs.git", "plv8.control", "sha256sum -c", "/pg-extensions/lib/"]) {
    assert.ok(build.includes(s), `${s} missing from the extensions build`);
  }
  assert.ok(!build.includes("zig"), "a second toolchain");
});

// PGlite's Wasm build and PostgreSQL's native build each edited pljs: the
// `plv8` language must mean the same source on every tier.
Deno.test("one #Prepare edits pljs for every build", async () => {
  const exported = async (expr: string) => {
    const out = await new Deno.Command("cue", { args: ["export", "./services/database/pljs", "-e", expr], cwd: MECHA, stdout: "piped", stderr: "piped" }).output();
    assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
    return JSON.parse(new TextDecoder().decode(out.stdout)) as string[];
  };
  const prepare = await exported(`(#Prepare & {dir: "/x"}).steps`);
  assert.match(prepare[0], /^git clone .*plv8\/pljs\.git \/x$/);
  for (const s of ['"plv8", JS_DupValue', "pljs_err ? pljs_err", "JS_VALUE_GET_TAG(val)", "return QueryCancelPending || ProcDiePending", "patches/01-shared-lib-build", "patches/02-unicode-conflict"]) {
    assert.ok(prepare.some((step) => step.includes(s)), `${s} missing from #Prepare`);
  }
  assert.match(prepare.at(-2)!, /> \/x\/plv8\.control$/);
  assert.match(prepare.at(-1)!, /'s\/LANGUAGE pljs\/LANGUAGE plv8\/g' \/x\/pljs\.sql > \/x\/plv8--1\.0\.5\.sql$/);
  const native = await exported(`(#Build & {pgConfig: "/pg/bin/pg_config"}).steps`);
  assert.deepEqual(native.slice(0, prepare.length), await exported(`(#Prepare & {dir: "/tmp/pljs"}).steps`));
});

// The published extensions image was its build stage: the toolchain every
// appliance pulled to copy two libraries and their extension files.
Deno.test("the published extensions image holds the extensions alone", async () => {
  const dockerfile = await Deno.readTextFile(`${MECHA}.bayt/Dockerfile.extensions-image`);
  const stage = dockerfile.split(/\n(?=FROM )/)[1];
  assert.match(stage, /^FROM scratch AS extensions-image\n/);
  assert.ok(stage.includes("COPY --link --from=libraries_mecha-extensions-build /pg-extensions /pg-extensions"), stage);
  assert.ok(!/apt-get|gcc|postgresql-server-dev/.test(stage), `the toolchain ships: ${stage}`);
});

// A bridge's container built for the appliance lost its build dependencies
// with the stack's waits: one copying from a sibling target built without it.
Deno.test("a bridge's appliance build keeps its own dependencies, without the stack's waits", async () => {
  const state = {effects: [{name: "fetch", bridge: "crawl"}], bridges: [{name: "crawl", container: "crawler", targets: ["docker"], appliance: {srcs: ["/usr/local/bin/crawl"], command: ["/usr/local/bin/crawl"], port: 8091}}]};
  const got = await runtimeWith(state, `{support: {dockerfile: from: name: "support@sha256:fixture", compose: {}}, crawler: {deps: [":support:outs"], dockerfile: {from: name: "crawler@sha256:fixture", copy: [{from: ref: ":support", srcs: ["/lib/x"], dst: "/lib/x"}]}}}`);
  assert.equal(got.ok, true, got.stderr);
  assert.deepEqual(got.value["crawler-appliance"].deps, [":support:outs"]);
  assert.equal(got.value["crawler-appliance"].compose.manual, true);
});

Deno.test("bus budgets cap PostgreSQL slots, configure Redis noeviction, and recreate lost slots", async () => {
  const args = await evaluated("#PostgresArgs");
  assert.equal(args.ok, true, args.stderr);
  assert.ok(args.value.includes("max_slot_wal_keep_size=1GB"), JSON.stringify(args.value));
  const got = await exported({ pipelines: [{ name: "p", file: "p.yaml", group: "p" }] }, "surface.targets");
  assert.equal(got.ok, true, got.stderr);
  const t = got.value;
  assert.match(t.redis.entrypoint.do, /--maxmemory .* --maxmemory-policy noeviction/);
  assert.match(t.redis.dockerfile.cmd.join(" "), /--maxmemory .* --maxmemory-policy noeviction/);
  assert.match(t.conduit.entrypoint.do, /wal_status = 'lost'/);
  assert.match(t.conduit.entrypoint.do, /slot_reset/);
  assert.match(t.conduit.entrypoint.do, /slot_reset_pending/);
  assert.match(t.conduit.entrypoint.do, /COMMENT ON PUBLICATION/);
  assert.match(t.conduit.dockerfile.cmd.join(" "), /wal_status = 'lost'/);
  assert.match(t.conduit.dockerfile.cmd.join(" "), /slot_reset/);
  assert.match(t.conduit.dockerfile.cmd.join(" "), /slot_reset_pending/);
  assert.match(t.conduit.dockerfile.cmd.join(" "), /COMMENT ON PUBLICATION/);
});

async function stubNuBin(bin: string, name: string, script: string) {
  if (Deno.build.os === "windows") {
    await Deno.writeTextFile(`${bin}/${name}.nu`, script);
    await Deno.writeTextFile(`${bin}/${name}.cmd`, `@nu "%~dp0${name}.nu" %*\r\n`);
  } else {
    const file = `${bin}/${name}`;
    await Deno.writeTextFile(file, `#!/usr/bin/env nu\n${script}\n`);
    await Deno.chmod(file, 0o755);
  }
}

const withPath = (bin: string, extra: Record<string, string> = {}): Record<string, string> => ({
  ...Deno.env.toObject(),
  PATH: `${bin}${Deno.build.os === "windows" ? ";" : ":"}${Deno.env.get("PATH") ?? ""}`,
  ...extra,
});

// caddy adapt outputs compact JSON where a root path may hold a comma or wax
// metacharacters, and a global file_system storage block also carries a root.
Deno.test("caddy host entrypoint writes etags under comma and bracketed HTTP roots alone", async () => {
  const got = await exported({}, "surface.targets.caddy.entrypoint.do");
  assert.equal(got.ok, true, got.stderr);
  const work = await Deno.makeTempDir({ prefix: "mecha-caddy-nu-" });
  const bin = `${work}/bin`;
  const site = `${work}/site,with[1](a)`;
  const storage = `${work}/storage[0]`;
  await Deno.mkdir(`${site}/sub[2]`, { recursive: true });
  await Deno.mkdir(storage, { recursive: true });
  await Deno.mkdir(bin);
  await Deno.writeTextFile(`${site}/sub[2]/asset.txt`, "content");
  await Deno.writeTextFile(`${storage}/cert.pem`, "secret");
  await Deno.writeTextFile(`${work}/Caddyfile`, ":8080\n");
  await stubNuBin(
    bin,
    "caddy",
    `def --wrapped main [...args: string] { if ($args.0? == "adapt") { print ({storage: {module: "file_system", root: $env.TEST_STORAGE_ROOT}, apps: {http: {servers: {srv0: {routes: [{handle: [{handler: "vars", root: $env.TEST_SITE_ROOT}]}]}}}}} | to json -r) } }`,
  );
  try {
    const out = await new Deno.Command("nu", {
      args: ["-c", got.value],
      cwd: MECHA,
      env: withPath(bin, {
        ORIGIN: "http://localhost:8080",
        BAYT_LOCAL_WORK_DIR: work,
        CADDY_CONFIG_FILE: `${work}/Caddyfile`,
        TEST_SITE_ROOT: site,
        TEST_STORAGE_ROOT: storage,
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("content"));
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
    assert.equal(await Deno.readTextFile(`${site}/sub[2]/asset.txt.etag`), `"${hex}"`);
    await assert.rejects(() => Deno.stat(`${storage}/cert.pem.etag`), Deno.errors.NotFound);
  } finally {
    await Deno.remove(work, { recursive: true });
  }
});

// ls over *.yaml failed with no_matches_found on an empty subscriptions
// directory and misparsed wax metacharacters in the directory path.
Deno.test("mesh-events host entrypoint accepts empty and bracketed subscription directories", async () => {
  const got = await exported({ pipelines: [{ name: "p", file: "p.yaml", group: "p" }] }, "surface.targets[\"mesh-events\"].entrypoint.do");
  assert.equal(got.ok, true, got.stderr);
  const work = await Deno.makeTempDir({ prefix: "mecha-mesh-nu-" });
  const bin = `${work}/bin`;
  const empty = `${work}/empty[1]`;
  const subs = `${work}/subs[1](a)`;
  await Deno.mkdir(bin);
  await Deno.mkdir(empty);
  await Deno.mkdir(subs);
  await Deno.writeTextFile(`${subs}/orders.yaml`, "kind: Subscription\n");
  await Deno.writeTextFile(`${subs}/ignore.txt`, "ignored\n");
  await stubNuBin(
    bin,
    "daprd",
    `def --wrapped main [...args: string] { let idx = ($args | enumerate | where item == "--resources-path" | get 0.index); let dir = ($args | get ($idx + 1)); do { cd $dir; glob "*" --no-dir } | each { path basename } | sort | to json -r | print }`,
  );
  const run = async (subscriptions: string) => {
    const out = await new Deno.Command("nu", {
      args: ["-c", got.value],
      cwd: MECHA,
      env: withPath(bin, {
        BAYT_LOCAL_WORK_DIR: work,
        MESH_SUBSCRIPTIONS_DIR: subscriptions,
        CADDY_PORT: "8080",
        DAPR_HTTP_PORT: "3500",
        DAPR_INTERNAL_GRPC_PORT: "50002",
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
    return JSON.parse(new TextDecoder().decode(out.stdout).trim()) as string[];
  };
  try {
    assert.deepEqual(await run(empty), ["redis-streams.yaml", "resiliency.yaml"]);
    assert.deepEqual(await run(subs), ["orders.yaml", "redis-streams.yaml", "resiliency.yaml"]);
    const missing = await new Deno.Command("nu", {
      args: ["-c", got.value],
      cwd: MECHA,
      env: withPath(bin, {
        BAYT_LOCAL_WORK_DIR: work,
        MESH_SUBSCRIPTIONS_DIR: `${work}/does-not-exist`,
        CADDY_PORT: "8080",
        DAPR_HTTP_PORT: "3500",
        DAPR_INTERNAL_GRPC_PORT: "50002",
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(missing.success, false, "configured missing MESH_SUBSCRIPTIONS_DIR must fail loudly");
  } finally {
    await Deno.remove(work, { recursive: true });
  }
});

async function stubShBin(bin: string, name: string, shScript: string) {
  const file = `${bin}/${name}`;
  await Deno.writeTextFile(file, `#!/bin/sh\n${shScript}\n`);
  await Deno.chmod(file, 0o755);
}

// Unescaped glob over path join treated [1] and (a) in BAYT_LOCAL_WORK_DIR or a
// checkout path as wax patterns and silently skipped migrations and initdb SQL.
Deno.test({ name: "migrate.nu and database entrypoint.nu run files inside bracketed directories", ignore: Deno.build.os === "windows", async fn() {
  const work = await Deno.makeTempDir({ prefix: "mecha-nu-paths-" });
  const bin = `${work}/bin`;
  const migDir = `${work}/pgroll[1](a)`;
  const initDir = `${work}/initdb[1](a)`;
  await Deno.mkdir(bin);
  await Deno.mkdir(migDir);
  await Deno.mkdir(initDir);
  await Deno.writeTextFile(`${migDir}/01_first.json`, "{}");
  await Deno.writeTextFile(`${migDir}/roles.sql`, "SELECT 1;");
  await Deno.writeTextFile(`${migDir}/reconcile.sql`, "SELECT 1;");
  await Deno.writeTextFile(`${initDir}/001_init.sql`, "SELECT 1;");
  await Deno.writeTextFile(`${initDir}/899_role_passwords.sh`, "");
  await stubShBin(bin, "pgroll", `[ "$1" = start ] && basename "$2" >> "$TEST_APPLIED"\nexit 0`);
  await stubShBin(
    bin,
    "psql",
    [
      `printf '%s\\n' "$*" >> "$TEST_PSQL_LOG"`,
      `for a in "$@"; do case "$a" in --file=*|-f|-c) exit 0 ;; esac; done`,
      `sql=$(cat)`,
      `case "$sql" in`,
      `  *"to_regclass('pgroll.migrations')"*) echo t ;;`,
      `  *"migration_type = 'baseline'"*) echo 1 ;;`,
      `  *"SELECT count(*) FROM pgroll.migrations"*) [ -f "$TEST_APPLIED" ] && echo 1 || echo 0 ;;`,
      `esac`,
    ].join("\n"),
  );
  await stubShBin(bin, "pg_ctl", `[ "$1" = initdb ] && mkdir -p "$3"\nexit 0`);
  await stubShBin(bin, "postgres", `exit 0`);
  try {
    const mig = await new Deno.Command("nu", {
      args: [`${MECHA}services/migrate/migrate.nu`, migDir, "00_initdb"],
      cwd: MECHA,
      env: withPath(bin, {
        DATABASE_URL: "postgres://localhost/test",
        TEST_APPLIED: `${work}/applied.log`,
        TEST_PSQL_LOG: `${work}/migrate-psql.log`,
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(mig.success, true, new TextDecoder().decode(mig.stderr));
    assert.equal((await Deno.readTextFile(`${work}/applied.log`)).trim(), "01_first.json");
    const migPsql = await Deno.readTextFile(`${work}/migrate-psql.log`);
    assert.match(migPsql, /roles\.sql/);
    assert.match(migPsql, /reconcile\.sql/);

    const db = await new Deno.Command("nu", {
      args: [`${MECHA}services/database/entrypoint.nu`, initDir, "postgres"],
      cwd: MECHA,
      env: withPath(bin, {
        BAYT_LOCAL_WORK_DIR: work,
        ELECTRIC_PASSWORD: "elec",
        AUTHENTICATOR_PASSWORD: "auth",
        TEST_APPLIED: `${work}/applied.log`,
        TEST_PSQL_LOG: `${work}/db-psql.log`,
      }),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(db.success, true, new TextDecoder().decode(db.stderr));
    const dbPsql = await Deno.readTextFile(`${work}/db-psql.log`);
    assert.match(dbPsql, /001_init\.sql/);
    assert.match(dbPsql, /--set=electric=elec/);
  } finally {
    await Deno.remove(work, { recursive: true });
  }
}});

// Docker Compose v2/v5 emits PascalCase State in JSON, and Nushell's 1..0
// evaluates to [1, 0] rather than an empty range.
Deno.test("benchmark.nu reads PascalCase compose State and refuses non-positive iterations", async () => {
  const work = await Deno.makeTempDir({ prefix: "mecha-bench-nu-" });
  const bin = `${work}/bin`;
  await Deno.mkdir(bin);
  await stubNuBin(
    bin,
    "docker",
    `def --wrapped main [...args: string] { if ("ps" in $args) { print ([{"State": "running"} {"State": "exited"}] | each { to json -r } | str join (char nl)) } }`,
  );
  try {
    for (const args of [["--iterations", "0"], ["crud", "--iterations", "0"], ["cdc", "--iterations", "-1"]]) {
      const bad = await new Deno.Command("nu", {
        args: [`${MECHA}scripts/benchmark.nu`, ...args],
        cwd: MECHA,
        env: withPath(bin),
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert.equal(bad.success, false, args.join(" "));
      assert.match(new TextDecoder().decode(bad.stderr), /--iterations must be >= 1/);
    }
    const startup = await new Deno.Command("nu", {
      args: [`${MECHA}scripts/benchmark.nu`, "startup"],
      cwd: MECHA,
      env: withPath(bin),
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.equal(startup.success, true, new TextDecoder().decode(startup.stderr));
    assert.match(new TextDecoder().decode(startup.stdout), /services:\s+1\b/);
  } finally {
    await Deno.remove(work, { recursive: true });
  }
});

Deno.test("generated runtime Dockerfiles end every stage with a non-root USER", async () => {
  const tmp = await Deno.makeTempFile({ dir: MECHA, prefix: ".user-check-", suffix: ".cue" });
  try {
    await Deno.writeTextFile(
      tmp,
      `package testcheck
import (
	cluster "github.com/bonisoft3/mecha:cluster"
	bayt "github.com/bonisoft3/bayt/core:bayt"
)
_c: cluster.#Cluster & {
	meta: {
		app: "u"
		config: "config.json"
		airlock: ".pronto/airlock/effects.json"
		caddyfile: ".pronto/docker/Caddyfile"
		conduitTemplate: ".pronto/docker/conduit.yaml"
		rill: ".pronto/rill"
		door: {port: 8443, scheme: "https", env: "PORT", host: 8443}
		bounds: {authStatementMs: 5000, tickerCallMs: 35000}
		images: {for s in ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock", "lake"] {(s): {name: s}}}
	}
	state: {
		migrations: ["001_init.sql"]
		pgroll: "01_step": operations: []
		pipelines: [{name: "p", file: "p.yaml", group: "g"}]
		schedules: ["tick"]
		timers: ["t"]
		timerCheck: "SELECT 1;"
		computations: [{name: "c", file: "c.js", risingwave: "r.json", to: ["sink"], wasm: []}]
		duckstreamEngine: "risingwave"
		events: {vrl: ". = parse_json!(.message)"}
		effects: [{name: "ask", ai: "text", tier: "cheap", handler: "effects/ask.js"}]
	}
	capabilities: {auth: true, blobs: true}
}
_rt: cluster.#Runtime & {project: "u", cluster: _c}
_proj: bayt.#project & {
	dir: "."
	name: "u"
	targets: {for k, t in _rt.targets {(k): t}}
}
dockerfiles: (bayt.#dockerComposeGen & {project: _proj, depManifests: {}}).dockerfiles
`,
    );
    const out = await new Deno.Command("cue", {
      args: ["export", tmp, "-e", "dockerfiles"],
      cwd: MECHA,
      stdout: "piped",
      stderr: "piped",
    }).output();
    const decode = (b: Uint8Array) => new TextDecoder().decode(b);
    assert.equal(out.success, true, decode(out.stderr));
    const dockerfiles = JSON.parse(decode(out.stdout)) as Record<string, string>;
    const numericTargets = [
      "airlock", "airlock-mesh", "tsbifrost", "auth", "crud", "caddy",
      "database", "migrate", "timer-check", "electric", "mesh-events",
      "conduit", "imgproxy", "transform", "vector", "ticker", "clock", "launch",
    ];
    for (const target of numericTargets) {
      const df = dockerfiles[target];
      assert.ok(df, `missing generated Dockerfile for ${target}`);
      const stages = df.split(/^FROM /m).slice(1);
      assert.ok(stages.length >= 1, `${target} has no FROM stage`);
      for (const stage of stages) {
        const header = stage.split("\n", 1)[0];
        const users = [...stage.matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
        assert.ok(users.length > 0, `${target} stage "${header}" has no USER directive`);
        const last = users.at(-1)!;
        assert.match(last, /^\d+:\d+$/, `${target} stage "${header}" should end with numeric UID:GID (${last})`);
        assert.notEqual(last, "0:0", `${target} stage "${header}" ends as root (${last})`);
      }
    }

    const rillDf = dockerfiles["rill"];
    assert.ok(rillDf, "missing generated Dockerfile for rill");
    for (const stage of rillDf.split(/^FROM /m).slice(1)) {
      const header = stage.split("\n", 1)[0];
      const users = [...stage.matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
      assert.ok(users.length > 0, `rill stage "${header}" has no USER directive`);
      const last = users.at(-1)!;
      assert.ok(last !== "root" && last !== "0" && last !== "0:0", `rill stage "${header}" ends as root (${last})`);
    }

    assert.match(
      dockerfiles["caddy"],
      /^COPY .*--chown=65534:65534/m,
      "caddy should emit COPY --chown=65534:65534",
    );

    for (const target of ["lake", "compute", "risingwave", "redis", "rclone-s3"]) {
      const df = dockerfiles[target];
      assert.ok(df, `missing generated Dockerfile for ${target}`);
      const stages = df.split(/^FROM /m).slice(1);
      assert.ok(stages.length >= 1, `${target} has no FROM stage`);
      const primaryUsers = [...stages[0].matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
      assert.deepEqual(
        primaryUsers,
        [],
        `${target} primary stage should omit USER so retained volumes remain writable (${primaryUsers.join(", ")})`,
      );
      for (const stage of stages.slice(1)) {
        const header = stage.split("\n", 1)[0];
        const users = [...stage.matchAll(/^USER\s+(\S+)/gm)].map((m) => m[1]);
        assert.equal(users.at(-1), "65534:65534", `${target} synthetic stage "${header}" should end with USER 65534:65534`);
      }
    }
  } finally {
    await Deno.remove(tmp).catch(() => {});
  }
});
