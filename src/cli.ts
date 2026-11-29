// The `gruncle` command. Runs inside the Sprite, next to the service; users reach it from their own machine
// with `sprite exec -s <sprite> -- gruncle …`, so every hint it prints uses that form (run()).
//   gruncle watch <owner/repo>        register the webhook, then review the repo's open PRs
//   gruncle unwatch <owner/repo> | --all
//   gruncle status                    service, model, watched repos, recent reviews, holds
//   gruncle review <owner/repo#N> [--post]
//   gruncle ledger <owner/repo>       grudges
//   gruncle forgive <owner/repo>      clear grudges
//   gruncle doctor                    connectors, a model call, service, public URL, webhook deliveries
//   gruncle update                    pull and restart
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATEGORY_LABEL, roadworthiness, visibleLines } from "./format.ts";
import { ADVERTISED_PROVIDERS, listConnections, MODEL_PROVIDERS, setupLink } from "./gateway.ts";
import { getPr, githubApi, parsePrRef, parseRepoRef } from "./github.ts";
import { checkModel, model } from "./model.ts";
import { prepareReview } from "./pipeline.ts";
import { DATA_DIR, forgive, getWatched, recentReviews, repoGrudges, setWatched, type Watched } from "./store.ts";

const HOME = join(dirname(fileURLToPath(import.meta.url)), "..");
const SERVICE = "gruncle";
const LOCAL = `http://localhost:${process.env.PORT ?? 8080}`;
const tty = process.stdout.isTTY;
const paint = (code: number) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const green = paint(32), red = paint(31), yellow = paint(33), dim = paint(2), bold = paint(1);
const OK = green("✓"), BAD = red("✗"), WARN = yellow("!");

class UsageError extends Error {}

