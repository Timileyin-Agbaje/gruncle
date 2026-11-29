// Turn a Review into one markdown PR comment, laid out to scan at a glance: a header with a
// roadworthiness score, the verdict, what the PR does, the invoice table, then collapsed details.
// Scores and totals are computed here, never taken from the model.
import type { Category, Location, Review, Severity } from "./review.ts";
import type { RepoGrudges } from "./store.ts";

/** One row of a bill, as remembered in the comment so a revision can mark fixed items PAID. */
export interface BillItem {
  category: Category;
  severity: Severity;
  locations: Location[];
  price: number;
  /** Commit the locations refer to. */
  sha: string;
  paid?: boolean;
}

export interface FormatContext {
  /** Link to a line of a file at a commit, if known. */
  link?: (sha: string, file: string, line: number) => string;
  /** Set when the diff was cut by the size limit. */
  truncated?: { reviewedChars: number; totalChars: number; skippedFiles: number; totalFiles: number };
  /** Categories that are repeat offenses (from the grudges), for the invoice label. */
  repeatCategories?: Set<string>;
  /** Commit this review is for. */
  headSha?: string;
  /** Head SHA of the earlier review this comment replaces, when the PR got new commits. */
  revisedFrom?: string;
  /** The earlier comment's bill, so items fixed since can be marked PAID. */
  previousBill?: BillItem[];
  /** This repo's grudges including this review, for the ledger. */
  ledger?: RepoGrudges;
}

export const COMMENT_MARKER = "<!-- gruncle -->";

/** The head SHA recorded in an earlier Gruncle comment, if any. */
export function shaFromComment(body: string): string | undefined {
  return /<!-- gruncle:sha=([0-9a-f]{7,40}) -->/.exec(body)?.[1];
}

/** The bill recorded in an earlier Gruncle comment ([] for comments from before bills were recorded). */
export function billFromComment(body: string): BillItem[] {
  const m = /<!-- gruncle:bill=([A-Za-z0-9+/=]+) -->/.exec(body);
  if (!m) return [];
  try {
    const items = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
    return Array.isArray(items) ? (items as BillItem[]) : [];
  } catch {
    return [];
  }
}

/**
 * The icon in the comment's title: the small-size version (docs/icon-small.svg, thicker features,
 * 3 teeth) that still reads as a face at 28px. From the main branch, so every install (adopters' too)
 * shows the same one. align="top" sits it level with the title text: GitHub keeps legacy align but
 * strips CSS.
 */
export const ICON_URL = "https://raw.githubusercontent.com/Timileyin-Agbaje/gruncle/main/docs/icon-small.png";
const ICON = `<img src="${ICON_URL}" width="28" height="28" alt="" align="top">`;

const SEVERITY_MARK: Record<Severity, string> = { critical: "🔴", major: "🟠", minor: "🟡" };
const PAID_MARK = "✅";
const REPEAT_TAG = "<sup>repeat</sup>";

/** How each category reads in the comment. */
export const CATEGORY_LABEL: Record<Category, string> = {
  "missing-await": "Missing await",
  "error-handling": "Error handling",
  secrets: "Secrets",
  "null-access": "Null access",
  "off-by-one": "Off-by-one",
  injection: "Injection",
  other: "Other",
};

/** Roadworthiness as a gauge: ▰▰▱▱▱ */
const gauge = (n: number) => "▰".repeat(n) + "▱".repeat(5 - n);

/** Closing line for the "Also spotted, not billed" list; picked by commit so it varies between PRs. */
const UNBILLED_GRUMBLES = [
  "I'm not doing all your work for you.",
  "The bill only has five lines. These you fix on your own time.",
  "Call it a free sample. The next batch costs extra.",
  "Didn't charge for these. Don't make me regret it.",
];

function pick<T>(xs: readonly T[], seed = ""): T {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return xs[h % xs.length];
}

/** Prices are whole dollars: $1,900. */
const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
/** Keep model text from breaking a table cell or the layout. */
const cell = (s: string) => s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
/*
 * Model-written text is untrusted: a reviewed PR can steer it. Outside `code` spans, defuse
 * @mentions (a zero-width space after the @, so GitHub tags nobody) and HTML (so it can't open or
 * close <details>, hide the rest of the comment with <!--, or inject markup). Code spans are left
 * as they are: GitHub tags nobody inside them, and `i <= n` must stay readable.
 */
