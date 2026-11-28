// Push local commits to GitHub through the Sprites gateway using the Git Data API.
// The Sprite has no git credentials and the gateway does not proxy git transport.
// Each commit is recreated with the same tree, parents, author, committer and message,
// so the remote SHA equals the local SHA (the script checks this).
//
// Usage: tsx scripts/push.ts [--force] [owner/repo] [branch]   (run inside a git work tree)
// --force replaces a remote branch that is not in local history (e.g. after an amend).
// A new branch (or a forced overwrite) sends only the commits GitHub does not already have.
import { execFileSync } from "node:child_process";

const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" });
const gitBuf = (...args: string[]): Buffer => execFileSync("git", args);

async function githubBase(): Promise<string> {
  const res = await fetch("https://api.sprites.dev/v1/gateway/list");
  if (!res.ok) throw new Error(`gateway list failed: ${res.status}`);
  const body = (await res.json()) as { connections?: { gateway_base_url?: string }[] };
  const base = body.connections?.find((c) => c.gateway_base_url?.includes("/gateway/github/"))?.gateway_base_url;
  if (!base) throw new Error("no GitHub connector in /v1/gateway/list");
  return base.replace(/\/$/, "");
}

let BASE = "";
async function gh<T = any>(method: string, path: string, body?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(BASE + path, {
    method,
    headers: { accept: "application/vnd.github+json", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : null) as T };
}
async function ghOk<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await gh<T>(method, path, body);
  if (r.status >= 300) throw new Error(`${method} ${path} -> ${r.status}: ${JSON.stringify(r.data)}`);
  return r.data;
}

// "Name <email> 1732780000 +0100" -> { name, email, date: ISO with offset }
function parseIdent(line: string) {
  const m = /^(.*) <(.*)> (\d+) ([+-])(\d\d)(\d\d)$/.exec(line);
  if (!m) throw new Error(`bad ident: ${line}`);
  const [, name, email, secs, sign, hh, mm] = m;
  const offsetMin = (sign === "-" ? -1 : 1) * (Number(hh) * 60 + Number(mm));
  const local = new Date(Number(secs) * 1000 + offsetMin * 60_000).toISOString().slice(0, 19);
  return { name, email, date: `${local}${sign}${hh}:${mm}` };
}

function parseCommit(sha: string) {
  const raw = git("cat-file", "commit", sha);
  const split = raw.indexOf("\n\n");
  const headers = raw.slice(0, split).split("\n");
  const message = raw.slice(split + 2);
  const get = (k: string) => headers.filter((h) => h.startsWith(k + " ")).map((h) => h.slice(k.length + 1));
  if (get("gpgsig").length) throw new Error(`commit ${sha} is signed; cannot reproduce`);
  return {
    tree: get("tree")[0],
    parents: get("parent"),
    author: parseIdent(get("author")[0]),
    committer: parseIdent(get("committer")[0]),
    message,
  };
}

/**
 * Index in `local` (oldest first) of the newest commit that already exists in the GitHub repo, or -1.
 * A commit on GitHub implies all its ancestors are there, so search from the newest end and stop at
 * the first hit.
 */
async function newestOnRemote(repo: string, local: string[]): Promise<number> {
  for (let i = local.length - 1; i >= 0; i--) {
    const r = await gh("GET", `/repos/${repo}/git/commits/${local[i]}`);
    if (r.status === 200) return i;
    if (r.status !== 404 && r.status !== 422) throw new Error(`GET commit ${local[i]} -> ${r.status}: ${JSON.stringify(r.data)}`);
  }
  return -1;
}

async function main() {
  const args = process.argv.slice(2);
  const forceFlag = args.includes("--force");
  const [repo = "Timileyin-Agbaje/gruncle", branch = git("rev-parse", "--abbrev-ref", "HEAD").trim()] =
    args.filter((a) => a !== "--force");
  BASE = await githubBase();

  const local = git("rev-list", "--reverse", "HEAD").trim().split("\n");
  const ref = await gh<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${branch}`);
  let remoteHead: string | null = ref.status === 200 ? ref.data.object.sha : null;
  let force = false;

  if (remoteHead === null) {
    // The Git Data API refuses to work on an empty repo; seed it, then overwrite the ref.
    const anyRef = await gh("GET", `/repos/${repo}/git/refs`);
    if (anyRef.status === 409 || (Array.isArray(anyRef.data) && anyRef.data.length === 0)) {
      await ghOk("PUT", `/repos/${repo}/contents/.bootstrap`, {
        message: "bootstrap",
        content: Buffer.from("bootstrap\n").toString("base64"),
        branch,
      });
      force = true;
    }
  } else if (!local.includes(remoteHead)) {
    if (forceFlag) {
      force = true;
    } else throw new Error(`remote ${branch} (${remoteHead}) is not in local history; use --force to overwrite`);
  }

  // Fast-forward: send what comes after the remote head. New branch or forced overwrite: send only
  // the commits GitHub doesn't already have (e.g. a topic branch off main sends just its own commits).
  const start = remoteHead && !force ? local.indexOf(remoteHead) + 1 : (await newestOnRemote(repo, local)) + 1;
  const todo = local.slice(start);
  if (start > 0 && todo.length) console.log(`base ${local[start - 1].slice(0, 7)} is already on GitHub; sending ${todo.length} commit(s)`);
  if (!todo.length) return console.log(`${repo}@${branch} already at ${remoteHead}`);

  const uploaded = new Set<string>();
  for (const sha of todo) {
    const c = parseCommit(sha);
    // Upload blobs added or changed in this commit (all files for a root commit).
    const changed = git("diff-tree", "-r", "--root", "--no-commit-id", "--no-renames", sha).trim().split("\n").filter(Boolean);
    for (const line of changed) {
      const [meta] = line.split("\t");
      const [, , , blob, status] = meta.split(" ");
      if (status === "D" || uploaded.has(blob)) continue;
      const content = gitBuf("cat-file", "blob", blob).toString("base64");
      const got = await ghOk<{ sha: string }>("POST", `/repos/${repo}/git/blobs`, { content, encoding: "base64" });
      if (got.sha !== blob) throw new Error(`blob mismatch ${blob} != ${got.sha}`);
      uploaded.add(blob);
    }
    const entries = git("ls-tree", "-r", sha).trim().split("\n").filter(Boolean).map((l) => {
      const [meta, path] = l.split("\t");
      const [mode, type, s] = meta.split(" ");
      return { path, mode, type, sha: s };
    });
    const tree = await ghOk<{ sha: string }>("POST", `/repos/${repo}/git/trees`, { tree: entries });
    if (tree.sha !== c.tree) throw new Error(`tree mismatch for ${sha}: ${tree.sha} != ${c.tree}`);
    const made = await ghOk<{ sha: string }>("POST", `/repos/${repo}/git/commits`, {
      message: c.message, tree: c.tree, parents: c.parents, author: c.author, committer: c.committer,
    });
    if (made.sha !== sha) throw new Error(`commit mismatch: local ${sha} remote ${made.sha}`);
    console.log(`pushed ${sha.slice(0, 7)} ${c.message.split("\n")[0]}`);
  }

  const head = todo[todo.length - 1];
  if (ref.status === 200 || force) {
    await ghOk("PATCH", `/repos/${repo}/git/refs/heads/${branch}`, { sha: head, force });
  } else {
    await ghOk("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: head });
  }
  git("update-ref", `refs/remotes/origin/${branch}`, head);
  console.log(`${repo}@${branch} -> ${head}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
