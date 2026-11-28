// Discover connector base URLs from the Sprites gateway. Connection IDs are never hardcoded:
// connectors are matched by the provider segment in gateway_base_url's path, not display_name.
// Gateway calls only work from inside the Sprite.

const LIST_URL = "https://api.sprites.dev/v1/gateway/list";
const PROVIDERS = ["github", "anthropic"] as const;
export type Provider = (typeof PROVIDERS)[number];
export type Gateway = Record<Provider, string>;

let cached: Promise<Gateway> | null = null;

export function gateway(): Promise<Gateway> {
  cached ??= discover().catch((err) => {
    cached = null; // allow a retry on the next call
    throw err;
  });
  return cached;
}

async function discover(): Promise<Gateway> {
  let res: Response;
  try {
    res = await fetch(LIST_URL);
  } catch (err) {
    throw new Error(`gateway: cannot reach ${LIST_URL} (gateway calls only work inside the Sprite): ${err}`);
  }
  if (!res.ok) throw new Error(`gateway: GET ${LIST_URL} returned ${res.status}`);
  const body = (await res.json()) as { connections?: { gateway_base_url?: string }[] };
  const urls = (body.connections ?? []).map((c) => c.gateway_base_url).filter((u): u is string => !!u);

  const found: Partial<Gateway> = {};
  const missing: Provider[] = [];
  for (const p of PROVIDERS) {
    const url = urls.find((u) => new URL(u).pathname.includes(`/gateway/${p}/`));
    if (url) found[p] = url.replace(/\/+$/, "");
    else missing.push(p);
  }
  if (missing.length) {
    throw new Error(
      `gateway: no connector for ${missing.join(", ")} in ${LIST_URL}. ` +
        `Set it up in the Sprites dashboard (Connectors), then restart the service.`,
    );
  }
  return found as Gateway;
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
