// Ask the model for a review of a diff. JSON-only output (structured outputs), then validated here.
import { readFileSync } from "node:fs";
import { model, parseModelJson, type Model } from "./model.ts";
import { logEvent } from "./store.ts";

export const CATEGORIES = [
  "missing-await", "error-handling", "secrets", "null-access", "off-by-one", "injection", "other",
] as const;
export type Category = (typeof CATEGORIES)[number];
export const SEVERITIES = ["critical", "major", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** Categories billed before any other, whatever their severity. */
const MUST_KEEP: readonly Category[] = ["secrets", "injection", "null-access"];
/** Line items on the bill. One category is one line item; the rest go to "Also spotted, not billed". */
export const MAX_LINE_ITEMS = 5;
/** Longest fix snippet kept; the rest is cut with a marker. */
const MAX_FIX_LINES = 6;

/** Price range per severity, in whole dollars (matches prompts/gruncle.md). */
export const PRICE_RANGE: Record<Severity, [number, number]> = {
  critical: [150, 400],
  major: [60, 150],
  minor: [15, 60],
};
/** A repeat offense costs this many times the normal range, never more. */
export const REPEAT_MULTIPLIER = 2;

/**
 * Keep prices on the rate card: clamp each to its severity's range, or to the range times
 * REPEAT_MULTIPLIER for a repeat offense. The model picks the price; this caps it.
 */
export function enforcePrices(r: Review, repeatCategories: ReadonlySet<string>): Review {
  return {
    ...r,
    findings: r.findings.map((f) => {
      const m = repeatCategories.has(f.category) ? REPEAT_MULTIPLIER : 1;
      const [lo, hi] = PRICE_RANGE[f.severity];
      return { ...f, price: Math.min(Math.max(f.price, lo * m), hi * m) };
    }),
  };
}

export interface Location {
  file: string;
  line: number;
}
/** One line item: every occurrence of one category. */
export interface Finding {
  category: Category;
  severity: Severity;
  locations: Location[];
  problem: string;
  /** One sentence in Gruncle's voice: the line item's headline. */
  grumble: string;
  /** Corrected code, a few lines at most (MAX_FIX_LINES); "" when no snippet makes sense. */
  fix: string;
  price: number;
}
export interface ReviewUsage {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
}
export interface Review {
  /** Which model wrote it and what it cost, when known. */
  usage?: ReviewUsage;
  /** "What you did": what the PR changes, in Gruncle's voice. */
  summary: string;
  /** Billed line items, at most MAX_LINE_ITEMS. */
  findings: Finding[];
  /** Real bugs that did not fit on the bill. Listed, never silently dropped. */
  alsoSpotted: Finding[];
  verdict: string;
}
export interface ReviewInput {
  diff: string;
  /** Extra context for the model, e.g. "diff was truncated" or the grudge list. */
  notes?: string[];
  /** Which model to use (default: the configured one). */
  model?: Model;
  /** Read-only context: full changed files and imported signatures (src/context.ts). */
  context?: string;
}

// The prompt gets its limits from here, so the prompt and the code can't disagree.
const SYSTEM = readFileSync(new URL("../prompts/gruncle.md", import.meta.url), "utf8").replaceAll("{{MAX_FIX_LINES}}", String(MAX_FIX_LINES));
if (SYSTEM.includes("{{")) throw new Error("prompts/gruncle.md has an unfilled {{placeholder}}");

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "findings", "verdict"],
  properties: {
    summary: { type: "string" },
    verdict: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "severity", "locations", "problem", "grumble", "fix", "price"],
        properties: {
          locations: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["file", "line"],
              properties: { file: { type: "string" }, line: { type: "integer" } },
            },
          },
          severity: { type: "string", enum: [...SEVERITIES] },
          category: { type: "string", enum: [...CATEGORIES] },
          problem: { type: "string" },
          grumble: { type: "string" },
          fix: { type: "string" },
          price: { type: "integer" },
        },
      },
    },
  },
} as const;

export async function review(input: ReviewInput): Promise<Review> {
  const m = input.model ?? (await model());
  const parts = [
    ...(input.notes ?? []),
    ...(input.context ? [input.context] : []),
    "Here is the pull request diff. Each added or context line is prefixed with its line number in the new file (e.g. `L42 +`); removed lines have no number.",
    "<diff>",
    numberDiff(input.diff),
    "</diff>",
  ];
  const user = parts.join("\n");
  const label = `${m.provider}/${m.model}`;
  const usage = { provider: m.provider, model: m.model, inputTokens: 0, outputTokens: 0 };

  // A bill whose every line item lost its location (seen once on gruncle-test#79: all three findings
  // came back without usable locations) points nowhere, so ask once more before posting it.
  for (let attempt = 1; ; attempt++) {
    let c;
    try {
      c = await m.complete(SYSTEM, user, { name: "gruncle_review", schema: SCHEMA });
    } catch (err) {
      throw new Error(`review: ${label}: ${err instanceof Error ? err.message : err}`);
    }
    usage.inputTokens += c.inputTokens;
    usage.outputTokens += c.outputTokens;
    let raw: unknown;
    try {
      raw = parseModelJson(c.text);
    } catch {
      throw new Error(`review: ${label} did not return JSON: ${c.text.slice(0, 200)}`);
    }
    const dropped: string[] = [];
    const r = fillBill(mergeByCategory(validate(raw, dropped)));
    if (dropped.length) await logEvent(`locations dropped (${label}, attempt ${attempt}): ${dropped.join("; ").slice(0, 1500)}`);
    const nowhere = r.findings.length > 0 && r.findings.every((f) => f.locations.length === 0);
    if (nowhere && attempt === 1) {
      await logEvent(`no billed finding has a location (${label}); retrying the review once`);
      continue;
    }
    if (nowhere) await logEvent(`no billed finding has a location after a retry (${label}); posting without locations`);
    return { ...r, usage };
  }
}

