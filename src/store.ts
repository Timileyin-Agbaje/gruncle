// Persistent state in ~/gruncle-data (the Sprite's disk persists across sleeps).
//   state.json:   { "owner/repo#12": "<last reviewed head SHA>" }
//   grudges.json: { "owner/repo": { "missing-await": { "count": 2, "lastPr": 7 } } }
//   events.log:   one line per catch-up run (time, reason, PRs found, PRs reviewed)
// Writes are atomic (temp file + rename) and serialized within this process.
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PrRef } from "./github.ts";

export const DATA_DIR = process.env.GRUNCLE_DATA_DIR ?? join(homedir(), "gruncle-data");
const STATE = join(DATA_DIR, "state.json");
const GRUDGES = join(DATA_DIR, "grudges.json");

export interface Grudge {
  count: number;
  lastPr: number;
}
export type RepoGrudges = Record<string, Grudge>;

const repoKey = (pr: PrRef) => `${pr.owner}/${pr.repo}`.toLowerCase();
const prKey = (pr: PrRef) => `${repoKey(pr)}#${pr.number}`;

async function readJson<T>(path: string): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {} as T;
    throw new Error(`store: cannot read ${path}: ${err}`);
  }
}

let writes: Promise<unknown> = Promise.resolve();
/** Read-modify-write one JSON file, one update at a time. */
function update<T>(path: string, fn: (data: T) => void): Promise<void> {
  const next = writes.then(async () => {
    const data = await readJson<T>(path);
    fn(data);
    await mkdir(DATA_DIR, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
    await rename(tmp, path);
  });
  writes = next.catch(() => {});
  return next;
}

export async function lastReviewedSha(pr: PrRef): Promise<string | undefined> {
  return (await readJson<Record<string, string>>(STATE))[prKey(pr)];
}

/** Repos ("owner/repo", lowercase) that Gruncle has reviewed at least one PR in. */
export async function knownRepos(): Promise<string[]> {
  const keys = Object.keys(await readJson<Record<string, string>>(STATE));
  return [...new Set(keys.map((k) => k.split("#")[0]))].sort();
}

export function markReviewed(pr: PrRef, sha: string): Promise<void> {
  return update<Record<string, string>>(STATE, (s) => {
    s[prKey(pr)] = sha;
  });
}

export async function getGrudges(pr: PrRef): Promise<RepoGrudges> {
  return (await readJson<Record<string, RepoGrudges>>(GRUDGES))[repoKey(pr)] ?? {};
}

/** A grudge as seen from one PR: offenses before it, and the last earlier PR when known. */
export interface PriorGrudge {
  count: number;
  lastPr?: number;
}

/**
 * Grudges that count as earlier offenses for this PR. When this PR is the latest one recorded for a
 * category (it was reviewed before, at an older commit), its own offense is subtracted; the PR before
 * it isn't stored, so the PR number is left out. A category whose only offense is this PR is dropped.
 */
export function priorGrudges(all: RepoGrudges, pr: PrRef): Record<string, PriorGrudge> {
  const out: Record<string, PriorGrudge> = {};
  for (const [c, g] of Object.entries(all)) {
    if (g.lastPr !== pr.number) out[c] = { count: g.count, lastPr: g.lastPr };
    else if (g.count > 1) out[c] = { count: g.count - 1 };
  }
  return out;
}

/**
 * A repo's grudges after a review of PR `prNumber` that found `categories`. Each category counts once
 * per PR; re-reviews of the same PR don't add to the count. Pure: used to record grudges and to show
 * the ledger the review is about to produce.
 */
export function withReview(repo: RepoGrudges, prNumber: number, categories: Iterable<string>): RepoGrudges {
  const out = { ...repo };
  for (const c of new Set(categories)) {
    const g = out[c];
    if (!g) out[c] = { count: 1, lastPr: prNumber };
    else if (g.lastPr !== prNumber) out[c] = { count: g.count + 1, lastPr: prNumber };
  }
  return out;
}

export function recordGrudges(pr: PrRef, categories: Iterable<string>): Promise<void> {
  return update<Record<string, RepoGrudges>>(GRUDGES, (all) => {
    all[repoKey(pr)] = withReview(all[repoKey(pr)] ?? {}, pr.number, categories);
  });
}

/** Grudge list as a note for the model. */
export function grudgeNote(grudges: Record<string, PriorGrudge>): string | null {
  const lines = Object.entries(grudges).map(
    ([c, g]) =>
      `- ${c}: caught ${g.count} time${g.count === 1 ? "" : "s"} before in this repo` + (g.lastPr ? `, most recently in PR #${g.lastPr}` : ""),
  );
  if (!lines.length) return null;
  return [
    "GRUDGE FILE. You remember these past mistakes in this repo. If a finding has one of these categories, it is a repeat offense: charge double (no more) and bring up the grudge once, in that finding's grumble, using the count and PR number below. Follow the prompt's rule on grudge lines: no two may share a sentence pattern, opening, or order of count and PR number. Speak from memory; never mention a \"grudge file\" or this list.",
    ...lines,
  ].join("\n");
}

const EVENTS = join(DATA_DIR, "events.log");

/** Append one line to ~/gruncle-data/events.log (prefixed with an ISO timestamp). Never throws. */
export async function logEvent(line: string): Promise<void> {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await appendFile(EVENTS, `${new Date().toISOString()} ${line}\n`);
  } catch (err) {
    console.error(`store: cannot write ${EVENTS}: ${err}`);
  }
}

