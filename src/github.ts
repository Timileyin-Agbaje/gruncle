// GitHub REST calls through the gateway: PR diff, changed files, open PRs, and the Gruncle comment.
import { fetchRetry, gateway } from "./gateway.ts";

/** Diffs larger than this (in characters) are cut and Gruncle complains about the size. */
export const MAX_DIFF_CHARS = 60_000;

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}
export interface ChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string; // absent for binary or very large files
}
export interface PrDiff {
  diff: string; // possibly truncated
  truncated: boolean;
  totalChars: number;
  files: ChangedFile[];
  /** Files that changed but are not in the reviewed part of the diff. */
  skippedFiles: string[];
}

async function gh(path: string, accept = "application/vnd.github+json", init: RequestInit = {}): Promise<Response> {
  const { github } = await gateway();
  const url = `${github}${path}`;
  const req = { ...init, headers: { accept, "x-github-api-version": "2022-11-28", ...(init.headers ?? {}) } };
  // POST is not idempotent (a retried comment could post twice); everything else is retried.
  return (init.method ?? "GET") === "POST" ? fetch(url, req) : fetchRetry(url, req);
}

async function ghJson<T>(path: string): Promise<T> {
  const res = await gh(path);
  if (!res.ok) throw new Error(`github: GET ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return (await res.json()) as T;
}

/** "https://github.com/" with an optional scheme and www., as pasted from a browser or typed by hand. */
const GITHUB_URL = String.raw`(?:https?:\/\/)?(?:www\.)?github\.com\/`;
const NAME = String.raw`[\w.-]+`;

/**
 * owner/repo, or the repo's GitHub URL (https://github.com/owner/repo, with or without .git or a
 * trailing slash). Returns "owner/repo".
 */
export function parseRepoRef(s: string): string {
  const t = s.trim();
  const m = new RegExp(String.raw`^(${NAME})\/(${NAME})$`).exec(t) ?? new RegExp(String.raw`^${GITHUB_URL}(${NAME})\/(${NAME})\/?$`, "i").exec(t);
  const repo = m?.[2].replace(/\.git$/i, "");
  if (!m || !repo) throw new Error(`not a repo (owner/repo or https://github.com/owner/repo): ${s}`);
  return `${m[1]}/${repo}`;
}

/** owner/repo#123, or the PR's URL (https://github.com/owner/repo/pull/123, also …/files and the like). */
export function parsePrRef(s: string): PrRef {
  const t = s.trim();
  const m = new RegExp(String.raw`^(${NAME})\/(${NAME})#(\d+)$`).exec(t) ?? new RegExp(String.raw`^${GITHUB_URL}(${NAME})\/(${NAME})\/pull\/(\d+)(?:[\/?#].*)?$`, "i").exec(t);
  if (!m) throw new Error(`not a PR (owner/repo#123 or https://github.com/owner/repo/pull/123): ${s}`);
  return { owner: m[1], repo: m[2], number: Number(m[3]) };
}

export async function getChangedFiles(pr: PrRef): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  // GitHub returns at most 3000 files, 100 per page.
  for (let page = 1; page <= 30; page++) {
    const batch = await ghJson<ChangedFile[]>(
      `/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/files?per_page=100&page=${page}`,
    );
    files.push(...batch);
    if (batch.length < 100) break;
  }
  return files;
}

/** Full unified diff. GitHub refuses very large diffs (406); then rebuild it from the per-file patches. */
async function getRawDiff(pr: PrRef, files: ChangedFile[]): Promise<string> {
  const res = await gh(`/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`, "application/vnd.github.v3.diff");
  if (res.ok) return await res.text();
  if (res.status !== 406) throw new Error(`github: PR diff -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return files
    .filter((f) => f.patch)
    .map((f) => `diff --git a/${f.filename} b/${f.filename}\n--- a/${f.filename}\n+++ b/${f.filename}\n${f.patch}\n`)
    .join("");
}

export async function getPrDiff(pr: PrRef, maxChars = MAX_DIFF_CHARS): Promise<PrDiff> {
  const files = await getChangedFiles(pr);
  const full = await getRawDiff(pr, files);
  const { diff, truncated } = truncateDiff(full, maxChars);
  const reviewed = new Set([...diff.matchAll(/^diff --git a\/.+? b\/(.+)$/gm)].map((m) => m[1]));
  // The last included file may be cut part-way; it still counts as (partly) reviewed.
  const skippedFiles = truncated ? files.map((f) => f.filename).filter((f) => !reviewed.has(f)) : [];
  return { diff, truncated, totalChars: full.length, files, skippedFiles };
}

/** Keep the first part of the diff: cut at the last full line before maxChars and mark the cut. */
export function truncateDiff(full: string, maxChars: number): { diff: string; truncated: boolean } {
  if (full.length <= maxChars) return { diff: full, truncated: false };
  const cut = full.slice(0, maxChars);
  return { diff: `${cut.slice(0, cut.lastIndexOf("\n") + 1)}... [diff truncated here by Gruncle's size limit]\n`, truncated: true };
}

/** Note for the model when the diff was cut, so Gruncle complains about the size. */
export function bigDiffNote(d: PrDiff): string | null {
  if (!d.truncated) return null;
  const kb = (n: number) => `${Math.round(n / 1000)}k`;
  const skipped = d.skippedFiles.length
    ? ` ${d.skippedFiles.length} of ${d.files.length} changed files were not shown at all.`
    : "";
  return (
    `NOTE: This pull request is too big. Its diff is ${kb(d.totalChars)} characters and you are only seeing ` +
    `the first ${kb(d.diff.length)}.${skipped} Review what you can see, and complain about the size of the PR ` +
    `in the verdict (big diffs hide bugs and nobody can review them properly). ` +
    `Do not report bugs in code you cannot see.`
  );
}

export interface PrInfo {
  headSha: string;
  state: string;
  htmlUrl: string;
  author: string;
}

export async function getPr(pr: PrRef): Promise<PrInfo> {
  const p = await ghJson<{ head: { sha: string }; state: string; html_url: string; user: { login: string } }>(
    `/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`,
  );
  return { headSha: p.head.sha, state: p.state, htmlUrl: p.html_url, author: p.user.login };
}

let owner: Promise<string> | null = null;
/** The GitHub account behind the connector. */
export function connectorLogin(): Promise<string> {
  owner ??= ghJson<{ login: string }>("/user")
    .then((u) => u.login)
    .catch((err) => {
      owner = null;
      throw err;
    });
  return owner;
}

/**
 * Whose PRs get reviewed: GRUNCLE_ALLOWED_AUTHORS (comma-separated logins, or * for everyone), else
 * only the connector's own account. Keeps a public repo from turning strangers' PRs into model spend.
 */
export async function authorAllowed(login: string): Promise<boolean> {
  const list = (process.env.GRUNCLE_ALLOWED_AUTHORS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (list.includes("*")) return true;
  const allowed = list.length ? list : [(await connectorLogin()).toLowerCase()];
  return allowed.includes(login.toLowerCase());
}

export interface ExistingComment {
  id: number;
  body: string;
}

/** Find a PR comment whose body starts with `marker` (Gruncle's own comment). */
export async function findComment(pr: PrRef, marker: string): Promise<ExistingComment | undefined> {
  for (let page = 1; page <= 30; page++) {
    const batch = await ghJson<ExistingComment[]>(
      `/repos/${pr.owner}/${pr.repo}/issues/${pr.number}/comments?per_page=100&page=${page}`,
    );
    const hit = batch.find((c) => c.body.startsWith(marker));
    if (hit) return { id: hit.id, body: hit.body };
    if (batch.length < 100) return undefined;
  }
  return undefined;
}

/** Post a new PR conversation comment, or edit `existingId`. Returns the comment URL. */
export async function upsertComment(pr: PrRef, body: string, existingId?: number): Promise<string> {
  const path = existingId
    ? `/repos/${pr.owner}/${pr.repo}/issues/comments/${existingId}`
    : `/repos/${pr.owner}/${pr.repo}/issues/${pr.number}/comments`;
  const method = existingId ? "PATCH" : "POST";
  const res = await gh(path, "application/vnd.github+json", {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body }),
  });
  if (!res.ok) throw new Error(`github: ${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return ((await res.json()) as { html_url: string }).html_url;
}

/** Link builder for lines of files in this PR's repo, at any commit. */
export function lineLink(pr: PrRef) {
  return (sha: string, file: string, line: number) =>
    `https://github.com/${pr.owner}/${pr.repo}/blob/${sha}/${file.split("/").map(encodeURIComponent).join("/")}#L${line}`;
}

export async function getOpenPrs(owner: string, repo: string): Promise<(PrRef & { headSha: string; author: string })[]> {
  const prs = await ghJson<{ number: number; head: { sha: string }; user: { login: string } }[]>(`/repos/${owner}/${repo}/pulls?state=open&per_page=100`);
  return prs.map((p) => ({ owner, repo, number: p.number, headSha: p.head.sha, author: p.user.login }));
}

/** Any GitHub REST call through the gateway (for the CLI: webhooks, deliveries, repo checks). */
export async function githubApi<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await gh(path, "application/vnd.github+json", {
    method,
    ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data: data as T };
}

/** A file's content at a commit, or null if it doesn't exist there (or isn't a file). */
export async function getFileAt(pr: PrRef, path: string, sha: string): Promise<string | null> {
  const enc = path.split("/").map(encodeURIComponent).join("/");
  const res = await gh(`/repos/${pr.owner}/${pr.repo}/contents/${enc}?ref=${sha}`, "application/vnd.github.raw");
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`github: GET contents ${path}@${sha.slice(0, 7)} -> ${res.status}`);
  return await res.text();
}
