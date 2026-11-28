// Turn a Review into one markdown PR comment with an itemized invoice. The total is computed here,
// never taken from the model.
import type { Finding, Location, Review } from "./review.ts";

export interface FormatContext {
  /** Builds a link to a file line in the PR head, if known. */
  lineUrl?: (file: string, line: number) => string;
  /** Set when the diff was cut by the size limit. */
  truncated?: { reviewedChars: number; totalChars: number; skippedFiles: number; totalFiles: number };
  /** Categories that are repeat offenses (from the grudge file), for the invoice label. */
  repeatCategories?: Set<string>;
  /** Hidden marker so a comment can be traced back to the commit it reviewed. */
  headSha?: string;
  /** Head SHA of the earlier review this comment replaces, when the PR got new commits. */
  revisedFrom?: string;
}

export const COMMENT_MARKER = "<!-- gruncle -->";

/** The head SHA recorded in an earlier Gruncle comment, if any. */
export function shaFromComment(body: string): string | undefined {
  return /<!-- gruncle:sha=([0-9a-f]{7,40}) -->/.exec(body)?.[1];
}

const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
/** Keep model text from breaking a table cell or the layout. */
const cell = (s: string) => s.replace(/\r?\n/g, " ").replace(/\|/g, "\\|");
const quote = (s: string) => s.trim().split(/\r?\n/).map((l) => `> ${l}`).join("\n");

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

export function invoiceTotal(r: Review): number {
  return r.findings.reduce((sum, f) => sum + f.price, 0);
}

export function formatComment(r: Review, ctx: FormatContext = {}): string {
  const out: string[] = [COMMENT_MARKER];
  if (ctx.headSha) out.push(`<!-- gruncle:sha=${ctx.headSha} -->`);
  out.push("## Gruncle's Invoice", "");
  if (ctx.headSha) {
    const short = (sha: string) => `\`${sha.slice(0, 7)}\``;
    out.push(
      ctx.revisedFrom && ctx.revisedFrom !== ctx.headSha
        ? `<sub>Revised for commit ${short(ctx.headSha)}. Replaces the bill for ${short(ctx.revisedFrom)}; anything fixed since is off the books.</sub>`
        : `<sub>For commit ${short(ctx.headSha)}.</sub>`,
      "",
    );
  }
  out.push(quote(r.opener), "");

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

  const at = (l: Location) => {
    const label = `${l.file}:${l.line}`;
    return ctx.lineUrl ? `[\`${cell(label)}\`](${ctx.lineUrl(l.file, l.line)})` : `\`${cell(label)}\``;
  };
  const where = (f: Finding) => f.locations.map(at).join(", ");
  const item = (f: Finding) => (ctx.repeatCategories?.has(f.category) ? `${f.category} (repeat offense)` : f.category);

  if (r.findings.length === 0) {
    out.push("**No charge this time.** Don't get used to it.", "");
  } else {
    out.push("| # | Item | Where | Severity | Price |", "|---:|---|---|---|---:|");
    r.findings.forEach((f, i) => out.push(`| ${i + 1} | ${cell(item(f))} | ${where(f)} | ${f.severity} | ${usd(f.price)} |`));
    out.push(`| | | | **Total due** | **${usd(invoiceTotal(r))}** |`, "");

    out.push("### Line items", "");
    r.findings.forEach((f, i) => {
      out.push(`**${i + 1}. ${item(f)}** at ${where(f)}`, "", f.grumble.trim(), "", `<sub>${cell(f.problem)}</sub>`, "");
    });
  }

  if (r.alsoSpotted.length) {
    out.push("### Also spotted, not billed", "");
    for (const f of r.alsoSpotted) out.push(`- ${f.category} at ${where(f)}`);
    out.push("", pick(UNBILLED_GRUMBLES, ctx.headSha), "");
  }

  out.push("---", "", `**Verdict:** ${r.verdict.trim()}`, "", "<sub>Payment accepted in fixed bugs. Gruncle is an automated reviewer; he means well.</sub>");
  return out.join("\n");
}
