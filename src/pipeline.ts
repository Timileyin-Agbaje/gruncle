// One review run: fetch the PR, skip if this head SHA was already reviewed, review with the grudge
// list, post one comment, then record the SHA and update the grudges.
import { formatComment, invoiceTotal } from "./format.ts";
import { bigDiffNote, getPr, getPrDiff, lineUrl, postComment, type PrRef } from "./github.ts";
import { review } from "./review.ts";
import { getGrudges, grudgeNote, lastReviewedSha, markReviewed, priorGrudges, recordGrudges } from "./store.ts";

export type RunResult =
  | { status: "skipped"; reason: string; headSha: string }
  | { status: "posted"; commentUrl: string; headSha: string; findings: number; total: number; repeats: string[] };

/** PR+SHA pairs being reviewed right now, so two webhook deliveries can't race. */
const inFlight = new Set<string>();

export async function reviewPullRequest(pr: PrRef, headSha?: string): Promise<RunResult> {
  const sha = headSha ?? (await getPr(pr)).headSha;
  const key = `${pr.owner}/${pr.repo}#${pr.number}@${sha}`.toLowerCase();
  if ((await lastReviewedSha(pr)) === sha) return { status: "skipped", reason: "already reviewed this SHA", headSha: sha };
  if (inFlight.has(key)) return { status: "skipped", reason: "review already in progress", headSha: sha };
  inFlight.add(key);
  try {
    const d = await getPrDiff(pr);
    const grudges = priorGrudges(await getGrudges(pr), pr);
    const notes = [grudgeNote(grudges), bigDiffNote(d)].filter((n): n is string => !!n);
    const r = await review({ diff: d.diff, notes });
    const repeats = [...new Set(r.findings.map((f) => f.category).filter((c) => c in grudges))];
    const body = formatComment(r, {
      headSha: sha,
      lineUrl: lineUrl(pr, sha),
      repeatCategories: new Set(repeats),
      truncated: d.truncated
        ? { reviewedChars: d.diff.length, totalChars: d.totalChars, skippedFiles: d.skippedFiles.length, totalFiles: d.files.length }
        : undefined,
    });
    const commentUrl = await postComment(pr, body);
    // Record after posting, so a failed post can be retried.
    await markReviewed(pr, sha);
    await recordGrudges(pr, r.findings.map((f) => f.category));
    return { status: "posted", commentUrl, headSha: sha, findings: r.findings.length, total: invoiceTotal(r), repeats };
  } finally {
    inFlight.delete(key);
  }
}
