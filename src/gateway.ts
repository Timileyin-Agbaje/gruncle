// Discover connector base URLs from the Sprites gateway. Connection IDs are never hardcoded:
// connectors are matched by the provider segment in gateway_base_url's path, not display_name.
// Gateway calls only work from inside the Sprite.

const LIST_URL = process.env.GRUNCLE_GATEWAY_LIST_URL ?? "https://api.sprites.dev/v1/gateway/list"; // override: tests only
/** Model connectors in auto-detection order. */
export const MODEL_PROVIDERS = ["anthropic", "openai", "ollama", "openrouter"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
/** The ones offered in setup messages and docs (openrouter still works when connected). */
export const ADVERTISED_PROVIDERS: readonly ModelProvider[] = ["anthropic", "openai", "ollama"];

export interface Gateway {
  github: string;
  /** Connected model providers and their base URLs, in detection order. */
  models: Partial<Record<ModelProvider, string>>;
}

let cached: Promise<Gateway> | null = null;

export function gateway(): Promise<Gateway> {
  cached ??= discover().catch((err) => {
    cached = null; // allow a retry on the next call
    throw err;
  });
  return cached;
}

interface Connection {
  provider?: string;
  gateway_base_url?: string;
  manage_url?: string;
  request_scopes_url?: string;
}

/** Raw /v1/gateway/list. */
export async function listConnections(): Promise<Connection[]> {
  let res: Response;
  try {
    res = await fetch(LIST_URL);
  } catch (err) {
    throw new Error(`gateway: cannot reach ${LIST_URL} (gateway calls only work inside the Sprite): ${err}`);
  }
  if (!res.ok) throw new Error(`gateway: GET ${LIST_URL} returned ${res.status}`);
  return ((await res.json()) as { connections?: Connection[] }).connections ?? [];
}

const baseFor = (conns: Connection[], provider: string) =>
  conns
    .map((c) => c.gateway_base_url)
    .find((u) => !!u && new URL(u).pathname.includes(`/gateway/${provider}/`))
    ?.replace(/\/+$/, "");

/**
 * Where to set up a connector. The list has no setup URLs for missing connectors, so this follows the
 * pattern of the account's existing connector URLs (…/account/<account>/connect/<provider>).
 */
export function setupLink(conns: Connection[], provider: string): string {
  const account = conns.map((c) => /\/account\/([^/]+)\//.exec(c.request_scopes_url ?? c.manage_url ?? "")?.[1]).find(Boolean);
  return account ? `https://sprites.dev/account/${account}/connect/${provider}` : "https://sprites.dev (Account → Connectors)";
}

async function discover(): Promise<Gateway> {
  const conns = await listConnections();
  const github = baseFor(conns, "github");
  const models: Partial<Record<ModelProvider, string>> = {};
  for (const p of MODEL_PROVIDERS) {
    const base = baseFor(conns, p);
    if (base) models[p] = base;
  }
  const problems = [
    ...(github ? [] : [`no GitHub connector (set one up: ${setupLink(conns, "github")})`]),
    ...(Object.keys(models).length
      ? []
      : [`no model connector: set up one of ${ADVERTISED_PROVIDERS.map((p) => `${p} (${setupLink(conns, p)})`).join(", ")}`]),
  ];
  if (problems.length) throw new Error(`gateway: ${problems.join("; ")}. Then restart the service.`);
  return { github: github!, models };
}

const RETRY_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

/**
 * fetch with retries on network errors and transient statuses (429, 5xx, 529 overloaded), honoring
 * Retry-After. Only use for requests that are safe to repeat: a retried POST that already took effect
 * would take effect twice.
 */
export async function fetchRetry(url: string, init: RequestInit = {}, attempts = 4): Promise<Response> {
  for (let i = 1; ; i++) {
    let res: Response | undefined;
    try {
      res = await fetch(url, init);
      if (!RETRY_STATUSES.has(res.status) || i === attempts) return res;
    } catch (err) {
      if (i === attempts) throw err;
    }
    const retryAfter = Number(res?.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 1000 * 2 ** (i - 1);
    console.warn(`gateway: ${init.method ?? "GET"} ${new URL(url).pathname} -> ${res?.status ?? "network error"}, retry ${i}/${attempts - 1} in ${delay / 1000}s`);
    await res?.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, delay));
  }
}
