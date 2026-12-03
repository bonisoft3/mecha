// The providers an auth service turns on: its deployment's, the section of
// config.json (PRONTO_CONFIG) that PRONTO_DEPLOYMENT names, as the airlock
// reads it. Each provider's client settings stay OIDC_<NAME>_*.
import { identityOf, load } from "../airlock/config.ts";
import { type Provider, providersFrom } from "./oidc.ts";

export async function deploymentProviders(env: { readonly [name: string]: string | undefined }): Promise<Record<string, Provider>> {
  const path = env.PRONTO_CONFIG;
  if (path === undefined || path === "") throw new Error("PRONTO_CONFIG is not set: name the config.json whose deployment's section gives the providers");
  return providersFrom((name) => env[name], identityOf(await load(path, env), env) ?? { providers: [] });
}
