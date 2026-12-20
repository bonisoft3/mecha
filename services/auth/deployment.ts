// What an auth service's deployment says of sign-in: the section of
// config.json (PRONTO_CONFIG) that PRONTO_DEPLOYMENT names, as the airlock
// reads it. Each provider's client settings stay OIDC_<NAME>_*.
import { identityOf, load } from "../airlock/config.ts";
import type { Passkeys } from "./core.ts";
import { type Exchange, exchangesFrom } from "./exchange.ts";
import { type Provider, providersFrom } from "./oidc.ts";

export async function deploymentIdentity(env: { readonly [name: string]: string | undefined }): Promise<{ providers: Record<string, Provider>; passkeys: Passkeys; exchanges: Record<string, Exchange> }> {
  const path = env.PRONTO_CONFIG;
  if (path === undefined || path === "") throw new Error("PRONTO_CONFIG is not set: name the config.json whose deployment's section gives the providers");
  if (env.AUTH_PASSKEYS !== undefined) throw new Error("AUTH_PASSKEYS is set, but the passkeys mode is the deployment's identity: unset it, and generate the app");
  const deployment = await load(path, env);
  const identity = identityOf(deployment, env) ?? { providers: [] };
  return {
    providers: providersFrom((name) => env[name], identity),
    passkeys: identity.passkeys ?? "signup",
    exchanges: await exchangesFrom(identity.exchange, deployment.section.tier, `deployment ${deployment.name}'s identity.exchange`),
  };
}
