import { MissingEnvironmentVariable } from "./expand.ts";
import { whiteBackgroundBase64 } from "./white-background.ts";
import {
  type AiBackendTier,
  type AiDeploymentConfig,
  type AiModality,
  type AiModelSpec,
  type AiTable,
  type AiTier,
  aiTable,
  providerKey,
  resolveCallSpec,
  resolveModelSpec,
} from "./ai-models.ts";

export * from "./ai-models.ts";
// The AI gateway bridge (tsbifrost): OpenAI-compatible HTTP from the airlock's
// daprd in, tier-and-target-routed model calls out.
//
// An app declares its modalities and tiers in `capabilities.ai`, and each
// deployment's models in its section of config.json (ai-models.ts). Effect
// handlers inside the airlock cage speak a single normalized contract:
//   - POST /v1/chat/completions   ({ tier: "cheap" | "heavy", messages, ... })
//   - POST /v1/images/generations ({ tier: "cheap" | "heavy", prompt, ... })
//   - GET  /v1/models
//   - GET  /healthz
//
// tsbifrost resolves (table, modality, tier) to the concrete provider, model,
// endpoint, image dimensions, and step budget, translates the wire payload for
// Ollama, sd.cpp, Cloudflare Workers AI, Google Gemini / Imagen, or OpenAI,
// and returns a normalized OpenAI-shaped response with `model` and `tier`.
//
// What the provider is sent, each layer merged into the one before it
// (mergeExtra: objects field by field, anything else replaced):
//   1. the body tsbifrost builds from the request's normalized fields;
//   2. the model's `params` from the deployment's models, provider-specific fields
//      (Phoenix's `guidance`) declared beside the model they belong to;
//   3. the request's `extra_params`, only under the header
//      `x-bf-passthrough-extra-params: true`, Bifrost's own contract
//      (docs.getbifrost.ai/providers/request-options). Without the header they
//      are refused, not dropped.
// Where Bifrost lets its own fields win, a field a later layer names wins here:
// naming it is the caller's whole intent.

export const TSBIFROST_PORT = 8090;

export interface CloudflareAiBinding {
  run(model: string, input: Record<string, unknown>): Promise<unknown>;
}

export type TsBifrostOptions = {
  /** The defaults the deployment's models apply over (aiTable). */
  target: AiTable;
  /** The deployment's `ai` from its section of config.json. */
  config?: AiDeploymentConfig;
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  aiBinding?: CloudflareAiBinding;
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function isTier(v: unknown): v is AiBackendTier {
  return v === "cheap" || v === "heavy";
}

export const PASSTHROUGH_HEADER = "x-bf-passthrough-extra-params";

type Extra = Record<string, unknown>;

const isPlain = (v: unknown): v is Extra => typeof v === "object" && v !== null && !Array.isArray(v);

/** The request's extra_params, or the 400 that refuses them. */
function extraParams(req: Request, body: Record<string, unknown>): Extra | Response {
  if (body.extra_params === undefined) return {};
  if (!isPlain(body.extra_params)) return json(400, { error: "extra_params must be an object" });
  if (req.headers.get(PASSTHROUGH_HEADER)?.toLowerCase() !== "true") {
    return json(400, { error: `extra_params reach the provider only with header ${PASSTHROUGH_HEADER}: true` });
  }
  return body.extra_params;
}

/** Layers 2 and 3 of what the provider is sent: the model's params, where the
 * request did not name another model, then the request's extra_params. */
function layered(spec: AiModelSpec, model: string, requested: Extra): Extra {
  return mergeExtra(model === spec.model ? spec.params ?? {} : {}, requested);
}

/** `extra` merged into `base`: objects field by field, anything else replaced. */
export function mergeExtra(base: Extra, extra: Extra): Extra {
  const out: Extra = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = isPlain(v) && isPlain(out[k]) ? mergeExtra(out[k] as Extra, v) : v;
  }
  return out;
}

/** What a running gateway calls with: the section of the config.json at
 * PRONTO_CONFIG that PRONTO_DEPLOYMENT names, its `ai`, and the table its
 * defaults come from. */
