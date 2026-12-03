import { assert, assertStringIncludes } from "@std/assert";

// The airlock's start, up to the database it then connects to: what it
// requires of its environment before anything runs.
const started = async (env: Record<string, string>) => {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/effects`);
  const effect = (secret: string, credential?: string) => ({
    table: "payment", field: "status", state: "charging", onDone: "settled", onError: "failed",
    row: ["id"], key: ["id"], idempotent: false, reentry: "repeat", attempts: 3, handler: "effects/handler.js", secrets: [secret],
    ...(credential === undefined ? {} : { credential: { header: "Authorization", scheme: "Bearer", secret: credential } }),
  });
  await Deno.writeTextFile(`${dir}/effects.json`, JSON.stringify({ effects: { charge: effect("CHARGE_KEY"), mail: effect("MAIL_KEY", "MAIL_TOKEN"), print: effect("PRINT_KEY") } }));
  await Deno.writeTextFile(`${dir}/effects/handler.js`, "export function issue() { return { done: true } }\n");
  await Deno.writeTextFile(`${dir}/config.json`, JSON.stringify({
    deployments: { live: { tier: "sandbox", target: "docker", effects: { charge: { origin: "https://api.acquirer.example" }, mail: null, print: { bridge: "printer", deployed: false } } } },
  }));
  const run = await new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-worker-options", "--config", new URL("./deno.json", import.meta.url).pathname, new URL("./main.ts", import.meta.url).pathname],
    env: { DATABASE_URL: "postgres://airlock@127.0.0.1:1/none", MESH_URL: "http://127.0.0.1:1", AIRLOCK_DIR: dir, ...env },
    clearEnv: true, stdout: "piped", stderr: "piped",
  }).output();
  await Deno.remove(dir, { recursive: true });
  assert(!run.success, "the airlock ran with no database");
  return new TextDecoder().decode(run.stderr);
};

// A sandbox started without production's keys: the airlock required the
// secrets of effects its deployment settles not deployed, and never started.
Deno.test("the airlock requires the secrets of the effects its deployment reaches, and no other's", async () => {
  const reached = await started({ PRONTO_DEPLOYMENT: "live", CHARGE_KEY: "k" });
  for (const name of ["MAIL_KEY", "MAIL_TOKEN", "PRINT_KEY"]) assert(!reached.includes(`${name} is required`), reached);
  assertStringIncludes(await started({ PRONTO_DEPLOYMENT: "live" }), "CHARGE_KEY is required");
});

// An airlock told no deployment ran dev's stand-ins wherever it started.
Deno.test("the airlock told no deployment does not start", async () => {
  assertStringIncludes(await started({ CHARGE_KEY: "k" }), "PRONTO_DEPLOYMENT is not set: name one of live");
});
