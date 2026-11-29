// The review model, behind one interface over two API shapes:
//   - Anthropic Messages (anthropic connector)
//   - OpenAI-compatible chat completions (openai, ollama and openrouter connectors)
// Provider: REVIEW_PROVIDER, else the first connected of anthropic, openai, ollama, openrouter.
// Model: REVIEW_MODEL, else a default for the provider (picked from the account's live model list
// for openai, ollama and openrouter).
import { fetchRetry, gateway, MODEL_PROVIDERS, type ModelProvider } from "./gateway.ts";

export interface Completion {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface Model {
  provider: ModelProvider;
  model: string;
  /** How the model was chosen, for the startup log. */
  chosenBy: string;
  /** One completion. With a schema, JSON-only output where the API supports it. Safe to retry. */
  complete(system: string, user: string, schema?: { name: string; schema: object }): Promise<Completion>;
}

const MAX_TOKENS = 16_000;
const ANTHROPIC_DEFAULT = "claude-sonnet-5-5";

/**
 * Model families to prefer on Ollama, strongest for code first: code-tuned flagships, then general
 * flagships, then smaller fallbacks. The first family the account has wins; pickOllamaCoder picks
 * within it. Matched against names like "qwen3-coder:480b-cloud" or "kimi-k2.7-code".
 */
const OLLAMA_PREFERENCE = [
  /^qwen\d+(\.\d+)?-coder/i,
  /^kimi-k\d+(\.\d+)?-code/i,
  /^kimi-k\d/i,
  /^glm-\d/i,
  /^deepseek-v\d/i,
  /^minimax-m\d/i,
  /^qwen\d/i,
  /^devstral/i,
  /^gpt-oss:120b/i,
  /^mistral-large/i,
  /^codestral/i,
  /^gpt-oss/i,
  /coder/i,
];
/** Cheaper, weaker variants: picked only when a family has nothing else. */
const OLLAMA_LIGHT = /flash|mini|small|lite|nano|air/i;

let cached: Promise<Model> | null = null;

export function model(): Promise<Model> {
  cached ??= choose().catch((err) => {
    cached = null;
    throw err;
  });
  return cached;
}

async function choose(): Promise<Model> {
  const { models } = await gateway();
  const wanted = process.env.REVIEW_PROVIDER?.trim().toLowerCase();
  if (wanted && !MODEL_PROVIDERS.includes(wanted as ModelProvider)) {
    throw new Error(`REVIEW_PROVIDER=${wanted} is not one of ${MODEL_PROVIDERS.join(", ")}`);
  }
  const provider = (wanted as ModelProvider | undefined) ?? MODEL_PROVIDERS.find((p) => models[p]);
  if (!provider || !models[provider]) throw new Error(`model: no ${wanted ?? "model"} connector is connected`);
  return modelFor(provider, process.env.REVIEW_MODEL?.trim() || undefined);
}

/** The model for one connected provider: `override`, else that provider's default. */
export async function modelFor(provider: ModelProvider, override?: string): Promise<Model> {
  const base = (await gateway()).models[provider];
  if (!base) throw new Error(`model: the ${provider} connector is not connected`);

  if (provider === "anthropic") {
    return anthropic(base, override || ANTHROPIC_DEFAULT, override ? "REVIEW_MODEL" : "default");
  }
  const api = await openAICompatibleApi(provider, base);
  if (override) return openAICompatible(provider, api, override, "REVIEW_MODEL");
  const ids = await api.modelIds();
  const picked = provider === "openai" ? pickOpenAIFlagship(ids) : provider === "openrouter" ? pickOpenRouterSonnet(ids) : pickOllamaCoder(ids);
  if (!picked) throw new Error(`model: no suitable default on ${provider}; set REVIEW_MODEL (available: ${ids.slice(0, 15).join(", ")}${ids.length > 15 ? ", …" : ""})`);
  return openAICompatible(provider, api, picked, `picked from the account's ${ids.length} models`);
}

/** OpenAI ids that aren't the general-purpose flagship chat model. */
const OPENAI_NOT_FLAGSHIP = /mini|nano|audio|realtime|search|transcribe|tts|image|instruct|codex|oss|preview|pro\b|chat-latest|embedding|moderation/i;

/**
 * The newest flagship GPT in the account's live model list (gpt-5.1 over gpt-5 over gpt-4.1 …),
 * preferring models that support structured outputs (gpt-4o, gpt-4.1 and later) and aliases over
 * dated snapshots (gpt-5 over gpt-5-2025-08-07).
 */
export function pickOpenAIFlagship(models: { id: string; created?: number }[]): string | undefined {
  const version = (id: string) => {
    const m = /^gpt-(\d+(?:\.\d+)?)(o)?/.exec(id);
    return m ? Number(m[1]) + (m[2] ? 0.05 : 0) : 0; // gpt-4o sits just above gpt-4
  };
  const structured = (id: string) => version(id) >= 4.05;
  const dated = (id: string) => /-\d{4}-\d{2}-\d{2}$/.test(id);
  const gpt = models.filter((m) => /^gpt-\d/.test(m.id) && !OPENAI_NOT_FLAGSHIP.test(m.id));
  const pool = gpt.some((m) => !dated(m.id)) ? gpt.filter((m) => !dated(m.id)) : gpt;
  return pool.sort(
    (a, b) => Number(structured(b.id)) - Number(structured(a.id)) || version(b.id) - version(a.id) || (b.created ?? 0) - (a.created ?? 0),
  )[0]?.id;
}

/** The newest Claude Sonnet on OpenRouter, from its live model list (ids like anthropic/claude-sonnet-5.5). */
export function pickOpenRouterSonnet(models: { id: string; created?: number }[]): string | undefined {
  const version = (id: string) => (/claude-sonnet-(\d+(?:[.-]\d+)?)/.exec(id)?.[1] ?? "0").replace("-", ".");
  return models
    .filter((m) => /^anthropic\/claude-sonnet/.test(m.id) && !m.id.includes(":"))
    .sort((a, b) => Number(version(b.id)) - Number(version(a.id)) || (b.created ?? 0) - (a.created ?? 0))[0]?.id;
}

/**
 * The strongest coding model on the account: the first OLLAMA_PREFERENCE family it has, then within
 * it full models over light ones, the highest version (kimi-k3.1 over kimi-k3 over kimi-k2.6), the
 * newest, and the name as the last tie-break. Ollama lists models in a different order on each call,
 * so nothing here depends on list order.
 */
export function pickOllamaCoder(models: { id: string; created?: number }[]): string | undefined {
  const version = (id: string) => (id.split(":")[0].match(/\d+/g) ?? []).map(Number);
  const byVersion = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? -1) !== (b[i] ?? -1)) return (b[i] ?? -1) - (a[i] ?? -1);
    return 0;
  };
  for (const re of OLLAMA_PREFERENCE) {
    const family = models.filter((m) => re.test(m.id));
    if (!family.length) continue;
    return family.sort(
      (a, b) =>
        Number(OLLAMA_LIGHT.test(a.id)) - Number(OLLAMA_LIGHT.test(b.id)) ||
        byVersion(version(a.id), version(b.id)) ||
        (b.created ?? 0) - (a.created ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )[0].id;
  }
  return undefined;
}

