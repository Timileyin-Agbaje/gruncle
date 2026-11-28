// Ask the model for a review of a diff. JSON-only output (structured outputs), then validated here.
import { readFileSync } from "node:fs";
import { fetchRetry, gateway } from "./gateway.ts";

export const CATEGORIES = [
  "missing-await", "error-handling", "secrets", "null-access", "off-by-one", "injection", "other",
] as const;
export type Category = (typeof CATEGORIES)[number];
export const SEVERITIES = ["critical", "major", "minor"] as const;
export type Severity = (typeof SEVERITIES)[number];
/** Categories that are never dropped by the 5-finding cap. */
const ALWAYS_KEEP: ReadonlySet<Category> = new Set(["secrets", "null-access", "injection"]);
const MAX_FINDINGS = 5;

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

export interface Finding {
  file: string;
  line: number;
  severity: Severity;
  category: Category;
  problem: string;
  grumble: string;
  price: number;
}
export interface Review {
  opener: string;
  findings: Finding[];
  verdict: string;
}
export interface ReviewInput {
  diff: string;
  /** Extra context for the model, e.g. "diff was truncated" or the grudge list. */
  notes?: string[];
}

const SYSTEM = readFileSync(new URL("../prompts/gruncle.md", import.meta.url), "utf8");

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["opener", "findings", "verdict"],
  properties: {
    opener: { type: "string" },
    verdict: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "line", "severity", "category", "problem", "grumble", "price"],
        properties: {
          file: { type: "string" },
          line: { type: "integer" },
          severity: { type: "string", enum: [...SEVERITIES] },
          category: { type: "string", enum: [...CATEGORIES] },
          problem: { type: "string" },
          grumble: { type: "string" },
          price: { type: "integer" },
        },
      },
    },
  },
} as const;

export async function review(input: ReviewInput): Promise<Review> {
  const model = process.env.REVIEW_MODEL;
  if (!model) throw new Error("REVIEW_MODEL is not set");
  const { anthropic } = await gateway();

  const parts = [
    ...(input.notes ?? []),
    "Here is the pull request diff. Each added or context line is prefixed with its line number in the new file (e.g. `L42 +`); removed lines have no number.",
    "<diff>",
    numberDiff(input.diff),
    "</diff>",
  ];
  // A model call has no side effects, so it is safe to retry.
  const res = await fetchRetry(`${anthropic}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content: parts.join("\n") }],
    }),
  });
  if (!res.ok) throw new Error(`review: model call failed ${res.status}: ${(await res.text()).slice(0, 500)}`);
  const msg = (await res.json()) as {
    stop_reason: string;
    content: { type: string; text?: string }[];
  };
  if (msg.stop_reason === "refusal") throw new Error("review: model refused the request");
  if (msg.stop_reason === "max_tokens") throw new Error("review: model output was cut off (max_tokens)");
  const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`review: model did not return JSON: ${text.slice(0, 200)}`);
  }
  return capFindings(validate(raw));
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

function validate(raw: unknown): Review {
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
    if (!Number.isInteger(o.line) || (o.line as number) < 0) fail(`findings[${i}].line must be a non-negative integer`);
    if (!Number.isInteger(o.price) || (o.price as number) < 0) fail(`findings[${i}].price must be a non-negative integer`);
    if (!SEVERITIES.includes(o.severity as Severity)) fail(`findings[${i}].severity invalid: ${o.severity}`);
    if (!CATEGORIES.includes(o.category as Category)) fail(`findings[${i}].category invalid: ${o.category}`);
    return {
      file: str(o.file, `findings[${i}].file`),
      line: o.line as number,
      severity: o.severity as Severity,
      category: o.category as Category,
      problem: str(o.problem, `findings[${i}].problem`),
      grumble: str(o.grumble, `findings[${i}].grumble`),
      price: o.price as number,
    };
  });
  return { opener: str(r.opener, "opener"), findings, verdict: str(r.verdict, "verdict") };
}

/** Enforce the cap in code too: max 5, but secrets/null-access/injection always stay. */
function capFindings(r: Review): Review {
  if (r.findings.length <= MAX_FINDINGS) return r;
  const rank = (f: Finding) => SEVERITIES.indexOf(f.severity);
  const keep = r.findings.filter((f) => ALWAYS_KEEP.has(f.category));
  const rest = r.findings.filter((f) => !ALWAYS_KEEP.has(f.category)).sort((a, b) => rank(a) - rank(b));
  const kept = new Set([...keep, ...rest.slice(0, Math.max(0, MAX_FINDINGS - keep.length))]);
  return { ...r, findings: r.findings.filter((f) => kept.has(f)) };
}
