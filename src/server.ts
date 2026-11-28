import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gateway } from "./gateway.ts";
import { model } from "./model.ts";
import { authorAllowed, getOpenPrs, parsePrRef, type PrRef } from "./github.ts";
import { holdsConfirmedBy, listTasks, releaseAll, withHold } from "./hold.ts";
import { reviewPullRequest } from "./pipeline.ts";
import { catchUpRepos, lastReviewedSha, logEvent } from "./store.ts";

const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY = 10 * 1024 * 1024; // GitHub caps webhook payloads at 25 MB; PR events are far smaller.
const REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize"]);
const CATCH_UP_EVERY_MS = 60_000; // while awake
const REQUEST_CATCH_UP_DEBOUNCE_MS = 20_000; // request-triggered catch-ups: at most one per 20s
const RESUME_TICK_MS = 5_000; // a tick this late means the Sprite was paused and has resumed
const RESUME_GAP_MS = 15_000;

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is not set (the service must run with --env-file=.env)`);
    process.exit(1);
  }
  return v;
}
const WEBHOOK_SECRET = requireEnv("WEBHOOK_SECRET");
const POLL_SECRET = requireEnv("POLL_SECRET");

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function validSignature(body: Buffer, header: string | undefined): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const expected = "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(body).digest("hex");
  return safeEqual(expected, header);
}

/** Run a review in the background inside a Sprite task hold; never throws. */
function reviewInBackground(pr: PrRef, headSha?: string): void {
  const label = `${pr.owner}/${pr.repo}#${pr.number}`;
  const hold = `gruncle-review-${pr.owner}-${pr.repo}-${pr.number}-${(headSha ?? "head").slice(0, 12)}`;
  const started = Date.now();
  withHold(hold, () => reviewPullRequest(pr, headSha))
    .then((r) => {
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      if (r.status !== "skipped") console.log(`review ${label}@${r.headSha.slice(0, 7)}: ${r.status} ${r.findings} findings, $${r.total} in ${secs}s ${r.commentUrl}`);
      else console.log(`review ${label}@${r.headSha.slice(0, 7)}: skipped (${r.reason})`);
    })
    .catch((err) => console.error(`review ${label} failed:`, err instanceof Error ? err.message : err));
}

/**
 * Catch-up: review open PRs, in repos Gruncle has reviewed before, whose head SHA is not reviewed yet.
 *
 * Why: GitHub gives up on a webhook after 10s and never retries. Deliveries are lost when the Sprite
 * is asleep (waking takes longer than GitHub waits) and occasionally when the Sprite proxy holds a
 * request ~11s. A paused Sprite resumes rather than restarts, so a startup-only catch-up never runs,
 * and it pauses again ~30s after the last request, before a 1-minute timer fires. So a catch-up runs:
 *   - "startup":  when the process starts
 *   - "request":  on every incoming HTTP request (any path, any outcome), at most once per 20s
 *   - "resume":   when a 5s timer sees more than 15s pass between ticks (the Sprite was paused)
 *   - "interval": every minute while awake
 * Each run holds a Sprite task until its reviews finish, and logs one line to events.log.
 */
type CatchUpReason = "startup" | "request" | "resume" | "interval";
let catchUpRunning = false;
let lastRequestCatchUp = 0;

function catchUp(reason: CatchUpReason): void {
  if (reason === "request") {
    if (Date.now() - lastRequestCatchUp < REQUEST_CATCH_UP_DEBOUNCE_MS) return;
    lastRequestCatchUp = Date.now();
  }
  if (catchUpRunning) return; // the running one covers it
  catchUpRunning = true;
  const started = Date.now();
  withHold(`gruncle-catchup-${reason}-${started}`, () => runCatchUp(reason, started))
    .catch((err) => logEvent(`catch-up reason=${reason} error=${JSON.stringify(err instanceof Error ? err.message : String(err))}`))
    .finally(() => {
      catchUpRunning = false;
    });
}