const CODE_SPAN = /(`[^`\n]+`)/;
const defuseMention = (s: string) => s.replace(/@(?=[A-Za-z0-9])/g, "@\u200B");
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Model text placed in markdown. */
const safe = (s: string) =>
  s.split(CODE_SPAN).map((part, i) => (i % 2 ? part : defuseMention(part.replace(/</g, "&lt;")))).join("");
/** Model text placed inside HTML (<summary>), where markdown doesn't run: escape all of it, code spans become <code>. */
const inHtml = (s: string) =>
  s
    .replace(/\r?\n/g, " ")
    .split(CODE_SPAN)
    .map((part, i) => (i % 2 ? `<code>${escapeHtml(part.slice(1, -1))}</code>` : defuseMention(escapeHtml(part))))
    .join("");
/** A code fence longer than any run of backticks in the snippet, so the snippet can't close it. */
const fenceFor = (code: string) => "`".repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map((run) => run.length + 1)));

const FENCE_LANG: Record<string, string> = {
  ts: "ts", tsx: "tsx", mts: "ts", cts: "ts", js: "js", jsx: "jsx", mjs: "js", cjs: "js", py: "python", go: "go",
  rb: "ruby", rs: "rust", java: "java", kt: "kotlin", cs: "csharp", php: "php", sh: "bash", sql: "sql", swift: "swift",
};
const fenceLang = (file: string) => FENCE_LANG[file.split(".").pop()?.toLowerCase() ?? ""] ?? "";

export function invoiceTotal(r: Review): number {
  return r.findings.reduce((sum, f) => sum + f.price, 0);
}

/**
 * Roadworthiness out of 5, from every finding (billed or not), never from the model: any critical = 1,
 * more than one major = 2, one major = 3, only minor = 4, clean = 5.
 */
export function roadworthiness(r: Review): number {
  const all = [...r.findings, ...r.alsoSpotted];
  const count = (s: Severity) => all.filter((f) => f.severity === s).length;
  if (count("critical")) return 1;
  if (count("major") > 1) return 2;
  if (count("major") === 1) return 3;
  if (count("minor")) return 4;
  return 5;
}

/**
 * Items from the previous bill that are fixed now: their category no longer shows up anywhere in this
 * review (billed or also spotted). Items already PAID stay PAID unless the bug is back.
 */
export function paidItems(previous: BillItem[], r: Review): BillItem[] {
  const present = new Set([...r.findings, ...r.alsoSpotted].map((f) => f.category));
  return previous.filter((b) => !present.has(b.category)).map((b) => ({ ...b, paid: true }));
}

/** The bill this comment records: what it charges now, plus what has been paid off. */
export function billFor(r: Review, headSha: string, paid: BillItem[]): BillItem[] {
  return [
    ...r.findings.map((f): BillItem => ({ category: f.category, severity: f.severity, locations: f.locations, price: f.price, sha: headSha })),
    ...paid,
  ];
}

