// Issue 4 check: fetch a real PR's diff and files through the gateway and review it (nothing is posted).
// Usage: npm run pr-check -- owner/repo#123 [maxChars]
import { bigDiffNote, getPrDiff, parsePrRef } from "../src/github.ts";
import { review } from "../src/review.ts";

const [ref, max] = process.argv.slice(2);
if (!ref) throw new Error("usage: pr-check owner/repo#123 [maxChars]");
const pr = parsePrRef(ref);
const d = await getPrDiff(pr, max ? Number(max) : undefined);
console.log(
  `${ref}: ${d.files.length} files, diff ${d.totalChars} chars, reviewing ${d.diff.length}` +
    (d.truncated ? ` (TRUNCATED, ${d.skippedFiles.length} files skipped)` : ""),
);
const note = bigDiffNote(d);
const r = await review({ diff: d.diff, notes: note ? [note] : [] });
console.log(JSON.stringify(r, null, 2));