function sh(cmd: string, args: string[]): string {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function spriteInfo(): { sprite_name: string; sprite_url: string } {
  return JSON.parse(sh("sprite-env", ["info"]));
}
let spriteName: string | undefined;
function thisSprite(): string {
  try {
    spriteName ??= spriteInfo().sprite_name;
  } catch {
    spriteName = "<sprite>";
  }
  return spriteName;
}
/** A command on this Sprite, as the user types it on their own machine. */
const run = (cmd: string) => `sprite exec -s ${thisSprite()} -- ${cmd}`;
function serviceState(): { status: string; started_at?: string; error?: string } | null {
  try {
    return JSON.parse(sh("sprite-env", ["services", "get", SERVICE])).state;
  } catch {
    return null;
  }
}
function liveHolds(): { name: string; expires_at: string }[] {
  try {
    return JSON.parse(sh("sprite-env", ["curl", "-s", "/v1/tasks"])).tasks ?? [];
  } catch {
    return [];
  }
}
async function health(url: string): Promise<{ status: number; note?: string }> {
  try {
    const r = await fetch(`${url}/health`, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    return { status: r.status, note: r.headers.get("location") ?? undefined };
  } catch (err) {
    return { status: 0, note: err instanceof Error ? err.message : String(err) };
  }
}
const ago = (iso: string) => {
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)}m ago` : s < 129_600 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86_400)}d ago`;
};
/** owner/repo or the repo's GitHub URL, as owner/repo. */
const repoArg = (s?: string) => {
  if (!s) throw new UsageError("expected owner/repo or https://github.com/owner/repo");
  try {
    return parseRepoRef(s);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
};

// ---------------------------------------------------------------- watch / unwatch

async function watch(repo: string) {
  const { sprite_url } = spriteInfo();
  const url = `${sprite_url}/webhook`;
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error("WEBHOOK_SECRET is not set in .env (rerun install.sh)");
  const info = await githubApi<{ permissions?: { admin?: boolean }; full_name?: string; message?: string }>("GET", `/repos/${repo}`);
  if (info.status === 404) throw new Error(`${repo}: not found, or the GitHub connector can't see it`);
  if (!info.data.permissions?.admin) throw new Error(`${repo}: webhooks need admin rights on the repo, and the GitHub connector's account doesn't have them`);

  const hooks = await githubApi<{ id: number; config: { url?: string } }[]>("GET", `/repos/${repo}/hooks?per_page=100`);
  const existing = Array.isArray(hooks.data) ? hooks.data.find((h) => h.config.url === url) : undefined;
  const config = { url, content_type: "json", secret, insecure_ssl: "0" };
  const res = existing
    ? await githubApi<{ id: number }>("PATCH", `/repos/${repo}/hooks/${existing.id}`, { config, events: ["pull_request"], active: true })
    : await githubApi<{ id: number }>("POST", `/repos/${repo}/hooks`, { name: "web", config, events: ["pull_request"], active: true });
  if (res.status >= 300) throw new Error(`could not ${existing ? "update" : "create"} the webhook: ${res.status} ${JSON.stringify(res.data).slice(0, 200)}`);
  await setWatched(repo, { hookId: res.data.id, since: new Date().toISOString() });
  console.log(`${OK} ${existing ? "Updated" : "Added"} the pull_request webhook on ${bold(repo)} → ${url}`);

  // Review what's already open, through the service (its queue and holds).
  const poll = await fetch(`${LOCAL}/poll`, {
    method: "POST",
    headers: { authorization: `Bearer ${process.env.POLL_SECRET}`, "content-type": "application/json" },
    body: JSON.stringify({ repo }),
  }).catch((e) => e as Error);
  if (poll instanceof Error || !poll.ok) {
    console.log(`${WARN} Couldn't reach the service to review open PRs (${poll instanceof Error ? poll.message : poll.status}); the catch-up will within a minute. Check: ${run("gruncle doctor")}`);
    return;
  }
  const queued = ((await poll.json()) as { queued: string[] }).queued;
  console.log(queued.length ? `${OK} Reviewing ${queued.length} open PR(s): ${queued.join(", ")} (watch with: ${run("gruncle status")})` : `${OK} No open PRs right now.`);
}

async function unwatch(repo: string) {
  const { sprite_url } = spriteInfo();
  const url = `${sprite_url}/webhook`;
  const watched = (await getWatched())[repo.toLowerCase()];
  const hooks = await githubApi<{ id: number; config: { url?: string } }[]>("GET", `/repos/${repo}/hooks?per_page=100`);
  const ids = new Set<number>([...(watched ? [watched.hookId] : []), ...(Array.isArray(hooks.data) ? hooks.data.filter((h) => h.config.url === url).map((h) => h.id) : [])]);
  for (const id of ids) {
    const r = await githubApi("DELETE", `/repos/${repo}/hooks/${id}`);
    if (r.status !== 204 && r.status !== 404) throw new Error(`could not remove webhook ${id} from ${repo}: ${r.status}`);
  }
  await setWatched(repo, null);
  console.log(`${OK} No longer watching ${bold(repo)}${ids.size ? ` (removed ${ids.size} webhook${ids.size > 1 ? "s" : ""})` : ""}.`);
}

// ---------------------------------------------------------------- status

async function status() {
  const { sprite_name, sprite_url } = spriteInfo();
  const svc = serviceState();
  const h = await health(LOCAL);
  console.log(`${bold("Gruncle")} on ${bold(sprite_name)}  ${dim(sprite_url)}`);
  const up = svc?.status === "running" && h.status === 200;
  console.log(`  Sprite    awake (you're on it) · service ${svc?.status ?? "missing"}${svc?.started_at ? ` since ${ago(svc.started_at)}` : ""} · /health ${h.status || "no answer"} ${up ? OK : BAD}`);
  try {
    const m = await model();
    console.log(`  Model     ${m.provider} / ${m.model} ${dim(`(${m.chosenBy})`)}`);
  } catch (err) {
    console.log(`  Model     ${BAD} ${err instanceof Error ? err.message : err}`);
  }
  const watched = Object.entries(await getWatched());
  console.log(`  Watching  ${watched.length ? watched.map(([r, w]) => `${r} ${dim(`(since ${ago(w.since)})`)}`).join(", ") : dim(`nothing yet: ${run("gruncle watch <owner/repo>")}`)}`);
  const holds = liveHolds();
  console.log(`  Holds     ${holds.length ? holds.map((t) => `${t.name} ${dim(`(expires ${t.expires_at})`)}`).join(", ") : "none"}`);
  try {
    const events = (await readFile(join(DATA_DIR, "events.log"), "utf8")).trim().split("\n");
    const pause = [...events].reverse().find((l) => l.includes(" resume paused="));
    if (pause) console.log(`  Last nap  ${ago(pause.slice(0, 24))}, for ${/paused=(\d+s)/.exec(pause)?.[1]}${pause.includes("PAUSED_DESPITE_HOLD") ? ` ${WARN} paused despite a hold` : ""}`);
  } catch {}
  const reviews = await recentReviews(8);
  console.log(`  Reviews   ${reviews.length ? "" : dim("none yet")}`);
  for (const r of reviews.reverse()) {
    const gauge = "▰".repeat(r.score) + "▱".repeat(5 - r.score);
    const tokens = r.inputTokens !== undefined ? `${r.inputTokens.toLocaleString("en-US")} → ${(r.outputTokens ?? 0).toLocaleString("en-US")} tok` : "tokens n/a";
    console.log(
      `    ${dim(ago(r.at).padEnd(8))} ${r.pr.padEnd(32)} ${r.score}/5 ${gauge}  ${String(r.findings).padStart(2)} found  $${r.total.toLocaleString("en-US").padEnd(6)} ${tokens.padEnd(22)} ${dim(`${r.model ?? ""} ${r.seconds}s`)}`,
    );
  }
}

// ---------------------------------------------------------------- review

async function reviewCmd(ref: string | undefined, post: boolean) {
  if (!ref) throw new UsageError("expected owner/repo#N or a PR URL");
  let pr: ReturnType<typeof parsePrRef>;
  try {
    pr = parsePrRef(ref);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
  if (post) {
    const since = new Date().toISOString();
    const res = await fetch(`${LOCAL}/poll`, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.POLL_SECRET}`, "content-type": "application/json" },
      body: JSON.stringify({ pr: ref }),
    });
    if (!res.ok) throw new Error(`the service refused: ${res.status} ${await res.text()}`);
    console.log(`${OK} Queued ${ref} with the service; waiting for the comment…`);
    const key = `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      const hit = (await recentReviews(20)).reverse().find((r) => r.pr === key && r.at >= since);
      if (hit) return console.log(`${OK} ${hit.status} · ${hit.score}/5 · ${hit.findings} found · $${hit.total} · ${hit.url ?? ""}`);
    }
    console.log(`${WARN} No new comment after 3 minutes. If this commit was reviewed before, there's nothing new to post. Check: ${run("gruncle status")}`);
    return;
  }
  const { headSha } = await getPr(pr);
  console.log(dim(`Dry run for ${ref} @ ${headSha.slice(0, 7)}: nothing is posted (add --post to post).`));
  const { review: r, body, existing } = await prepareReview(pr, headSha);
  console.log(dim(`${r.usage?.provider}/${r.usage?.model} · ${r.usage?.inputTokens} → ${r.usage?.outputTokens} tokens · ${roadworthiness(r)}/5 · ${visibleLines(body)} visible lines${existing ? " · would revise the existing comment" : ""}\n`));
  console.log(body);
}

// ---------------------------------------------------------------- ledger / forgive

async function ledger(repo: string) {
  const g = Object.entries(await repoGrudges(repo)).sort(([, a], [, b]) => b.count - a.count);
  if (!g.length) return console.log(`${repo}: a clean ledger. Nothing on the books.`);
  console.log(bold(`Gruncle's ledger for ${repo}`));
  const label = (c: string) => CATEGORY_LABEL[c as keyof typeof CATEGORY_LABEL] ?? c;
  const w = Math.max(...g.map(([c]) => label(c).length), 7);
  console.log(`  ${"Offense".padEnd(w)}  Times  Last seen`);
  for (const [c, x] of g) console.log(`  ${label(c).padEnd(w)}  ${String(x.count).padStart(5)}  #${x.lastPr}`);
}

async function forgiveCmd(repo: string) {
  const old = await forgive(repo);
  const total = Object.values(old).reduce((s, g) => s + g.count, 0);
  if (!total) return console.log(`Nothing to forgive in ${repo}. Don't let it go to your head.`);
  const worst = Object.entries(old).sort(([, a], [, b]) => b.count - a.count)[0];
  console.log(
    `Fine. ${repo} starts over: ${total} offense${total > 1 ? "s" : ""} wiped, ${worst[1].count} of them ${CATEGORY_LABEL[worst[0] as keyof typeof CATEGORY_LABEL]?.toLowerCase() ?? worst[0]}.\n` +
      `No more repeat-offense charges. I'm not saying I forget. I'm saying I won't bill for it.`,
  );
}

// ---------------------------------------------------------------- doctor

/** Plain explanation of a webhook delivery that didn't get a 2xx. */
function explainDelivery(code: number, status: string, repo: string): string {
  if (/deadline exceeded|timed out|timeout/i.test(status))
    return "GitHub gave up after 10s: the Sprite was asleep and slow to wake, or its proxy held the request. Nothing to fix: the catch-up reviews the PR within a minute of the next wake.";
  if (code === 401) return `Signature mismatch: the webhook's secret isn't this Sprite's WEBHOOK_SECRET. Fix: ${run(`gruncle watch ${repo}`)} (resets the secret).`;
  if (code >= 300 && code < 400) return `Redirected to a sign-in page: the Sprite URL isn't public. Fix: sprite -s ${thisSprite()} config update --url-auth public`;
  if (code === 404) return `The URL answered 404: the webhook points somewhere Gruncle isn't listening. Fix: ${run(`gruncle watch ${repo}`)} (re-points it).`;
  if (code === 502 || code === 503) return `The Sprite answered but the service didn't: it was down or restarting. Fix: ${run("gruncle update")}`;
  if (code === 0) return `No response at all (${status}). Is the URL right and the Sprite public?`;
  return status;
}

async function doctor() {
  let problems = 0;
  const line = (ok: boolean | "warn", what: string, detail = "", fix = "") => {
    if (ok !== true) problems++;
    console.log(`${ok === true ? OK : ok === "warn" ? WARN : BAD} ${what}${detail ? dim(`  ${detail}`) : ""}`);
    if (fix && ok !== true) console.log(`    fix: ${fix}`);
  };
  const { sprite_name, sprite_url } = spriteInfo();
  console.log(bold(`Gruncle doctor · ${sprite_name}`));

  // Connectors.
  try {
    const conns = await listConnections();
    const has = (p: string) => conns.some((c) => c.gateway_base_url?.includes(`/gateway/${p}/`));
    line(has("github"), "GitHub connector", "", has("github") ? "" : `set one up: ${setupLink(conns, "github")}`);
    const models = MODEL_PROVIDERS.filter(has);
    line(models.length > 0, "Model connector", models.join(", "), models.length ? "" : `set up one of: ${ADVERTISED_PROVIDERS.map((p) => setupLink(conns, p)).join("  ")}`);
    if (models.length) {
      try {
        const c = await checkModel(run);
        line(c.ok, "Model call", c.detail, c.fix);
      } catch (err) {
        line(false, "Model call", err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    line(false, "Gateway", err instanceof Error ? err.message : String(err));
  }

  // Config and service.
  line(!!process.env.WEBHOOK_SECRET && !!process.env.POLL_SECRET, ".env secrets", "", "rerun install.sh (it creates them)");
  const svc = serviceState();
  line(svc?.status === "running", "Service", svc ? `${svc.status}${svc.error ? ` (${svc.error})` : ""}` : "not created", svc ? run("gruncle update") : run(`bash -c "curl -fsSL https://raw.githubusercontent.com/Timileyin-Agbaje/gruncle/main/install.sh | bash"`));
  const local = await health(LOCAL);
  line(local.status === 200, "Local /health", String(local.status || local.note), local.status === 200 ? "" : "check the log: tail /.sprite/logs/services/gruncle.log");
  const pub = await health(sprite_url);
  line(
    pub.status === 200,
    "Public URL",
    `${sprite_url} → ${pub.status || pub.note}${pub.status >= 300 && pub.status < 400 ? " (sign-in page)" : ""}`,
    pub.status === 200 ? "" : `sprite -s ${sprite_name} config update --url-auth public`,
  );

  // Webhooks and their latest deliveries.
  const watched = Object.entries(await getWatched());
  if (!watched.length) line("warn", "Watched repos", "none", run("gruncle watch <owner/repo>"));
  for (const [repo, w] of watched as [string, Watched][]) {
    const hook = await githubApi<{ active: boolean; config: { url?: string } }>("GET", `/repos/${repo}/hooks/${w.hookId}`);
    if (hook.status !== 200) {
      line(false, `Webhook on ${repo}`, `missing (${hook.status})`, run(`gruncle watch ${repo}`));
      continue;
    }
    const pointsHere = hook.data.config.url === `${sprite_url}/webhook`;
    line(hook.data.active && pointsHere, `Webhook on ${repo}`, `${hook.data.active ? "active" : "inactive"} → ${hook.data.config.url}`, pointsHere && hook.data.active ? "" : run(`gruncle watch ${repo}`));
    const dels = await githubApi<{ delivered_at: string; event: string; action: string | null; status_code: number; status: string; duration: number }[]>(
      "GET",
      `/repos/${repo}/hooks/${w.hookId}/deliveries?per_page=5`,
    );
    for (const d of Array.isArray(dels.data) ? dels.data : []) {
      const ok = d.status_code >= 200 && d.status_code < 300;
      console.log(`    ${ok ? OK : BAD} ${dim(ago(d.delivered_at).padEnd(8))} ${`${d.event}${d.action ? `.${d.action}` : ""}`.padEnd(26)} ${d.status_code || "—"} in ${d.duration.toFixed(2)}s`);
      if (!ok) console.log(`        ${explainDelivery(d.status_code, d.status, repo)}`);
    }
    if (Array.isArray(dels.data) && !dels.data.length) console.log(dim("    no deliveries yet"));
  }
  console.log(problems ? `\n${problems} thing${problems > 1 ? "s" : ""} to fix.` : `\nAll good.`);
  if (problems) process.exitCode = 1;
}

// ---------------------------------------------------------------- update

function updateCmd() {
  const before = sh("git", ["-C", HOME, "rev-parse", "--short", "HEAD"]).trim();
  console.log(sh("git", ["-C", HOME, "pull", "--ff-only"]).trim());
  execFileSync("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], { cwd: HOME, stdio: "inherit" });
  execFileSync("sprite-env", ["services", "restart", SERVICE], { stdio: "ignore" });
  const after = sh("git", ["-C", HOME, "rev-parse", "--short", "HEAD"]).trim();
  console.log(`${OK} ${before === after ? `Already at ${after}` : `Updated ${before} → ${after}`}; service restarted.`);
}

// ---------------------------------------------------------------- main

const HELP = `gruncle: your grumpy code reviewer

  gruncle watch <owner/repo>         start reviewing a repo's PRs (adds the webhook, reviews open PRs)
  gruncle unwatch <owner/repo>       stop (removes the webhook); --all for every repo
  gruncle status                     service, model, watched repos, recent reviews, holds
  gruncle review <owner/repo#N>      dry run: print the comment; --post to post it
  gruncle ledger <owner/repo>        grudges per category
  gruncle forgive <owner/repo>       clear a repo's grudges
  gruncle doctor                     check connectors, service, public URL, webhook deliveries
  gruncle update                     pull the latest Gruncle and restart

  <owner/repo> can also be the repo's URL (https://github.com/owner/repo), and <owner/repo#N> the PR's URL.`;

const [cmd, ...args] = process.argv.slice(2);
try {
  switch (cmd) {
    case "watch":
      await watch(repoArg(args[0]));
      break;
    case "unwatch":
      if (args[0] === "--all") for (const r of Object.keys(await getWatched())) await unwatch(r);
      else await unwatch(repoArg(args[0]));
      break;
    case "status":
      await status();
      break;
    case "review":
      await reviewCmd(args.find((a) => !a.startsWith("--")), args.includes("--post"));
      break;
    case "ledger":
      await ledger(repoArg(args[0]));
      break;
    case "forgive":
      await forgiveCmd(repoArg(args[0]));
      break;
    case "doctor":
      await doctor();
      break;
    case "update":
      updateCmd();
      break;
    default:
      console.log(HELP);
      if (cmd && cmd !== "help" && cmd !== "--help") process.exitCode = 2;
  }
} catch (err) {
  console.error(`${BAD} ${err instanceof Error ? err.message : err}`);
  if (err instanceof UsageError) console.error(`\n${HELP}`);
  process.exitCode = 1;
}
