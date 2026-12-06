// The models an app's AI tiers resolve to, per table of defaults, and the keys
// each provider reads: what tsbifrost.ts calls with, and what a release reads
// to know which secrets its effects need, without loading the gateway.
//
// A deployment's section of config.json carries its `ai` (pronto's
// deployments.cue): the tiers it declares and the overrides its program and
// layers state. They apply over the defaults of its target, or for a dev-tier
// deployment, which reaches the stand-ins, of the stack it runs in: `compose`
// or `host` (aiTable).

import { expandString, MissingEnvironmentVariable } from "./expand.ts";

export type AiModality = "text" | "image";
export type AiTier = "device" | "cheap" | "heavy";
export type AiBackendTier = "cheap" | "heavy";
/** Where a deployment's defaults come from: its release target, or the dev
 * stack it runs in. */
export type AiTable = "pages" | "compose" | "host" | "cloudflare" | "gcp" | "k8s" | "aws";
export type AiProvider = "browser" | "ollama" | "sdcpp" | "cloudflare" | "google" | "openai";

export type AiModelSpec = {
  provider: AiProvider;
  model: string;
  endpoint?: string;
  size?: string;
  steps?: number;
  /** Merged into the provider call for this model only: an override that
   * names another model leaves them behind. */
  params?: Record<string, unknown>;
};

export type AiModelOverride = string | Partial<AiModelSpec>;

export type AiTierMap<T = AiModelSpec> = {
  device?: T;
  cheap?: T;
  heavy?: T;
};

export type AiModalityMap<T = AiModelSpec> = {
  text?: AiTierMap<T>;
  image?: AiTierMap<T>;
};

/** Cloudflare selects a secret route from its environment. A request-routed
 * image tier instead names its default and lets the handler select a route. */
export type AiRoutedOverride = ({ secret: string; requestRoute?: never } | { requestRoute: string; secret?: never }) & {
  routes: Record<string, AiModelOverride>;
};

/** A deployment's `ai`, as its section of config.json carries it. */
export type AiDeploymentConfig = {
  text?: AiTier[];
  image?: AiTier[];
  models?: AiModalityMap<AiModelOverride | AiRoutedOverride>;
};

/** The table a deployment's defaults come from: a dev-tier one reaches the
 * stand-ins of the stack it runs in, which SAYT_PLATFORM names (kind's
 * tsbifrost runs compose's), any other its target's. */
export function aiTable(section: { tier?: unknown; target?: unknown }, env: Record<string, string | undefined>): AiTable {
  if (section.tier === "dev") {
    const platform = env.SAYT_PLATFORM;
    if (platform === "compose" || platform === "host") return platform;
    throw new Error(`a dev-tier deployment's AI defaults are the stack's it runs in, and SAYT_PLATFORM is ${platform === undefined ? "not set" : platform}: compose or host`);
  }
  const target = section.target;
  if (typeof target === "string" && Object.hasOwn(DEFAULT_AI_MODELS, target)) return target as AiTable;
  throw new Error(`a deployment on ${String(target)} runs no AI gateway: its target has no AI defaults`);
}

const GEMMA_4_NO_THINKING = { chat_template_kwargs: { enable_thinking: false } };