/** Prefix each new-side line of a unified diff with its new-file line number. */
export function numberDiff(diff: string): string {
  let next = 0;
  return diff
    .split("\n")
    .map((line) => {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        next = Number(hunk[1]);
        return line;
      }
      if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git")) return line;
      if (line.startsWith("+") || line.startsWith(" ")) return `L${next++} ${line}`;
      if (line.startsWith("-")) return `     ${line}`;
      return line;
    })
    .join("\n");
}

type Draft = { summary: string; findings: Finding[]; verdict: string };

/** Trim a fix snippet: drop stray code fences and blank edges, cap at MAX_FIX_LINES. */
function cleanFix(v: unknown): string {
  if (typeof v !== "string") return "";
  const lines = v.replace(/^\s*```[\w-]*\n?|\n?```\s*$/g, "").replace(/^\n+|\s+$/g, "").split("\n");
  return lines.length > MAX_FIX_LINES ? [...lines.slice(0, MAX_FIX_LINES), "// …"].join("\n") : lines.join("\n");
}

/** Shape-check the model's JSON. Locations that can't be used are dropped and described in `dropped`. */
function validate(raw: unknown, dropped: string[] = []): Draft {
  const fail = (why: string): never => {
    throw new Error(`review: bad shape: ${why}`);
  };
  const str = (v: unknown, name: string): string => (typeof v === "string" && v.trim() ? v.trim() : fail(`${name} must be a non-empty string`));
  if (!raw || typeof raw !== "object") fail("not an object");
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.findings)) fail("findings must be an array");
  const findings = (r.findings as unknown[]).map((f, i): Finding => {
    if (!f || typeof f !== "object") fail(`findings[${i}] not an object`);
    const o = f as Record<string, unknown>;
    if (!Number.isInteger(o.price) || (o.price as number) < 0) fail(`findings[${i}].price must be a non-negative integer`);
    if (!SEVERITIES.includes(o.severity as Severity)) fail(`findings[${i}].severity invalid: ${o.severity}`);
    if (!CATEGORIES.includes(o.category as Category)) fail(`findings[${i}].category invalid: ${o.category}`);
    // A bad or missing location is dropped, not fatal: one sloppy location must not lose the whole
    // review (it did once: a finding came back with locations: []). The finding itself is kept, and
    // what the model actually sent is reported, so the cause can be seen in events.log.
    const what = String(o.category);
    if (!Array.isArray(o.locations)) dropped.push(`${what}: locations=${JSON.stringify(o.locations) ?? "missing"}`);
    else if (o.locations.length === 0) dropped.push(`${what}: locations=[]`);
    const locations = (Array.isArray(o.locations) ? (o.locations as unknown[]) : []).flatMap((l): Location[] => {
      const loc = (l ?? {}) as Record<string, unknown>;
      const ok = Number.isInteger(loc.line) && (loc.line as number) >= 0 && typeof loc.file === "string" && loc.file.trim();
      if (!ok) dropped.push(`${what}: ${JSON.stringify(l)?.slice(0, 200)}`);
      return ok ? [{ file: (loc.file as string).trim(), line: loc.line as number }] : [];
    });
    return {
      category: o.category as Category,
      severity: o.severity as Severity,
      locations,
      problem: str(o.problem, `findings[${i}].problem`),
      grumble: str(o.grumble, `findings[${i}].grumble`),
      fix: cleanFix(o.fix),
      price: o.price as number,
    };
  });
  return { summary: str(r.summary, "summary"), findings, verdict: str(r.verdict, "verdict") };
}

const severityRank = (f: Finding) => SEVERITIES.indexOf(f.severity);

/**
 * One line item per category. The prompt asks for this; if the model still splits a category, merge
 * it here: all locations (deduplicated, in file/line order), the most severe entry's severity, price
 * and grumble, and every distinct problem sentence.
 */
function mergeByCategory(d: Draft): Draft {
  const groups = new Map<Category, Finding[]>();
  for (const f of d.findings) groups.set(f.category, [...(groups.get(f.category) ?? []), f]);
  const findings = [...groups.values()].map((group): Finding => {
    if (group.length === 1) return group[0];
    const lead = [...group].sort((a, b) => severityRank(a) - severityRank(b) || b.price - a.price)[0];
    const seen = new Set<string>();
    const locations = group
      .flatMap((f) => f.locations)
      .filter((l) => !seen.has(`${l.file}:${l.line}`) && seen.add(`${l.file}:${l.line}`))
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    const problems = [lead, ...group.filter((f) => f !== lead)].map((f) => f.problem);
    return { ...lead, locations, problem: [...new Set(problems)].join(" ") };
  });
  return { ...d, findings };
}

/**
 * Fill the bill: must-keep categories (secrets, injection, null-access) first, then the rest by
 * severity, up to MAX_LINE_ITEMS. Anything past that goes to alsoSpotted, never dropped.
 * The bill is shown most severe first.
 */
function fillBill(d: Draft): Review {
  const mustKeep = (f: Finding) => (MUST_KEEP.includes(f.category) ? 0 : 1);
  const order = [...d.findings].sort((a, b) => mustKeep(a) - mustKeep(b) || severityRank(a) - severityRank(b));
  const billed = order.slice(0, MAX_LINE_ITEMS).sort((a, b) => severityRank(a) - severityRank(b) || mustKeep(a) - mustKeep(b));
  const alsoSpotted = order.slice(MAX_LINE_ITEMS).sort((a, b) => severityRank(a) - severityRank(b));
  return { summary: d.summary, findings: billed, alsoSpotted, verdict: d.verdict };
}
