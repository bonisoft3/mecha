// main_test.ts over a postgres of its own, holding the floor and the reach
// (rls.sql, reach.sql) as the initdb step applies them.
// Taskfile's integrate:auth; it needs Docker.

import { fileURLToPath } from "node:url";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const RLS = fileURLToPath(new URL("../database/rls/", import.meta.url));

async function docker(...args: string[]): Promise<string> {
  const out = await new Deno.Command("docker", { args, stdout: "piped", stderr: "piped" }).output();
  if (!out.success) throw new Error(`docker ${args[0]}: ${new TextDecoder().decode(out.stderr)}`);
  return new TextDecoder().decode(out.stdout).trim();
}

Deno.test("the auth service's suite passes over the stack's postgres", async () => {
  const name = `mecha-auth-${crypto.randomUUID().slice(0, 8)}`;
  const secret = crypto.randomUUID();
  const config = await Deno.makeTempFile({ suffix: ".json" });
  try {
    await Deno.writeTextFile(config, JSON.stringify({ deployments: { dev: { identity: { providers: [] } } } }));
    await docker("run", "-d", "--name", name, "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=test",
      "-v", `${RLS}rls.sql:/docker-entrypoint-initdb.d/1_rls.sql:ro`,
      "-v", `${RLS}reach.sql:/docker-entrypoint-initdb.d/2_reach.sql:ro`, POSTGRES);
    // The server that runs the scripts listens on the socket alone, so an
    // answer over TCP is the finished database's.
    await docker("exec", name, "timeout", "60", "sh", "-c", "until pg_isready -q -h 127.0.0.1 -U postgres; do sleep 0.2; done");
    const port = (await docker("port", name, "5432/tcp")).split(":").at(-1);
    const out = await new Deno.Command("deno", {
      args: ["test", "--frozen", "--allow-net", "--allow-env", "--allow-read", "--allow-write", "--allow-run=deno", "main_test.ts"],
      cwd: fileURLToPath(new URL(".", import.meta.url)),
      env: {
        DATABASE_URL: `postgres://postgres:test@127.0.0.1:${port}/postgres`,
        AUTH_STATEMENT_TIMEOUT_MS: "8000",
        PGRST_JWT_SECRET: secret,
        JWT_SECRET: secret,
        WEBAUTHN_RP_ID: "localhost",
        WEBAUTHN_ORIGIN: "https://localhost:*",
        PRONTO_CONFIG: config,
        PRONTO_DEPLOYMENT: "dev",
      },
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    if (!out.success) throw new Error(`main_test.ts exited ${out.code}`);
  } finally {
    await Deno.remove(config);
    await docker("rm", "-f", "-v", name);
  }
});