// ---------------------------------------------------------------- watched repos (gruncle watch)

const WATCHED = join(DATA_DIR, "watched.json");

/** A repo Gruncle watches: its webhook id on GitHub. */
export interface Watched {
  hookId: number;
  since: string;
}

export async function getWatched(): Promise<Record<string, Watched>> {
  return readJson<Record<string, Watched>>(WATCHED);
}

export function setWatched(repo: string, w: Watched | null): Promise<void> {
  return update<Record<string, Watched>>(WATCHED, (all) => {
    if (w) all[repo.toLowerCase()] = w;
    else delete all[repo.toLowerCase()];
  });
}

/**
 * Repos the catch-up looks after: the watched repos once `gruncle watch` has been used (so an
 * unwatched repo is left alone), else every repo with a reviewed PR (installs from before watch).
 */
export async function catchUpRepos(): Promise<string[]> {
  try {
    await readFile(WATCHED, "utf8");
    return Object.keys(await getWatched()).sort();
  } catch {
    return knownRepos();
  }
}

/** Clear a repo's grudges (gruncle forgive). Returns what was forgiven. */
export async function forgive(repo: string): Promise<RepoGrudges> {
  let old: RepoGrudges = {};
  await update<Record<string, RepoGrudges>>(GRUDGES, (all) => {
    old = all[repo.toLowerCase()] ?? {};
    delete all[repo.toLowerCase()];
  });
  return old;
}

export async function repoGrudges(repo: string): Promise<RepoGrudges> {
  return (await readJson<Record<string, RepoGrudges>>(GRUDGES))[repo.toLowerCase()] ?? {};
}

// ---------------------------------------------------------------- review history (gruncle status)

const REVIEWS = join(DATA_DIR, "reviews.jsonl");

export interface ReviewRecord {
  at: string;
  pr: string;
  sha: string;
  status: "posted" | "revised";
  score: number;
  findings: number;
  total: number;
  provider?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  seconds: number;
  url?: string;
}

export async function logReview(r: ReviewRecord): Promise<void> {
  try {
    await mkdir(DATA_DIR, { recursive: true });
    await appendFile(REVIEWS, JSON.stringify(r) + "\n");
  } catch (err) {
    console.error(`store: cannot write ${REVIEWS}: ${err}`);
  }
}

export async function recentReviews(n: number): Promise<ReviewRecord[]> {
  try {
    const lines = (await readFile(REVIEWS, "utf8")).trim().split("\n").filter(Boolean);
    return lines.slice(-n).map((l) => JSON.parse(l) as ReviewRecord);
  } catch {
    return [];
  }
}
