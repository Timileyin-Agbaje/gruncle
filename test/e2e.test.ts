// End-to-end test against the live service on this Sprite and the real gruncle-test repo.
//   1. Open a PR from bugs-1, wait for Gruncle's comment, check it names missing-await, secrets and
//      off-by-one, check grudges.json changed, close the PR.
//   2. Same for bugs-2, and check the comment holds the missing-await grudge from step 1.
// Run on the Sprite: npm test
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { syncFixtures, TEST_REPO } from "../scripts/fixtures.ts";
import { CATEGORY_LABEL, COMMENT_MARKER } from "../src/format.ts";
import { gateway } from "../src/gateway.ts";
import { DATA_DIR } from "../src/store.ts";

const SERVICE_URL: string =
  process.env.GRUNCLE_URL ?? JSON.parse(execFileSync("sprite-env", ["info"], { encoding: "utf8" })).sprite_url;
const GRUDGES = join(DATA_DIR, "grudges.json");
const REPO_KEY = TEST_REPO.toLowerCase();
const COMMENT_TIMEOUT_MS = 120_000;

let gh = "";
const opened: number[] = [];

async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${gh}/repos/${TEST_REPO}${path}`, {
    method,
    headers: { accept: "application/vnd.github+json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

const closePr = (n: number) => api("PATCH", `/pulls/${n}`, { state: "closed" });

async function readGrudges(): Promise<Record<string, { count: number; lastPr: number }>> {
  try {
    return JSON.parse(await readFile(GRUDGES, "utf8"))[REPO_KEY] ?? {};
  } catch {
    return {};
  }
}

async function waitFor<T>(what: string, timeoutMs: number, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await probe();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${what}`);
}

/** Open a PR from `branch`, wait for Gruncle's comment on its head SHA, and return it. */
async function reviewBranch(branch: string) {
  // A leftover open PR from an earlier run would block opening a new one.
  for (const p of await api<{ number: number }[]>("GET", `/pulls?state=open&head=${TEST_REPO.split("/")[0]}:${branch}`)) {
    await closePr(p.number);
  }
  const pr = await api<{ number: number; head: { sha: string } }>("POST", "/pulls", {
    title: `e2e: ${branch}`,
    head: branch,
    base: "main",
    body: "Opened by Gruncle's e2e test; closed automatically.",
  });
  opened.push(pr.number);
  const started = Date.now();
  const comment = await waitFor(`Gruncle's comment on PR #${pr.number}`, COMMENT_TIMEOUT_MS, async () => {
    const comments = await api<{ body: string }[]>("GET", `/issues/${pr.number}/comments?per_page=100`);
    return comments.find((c) => c.body.startsWith(COMMENT_MARKER) && c.body.includes(`gruncle:sha=${pr.head.sha}`))?.body;
  });
  console.log(`PR #${pr.number} (${branch}): comment after ${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { number: pr.number, comment };
}

const SLUG = Object.fromEntries(Object.entries(CATEGORY_LABEL).map(([slug, label]) => [label, slug]));

/** Billed invoice rows: "| 🟠 | 1 | **Missing await** <sup>repeat</sup> | ..." -> category slug and repeat flag. */
function invoiceItems(comment: string) {
  return [...comment.matchAll(/^\| \S+ \| \d+ \| \*\*(.+?)\*\*( <sup>repeat<\/sup>)? \|/gmu)].map((m) => ({
    category: SLUG[m[1]] ?? m[1],
    repeat: !!m[2],
  }));
}

/** The line item for a category: its <details> block (headline grumble, explanation, fix). */
function grumbles(comment: string, category: string): string {
  const label = CATEGORY_LABEL[category as keyof typeof CATEGORY_LABEL];
  return comment
    .split("<details>")
    .filter((block) => block.includes(`<b>`) && new RegExp(`<summary>\\S+ <b>\\d+\\. ${label}</b>`, "u").test(block))
    .join("\n");
}

before(async () => {
  gh = (await gateway()).github;
  const health = await fetch(`${SERVICE_URL}/health`);
  assert.equal(health.status, 200, "service is not healthy");
  await syncFixtures(); // make sure the branches match test/fixtures
});

after(async () => {
  for (const n of opened) await closePr(n).catch((e) => console.error(`could not close PR #${n}:`, e));
});

let firstPr = 0;

test("bugs-1: comment names all 3 categories and grudges.json changes", async () => {
  const before = await readGrudges();
  const { number, comment } = await reviewBranch("bugs-1");
  firstPr = number;

  const categories = new Set(invoiceItems(comment).map((i) => i.category));
  for (const c of ["missing-await", "secrets", "off-by-one"]) {
    assert.ok(categories.has(c), `comment does not name ${c}; invoice items: ${[...categories].join(", ")}`);
  }

  // Grudges are written right after the comment is posted.
  const after = await waitFor("grudges.json to change", 15_000, async () => {
    const g = await readGrudges();
    return JSON.stringify(g) !== JSON.stringify(before) ? g : undefined;
  });
  for (const c of ["missing-await", "secrets", "off-by-one"]) {
    assert.equal(after[c]?.lastPr, number, `grudge for ${c} should point at PR #${number}`);
    assert.equal(after[c].count, (before[c]?.count ?? 0) + 1, `grudge count for ${c} should go up by one`);
  }
  await closePr(number);
});

test("bugs-2: comment mentions the missing-await grudge", async () => {
  assert.ok(firstPr, "bugs-1 test must run first");
  const { number, comment } = await reviewBranch("bugs-2");

  const awaitItems = invoiceItems(comment).filter((i) => i.category === "missing-await");
  assert.ok(awaitItems.length, "comment does not name missing-await");
  assert.ok(awaitItems.every((i) => i.repeat), "missing-await is not marked as a repeat offense on the invoice");
  assert.match(
    grumbles(comment, "missing-await"),
    new RegExp(`#${firstPr}\\b`),
    `missing-await grumble does not mention the earlier PR #${firstPr}`,
  );
  await closePr(number);
});
