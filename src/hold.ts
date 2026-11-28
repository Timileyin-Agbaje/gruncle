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

const SOCKET = process.env.SPRITE_API_SOCKET ?? "/.sprite/api.sock"; // override only for tests
const HEARTBEAT_MS = 10_000;
const HOLD_EXPIRE = "2m";

/** Unreleased holds this process has, with when the Tasks API first confirmed each one (null: not yet). */
const active = new Map<string, number | null>();
/** Heartbeat renewals in flight, across all holds (awaited before a shutdown release). */
const renewals = new Set<Promise<void>>();
/** Set by releaseAll(): no more renewals, and withHold's own release is already done. */
let shuttingDown = false;

/**
 * Release every hold this process has, for a clean shutdown: a hold left behind by a killed process
 * would keep the Sprite awake until it expires. Waits for in-flight renewals first, so none can land
 * after the DELETE and recreate a hold.
 */
export async function releaseAll(): Promise<void> {
  shuttingDown = true;
  await Promise.allSettled([...renewals]);
  const names = [...active.keys()];
  active.clear();
  await Promise.allSettled(names.map((name) => call("DELETE", `/v1/tasks/${name}`)));
}

/**
 * Holds that were confirmed live at or before `t` and have not been released: if the Sprite paused
 * after `t`, these were live when it paused. Holds created after a wake, or never confirmed (their
 * create failed), are not included.
 */
export function holdsConfirmedBy(t: number): string[] {
  return [...active].filter(([, at]) => at !== null && at <= t).map(([name]) => name);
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
  active.set(name, null);
  const confirmed = () => {
    if (active.get(name) === null) active.set(name, Date.now());
  };

  const failed = await assertHold(name);
  if (failed) report(`hold ${name}: create failed: ${failed}`);
  else {
    confirmed();
    const check = await call("GET", `/v1/tasks/${name}`).catch((e) => ({ status: 0, text: String(e) }));
    if (check.status !== 200) report(`hold ${name}: created but not listed: ${check.status} ${check.text.trim()}`);
  }

  // One refresh at a time; none after release begins. The pending one is awaited before the DELETE,
  // or a late PUT would recreate the hold and keep the Sprite awake for nothing.
  let released = false;
  let pending: Promise<void> | null = null;
  const beat = setInterval(() => {
    if (released || pending || shuttingDown) return;
    pending = assertHold(name)
      .then((err) => {
        if (err) report(`hold ${name}: refresh failed: ${err}`);
        else confirmed();
      })
      .finally(() => {
        if (pending) renewals.delete(pending);
        pending = null;
      });
    renewals.add(pending);
  }, HEARTBEAT_MS);

  try {
    return await fn();
  } finally {
    released = true;
    clearInterval(beat);
    await pending;
    // During shutdown releaseAll() has already released it (no return here: it would replace fn's result).
    if (!shuttingDown) {
      const everHeld = active.get(name) !== null;
      active.delete(name);
      const r = await call("DELETE", `/v1/tasks/${name}`).catch((e) => ({ status: 0, text: String(e) }));
      // 404 after a confirmed hold means it vanished while its work was still running.
      if (r.status === 404 && everHeld) report(`hold ${name}: was gone before release (expired or dropped)`);
      else if (r.status !== 204 && r.status !== 200 && r.status !== 404) report(`hold ${name}: release failed: ${r.status} ${r.text.trim()}`);
    }
  }
}
