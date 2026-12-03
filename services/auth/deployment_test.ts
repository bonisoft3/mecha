// deno-lint-ignore no-import-prefix
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.13";
import { deploymentProviders } from "./deployment.ts";

// The program's settings, as the cluster hands them to the auth service: the
// program's broker in Google's place, the Ory broker's own client for email.
const PROGRAM = {
  OIDC_GOOGLE_ISSUER: "https://program-broker.test",
  OIDC_GOOGLE_CLIENT_ID: "origin",
  OIDC_GOOGLE_SCOPE: "openid profile email",
  OIDC_GOOGLE_AUTHORIZE_PARAMS: "provider=google",
  OIDC_GOOGLE_INTERNAL: "http://program-broker.internal",
  OIDC_EMAIL_ISSUER: "https://id.example.test",
  OIDC_EMAIL_CLIENT_ID: "c-123",
};

const written = async (deployments: Record<string, unknown>) => {
  const path = await Deno.makeTempFile({ suffix: ".json" });
  await Deno.writeTextFile(path, JSON.stringify({ deployments }));
  return path;
};

// The docker appliance and the compose stack turned on every provider the
// program offered, whatever its deployment's identity named: a deployment's
// providers and broker are its section's.
Deno.test("a node runtime's providers and broker are its deployment's section's", async () => {
  const path = await written({
    dev: { tier: "dev", target: "compose", identity: { providers: [] } },
    live: { tier: "production", target: "docker", identity: { providers: ["google", "email"] } },
    staging: { tier: "sandbox", target: "docker", identity: { providers: ["google"], broker: "${STAGING_BROKER}" } },
  });
  const at = (name: string, env: Record<string, string> = {}) => deploymentProviders({ ...PROGRAM, ...env, PRONTO_CONFIG: path, PRONTO_DEPLOYMENT: name });
  assertEquals(Object.keys(await at("dev")), []);
  const live = await at("live");
  assertEquals(Object.keys(live), ["google", "email"]);
  assertEquals([live.google.issuer, live.google.internal, live.email.client], ["https://program-broker.test", "http://program-broker.internal", "c-123"]);
  const staging = await at("staging", { STAGING_BROKER: "https://deployment-broker.test" });
  assertEquals(Object.keys(staging), ["google"]);
  assertEquals(
    [staging.google.issuer, staging.google.internal, staging.google.client, staging.google.params],
    ["https://deployment-broker.test", "https://deployment-broker.test", "origin", { provider: "google" }],
  );
  await assertRejects(() => at("live", { OIDC_PROVIDERS: "google" }), Error, "OIDC_PROVIDERS is set, but the providers are the deployment's identity");
  await assertRejects(() => at("staging", { STAGING_BROKER: "http://secret.test" }), Error, "deployment staging's identity.broker expands to no https origin");
  await assertRejects(() => deploymentProviders({ ...PROGRAM, PRONTO_CONFIG: path }), Error, "PRONTO_DEPLOYMENT is not set");
});

// A stack outside pronto read OIDC_PROVIDERS where no config.json was given,
// so one auth service had two sources of providers; config.json is the one.
Deno.test("an auth service told no config.json refuses to start", async () => {
  await assertRejects(() => deploymentProviders({ ...PROGRAM, PRONTO_DEPLOYMENT: "dev" }), Error, "PRONTO_CONFIG is not set");
});
