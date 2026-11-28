// Read-only context for a review, beyond the diff:
//   1. the full current content of each modified file, and
//   2. the signatures of local functions and types those files import (one level deep): what's
//      before the body, e.g. `export async function listNotes(): Promise<Note[]>`, never the body.
// Without it Gruncle can't tell `const all = listNotes()` is a missing await when listNotes is
// declared async in a file the PR doesn't touch (seen on gruncle-adopt-demo#1).
import { dirname, normalize } from "node:path/posix";
import ts from "typescript";
import { getFileAt, type ChangedFile, type PrRef } from "./github.ts";

/** Files whose imports are followed for signatures. */
const CODE = /\.(m|c)?[jt]sx?$/;
/** Files worth reading in full: source code (prose and config don't help find bugs in the diff). */
const TEXT = /\.(m|c)?[jt]sx?$|\.(py|go|rb|rs|java|kt|cs|php|swift|sql|sh)$/i;
const SKIP = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|go\.sum)$|\.min\.[jt]s$|(^|\/)(dist|build|vendor|node_modules)\//;
/** One full file larger than this is left out (the diff still shows its changes). */
const MAX_FILE_CHARS = 20_000;
/** Most changed files read in full, and most imported files parsed, per review. */
const MAX_FULL_FILES = 15;
const MAX_IMPORTED_FILES = 25;
/** One type declaration (interface, type alias, enum) is cut past this. */
const MAX_DECL_CHARS = 800;

export interface ReviewContext {
  /** The context section for the prompt ("" when there is none). */
  text: string;
  fullFiles: string[];
  signatureFiles: string[];
  /** What didn't fit the budget. */
  dropped: string[];
}

/** Local imports of one source file: resolved module specifier → imported names ("*" for everything). */
function localImports(file: string, source: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file));
  const add = (spec: string, names: string[]) => {
    if (!spec.startsWith(".")) return; // packages and absolute aliases: not this repo's code
    const set = out.get(spec) ?? new Set<string>();
    names.forEach((n) => set.add(n));
    out.set(spec, set);
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const c = node.importClause;
      const names: string[] = [];
      if (c?.name) names.push("default");
      if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) names.push("*");
      if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) {
        for (const el of c.namedBindings.elements) names.push((el.propertyName ?? el.name).text);
      }
      add(node.moduleSpecifier.text, names.length ? names : ["*"]);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      add(node.moduleSpecifier.text, ["*"]);
    } else if (ts.isCallExpression(node) && node.expression.getText(sf) === "require" && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      add(node.arguments[0].text, ["*"]);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const scriptKind = (file: string) =>
  /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.jsx$/.test(file) ? ts.ScriptKind.JSX : /\.(m|c)?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;

/** Candidate paths for a relative specifier, including TypeScript's `./x.js` → `./x.ts`. */
function candidates(fromFile: string, spec: string): string[] {
  const base = normalize(`${dirname(fromFile)}/${spec}`);
  const stem = base.replace(/\.(m|c)?js$/, "");
  const exts = [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs"];
  return [...new Set([base, ...exts.map((e) => stem + e), ...exts.map((e) => `${base}/index${e}`)])].filter((p) => !p.startsWith(".."));
}

/**
 * Signatures of the declarations `names` refers to ("*": every top-level declaration): functions and
 * methods up to their body, variables holding functions up to the function body, classes as their
 * header plus member signatures, and type declarations (interfaces, type aliases, enums) as written.
 */
function signatures(file: string, source: string, names: Set<string>): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file));
  const all = names.has("*");
  const wanted = (n?: string, isDefault = false) => all || (isDefault && names.has("default")) || (!!n && names.has(n));
  const upTo = (node: ts.Node, body?: ts.Node) =>
    (body ? source.slice(node.getStart(sf), body.getStart(sf)) : node.getText(sf)).replace(/\s+/g, " ").replace(/\s*[{=]>?\s*$/, "").trim();
  const isDefault = (n: ts.Node) => (ts.getCombinedModifierFlags(n as ts.Declaration) & ts.ModifierFlags.Default) !== 0;
  const cap = (s: string) => (s.length > MAX_DECL_CHARS ? s.slice(0, MAX_DECL_CHARS) + " …" : s);
  const out: string[] = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && wanted(st.name?.text, isDefault(st))) out.push(upTo(st, st.body));
    else if (ts.isClassDeclaration(st) && wanted(st.name?.text, isDefault(st))) {
      const members = st.members
        .filter((m) => !(ts.getCombinedModifierFlags(m as ts.Declaration) & ts.ModifierFlags.Private))
        .map((m) => (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m) ? upTo(m, m.body) : upTo(m)))
        .map((s) => `  ${s.replace(/;$/, "")};`);
      out.push(`${upTo(st, st.members[0] ?? undefined).replace(/\{$/, "").trim()} {\n${members.join("\n")}\n}`);
    } else if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isEnumDeclaration(st)) {
      if (wanted(st.name.text)) out.push(cap(st.getText(sf)));
    } else if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || !wanted(d.name.text)) continue;
        const init = d.initializer;
        const fn = init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) ? init : undefined;
        // `export const f = async (x: T): Promise<R> => …` up to the body; other values: name and type only.
        if (fn) out.push(`${upTo(st, fn.body)}`.replace(/\s*=>$/, "") + " => …");
        else {
          const exported = st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? "export " : "";
          const kind = st.declarationList.flags & ts.NodeFlags.Const ? "const" : st.declarationList.flags & ts.NodeFlags.Let ? "let" : "var";
          out.push(`${exported}${kind} ${d.name.text}${d.type ? `: ${d.type.getText(sf)}` : ""}`);
        }
      }
    } else if (ts.isExportAssignment(st) && names.has("default")) out.push(cap(st.getText(sf)));
  }
  return out;
}

