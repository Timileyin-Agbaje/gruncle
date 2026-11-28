// Review a real PR exactly as the service would (grudges, price caps, formatting) and print the
// comment it would post. Posts nothing and changes no state.
// Usage: npm run pr-check -- owner/repo#123 [maxChars]
import { formatComment, invoiceTotal } from "../src/format.ts";
import { bigDiffNote, getPr, getPrDiff, lineUrl, parsePrRef } from "../src/github.ts";
import { enforcePrices, review, type Finding } from "../src/review.ts";
import { getGrudges, grudgeNote, priorGrudges } from "../src/store.ts";

const [ref, max] = process.argv.slice(2);
if (!ref) throw new Error("usage: pr-check owner/repo#123 [maxChars]");
const pr = parsePrRef(ref);
const { headSha } = await getPr(pr);
const d = await getPrDiff(pr, max ? Number(max) : undefined);
const grudges = priorGrudges(await getGrudges(pr), pr);
const notes = [grudgeNote(grudges), bigDiffNote(d)].filter((n): n is string => !!n);
const raw = await review({ diff: d.diff, notes });
const repeats = new Set<string>(raw.findings.map((f) => f.category).filter((c) => c in grudges));
const r = enforcePrices(raw, repeats);

const where = (f: Finding) => f.locations.map((l) => `L${l.line}`).join(",");
console.log(
  `${ref}@${headSha.slice(0, 7)}: ${d.files.length} files, diff ${d.totalChars} chars` +
    (d.truncated ? ` (truncated to ${d.diff.length})` : ""),
);
console.log(`billed: ${r.findings.map((f) => `${f.category}/${f.severity}@${where(f)} $${f.price}`).join("  ") || "none"}  total $${invoiceTotal(r)}`);
console.log(`also spotted: ${r.alsoSpotted.map((f) => `${f.category}/${f.severity}@${where(f)}`).join("  ") || "none"}\n`);
console.log(
  formatComment(r, {
    headSha,
    lineUrl: lineUrl(pr, headSha),
    repeatCategories: repeats,
    truncated: d.truncated
      ? { reviewedChars: d.diff.length, totalChars: d.totalChars, skippedFiles: d.skippedFiles.length, totalFiles: d.files.length }
      : undefined,
  }).replace(/\]\(https:\/\/github\.com[^)]*\)/g, "]"), // drop link targets for readability
);