export function formatComment(r: Review, ctx: FormatContext = {}): string {
  const head = ctx.headSha ?? "";
  const paid = paidItems(ctx.previousBill ?? [], r);
  const out: string[] = [COMMENT_MARKER];
  if (head) {
    out.push(`<!-- gruncle:sha=${head} -->`);
    out.push(`<!-- gruncle:bill=${Buffer.from(JSON.stringify(billFor(r, head, paid))).toString("base64")} -->`);
  }

  // 1. Header, commit line, verdict, what the PR does.
  const score = roadworthiness(r);
  out.push(`## ${ICON} Gruncle's Invoice — Roadworthiness: ${score}/5 ${gauge(score)}`, "");
  if (head) {
    const short = (sha: string) => `\`${sha.slice(0, 7)}\``;
    out.push(
      ctx.revisedFrom && ctx.revisedFrom !== head
        ? `<sub>Revised for commit ${short(head)}. Replaces the bill for ${short(ctx.revisedFrom)}; anything fixed since is off the books.</sub>`
        : `<sub>For commit ${short(head)}.</sub>`,
      "",
    );
  }
  // Section headings (like a summary comment's) so the eye can jump: What you did / The bill / The damage.
  out.push(`> ${cell(safe(r.verdict.trim()))}`, "", "### What you did", "", safe(r.summary.trim().replace(/\r?\n/g, " ")), "");

  if (ctx.truncated) {
    const t = ctx.truncated;
    const k = (n: number) => `${Math.round(n / 1000)}k`;
    out.push(
      `> [!WARNING]`,
      `> **Big diff surcharge waived, but only because I stopped reading.** Reviewed the first ${k(t.reviewedChars)} of ${k(t.totalChars)} characters; ` +
        `${t.skippedFiles} of ${t.totalFiles} changed files were not looked at.`,
      "",
    );
  }

  // Locations, grouped by file: `src/a.ts:23`, `:24`, `:33`.
  const where = (sha: string, locs: Location[]) =>
    !locs.length
      ? "—"
      : locs
          .map((l, i) => {
            const label = i > 0 && locs[i - 1].file === l.file ? `:${l.line}` : `${l.file}:${l.line}`;
            return ctx.link ? `[\`${cell(label)}\`](${ctx.link(sha, l.file, l.line)})` : `\`${cell(label)}\``;
          })
          .join(", ");
  const label = (c: Category) => CATEGORY_LABEL[c] ?? c;
  const repeat = (c: Category) => (ctx.repeatCategories?.has(c) ? ` ${REPEAT_TAG}` : "");

  // 2. The invoice: billed rows, then anything paid off since the last bill.
  out.push("### The bill", "");
  if (r.findings.length || paid.length) {
    out.push("| | # | Item | Where | Price |", "|:-:|--:|---|---|--:|");
    r.findings.forEach((f, i) =>
      out.push(`| ${SEVERITY_MARK[f.severity]} | ${i + 1} | **${label(f.category)}**${repeat(f.category)} | ${where(head, f.locations)} | ${usd(f.price)} |`),
    );
    for (const p of paid) out.push(`| ${PAID_MARK} | | ~~${label(p.category)}~~ | ~~${where(p.sha, p.locations)}~~ | ~~${usd(p.price)}~~ **PAID** |`);
    const paidOff = paid.reduce((s, p) => s + p.price, 0);
    out.push("", `**Total due: ${usd(invoiceTotal(r))}**` + (paid.length ? ` · ${usd(paidOff)} paid off since the last bill` : ""), "");
  }
  if (!r.findings.length) out.push("**No charge this time.** Don't get used to it.", "");

  // 3. Line items, collapsed: headline grumble visible, explanation and fix inside.
  if (r.findings.length) out.push("### The damage", "");
  r.findings.forEach((f, i) => {
    out.push(
      "<details>",
      `<summary>${SEVERITY_MARK[f.severity]} <b>${i + 1}. ${inHtml(label(f.category))}</b> — ${inHtml(f.grumble.trim())}</summary>`,
      "",
      ...(f.locations.length ? [`📍 ${where(head, f.locations)}`, ""] : []),
      `**What's wrong:** ${safe(f.problem.trim())}`,
      "",
    );
    if (f.fix) {
      const fence = fenceFor(f.fix);
      out.push("**The fix:**", "", fence + fenceLang(f.locations[0]?.file ?? ""), f.fix, fence, "");
    }
    out.push("</details>", "");
  });

  // 4. Also spotted, collapsed.
  if (r.alsoSpotted.length) {
    out.push("<details>", `<summary>Also spotted, not billed (${r.alsoSpotted.length})</summary>`, "");
    for (const f of r.alsoSpotted) out.push(`- ${SEVERITY_MARK[f.severity]} **${label(f.category)}** · ${where(head, f.locations)}`);
    out.push("", pick(UNBILLED_GRUMBLES, head), "", "</details>", "");
  }

  // 5. The ledger, collapsed.
  const ledger = Object.entries(ctx.ledger ?? {}).sort(([a, x], [b, y]) => y.count - x.count || a.localeCompare(b));
  if (ledger.length) {
    out.push("<details>", "<summary>Gruncle's ledger</summary>", "", "| Offense | Times caught | Last seen |", "|---|--:|--:|");
    for (const [c, g] of ledger) out.push(`| ${label(c as Category)} | ${g.count} | #${g.lastPr} |`);
    out.push("", "</details>", "");
  }

  out.push("---", "", "<sub>Payment accepted in fixed bugs. Gruncle is an automated reviewer; he means well.</sub>");
  return out.join("\n");
}

/**
 * Lines a reader sees before expanding anything: rendered, non-blank lines outside <details> bodies
 * (each collapsed block counts as its one summary line). Hidden comments and table separators don't count.
 */
export function visibleLines(body: string): number {
  let n = 0;
  let depth = 0;
  for (const raw of body.split("\n")) {
    const line = raw.trim();
    if (line === "<details>") {
      depth++;
      continue;
    }
    if (line === "</details>") {
      depth--;
      continue;
    }
    if (line.startsWith("<summary>") && depth === 1) n++;
    else if (depth === 0 && line && !line.startsWith("<!--") && !/^\|[-:| ]+\|$/.test(line)) n++;
  }
  return n;
}
