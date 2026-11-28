// One review run: fetch the PR, skip if this head SHA was already reviewed, review with the grudge
// list, post the comment (or revise Gruncle's existing one: one comment per PR), then record the SHA
// and update the grudges.
import { billFromComment, COMMENT_MARKER, formatComment, invoiceTotal, roadworthiness, shaFromComment } from "./format.ts";
import { authorAllowed, MAX_DIFF_CHARS, bigDiffNote, findComment, getPr, getPrDiff, lineLink, upsertComment, type ExistingComment, type PrRef } from "./github.ts";
import { buildContext, type ReviewContext } from "./context.ts";
import { enforcePrices, review, type Review } from "./review.ts";
import { getGrudges, grudgeNote, lastReviewedSha, logEvent, logReview, markReviewed, priorGrudges, recordGrudges, withReview } from "./store.ts";

export type RunResult =
  | { status: "skipped"; reason: string; headSha: string }
  | { status: "posted" | "revised"; commentUrl: string; headSha: string; findings: number; total: number; repeats: string[] };

export interface PreparedReview {
  review: Review;
  body: string;
  /** Gruncle's existing comment on the PR, which this one replaces. */
  existing?: ExistingComment;
  repeats: string[];
  context: ReviewContext;
}

/** Everything up to posting: diff, model review, prices, and the comment body. Posts nothing. */
export async function prepareReview(pr: PrRef, sha: string): Promise<PreparedReview> {
  const d = await getPrDiff(pr);
  const all = await getGrudges(pr);
  const grudges = priorGrudges(all, pr);
  const notes = [grudgeNote(grudges), bigDiffNote(d)].filter((n): n is string => !!n);
  // Context gets whatever the diff leaves of the size budget: it is dropped before the diff is.
  const context = await buildContext(pr, sha, d.files, Math.max(0, MAX_DIFF_CHARS - d.diff.length));
  const raw = await review({ diff: d.diff, notes, context: context.text });
  const repeats = [...new Set(raw.findings.map((f) => f.category).filter((c) => c in grudges))];
  const r = enforcePrices(raw, new Set(repeats));
  const existing = await findComment(pr, COMMENT_MARKER);
  const body = formatComment(r, {
    headSha: sha,
    revisedFrom: existing ? shaFromComment(existing.body) : undefined,
    previousBill: existing ? billFromComment(existing.body) : [],
    ledger: withReview(all, pr.number, [...r.findings, ...r.alsoSpotted].map((f) => f.category)),
    link: lineLink(pr),
    repeatCategories: new Set(repeats),
    truncated: d.truncated
      ? { reviewedChars: d.diff.length, totalChars: d.totalChars, skippedFiles: d.skippedFiles.length, totalFiles: d.files.length }
      : undefined,
  });
  return { review: r, body, existing, repeats, context };
}

/** PR+SHA pairs queued or being reviewed, so two deliveries of the same commit don't both run. */
const inFlight = new Set<string>();
/** Per-PR queue: one review at a time per PR, so two can't both post a first comment, and an older
 * commit's review can't finish last and overwrite a newer bill. */
const prQueues = new Map<string, Promise<unknown>>();

function oneAtATime<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const next = (prQueues.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  prQueues.set(key, next);
  void next.finally(() => prQueues.get(key) === next && prQueues.delete(key)).catch(() => {});
  return next;
}

export async function reviewPullRequest(pr: PrRef, headSha?: string): Promise<RunResult> {
  const sha = headSha ?? (await getPr(pr)).headSha;
  const prKey = `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
  const key = `${prKey}@${sha}`;
  if ((await lastReviewedSha(pr)) === sha) return { status: "skipped", reason: "already reviewed this SHA", headSha: sha };
  if (inFlight.has(key)) return { status: "skipped", reason: "review already in progress", headSha: sha };
  inFlight.add(key);
  try {
    return await oneAtATime(prKey, async (): Promise<RunResult> => {
      // While this waited its turn, the review ahead may have covered it, or newer commits may have landed.
      if ((await lastReviewedSha(pr)) === sha) return { status: "skipped", reason: "already reviewed this SHA", headSha: sha };
      const info = await getPr(pr);
      if (!(await authorAllowed(info.author))) {
        const reason = `author @${info.author} is not on GRUNCLE_ALLOWED_AUTHORS`;
        await logEvent(`ignored ${prKey}@${sha.slice(0, 7)}: ${reason}`);
        return { status: "skipped", reason, headSha: sha };
      }
      const superseded = async () => (await getPr(pr)).headSha !== sha;
      if (info.headSha !== sha) return { status: "skipped", reason: "superseded by a newer commit", headSha: sha };
      const started = Date.now();
      const { review: r, body, existing, repeats } = await prepareReview(pr, sha);
      // Checked again just before posting: a push during the review means a newer review is coming
      // (its webhook, or the catch-up), and this bill would already be stale.
      if (await superseded()) return { status: "skipped", reason: "superseded by a newer commit", headSha: sha };
      const commentUrl = await upsertComment(pr, body, existing?.id);
      // Record after posting, so a failed post can be retried.
      await markReviewed(pr, sha);
      // Unbilled bugs are still mistakes: they count toward grudges too.
      await recordGrudges(pr, [...r.findings, ...r.alsoSpotted].map((f) => f.category));
      await logReview({
        at: new Date().toISOString(),
        pr: prKey,
        sha,
        status: existing ? "revised" : "posted",
        score: roadworthiness(r),
        findings: r.findings.length + r.alsoSpotted.length,
        total: invoiceTotal(r),
        provider: r.usage?.provider,
        model: r.usage?.model,
        inputTokens: r.usage?.inputTokens,
        outputTokens: r.usage?.outputTokens,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        url: commentUrl,
      });
      return { status: existing ? "revised" : "posted", commentUrl, headSha: sha, findings: r.findings.length, total: invoiceTotal(r), repeats };
    });
  } finally {
    inFlight.delete(key);
  }
}