/**
 * Context for a PR within `budget` characters. Signatures go in first (small, and they carry facts
 * like `async` that the diff can't show), then full modified files while they fit. Added files are
 * skipped: the diff already shows them whole.
 */
export async function buildContext(pr: PrRef, sha: string, files: ChangedFile[], budget: number): Promise<ReviewContext> {
  const dropped: string[] = [];
  const live = files.filter((f) => f.status !== "removed" && TEXT.test(f.filename) && !SKIP.test(f.filename));
  const contents = new Map<string, string>();
  await Promise.all(
    live.slice(0, MAX_FULL_FILES).map(async (f) => {
      const text = await getFileAt(pr, f.filename, sha).catch(() => null);
      if (text !== null) contents.set(f.filename, text);
    }),
  );
  if (live.length > MAX_FULL_FILES) dropped.push(`${live.length - MAX_FULL_FILES} changed files past the first ${MAX_FULL_FILES}`);

  // Imports of the changed code files, resolved against the head commit, one level deep.
  const changed = new Set(files.map((f) => f.filename));
  const imports = new Map<string, Set<string>>(); // resolved path → names
  const pending: Promise<void>[] = [];
  const resolved = new Map<string, string | null>();
  const resolve = async (from: string, spec: string): Promise<string | null> => {
    const key = `${from}::${spec}`;
    if (resolved.has(key)) return resolved.get(key)!;
    for (const p of candidates(from, spec)) {
      if (contents.has(p)) return resolved.set(key, p), p;
      const text = await getFileAt(pr, p, sha).catch(() => null);
      if (text !== null) {
        contents.set(p, text);
        resolved.set(key, p);
        return p;
      }
    }
    resolved.set(key, null);
    return null;
  };
  for (const [file, text] of contents) {
    if (!CODE.test(file)) continue;
    for (const [spec, names] of localImports(file, text)) {
      pending.push(
        resolve(file, spec).then((p) => {
          if (!p || changed.has(p)) return; // a changed file is shown in full (or as a whole new file)
          const set = imports.get(p) ?? new Set<string>();
          names.forEach((n) => set.add(n));
          imports.set(p, set);
        }),
      );
    }
  }
  await Promise.all(pending);

  const sections: { label: string; text: string; kind: "sig" | "full" }[] = [];
  for (const [p, names] of [...imports].slice(0, MAX_IMPORTED_FILES)) {
    const sigs = CODE.test(p) ? signatures(p, contents.get(p) ?? "", names) : [];
    if (sigs.length) sections.push({ kind: "sig", label: p, text: `<signatures file="${p}">\n${sigs.join("\n")}\n</signatures>` });
  }
  if (imports.size > MAX_IMPORTED_FILES) dropped.push(`${imports.size - MAX_IMPORTED_FILES} imported files past the first ${MAX_IMPORTED_FILES}`);
  for (const f of live) {
    if (f.status === "added") continue; // the diff is the whole file
    const text = contents.get(f.filename);
    if (text === undefined) continue;
    if (text.length > MAX_FILE_CHARS) {
      dropped.push(`${f.filename} (${Math.round(text.length / 1000)}k chars, over the ${MAX_FILE_CHARS / 1000}k per-file limit)`);
      continue;
    }
    sections.push({ kind: "full", label: f.filename, text: `<file path="${f.filename}">\n${text.replace(/\n$/, "")}\n</file>` });
  }

  const header =
    "CONTEXT (reference only, do not review it): the full current content of files this PR modifies, and the signatures of " +
    "local functions and types those files import. Use it to understand the diff, e.g. whether a function the diff calls is async. " +
    "Every finding must still be on a line the diff adds or changes.";
  let used = header.length + 40;
  const kept: typeof sections = [];
  for (const s of sections) {
    if (used + s.text.length + 1 > budget) {
      dropped.push(`${s.kind === "sig" ? "signatures of" : "full"} ${s.label}`);
      continue;
    }
    kept.push(s);
    used += s.text.length + 1;
  }
  return {
    text: kept.length ? [header, "<context>", ...kept.map((s) => s.text), "</context>"].join("\n") : "",
    fullFiles: kept.filter((s) => s.kind === "full").map((s) => s.label),
    signatureFiles: kept.filter((s) => s.kind === "sig").map((s) => s.label),
    dropped,
  };
}