// The host's models are the developer's machine's, so each backend tier's is a
// setting of its environment in expand.ts's grammar, AI_HOST_<MODALITY>_<TIER>.
export const DEFAULT_AI_MODELS: Record<AiTable, Record<AiModality, Record<AiTier, AiModelSpec>>> = {
  pages: {
    text: {
      device: { provider: "browser", model: "HuggingFaceTB/SmolLM2-135M-Instruct" },
      cheap: { provider: "browser", model: "HuggingFaceTB/SmolLM2-135M-Instruct" },
      heavy: { provider: "browser", model: "HuggingFaceTB/SmolLM2-135M-Instruct" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg", size: "256x256", steps: 1 },
      cheap: { provider: "browser", model: "procedural-svg", size: "256x256", steps: 1 },
      heavy: { provider: "browser", model: "procedural-svg", size: "512x512", steps: 2 },
    },
  },
  compose: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      cheap: { provider: "ollama", model: "smollm3:latest", endpoint: "http://smollm3:11434" },
      heavy: { provider: "ollama", model: "smollm3:latest", endpoint: "http://smollm3:11434" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "sdcpp", model: "sd-turbo-q4_0", endpoint: "http://diffusion:8000", size: "256x256", steps: 1 },
      heavy: { provider: "sdcpp", model: "sd-turbo-q8_0", endpoint: "http://diffusion:8000", size: "512x512", steps: 2 },
    },
  },
  host: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      cheap: { provider: "ollama", model: "${AI_HOST_TEXT_CHEAP:-gemma4:e4b}", endpoint: "http://127.0.0.1:11434" },
      heavy: { provider: "ollama", model: "${AI_HOST_TEXT_HEAVY:-gemma4:26b}", endpoint: "http://127.0.0.1:11434" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "sdcpp", model: "${AI_HOST_IMAGE_CHEAP:-sd-turbo-q8_0}", endpoint: "http://127.0.0.1:8000", size: "512x512", steps: 1 },
      heavy: { provider: "sdcpp", model: "${AI_HOST_IMAGE_HEAVY:-flux1-schnell-q4_k}", endpoint: "http://127.0.0.1:8000", size: "512x512", steps: 4 },
    },
  },
  cloudflare: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      // Thinking, Gemma 4 spent its whole budget before answering: a deck's words took 32 s
      // where they take 5 s without, past the airlock's 45 s bound once the deck is long.
      cheap: { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", params: GEMMA_4_NO_THINKING },
      heavy: { provider: "cloudflare", model: "@cf/google/gemma-4-26b-a4b-it", params: GEMMA_4_NO_THINKING },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "cloudflare", model: "@cf/black-forest-labs/flux-1-schnell", size: "512x512", steps: 2 },
      heavy: { provider: "cloudflare", model: "@cf/leonardo/phoenix-1.0", size: "512x512", steps: 20 },
    },
  },
  gcp: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      cheap: { provider: "google", model: "gemma-4-26b-a4b-it" },
      heavy: { provider: "google", model: "gemma-4-31b-it" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "google", model: "imagen-4.0-fast-generate-001", size: "512x512", steps: 2 },
      heavy: { provider: "google", model: "imagen-4.0-ultra-generate-001", size: "1024x1024", steps: 4 },
    },
  },
  k8s: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      cheap: { provider: "google", model: "gemma-4-26b-a4b-it" },
      heavy: { provider: "google", model: "gemma-4-31b-it" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "google", model: "imagen-4.0-fast-generate-001", size: "512x512", steps: 2 },
      heavy: { provider: "google", model: "imagen-4.0-ultra-generate-001", size: "1024x1024", steps: 4 },
    },
  },
  aws: {
    text: {
      device: { provider: "browser", model: "google/gemma-4-e2b-it" },
      cheap: { provider: "google", model: "gemma-4-26b-a4b-it" },
      heavy: { provider: "google", model: "gemma-4-31b-it" },
    },
    image: {
      device: { provider: "browser", model: "procedural-svg-sketch", size: "256x256", steps: 1 },
      cheap: { provider: "google", model: "imagen-4.0-fast-generate-001", size: "512x512", steps: 2 },
      heavy: { provider: "google", model: "imagen-4.0-ultra-generate-001", size: "1024x1024", steps: 4 },
    },
  },
};

/** `spec` moved to `model`, leaving its params behind when the model changes. */
function forModel(spec: AiModelSpec, model: string): AiModelSpec {
  if (model === spec.model) return { ...spec };
  const { params: _left, ...rest } = spec;
  return { ...rest, model };
}

