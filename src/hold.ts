// Keep the Sprite awake while background work runs, using the Sprite Tasks API on the local socket
// (https://docs.fly.io/sprites/keeping-sprites-running):
//   PUT    /v1/tasks/<name>  {"expire": "2m"}  -> create or refresh a hold (upsert)
//   GET    /v1/tasks[/<name>]                  -> list / check
//   DELETE /v1/tasks/<name>                    -> release
//
// A single hold created right as the Sprite woke was not enough: on 2026-11-28 a review created its
// hold at 11:43:18, just after a wake, and the Sprite still paused for 390s mid-review. So a hold is
// re-asserted every 10s while its work runs (the documented heartbeat pattern, with a short expiry
// so a crashed process frees the Sprite within 2 minutes), and every anomaly goes to events.log.
import { randomBytes } from "node:crypto";
import { request } from "node:http";
import { logEvent } from "./store.ts";

const SOCKET = "/.sprite/api.sock";
const HEARTBEAT_MS = 10_000;
const HOLD_EXPIRE = "2m";

/** Holds this process believes are live: name -> when it was taken. */
const active = new Map<string, number>();

/** Names of the holds this process currently has (for pause diagnostics). */
export function activeHolds(): string[] {
  return [...active.keys()];
}

/** Task names the Sprite runtime currently lists. */
export async function listTasks(): Promise<string[]> {
  const r = await call("GET", "/v1/tasks");
  if (r.status !== 200) throw new Error(`GET /v1/tasks -> ${r.status} ${r.text.trim()}`);
  return ((JSON.parse(r.text) as { tasks?: { name: string }[] }).tasks ?? []).map((t) => t.name);
}

function call(method: string, path: string, body?: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = request(
      {
        socketPath: SOCKET,
        // A fresh connection per call: a pooled keep-alive connection can be dead after a pause.
        agent: false,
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

/** Create or refresh a hold. Returns an error description, or null on success. */
async function assertHold(name: string): Promise<string | null> {
  try {
    const r = await call("PUT", `/v1/tasks/${name}`, { expire: HOLD_EXPIRE });
    return r.status >= 200 && r.status < 300 ? null : `${r.status} ${r.text.trim()}`;
  } catch (err) {
    return String(err);
  }
}

function report(line: string): void {
  console.warn(line);
  void logEvent(line);
}

/**
 * Run fn while holding a Sprite task; always release afterwards. The hold name gets a random suffix so
 * two concurrent users of the same label (a webhook review and a catch-up review of the same commit)
 * never release each other's hold. A failed create is not fatal: the heartbeat keeps trying.
 */
export async function withHold<T>(label: string, fn: () => Promise<T>): Promise<T> {
  // Task names may contain only lowercase letters, numbers, and dashes.
  const base = label.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90);
  const name = `${base}-${randomBytes(3).toString("hex")}`;
  active.set(name, Date.now());

  let everHeld = false;
  const failed = await assertHold(name);
  everHeld ||= !failed;
  if (failed) report(`hold ${name}: create failed: ${failed}`);
  else {
    const check = await call("GET", `/v1/tasks/${name}`).catch((e) => ({ status: 0, text: String(e) }));
    if (check.status !== 200) report(`hold ${name}: created but not listed: ${check.status} ${check.text.trim()}`);
  }
  const beat = setInterval(() => {
    void assertHold(name).then((err) => {
      if (err) report(`hold ${name}: refresh failed: ${err}`);
      else everHeld = true;
    });
  }, HEARTBEAT_MS);

  try {
    return await fn();
  } finally {
    clearInterval(beat);
    active.delete(name);
    const r = await call("DELETE", `/v1/tasks/${name}`).catch((e) => ({ status: 0, text: String(e) }));
    // 404 after a successful create means the hold vanished while its work was still running.
    if (r.status === 404 && everHeld) report(`hold ${name}: was gone before release (expired or dropped)`);
    else if (r.status !== 204 && r.status !== 200 && r.status !== 404) report(`hold ${name}: release failed: ${r.status} ${r.text.trim()}`);
  }
}