export function deploymentModels(configText: string, env: Record<string, string | undefined>): { target: AiTable; config: AiDeploymentConfig } {
  const config = JSON.parse(configText) as { deployments?: Record<string, { tier?: unknown; target?: unknown; ai?: AiDeploymentConfig }> };
  const name = env.PRONTO_DEPLOYMENT;
  if (!name) throw new Error("PRONTO_DEPLOYMENT is not set: the gateway calls the models of the deployment it names");
  const section = config.deployments?.[name];
  if (section === undefined) throw new Error(`PRONTO_DEPLOYMENT names ${name}, which config.json does not: generate the app`);
  if (section.ai === undefined) throw new Error(`deployment ${name} declares no AI: its section of config.json carries no ai`);
  return { target: aiTable(section, env), config: section.ai };
}

// The upstream model occupies one Gemini URL segment or a Workers AI model path.
function validImageModelId(provider: AiModelSpec["provider"], model: string): boolean {
  const segments = model.split("/");
  if (provider === "google" && segments.length !== 1) return false;
  return segments.every(part => /^[@a-zA-Z0-9_-][a-zA-Z0-9._@-]*$/.test(part));
}

export function createTsBifrost(opts: TsBifrostOptions): (req: Request) => Promise<Response> {
  const env = opts.env ?? (typeof Deno !== "undefined" ? Deno.env.toObject() : {});
  const target = opts.target;
  const config: AiDeploymentConfig = opts.config ?? {};
  const fetcher = opts.fetcher ?? fetch;
  const aiBinding = opts.aiBinding;

  const handle = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);

    if (req.method === "GET" && (url.pathname === "/healthz" || url.pathname === "/health")) {
      return json(200, { status: "ok", target });
    }

    // On Cloud Run the airlock has no daprd: its mesh address is this gateway,
    // answering the invocation as daprd would hand it through.
    const invoked = /^\/v1\.0\/invoke\/[^/]+\/method(\/.*)$/.exec(url.pathname);
    if (invoked) {
      return await handle(new Request(`http://tsbifrost:${TSBIFROST_PORT}${invoked[1]}${url.search}`, req));
    }

    if (req.method === "GET" && url.pathname === "/v1/models") {
      const tiers: AiTier[] = ["device", "cheap", "heavy"];
      const modalities: AiModality[] = ["text", "image"];
      const data = modalities.flatMap((modality) =>
        tiers.map((tier) => {
          const spec = resolveModelSpec(config, target, modality, tier, env);
          return {
            id: `${modality}:${tier}`,
            object: "model",
            modality,
            tier,
            target,
            ...spec,
          };
        })
      );
      return json(200, { object: "list", target, data });
    }

    if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return json(400, { error: "invalid JSON body" });
      }
      const requested = extraParams(req, body);
      if (requested instanceof Response) return requested;
      const tier: AiBackendTier = isTier(body.tier) ? body.tier : "cheap";
      const messages = body.messages;
      if (!Array.isArray(messages) || messages.length === 0) {
        return json(400, { error: "messages array is required" });
      }
      const spec = resolveCallSpec(config, target, "text", tier, env);
      const model = typeof body.model === "string" && body.model !== "" && body.model !== "auto"
        ? body.model
        : spec.model;
      const extra = layered(spec, model, requested);
      const idempotencyKey = req.headers.get("idempotency-key") ?? "";

      try {
        const content = await dispatchText(
          target,
          spec,
          model,
          messages as Array<{ role: string; content: ChatMessageContent }>,
          body,
          extra,
          idempotencyKey,
          env,
          fetcher,
          aiBinding,
        );
        return json(200, {
          id: `chatcmpl-${idempotencyKey || "tsbifrost"}`,
          object: "chat.completion",
          model,
          tier,
          provider: spec.provider,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
        });
      } catch (e) {
        console.error(`tsbifrost chat/completions error (${spec.provider}/${model}/${tier}):`, e instanceof Error ? e.stack ?? e.message : String(e));
        if (e instanceof UpstreamError) {
          return json(e.status, { error: e.message, provider: spec.provider, model, tier });
        }
        return json(503, { error: e instanceof Error ? e.message : String(e), provider: spec.provider, model, tier });
      }
    }

    if (req.method === "POST" && url.pathname === "/v1/images/generations") {
      let body: Record<string, unknown>;
      try {
        body = (await req.json()) as Record<string, unknown>;
      } catch {
        return json(400, { error: "invalid JSON body" });
      }
      const requested = extraParams(req, body);
      if (requested instanceof Response) return requested;
      const tier: AiBackendTier = isTier(body.tier) ? body.tier : "cheap";
      const prompt = body.prompt;
      if (typeof prompt !== "string" || prompt.trim() === "") {
        return json(400, { error: "prompt string is required" });
      }
      const tierSpec = config.models?.image?.[tier];
      const routes = typeof tierSpec === "object" && "requestRoute" in tierSpec && tierSpec.requestRoute ? tierSpec.routes : undefined;
      let selected;
      if (body.route !== undefined) {
        if (typeof body.route !== "string" || !routes || !Object.hasOwn(routes, body.route)) {
          return json(400, { error: "image route is not available for this tier" });
        }
        selected = routes[body.route];
      }
      let spec: AiModelSpec;
      try {
        spec = resolveCallSpec(config, target, "image", tier, env, selected);
      } catch (error) {
        if (routes && error instanceof MissingEnvironmentVariable) return json(422, { error: error.message });
        throw error;
      }
      if (body.provider !== undefined && body.provider !== spec.provider) {
        return json(400, { error: `image tier ${tier} uses ${spec.provider}, which differs from the requested provider` });
      }
      const model = typeof body.model === "string" && body.model !== "" && body.model !== "auto"
        ? body.model
        : spec.model;
      if ((spec.provider === "google" || spec.provider === "cloudflare") && !validImageModelId(spec.provider, model)) {
        return json(400, { error: "invalid image model ID for the provider" });
      }
      const extra = layered(spec, model, requested);
      const size = typeof body.size === "string" && body.size !== "" ? body.size : (spec.size ?? "256x256");
      const steps = typeof body.steps === "number" ? body.steps : (spec.steps ?? 1);
      const idempotencyKey = req.headers.get("idempotency-key") ?? "";

      try {
        const rawImage = await dispatchImage(
          target,
          spec,
          model,
          prompt,
          size,
          steps,
          body,
          extra,
          idempotencyKey,
          env,
          fetcher,
          aiBinding,
        );
        const b64_json = body.background === "white" ? whiteBackgroundBase64(rawImage) : rawImage;
        return json(200, {
          model,
          tier,
          provider: spec.provider,
          size,
          steps,
          data: [{ b64_json }],
        });
      } catch (e) {
        console.error(`tsbifrost images/generations error (${spec.provider}/${model}/${tier}):`, e instanceof Error ? e.stack ?? e.message : String(e));
        if (e instanceof UpstreamError) {
          return json(e.status, { error: e.message, provider: spec.provider, model, tier });
        }
        return json(503, { error: e instanceof Error ? e.message : String(e), provider: spec.provider, model, tier });
      }
    }

    return json(404, { error: "not found" });
  };
  return handle;
}