function applyOverride(base: AiModelSpec, override?: AiModelOverride): AiModelSpec {
  if (!override) return { ...base };
  if (typeof override === "string") return forModel(base, override);
  return {
    ...forModel(base, override.model ?? base.model),
    ...(override.provider !== undefined ? { provider: override.provider } : {}),
    ...(override.endpoint !== undefined ? { endpoint: override.endpoint } : {}),
    ...(override.size !== undefined ? { size: override.size } : {}),
    ...(override.steps !== undefined ? { steps: override.steps } : {}),
    ...(override.params !== undefined ? { params: override.params } : {}),
  };
}

function isRouted(override: AiModelOverride | AiRoutedOverride | undefined): override is AiRoutedOverride {
  return typeof override === "object" && "routes" in override;
}

// The value is never echoed: a key put in the wrong secret would land in the log.
function routed(override: AiModelOverride | AiRoutedOverride | undefined, env: Record<string, string | undefined>): AiModelOverride | undefined {
  if (!isRouted(override)) return override;
  const names = Object.keys(override.routes).join(", ");
  if (override.requestRoute !== undefined) {
    if (!Object.hasOwn(override.routes, override.requestRoute)) throw new Error(`default image route ${override.requestRoute} must name one of ${names}`);
    return override.routes[override.requestRoute];
  }
  const value = env[override.secret];
  if (!value) throw new Error(`AI setting ${override.secret} is not set on this deployment: it names one of ${names}`);
  if (!Object.hasOwn(override.routes, value)) throw new Error(`AI setting ${override.secret} is not one of ${names}`);
  return override.routes[value];
}

/** Resolves the concrete model specification for `(table, modality, tier)`:
 * the table's default under the deployment's override (`config.models`), a
 * routed one by the deployment's setting in `env`, its model and endpoint
 * expanded from `env` (expand.ts), as the host's defaults name theirs. */
export function resolveModelSpec(
  config: AiDeploymentConfig | undefined,
  table: AiTable,
  modality: AiModality,
  tier: AiTier,
  env: Record<string, string | undefined> = {},
  selected?: AiModelOverride,
): AiModelSpec {
  const spec = selected === undefined ? unexpanded(config, table, modality, tier, env) : applyOverride(DEFAULT_AI_MODELS[table][modality][tier], selected);
  const at = `ai.${modality}.${tier}`;
  return {
    ...spec,
    model: expandString(spec.model, env, `${at}.model`),
    ...(spec.endpoint !== undefined ? { endpoint: expandString(spec.endpoint, env, `${at}.endpoint`) } : {}),
  };
}

/** A tier's spec before its references are expanded: what names its provider,
 * which a release reads without the deployment's environment. */
function unexpanded(config: AiDeploymentConfig | undefined, table: AiTable, modality: AiModality, tier: AiTier, env: Record<string, string | undefined>): AiModelSpec {
  return applyOverride(DEFAULT_AI_MODELS[table][modality][tier], routed(config?.models?.[modality]?.[tier], env));
}

/** The environment a provider's key is read from, the first set name
 * serving. Workers AI answers through its binding, and local providers need
 * no key. */
export const PROVIDER_KEYS: Partial<Record<AiProvider, readonly string[]>> = {
  google: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  openai: ["OPENAI_API_KEY"],
};

export function providerKey(provider: AiProvider, env: Record<string, string | undefined>): string {
  for (const name of PROVIDER_KEYS[provider] ?? []) if (env[name]) return env[name]!;
  return "";
}

function backendTiers(config: AiDeploymentConfig | undefined): [AiModality, AiBackendTier][] {
  return (["text", "image"] as const).flatMap((modality) =>
    (config?.[modality] ?? []).flatMap((tier): [AiModality, AiBackendTier][] => tier === "device" ? [] : [[modality, tier]])
  );
}

