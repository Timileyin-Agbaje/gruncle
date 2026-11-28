// One review run: fetch the PR, review it, format the invoice, post one comment.
import { formatComment, invoiceTotal } from "./format.ts";
import { bigDiffNote, getPr, getPrDiff, lineUrl, postComment, type PrRef } from "./github.ts";
import { review } from "./review.ts";

export interface RunResult {
  commentUrl: string;
  headSha: string;
  findings: number;
  total: number;
}

export async function reviewPullRequest(pr: PrRef): Promise<RunResult> {
  const info = await getPr(pr);
  const d = await getPrDiff(pr);
  const note = bigDiffNote(d);
  const r = await review({ diff: d.diff, notes: note ? [note] : [] });
  const body = formatComment(r, {
    headSha: info.headSha,
    lineUrl: lineUrl(pr, info.headSha),
    truncated: d.truncated
      ? { reviewedChars: d.diff.length, totalChars: d.totalChars, skippedFiles: d.skippedFiles.length, totalFiles: d.files.length }
      : undefined,
  });
  const commentUrl = await postComment(pr, body);
  return { commentUrl, headSha: info.headSha, findings: r.findings.length, total: invoiceTotal(r) };
}