/**
 * A failed model call as an Error, with a plain explanation for the failures that need the account
 * owner rather than a retry: no credits (402), and a refused call (401, 403).
 */
function callFailed(provider: ModelProvider, status: number, text: string): Error {
  const said = text.slice(0, 300).trim();
  const where = provider === "ollama" ? " (ollama.com/plans)" : provider === "openai" ? " (platform.openai.com billing)" : provider === "anthropic" ? " (console.anthropic.com billing)" : "";
  if (status === 402)
    return new Error(`model call failed 402: the ${provider} account has no usage credits or plan; add credits${where} or use another model connector. ${provider} said: ${said}`);
  if (status === 401 || status === 403)
    return new Error(`model call failed ${status}: the ${provider} connector refused the call; check or reconnect it at sprites.dev (Account → Connectors). ${provider} said: ${said}`);
  return new Error(`model call failed ${status}: ${text.slice(0, 500)}`);
}

export interface ModelCheck {
  ok: boolean;
  detail: string;
  fix?: string;
}

/**
 * One tiny call to the review model: a connector can list models and still refuse every call (no
 * credits). On failure, the other connected model connectors are tried, and the fix names the first
 * one that answers. `run` turns a command on the Sprite into the form the user types on their machine.
 */
export async function checkModel(run: (cmd: string) => string): Promise<ModelCheck> {
  const message = (err: unknown) => (err instanceof Error ? err.message : String(err));
  const ping = (m: Model) => m.complete("Reply with the single word: ok", "ok").then(() => null, message);
  const restart = run("gruncle update");
  let m: Model;
  try {
    m = await model();
  } catch (err) {
    return { ok: false, detail: message(err), fix: `set REVIEW_PROVIDER or REVIEW_MODEL in ~/gruncle/.env, then ${restart}` };
  }
  const label = `${m.provider} / ${m.model} (${m.chosenBy})`;
  const t0 = Date.now();
  const failed = await ping(m);
  if (!failed) return { ok: true, detail: `${label}, answered in ${((Date.now() - t0) / 1000).toFixed(1)}s` };

  const { models } = await gateway();
  for (const p of MODEL_PROVIDERS) {
    if (p === m.provider || !models[p]) continue;
    const alt = await modelFor(p).catch(() => null);
    if (!alt || (await ping(alt))) continue;
    // .env is read top to bottom and the last value wins, so appending switches the provider.
    const env = `echo REVIEW_PROVIDER=${p} >> ~/gruncle/.env${process.env.REVIEW_MODEL?.trim() ? " && echo REVIEW_MODEL= >> ~/gruncle/.env" : ""}`;
    return { ok: false, detail: `${label}: ${failed}`, fix: `your ${p} connector works (${alt.model}). Switch to it: ${run(`bash -c "${env} && gruncle update"`)}` };
  }
  return {
    ok: false,
    detail: `${label}: ${failed}`,
    fix: `fix the ${m.provider} account, or connect another model connector (sprites.dev → Account → Connectors), set REVIEW_PROVIDER in ~/gruncle/.env, then ${restart}`,
  };
}