function keyGroups(specs: AiModelSpec[]): string[][] {
  const groups = new Map<AiProvider, string[]>();
  for (const { provider } of specs) if (PROVIDER_KEYS[provider]) groups.set(provider, [...PROVIDER_KEYS[provider]!]);
  return [...groups.values()];
}

/** The keys a deployment's calls read whatever it selects, as
 * resolveModelSpec resolves every backend tier the config declares and no
 * setting routes: one group per provider, any of whose names serves. */
export function providerKeyGroups(config: AiDeploymentConfig | undefined, table: AiTable): string[][] {
  return keyGroups(
    backendTiers(config)
      .filter(([modality, tier]) => {
        const model = config?.models?.[modality]?.[tier];
        return !isRouted(model) || model.requestRoute !== undefined;
      })
      .map(([modality, tier]) => unexpanded(config, table, modality, tier, {})),
  );
}

/** Keys to carry when present so an operator can switch to another image route. */
export function optionalProviderKeys(config: AiDeploymentConfig | undefined, table: AiTable): string[] {
  const specs = backendTiers(config).flatMap(([modality, tier]) => {
    const model = config?.models?.[modality]?.[tier];
    if (!isRouted(model) || model.requestRoute === undefined) return [];
    return Object.entries(model.routes).filter(([name]) => name !== model.requestRoute)
      .map(([, route]) => applyOverride(DEFAULT_AI_MODELS[table][modality][tier], route));
  });
  return keyGroups(specs).flat().sort();
}

/** Each setting a deployment's routed tiers read, and the key groups each of
 * its routes needs. A setting shared by tiers declares the same routes in
 * each, or a value one accepts the other refuses. */
export function routedSettings(config: AiDeploymentConfig | undefined, table: AiTable): Record<string, Record<string, string[][]>> {
  const settings = new Map<string, Map<string, AiModelSpec[]>>();
  for (const [modality, tier] of backendTiers(config)) {
    const override = config?.models?.[modality]?.[tier];
    if (!isRouted(override) || override.secret === undefined) continue;
    const names = Object.keys(override.routes).sort();
    if (names.length === 0) throw new Error(`AI setting ${override.secret} routes ${modality} ${tier} nowhere`);
    const known = settings.get(override.secret);
    if (known && [...known.keys()].join() !== names.join()) {
      throw new Error(`AI setting ${override.secret} routes ${modality} ${tier} by ${names.join(", ")} and another tier by ${[...known.keys()].join(", ")}`);
    }
    const routes = known ?? new Map(names.map((name) => [name, [] as AiModelSpec[]]));
    for (const name of names) routes.get(name)!.push(unexpanded(config, table, modality, tier, { [override.secret]: name }));
    settings.set(override.secret, routes);
  }
  return Object.fromEntries([...settings].map(([secret, routes]) => [secret, Object.fromEntries([...routes].map(([name, specs]) => [name, keyGroups(specs)]))]));
}

/** The model a call to `(modality, tier)` runs, refused when the deployment's
 * setting routes that tier to a provider whose key it does not hold: read for
 * the call alone, so an unkeyed route blocks only the work that takes it. */
export function resolveCallSpec(
  config: AiDeploymentConfig | undefined,
  table: AiTable,
  modality: AiModality,
  tier: AiTier,
  env: Record<string, string | undefined>,
  selected?: AiModelOverride,
): AiModelSpec {
  const override = config?.models?.[modality]?.[tier];
  const spec = resolveModelSpec(config, table, modality, tier, env, selected);
  const keys = PROVIDER_KEYS[spec.provider];
  if (isRouted(override) && keys && !keys.some((name) => env[name])) {
    if (override.requestRoute !== undefined) {
      throw new MissingEnvironmentVariable(`image route to ${spec.provider} requires ${keys.join(" or ")} on this deployment`);
    }
    throw new Error(`AI setting ${override.secret} routes ${modality} ${tier} to ${spec.provider}, which reads ${keys.join(" or ")}, and this deployment holds none`);
  }
  return spec;
}