class UpstreamError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

type ChatMessageContent = string | Array<Record<string, unknown>>;

function googleParts(content: ChatMessageContent): Array<Record<string, unknown>> {
  if (typeof content === "string") return [{ text: content }];
  if (!Array.isArray(content) || content.length === 0) {
    throw new UpstreamError(400, "google message content must be a string or non-empty multimodal array");
  }
  return content.map((part) => {
    if (typeof part === "string") return { text: part };
    if (part.type === "text" && typeof part.text === "string") return { text: part.text };
    if (part.type === "image_url") {
      const rawUrl = typeof part.image_url === "string"
        ? part.image_url
        : isPlain(part.image_url) && typeof part.image_url.url === "string"
        ? part.image_url.url
        : "";
      const dataMatch = /^data:([^;,]+);base64,(.+)$/s.exec(rawUrl);
      if (dataMatch) {
        return { inlineData: { mimeType: dataMatch[1], data: dataMatch[2] } };
      }
      if (rawUrl.startsWith("https://") || rawUrl.startsWith("gs://")) {
        return { fileData: { fileUri: rawUrl } };
      }
      throw new UpstreamError(400, "google image_url must be a base64 data URI or https/gs URI");
    }
    throw new UpstreamError(400, `unsupported google message part type: ${String(part.type)}`);
  });
}

