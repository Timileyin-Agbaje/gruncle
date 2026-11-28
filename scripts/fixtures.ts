// Build the fixture branches in the test repo from test/fixtures/, through the gateway.
//   test/fixtures/main/      -> exact contents of `main`
//   test/fixtures/<branch>/  -> files added on top of `main` in one commit on <branch>
// Idempotent: a branch already matching its fixture on the current main is left alone;
// otherwise it is reset (force-updated) to a single fixture commit on main.
// Usage: npm run fixtures [-- owner/repo]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gateway } from "../src/gateway.ts";

export const TEST_REPO = "Timileyin-Agbaje/gruncle-test";
const FIXTURES = fileURLToPath(new URL("../test/fixtures/", import.meta.url));

type TreeEntry = { path: string; mode: "100644"; type: "blob"; content: string };

function files(dir: string, root = dir): TreeEntry[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return files(p, root);
    return [{ path: relative(root, p), mode: "100644" as const, type: "blob" as const, content: readFileSync(p, "utf8") }];
  });
}

export async function syncFixtures(repo = TEST_REPO): Promise<Record<string, string>> {
  const base = `${(await gateway()).github}/repos/${repo}`;
  const api = async <T = any>(method: string, path: string, body?: unknown): Promise<T | null> => {
    const res = await fetch(base + path, {
      method,
      headers: { accept: "application/vnd.github+json", ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404 && method === "GET") return null;
    if (!res.ok) throw new Error(`fixtures: ${method} ${path} -> ${res.status}: ${(await res.text()).slice(0, 300)}`);
    return (await res.json()) as T;
  };
  const head = async (branch: string) => (await api<{ object: { sha: string } }>("GET", `/git/ref/heads/${branch}`))?.object.sha;
  const commitOf = async (sha: string) => (await api<{ tree: { sha: string }; parents: { sha: string }[] }>("GET", `/git/commits/${sha}`))!;
  const tree = async (entries: TreeEntry[], baseTree?: string) =>
    (await api<{ sha: string }>("POST", "/git/trees", { tree: entries, ...(baseTree ? { base_tree: baseTree } : {}) }))!.sha;
  const commit = async (message: string, treeSha: string, parent: string) =>
    (await api<{ sha: string }>("POST", "/git/commits", { message, tree: treeSha, parents: [parent] }))!.sha;

  const result: Record<string, string> = {};

  // main: exactly test/fixtures/main (fast-forward only).
  let main = await head("main");
  if (!main) throw new Error(`fixtures: ${repo} has no main branch`);
  const mainTree = await tree(files(join(FIXTURES, "main")));
  if ((await commitOf(main)).tree.sha === mainTree) result.main = `unchanged ${main.slice(0, 7)}`;
  else {
    main = await commit("Fixture base for Gruncle tests", mainTree, main);
    await api("PATCH", "/git/refs/heads/main", { sha: main, force: false });
    result.main = `updated ${main.slice(0, 7)}`;
  }

  // bugs-*: one commit on main adding the fixture files.
  const branches = readdirSync(FIXTURES).filter((d) => d !== "main" && statSync(join(FIXTURES, d)).isDirectory()).sort();
  for (const branch of branches) {
    const want = await tree(files(join(FIXTURES, branch)), mainTree);
    const current = await head(branch);
    if (current) {
      const c = await commitOf(current);
      if (c.tree.sha === want && c.parents.length === 1 && c.parents[0].sha === main) {
        result[branch] = `unchanged ${current.slice(0, 7)}`;
        continue;
      }
    }
    const sha = await commit(`Fixture ${branch}: planted bugs for Gruncle`, want, main);
    if (current) await api("PATCH", `/git/refs/heads/${branch}`, { sha, force: true });
    else await api("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha });
    result[branch] = `${current ? "reset" : "created"} ${sha.slice(0, 7)}`;
  }
  return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const repo = process.argv[2] ?? TEST_REPO;
  for (const [branch, status] of Object.entries(await syncFixtures(repo))) console.log(`${repo}@${branch}: ${status}`);
}
