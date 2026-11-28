// Keep the Sprite awake while background work runs, using the Sprite Tasks API on the local socket.
//   POST   /v1/tasks          {"name": "...", "expire": "10m"}  -> hold (expires on its own as a safety net)
//   DELETE /v1/tasks/<name>                                    -> release
import { request } from "node:http";

const SOCKET = "/.sprite/api.sock";

function call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath: SOCKET,
        method,
        path,
        headers: { host: "sprite", ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}) },
        timeout: 5000,
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
  });
}

/** Run fn while holding a Sprite task named `name`; always release afterwards. */
export async function withHold<T>(name: string, fn: () => Promise<T>, expire = "10m"): Promise<T> {
  // Task names may contain only lowercase letters, numbers, and dashes.
  const safe = name.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 100);
  let held = false;
  try {
    const r = await call("POST", "/v1/tasks", { name: safe, expire });
    held = r.status >= 200 && r.status < 300;
    if (!held) console.warn(`hold: could not create task ${safe}: ${r.status} ${r.text.trim()}`);
  } catch (err) {
    // Not fatal: the review still runs, the Sprite just isn't pinned awake.
    console.warn(`hold: task API unavailable: ${err}`);
  }
  try {
    return await fn();
  } finally {
    if (held) {
      const r = await call("DELETE", `/v1/tasks/${encodeURIComponent(safe)}`).catch((e) => ({ status: 0, text: String(e) }));
      if (r.status !== 204 && r.status !== 200) console.warn(`hold: release of ${safe} failed: ${r.status} ${r.text.trim()}`);
    }
  }
}
