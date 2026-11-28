// Review a real PR exactly as the service would (grudges, prices, revisions, ledger) and print the
// comment it would post. Posts nothing and changes no state.
// Usage: npm run pr-check -- owner/repo#123
import { invoiceTotal, roadworthiness, visibleLines } from "../src/format.ts";
import { getPr, parsePrRef } from "../src/github.ts";
import { prepareReview } from "../src/pipeline.ts";
import type { Finding } from "../src/review.ts";

const ref = process.argv[2];
if (!ref) throw new Error("usage: pr-check owner/repo#123");
const pr = parsePrRef(ref);
const { headSha } = await getPr(pr);
const { review: r, body, existing, context } = await prepareReview(pr, headSha);

const where = (f: Finding) => f.locations.map((l) => `L${l.line}`).join(",");
console.log(`${ref}@${headSha.slice(0, 7)}${existing ? " (would revise the existing comment)" : ""}`);
console.log(`roadworthiness ${roadworthiness(r)}/5 · billed: ${r.findings.map((f) => `${f.category}/${f.severity}@${where(f)} $${f.price}`).join("  ") || "none"} · total $${invoiceTotal(r)}`);
console.log(`also spotted: ${r.alsoSpotted.map((f) => `${f.category}/${f.severity}@${where(f)}`).join("  ") || "none"}`);
console.log(`tokens: ${r.usage?.inputTokens} in, ${r.usage?.outputTokens} out (${r.usage?.provider}/${r.usage?.model})`);
console.log(`context: full ${context.fullFiles.join(", ") || "none"} · signatures ${context.signatureFiles.join(", ") || "none"}${context.dropped.length ? ` · dropped ${context.dropped.join("; ")}` : ""}`);
console.log(`visible before expanding: ${visibleLines(body)} lines\n`);
console.log("=".repeat(30) + " comment " + "=".repeat(30));
console.log(body);
