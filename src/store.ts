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

/**
 * Grudges that count as earlier offenses for this PR. An entry whose only offense was this same PR
 * (e.g. an earlier review of an older commit) is not a repeat offense.
 */
export function priorGrudges(all: RepoGrudges, pr: PrRef): RepoGrudges {
  return Object.fromEntries(Object.entries(all).filter(([, g]) => !(g.count === 1 && g.lastPr === pr.number)));
}

/** Count each category once per PR; re-reviews of the same PR don't add to the count. */
export function recordGrudges(pr: PrRef, categories: Iterable<string>): Promise<void> {
  return update<Record<string, RepoGrudges>>(GRUDGES, (all) => {
    const repo = (all[repoKey(pr)] ??= {});
    for (const c of new Set(categories)) {
      const g = repo[c];
      if (!g) repo[c] = { count: 1, lastPr: pr.number };
      else if (g.lastPr !== pr.number) repo[c] = { count: g.count + 1, lastPr: pr.number };
    }
  });
}

/** Grudge list as a note for the model. */
export function grudgeNote(grudges: RepoGrudges): string | null {
  const lines = Object.entries(grudges).map(
    ([c, g]) => `- ${c}: caught ${g.count} time${g.count === 1 ? "" : "s"} before in this repo, most recently in PR #${g.lastPr}`,
  );
  if (!lines.length) return null;
  return [
    "GRUDGE FILE. You remember these past mistakes in this repo. If a finding has one of these categories, it is a repeat offense: charge double (no more) and mention the grudge (the earlier PR number and how many times) in its grumble. Speak from memory; never mention a \"grudge file\" or this list.",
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