async function dispatchText(
  target: AiTable,
  spec: AiModelSpec,
  model: string,
  messages: Array<{ role: string; content: ChatMessageContent }>,
  body: Record<string, unknown>,
  extra: Extra,
  idempotencyKey: string,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch,
  aiBinding?: CloudflareAiBinding,
): Promise<string> {
  const temperature = typeof body.temperature === "number" ? body.temperature : 0.2;
  const maxTokens = typeof body.max_tokens === "number" ? body.max_tokens : 384;
  const seed = typeof body.seed === "number" ? body.seed : undefined;
  const rf = (typeof body.response_format === "object" && body.response_format !== null)
    ? (body.response_format as { type?: string; schema?: unknown; json_schema?: unknown })
    : undefined;
  const jsonSchema = rf?.type === "json_schema" ? rf.json_schema ?? rf.schema : undefined;
  const wantsJson = body.format === "json" || rf?.type === "json_object" || Boolean(jsonSchema);

  if (spec.provider === "ollama") {
    const rawEndpoint = spec.endpoint ?? env.OLLAMA_HOST ?? "http://smollm3:11434";
    const endpoint = (
      target === "host" && env.AI_LOCAL_OLLAMA_HOST && rawEndpoint.includes("127.0.0.1")
        ? env.AI_LOCAL_OLLAMA_HOST
        : rawEndpoint
    ).replace(/\/$/, "");
    const res = await fetcher(`${endpoint}/api/chat`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(mergeExtra({
        model,
        stream: false,
        ...(jsonSchema ? { format: jsonSchema } : wantsJson ? { format: "json" } : {}),
        options: {
          temperature,
          num_predict: maxTokens,
          ...(seed !== undefined ? { seed } : {}),
        },
        messages,
      }, extra)),
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(res.status, `ollama ${res.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      message?: { content?: string };
      response?: string;
      choices?: Array<{ message?: { content?: string } }>;
    };
    const content = parsed.message?.content ?? parsed.response ?? parsed.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new UpstreamError(502, "ollama response missing message.content");
    return content;
  }

  if (spec.provider === "cloudflare") {
    const responseFormat = jsonSchema ? { type: "json_schema", json_schema: jsonSchema } : { type: "json_object" };
    if (aiBinding && !spec.endpoint && !env.CF_API_TOKEN) {
      const extractText = (out: unknown): string | undefined => {
        if (typeof out === "string" && out.trim() !== "") return out;
        if (out && typeof out === "object") {
          const o = out as {
            response?: unknown;
            result?: {
              response?: unknown;
              choices?: Array<{ message?: { content?: unknown; reasoning_content?: string }; text?: string }>;
            };
            choices?: Array<{ message?: { content?: unknown; reasoning_content?: string }; text?: string }>;
          };
          if (o.response !== undefined && o.response !== null) {
            if (typeof o.response === "string" && o.response.trim() !== "") return o.response;
            if (typeof o.response === "object") return JSON.stringify(o.response);
          }
          if (o.result?.response !== undefined && o.result?.response !== null) {
            if (typeof o.result.response === "string" && o.result.response.trim() !== "") return o.result.response;
            if (typeof o.result.response === "object") return JSON.stringify(o.result.response);
          }
          const msg = o.choices?.[0]?.message ?? o.result?.choices?.[0]?.message;
          const rawContent = msg?.content;
          const partText = Array.isArray(rawContent)
            ? rawContent.map((p: any) => (typeof p === "string" ? p : p?.text ?? "")).join("")
            : typeof rawContent === "string"
            ? rawContent
            : rawContent && typeof rawContent === "object"
            ? JSON.stringify(rawContent)
            : undefined;
          const cand = (partText && partText.trim() !== "" ? partText : undefined) ??
            o.choices?.[0]?.text ??
            o.result?.choices?.[0]?.text ??
            msg?.reasoning_content;
          if (typeof cand === "string" && cand.trim() !== "") return cand;
        }
        return undefined;
      };
      // The configured model first: one that answers worse ran ahead of it, and Llama 3.3
      // left regional names untranslated where Gemma 4 named the species.
      const candidateModels = [model, "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/google/gemma-3-12b-it", "@cf/meta/llama-3.1-8b-instruct-fast"];
      const textErrors: string[] = [];
      for (const m of candidateModels) {
        try {
          const out = await aiBinding.run(m, mergeExtra({
            messages,
            max_tokens: maxTokens,
            temperature,
            ...(wantsJson ? { response_format: responseFormat } : {}),
            ...(seed !== undefined ? { seed } : {}),
          }, extra));
          const content = extractText(out);
          if (typeof content === "string") return content;
          textErrors.push(`${m}: non-string ${JSON.stringify(out)?.slice(0, 400)}`);
        } catch (err) {
          textErrors.push(`${m}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      throw new UpstreamError(502, `cloudflare AI binding response missing response (${textErrors.join(" | ")})`);
    }
    const accountId = env.CF_ACCOUNT_ID ?? "";
    const token = env.CF_API_TOKEN ?? "";
    const base = (spec.endpoint ?? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run`).replace(/\/$/, "");
    const res = await fetcher(`${base}/${model}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(mergeExtra({
        messages,
        max_tokens: maxTokens,
        temperature,
        ...(wantsJson ? { response_format: responseFormat } : {}),
        ...(seed !== undefined ? { seed } : {}),
      }, extra)),
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(res.status, `cloudflare ${res.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      result?: { response?: unknown };
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const content = parsed.result?.response ?? parsed.choices?.[0]?.message?.content;
    if (wantsJson && content !== null && typeof content === "object") return JSON.stringify(content);
    if (typeof content !== "string") throw new UpstreamError(502, "cloudflare response missing result.response");
    return content;
  }

  if (spec.provider === "google") {
    const apiKey = providerKey("google", env);
    const base = (spec.endpoint ?? "https://generativelanguage.googleapis.com/v1beta/models").replace(/\/$/, "");
    const systemParts = messages.filter((m) => m.role === "system").flatMap((m) => googleParts(m.content));
    const contents = messages.filter((m) => m.role !== "system").map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: googleParts(m.content),
    }));
    const res = await fetcher(`${base}/${model}:generateContent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(mergeExtra({
        ...(systemParts.length > 0 ? { systemInstruction: { parts: systemParts } } : {}),
        contents: contents.length > 0 ? contents : [{ role: "user", parts: systemParts }],
        generationConfig: {
          temperature,
          maxOutputTokens: maxTokens,
          ...(wantsJson ? { responseMimeType: "application/json" } : {}),
          ...(seed !== undefined ? { seed } : {}),
        },
      }, extra)),
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(res.status, `google ${res.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      choices?: Array<{ message?: { content?: string } }>;
    };
    const candidateParts = parsed.candidates?.[0]?.content?.parts ?? [];
    const answerText = candidateParts
      .filter((p) => !p.thought && typeof p.text === "string")
      .map((p) => p.text)
      .join("");
    const content = answerText !== "" ? answerText : parsed.choices?.[0]?.message?.content;
    if (typeof content !== "string") throw new UpstreamError(502, "google response missing candidate text");
    return content;
  }

  // OpenAI-compatible fallback
  const endpoint = (spec.endpoint ?? "http://127.0.0.1:8080").replace(/\/$/, "");
  const res = await fetcher(`${endpoint}/v1/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(providerKey("openai", env) ? { authorization: `Bearer ${providerKey("openai", env)}` } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(mergeExtra({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      ...(wantsJson ? { response_format: { type: "json_object" } } : {}),
      ...(seed !== undefined ? { seed } : {}),
    }, extra)),
  });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(res.status, `openai ${res.status}: ${text}`);
  const parsed = JSON.parse(text) as { choices?: Array<{ message?: { content?: string } }> };
  const content = parsed.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new UpstreamError(502, "openai response missing choices[0].message.content");
  return content;
}

async function dispatchImage(
  target: AiTable,
  spec: AiModelSpec,
  model: string,
  prompt: string,
  size: string,
  steps: number,
  body: Record<string, unknown>,
  extra: Extra,
  idempotencyKey: string,
  env: Record<string, string | undefined>,
  fetcher: typeof fetch,
  aiBinding?: CloudflareAiBinding,
): Promise<string> {
  const seed = typeof body.seed === "number" ? body.seed : undefined;
  const negativePrompt = typeof body.negative_prompt === "string" ? body.negative_prompt : undefined;

  if (spec.provider === "cloudflare") {
    // One model takes the same JSON input over the binding and over REST.
    const cfImageInput = (m: string): Extra => {
      if (m.includes("leonardo/")) {
        const [wStr, hStr] = size.split("x");
        return mergeExtra({
          prompt,
          width: Math.min(Math.max(Number(wStr) || 512, 256), 512),
          height: Math.min(Math.max(Number(hStr) || 512, 256), 512),
          num_steps: steps,
          ...(negativePrompt ? { negative_prompt: negativePrompt } : {}),
          ...(seed !== undefined ? { seed } : {}),
        }, extra);
      }
      return mergeExtra({ prompt, steps: Math.min(Math.max(steps, 1), 8) }, extra);
    };
    if (aiBinding && !spec.endpoint && !env.CF_API_TOKEN) {
      const extractImageB64 = async (out: unknown): Promise<string | undefined> => {
        if (out && typeof out === "object" && ("image" in out || "result" in out || "data" in out)) {
          const obj = out as { image?: string; result?: { image?: string }; data?: Array<{ b64_json?: string }> };
          const b64 = obj.image ?? obj.result?.image ?? obj.data?.[0]?.b64_json;
          if (typeof b64 === "string" && b64 !== "") return b64;
        }
        if (out instanceof Uint8Array || out instanceof ArrayBuffer || (out && typeof (out as ReadableStream).getReader === "function")) {
          const bytes = out instanceof Uint8Array
            ? out
            : out instanceof ArrayBuffer
            ? new Uint8Array(out)
            : new Uint8Array(await new Response(out as BodyInit).arrayBuffer());
          let bin = "";
          for (let i = 0; i < bytes.length; i += 0x8000) {
            bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          }
          if (bin !== "") return btoa(bin);
        }
        return undefined;
      };
      const runCfImageModel = async (m: string): Promise<string | undefined> => {
        if (m.includes("flux-2")) {
          const form = new FormData();
          form.append("prompt", prompt);
          form.append("steps", String(steps));
          if (seed !== undefined) form.append("seed", String(seed));
          for (const [k, v] of Object.entries(extra)) form.set(k, typeof v === "string" ? v : JSON.stringify(v));
          const req = new Response(form);
          const contentType = req.headers.get("content-type") || "multipart/form-data";
          const out = await aiBinding.run(m, {
            multipart: { body: req.body, contentType },
          });
          return extractImageB64(out);
        }
        return extractImageB64(await aiBinding.run(m, cfImageInput(m)));
      };
      const b64 = await runCfImageModel(model);
      if (b64) return b64;
      throw new UpstreamError(502, `cloudflare AI binding response missing image (${model})`);
    }
    const accountId = env.CF_ACCOUNT_ID ?? "";
    const token = env.CF_API_TOKEN ?? "";
    const base = (spec.endpoint ?? `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run`).replace(/\/$/, "");
    const res = await fetcher(`${base}/${model}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(cfImageInput(model)),
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(res.status, `cloudflare ${res.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      result?: { image?: string };
      data?: Array<{ b64_json?: string }>;
    };
    const b64 = parsed.result?.image ?? parsed.data?.[0]?.b64_json;
    if (typeof b64 !== "string" || b64 === "") throw new UpstreamError(502, "cloudflare response missing image base64");
    return b64;
  }

  if (spec.provider === "google") {
    const apiKey = providerKey("google", env);
    const base = (spec.endpoint ?? "https://generativelanguage.googleapis.com/v1beta/models").replace(/\/$/, "");
    if (model.startsWith("gemini-")) {
      const res = await fetcher(`${base}/${model}:generateContent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
        },
        body: JSON.stringify(mergeExtra({
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          generationConfig: { responseModalities: ["IMAGE"] },
        }, extra)),
      });
      const text = await res.text();
      if (!res.ok) throw new UpstreamError(res.status, `google ${res.status}: ${text}`);
      const parsed = JSON.parse(text) as {
        candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string } }> } }>;
      };
      const parts = parsed.candidates?.[0]?.content?.parts ?? [];
      const b64 = parts.find((p) => typeof p?.inlineData?.data === "string" && p.inlineData.data !== "")?.inlineData?.data;
      if (typeof b64 !== "string" || b64 === "") throw new UpstreamError(502, "google response missing inlineData.data");
      return b64;
    }
    const res = await fetcher(`${base}/${model}:predict`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(mergeExtra({
        instances: [{ prompt }],
        parameters: {
          sampleCount: 1,
          ...(seed !== undefined ? { seed } : {}),
        },
      }, extra)),
    });
    const text = await res.text();
    if (!res.ok) throw new UpstreamError(res.status, `google ${res.status}: ${text}`);
    const parsed = JSON.parse(text) as {
      predictions?: Array<{ bytesBase64Encoded?: string }>;
      data?: Array<{ b64_json?: string }>;
    };
    const b64 = parsed.predictions?.[0]?.bytesBase64Encoded ?? parsed.data?.[0]?.b64_json;
    if (typeof b64 !== "string" || b64 === "") throw new UpstreamError(502, "google response missing bytesBase64Encoded");
    return b64;
  }

  // sd.cpp / OpenAI-compatible /v1/images/generations
  const rawEndpoint = spec.endpoint ?? env.SDCPP_HOST ?? "http://diffusion:8000";
  const endpoint = (
    target === "host" && env.AI_LOCAL_SDCPP_HOST && rawEndpoint.includes("127.0.0.1")
      ? env.AI_LOCAL_SDCPP_HOST
      : rawEndpoint
  ).replace(/\/$/, "");
  const res = await fetcher(`${endpoint}/v1/images/generations`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(mergeExtra({
      model,
      prompt,
      ...(negativePrompt !== undefined ? { negative_prompt: negativePrompt } : {}),
      n: typeof body.n === "number" ? body.n : 1,
      size,
      steps,
      response_format: "b64_json",
      ...(seed !== undefined ? { seed } : {}),
    }, extra)),
  });
  const text = await res.text();
  if (!res.ok) throw new UpstreamError(res.status, `sdcpp ${res.status}: ${text}`);
  const parsed = JSON.parse(text) as {
    data?: Array<{ b64_json?: string }>;
    image?: string;
  };
  const b64 = parsed.data?.[0]?.b64_json ?? parsed.image;
  if (typeof b64 !== "string" || b64 === "") throw new UpstreamError(502, "sdcpp response missing b64_json");
  return b64;
}

if (import.meta.main) {
  const env = Deno.env.toObject();
  const port = Number(env.TSBIFROST_PORT ?? TSBIFROST_PORT);
  if (!env.PRONTO_CONFIG) throw new Error("PRONTO_CONFIG is not set: the gateway reads its deployment's models from config.json");
  const models = deploymentModels(await Deno.readTextFile(env.PRONTO_CONFIG), env);
  Deno.serve({ hostname: env.SAYT_PLATFORM === "host" ? "127.0.0.1" : "0.0.0.0", port }, createTsBifrost({ ...models, env }));
}
