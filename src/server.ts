import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gateway } from "./gateway.ts";
import { getOpenPrs, parsePrRef, type PrRef } from "./github.ts";
import { withHold } from "./hold.ts";
import { reviewPullRequest } from "./pipeline.ts";
import { knownRepos, lastReviewedSha } from "./store.ts";

const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY = 10 * 1024 * 1024; // GitHub caps webhook payloads at 25 MB; PR events are far smaller.
const REVIEW_ACTIONS = new Set(["opened", "reopened", "synchronize"]);
const RECONCILE_EVERY_MS = 60 * 1000;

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
requireEnv("REVIEW_MODEL");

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
 * GitHub gives up on a webhook delivery after 10s and never retries. The Sprite proxy sometimes holds
 * a request ~11s before it reaches this server (measured: the request arrives 11.1s late and is
 * answered in 0ms), so some deliveries are lost. Catch up: for every repo Gruncle has reviewed before,
 * review open PRs whose head SHA is new. Runs at startup and every minute while the service is up.
 */
async function reconcile(): Promise<void> {
  for (const full of await knownRepos()) {
    const [owner, repo] = full.split("/");
    try {
      for (const pr of await getOpenPrs(owner, repo)) {
        if ((await lastReviewedSha(pr)) !== pr.headSha) {
          console.log(`reconcile: ${full}#${pr.number}@${pr.headSha.slice(0, 7)} not reviewed yet`);
          reviewInBackground(pr, pr.headSha);
        }
      }
    } catch (err) {
      console.error(`reconcile ${full} failed:`, err instanceof Error ? err.message : err);
    }
  }
}

async function handleWebhook(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const body = await readBody(req);
  if (!validSignature(body, req.headers["x-hub-signature-256"] as string | undefined)) {
    return send(res, 401, { error: "bad signature" });
  }
  const event = req.headers["x-github-event"];
  if (event === "ping") return send(res, 200, { ok: true, pong: true });
  if (event !== "pull_request") return send(res, 202, { ignored: `event ${event}` });

  let payload: {
    action?: string;
    number?: number;
    pull_request?: { head?: { sha?: string }; state?: string };
    repository?: { name?: string; owner?: { login?: string } };
  };
  try {
    payload = JSON.parse(body.toString("utf8"));
  } catch {
    return send(res, 400, { error: "invalid JSON" });
  }
  const { action, number, pull_request: p, repository: repo } = payload;
  if (!action || !REVIEW_ACTIONS.has(action)) return send(res, 202, { ignored: `action ${action}` });
  if (!number || !repo?.name || !repo.owner?.login || !p?.head?.sha) return send(res, 400, { error: "missing PR fields" });

  const pr = { owner: repo.owner.login, repo: repo.name, number };
  send(res, 202, { accepted: `${pr.owner}/${pr.repo}#${number}`, action });
  reviewInBackground(pr, p.head.sha);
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
  handle(req, res).catch((err) => {
    console.error("request failed:", err instanceof Error ? err.message : err);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  });
});

// Fail fast if either connector is missing, before accepting requests.
try {
  const gw = await gateway();
  console.log(`gateway ok: github=${gw.github} anthropic=${gw.anthropic}`);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

server.listen(PORT, () => {
  console.log(`gruncle listening on :${PORT}`);
  const runReconcile = () => reconcile().catch((err) => console.error("reconcile failed:", err));
  setTimeout(runReconcile, 5_000).unref();
  setInterval(runReconcile, RECONCILE_EVERY_MS).unref();
});

// Exit cleanly on SIGTERM/SIGINT (Sprite sleep or `services stop`) so the service is
// recorded as stopped, not failed, and the proxy can start it again on the next request.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}