async function runCatchUp(reason: CatchUpReason, started: number): Promise<void> {
  const found: (PrRef & { headSha: string })[] = [];
  const errors: string[] = [];
  let open = 0;
  let ignored = 0;
  for (const full of await catchUpRepos()) {
    const [owner, repo] = full.split("/");
    try {
      const prs = await getOpenPrs(owner, repo);
      open += prs.length;
      for (const pr of prs) {
        if (!(await authorAllowed(pr.author))) ignored++;
        else if ((await lastReviewedSha(pr)) !== pr.headSha) found.push(pr);
      }
    } catch (err) {
      errors.push(`${full}: ${err instanceof Error ? err.message : err}`);
    }
  }
  // Review inside this hold, so the Sprite stays awake until every review has posted.
  const results = await Promise.allSettled(found.map((pr) => reviewPullRequest(pr, pr.headSha)));
  const label = (pr: PrRef & { headSha: string }) => `${pr.owner}/${pr.repo}#${pr.number}@${pr.headSha.slice(0, 7)}`;
  const reviewed: string[] = [];
  const other: string[] = [];
  results.forEach((r, i) => {
    const pr = found[i];
    if (r.status === "rejected") other.push(`${label(pr)} failed: ${r.reason instanceof Error ? r.reason.message : r.reason}`);
    else if (r.value.status === "skipped") other.push(`${label(pr)} skipped: ${r.value.reason}`);
    else {
      reviewed.push(`${label(pr)} ${r.value.status}`);
      console.log(`review ${label(pr)}: ${r.value.status} ${r.value.findings} findings, $${r.value.total} (catch-up) ${r.value.commentUrl}`);
    }
  });
  const list = (xs: string[]) => (xs.length ? ` [${xs.join(", ")}]` : "");
  const line =
    `catch-up reason=${reason} open=${open}${ignored ? ` ignored=${ignored}` : ""} found=${found.length}${list(found.map(label))} ` +
    `reviewed=${reviewed.length}${list(reviewed)}` +
    (other.length ? ` other=${other.length}${list(other)}` : "") +
    (errors.length ? ` errors=${errors.length}${list(errors)}` : "") +
    ` took=${((Date.now() - started) / 1000).toFixed(1)}s`;
  if (found.length || errors.length) console.log(line);
  await logEvent(line);
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  if (!validSignature(body, req.headers["x-hub-signature-256"] as string | undefined)) {
    return send(res, 401, { error: "bad signature" });
  }
  // Reply before any further work: GitHub waits only 10s, and a waking Sprite uses up most of that.
  send(res, 202, { accepted: true });
  const event = req.headers["x-github-event"];
  if (event !== "pull_request") return; // ping and others: nothing to do

  let payload: {
    action?: string;
    number?: number;
    pull_request?: { head?: { sha?: string }; user?: { login?: string } };
    repository?: { name?: string; owner?: { login?: string } };
  };
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return console.error("webhook: signed body is not JSON");
  }
  const { action, number, pull_request: p, repository: repo } = payload;
  if (!action || !REVIEW_ACTIONS.has(action)) return;
  if (!number || !repo?.name || !repo.owner?.login || !p?.head?.sha) return console.error("webhook: PR event missing fields");
  const author = p.user?.login ?? "";
  if (!(await authorAllowed(author).catch(() => false))) {
    const line = `ignored ${repo.owner.login}/${repo.name}#${number}@${p.head.sha.slice(0, 7)}: author @${author} is not on GRUNCLE_ALLOWED_AUTHORS`;
    console.log(line);
    return void logEvent(line);
  }
  reviewInBackground({ owner: repo.owner.login, repo: repo.name, number }, p.head.sha);
}

/**
 * Manual fallback when a webhook was missed. Auth: `Authorization: Bearer <POLL_SECRET>`.
 * Body: {"pr": "owner/repo#12"} for one PR, or {"repo": "owner/repo"} for every open PR in a repo.
 * Already-reviewed SHAs are skipped by the pipeline.
 */