// ---------------------------------------------------------------- Anthropic Messages

function anthropic(base: string, modelId: string, chosenBy: string): Model {
  return {
    provider: "anthropic",
    model: modelId,
    chosenBy,
    async complete(system, user, schema) {
      const res = await fetchRetry(`${base}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify({
          model: modelId,
          max_tokens: MAX_TOKENS,
          system,
          output_config: { effort: "medium", ...(schema ? { format: { type: "json_schema", schema: schema.schema } } : {}) },
          messages: [{ role: "user", content: user }],
        }),
      });
      if (!res.ok) throw callFailed("anthropic", res.status, await res.text());
      const msg = (await res.json()) as {
        stop_reason: string;
        content: { type: string; text?: string }[];
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      if (msg.stop_reason === "refusal") throw new Error("model refused the request");
      if (msg.stop_reason === "max_tokens") throw new Error("model output was cut off (max_tokens)");
      return {
        text: msg.content.filter((b) => b.type === "text").map((b) => b.text).join(""),
        inputTokens: msg.usage?.input_tokens ?? 0,
        outputTokens: msg.usage?.output_tokens ?? 0,
      };
    },
  };
}

// ---------------------------------------------------------------- OpenAI-compatible chat completions

interface OpenAIApi {
  /** Base URL plus the path prefix that serves /models and /chat/completions. */
  root: string;
  modelIds(): Promise<{ id: string; created?: number }[]>;
}

/**
 * Where the OpenAI-compatible API lives under the connector's base URL. The gateway may map the base
 * to the provider's host (OpenRouter serves /api/v1/..., Ollama /v1/...) or to the API root itself,
 * so probe the model list under each candidate prefix and keep the first that answers.
 */
async function openAICompatibleApi(provider: ModelProvider, base: string): Promise<OpenAIApi> {
  const candidates = provider === "openrouter" ? ["/api/v1", "/v1", ""] : provider === "openai" ? ["/v1", ""] : ["/v1", "/api/v1", ""];
  const tried: string[] = [];
  for (const prefix of candidates) {
    const res = await fetchRetry(`${base}${prefix}/models`, { headers: { accept: "application/json" } }).catch((e) => e as Error);
    if (res instanceof Error) {
      tried.push(`${prefix || "/"}: ${res.message}`);
      continue;
    }
    const body = (await res.json().catch(() => null)) as { data?: { id: string; created?: number }[] } | null;
    if (res.ok && Array.isArray(body?.data)) {
      const root = `${base}${prefix}`;
      const ids = body.data.map((m) => ({ id: m.id, created: m.created }));
      return { root, modelIds: async () => ids };
    }
    tried.push(`${prefix || "/"}: ${res.status}`);
  }
  throw new Error(`model: no OpenAI-compatible model list found on the ${provider} connector (tried ${tried.join("; ")})`);
}

type JsonMode = "json_schema" | "json_object" | "none";
/** Per endpoint, the strongest JSON mode it accepted, so the downgrade happens once per process. */
const jsonModes = new Map<string, JsonMode>();

function openAICompatible(provider: ModelProvider, api: OpenAIApi, modelId: string, chosenBy: string): Model {
  const url = `${api.root}/chat/completions`;
  return {
    provider,
    model: modelId,
    chosenBy,
    async complete(system, user, schema) {
      const modes: JsonMode[] = !schema ? ["none"] : (["json_schema", "json_object", "none"] as const).slice(
        ["json_schema", "json_object", "none"].indexOf(jsonModes.get(url) ?? "json_schema"),
      );
      for (const mode of modes) {
        const response_format =
          mode === "json_schema"
            ? { type: "json_schema", json_schema: { name: schema!.name, strict: true, schema: schema!.schema } }
            : mode === "json_object"
              ? { type: "json_object" }
              : undefined;
        const res = await fetchRetry(url, {
          method: "POST",
          headers: { "content-type": "application/json", "x-title": "Gruncle" },
          body: JSON.stringify({
            model: modelId,
            // OpenAI's current models reject max_tokens and take max_completion_tokens instead.
            ...(provider === "openai" ? { max_completion_tokens: MAX_TOKENS } : { max_tokens: MAX_TOKENS }),
            messages: [
              { role: "system", content: system },
              { role: "user", content: user },
            ],
            ...(response_format ? { response_format } : {}),
          }),
        });
        if (!res.ok) {
          const text = await res.text();
          // An endpoint or model that doesn't support this JSON mode: try the next weaker one.
          if (schema && mode !== "none" && res.status >= 400 && res.status < 500 && /response_format|json_schema|json_object|structured|schema/i.test(text)) {
            console.warn(`model: ${provider} rejected ${mode} (${res.status}); trying a weaker JSON mode`);
            continue;
          }
          throw callFailed(provider, res.status, text);
        }
        if (schema) jsonModes.set(url, mode);
        const body = (await res.json()) as {
          choices?: { message?: { content?: string | { type: string; text?: string }[]; refusal?: string }; finish_reason?: string }[];
          usage?: { prompt_tokens?: number; completion_tokens?: number };
          error?: { message?: string };
        };
        if (body.error) throw new Error(`model call failed: ${body.error.message ?? JSON.stringify(body.error)}`);
        const choice = body.choices?.[0];
        if (!choice?.message) throw new Error(`model returned no choices: ${JSON.stringify(body).slice(0, 300)}`);
        if (choice.message.refusal || choice.finish_reason === "content_filter") throw new Error("model refused the request");
        if (choice.finish_reason === "length") throw new Error("model output was cut off (max_tokens)");
        const content = choice.message.content;
        return {
          text: typeof content === "string" ? content : (content ?? []).map((p) => p.text ?? "").join(""),
          inputTokens: body.usage?.prompt_tokens ?? 0,
          outputTokens: body.usage?.completion_tokens ?? 0,
        };
      }
      throw new Error(`model: ${provider} accepted no JSON mode`);
    },
  };
}

/** JSON out of model text: strips ```json fences, and leading or trailing prose around one object. */
export function parseModelJson(text: string): unknown {
  const t = text.trim().replace(/^```[\w-]*\s*\n?/, "").replace(/\n?```\s*$/, "");
  try {
    return JSON.parse(t);
  } catch {
    const start = t.indexOf("{");
    const end = t.lastIndexOf("}");
    if (start >= 0 && end > start) return JSON.parse(t.slice(start, end + 1));
    throw new Error("not JSON");
  }
}