async function handlePoll(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const auth = req.headers.authorization ?? "";
  if (!safeEqual(auth, `Bearer ${POLL_SECRET}`)) return send(res, 401, { error: "unauthorized" });
  let input: { pr?: string; repo?: string };
  try {
    input = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch {
    return send(res, 400, { error: "invalid JSON" });
  }
  let prs: PrRef[];
  try {
    if (input.pr) prs = [parsePrRef(input.pr)];
    else if (input.repo && /^[\w.-]+\/[\w.-]+$/.test(input.repo)) {
      const [owner, repo] = input.repo.split("/");
      prs = await getOpenPrs(owner, repo);
    } else return send(res, 400, { error: 'send {"pr": "owner/repo#12"} or {"repo": "owner/repo"}' });
  } catch (err) {
    return send(res, 400, { error: err instanceof Error ? err.message : "bad request" });
  }
  send(res, 202, { queued: prs.map((p) => `${p.owner}/${p.repo}#${p.number}`) });
  for (const pr of prs) reviewInBackground(pr);
}

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (req.method === "GET" && url.pathname === "/health") return send(res, 200, { ok: true });
  if (req.method === "POST" && url.pathname === "/webhook") return handleWebhook(req, res);
  if (req.method === "POST" && url.pathname === "/poll") return handlePoll(req, res);
  return send(res, 404, { error: "not found" });
}

const server = createServer((req, res) => {
  // Any request means the Sprite is awake (it may have just woken): look for missed PRs.
  catchUp("request");
  handle(req, res).catch((err) => {
    console.error("request failed:", err instanceof Error ? err.message : err);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  });
});

// Listen first so a request that woke the Sprite is answered at once; discovery runs alongside.
server.listen(PORT, () => console.log(`gruncle listening on :${PORT}`));

// Fail fast without a GitHub connector or a usable model, and say which model reviews.
try {
  const gw = await gateway();
  const m = await model();
  console.log(`gateway ok: github=${gw.github} models=${Object.keys(gw.models).join(",")}`);
  console.log(`model: ${m.provider} / ${m.model} (${m.chosenBy})`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

catchUp("startup");
setInterval(() => catchUp("interval"), CATCH_UP_EVERY_MS).unref();
let lastTick = Date.now();
setInterval(() => {
  const now = Date.now();
  if (now - lastTick > RESUME_GAP_MS) {
    // Holds confirmed live before the pause began and still unreleased: if any, the Sprite paused
    // while they were live. The pause began at most one tick after lastTick (+1s timer slack); a
    // hold taken after the wake is confirmed at least RESUME_GAP_MS - RESUME_TICK_MS - 1s later, so
    // it can't be counted.
    const held = holdsConfirmedBy(lastTick + RESUME_TICK_MS + 1000);
    const paused = ((now - lastTick) / 1000).toFixed(0);
    void listTasks()
      .then((t) => t.join(","), (err) => `error: ${err instanceof Error ? err.message : err}`)
      .then((tasks) => {
        const line = `resume paused=${paused}s holds_during_pause=[${held.join(",")}] tasks_now=[${tasks}]` + (held.length ? " PAUSED_DESPITE_HOLD" : "");
        console.log(line);
        return logEvent(line);
      });
    catchUp("resume");
  }
  lastTick = now;
}, RESUME_TICK_MS).unref();

// Exit cleanly on SIGTERM/SIGINT (Sprite sleep or `services stop`) so the service is
// recorded as stopped, not failed, and the proxy can start it again on the next request.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    // Release Sprite holds first: work in progress is abandoned (the catch-up redoes it after the
    // restart), and a hold left behind would keep the Sprite awake until it expires.
    setTimeout(() => process.exit(0), 3000).unref();
    void releaseAll().finally(() => server.close(() => process.exit(0)));
  });
}
