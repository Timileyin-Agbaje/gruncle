# Gruncle: where it stands

Gruncle is a code review bot that plays a grumpy American great-uncle. When a pull request opens on a repo with his webhook, he posts one comment that names real bugs in his voice, as an itemized invoice. He remembers past mistakes per repo and charges double for repeats. He runs as a service on the `gruncle` Sprite, and every GitHub and Anthropic call goes through the Sprites gateway, with no API keys anywhere.

- **Code:** https://github.com/Timileyin-Agbaje/gruncle (public, 12 commits)
- **Test repo:** https://github.com/Timileyin-Agbaje/gruncle-test (public, with a webhook to Gruncle)
- **Service:** https://gruncle-b622f.sprites.app (public URL, only `/health` is open)
- **Latest checkpoint:** v16

## How a review works

1. GitHub sends a pull request event (opened, reopened, or a new commit pushed). Gruncle checks the signature against `WEBHOOK_SECRET`, replies 202 straight away, and holds the Sprite awake while he works.
2. If he has already reviewed that exact commit, he stops.
3. He fetches the diff. Anything over 60k characters is cut, and he complains about the size.
4. He sends the diff to `claude-sonnet-5-5` with his prompt and the repo's grudges. He gets back JSON, which is validated. Each diff line is labeled with its line number, so he reports exact lines.
5. Prices are held to the severity's range, doubled for a repeat offense. The total is computed in code.
6. He posts the comment, or edits his existing one if the PR got new commits, so there's always one comment per PR.
7. He records the commit as reviewed and updates the grudges.

A review usually lands **about 10 seconds** after the PR opens.

**Safety nets:**
- **Lost webhooks:** the Sprites proxy sometimes holds an incoming request for about 11 seconds, longer than GitHub's 10-second limit, so some deliveries are lost. Gruncle checks for missed PRs at startup and every minute.
- **Transient errors:** network errors, 429s and 5xx responses are retried, except for creating a new comment, which could post twice.
- **Duplicate deliveries:** two deliveries for the same commit can't both run a review.
- **Fail fast:** the service won't start if a setting or either gateway connector is missing.

## The comment

- **Header:** "Gruncle's Invoice" and the commit it bills. On a revision it says which earlier bill it replaces, and fixed bugs drop off.
- **Opener:** a quoted line in his voice.
- **Invoice table:** each bug's category, a `file:line` link to that commit, severity, and price. Repeats are marked "(repeat offense)", followed by the total.
- **Line items:** each bug's grumble, with a plain description in small text.
- **Verdict:** a closing line in his voice.
- **Big-diff warning,** if the diff was cut.

**Rules from the prompt:**
- **What counts:** seven fixed bug categories, and nits are never findings. At most one style gripe, and only in the opener or verdict.
- **Cap:** at most 5 findings, but secrets, null-access and injection are always kept. The cap is also enforced in code.
- **Tone:** insult the code, never the person, and no catchphrases from existing characters.

**Prices:**

| Severity | Normal   | Repeat offense |
| -------- | -------- | -------------- |
| critical | $150–400 | $300–800       |
| major    | $60–150  | $120–300       |
| minor    | $15–60   | $30–120        |

## Commits

| Commit            | What it does                                            | How it was checked                                           |
| ----------------- | ------------------------------------------------------- | ------------------------------------------------------------ |
| `c6822f2` Issue 1 | Project setup, `.env` (never committed), Sprite service | `/health` returns 200 on the public URL                      |
| `31fb2bf` Issue 2 | Gateway discovery, smoke script                         | Your repos listed and the model replied, through the gateway |
| `3b21726` Issue 3 | Prompt, model call, validation                          | 3 of 3 planted bugs found, every run                         |
| `c34a5e7` Issue 4 | Diff fetch with size limit                              | Real public PRs, including a 184k-character diff             |
| `e1e36ae` Issue 5 | Invoice comment, posting                                | Total matched the line items ($740)                          |
| `56b7fa8` Issue 6 | Grudges and review history                              | Grudge mentioned on the next PR; same commit skipped         |
| `f602f16` Issue 7 | Webhook, Sprite hold, `/poll`                           | Comment 13s after the PR opened                              |
| `4dbad91` Issue 8 | Test repo branches `bugs-1`, `bugs-2`                   | Exactly the planted bugs, 6 of 6 runs                        |
| `a05f4af` Issue 9 | End-to-end test                                         | Passes on the Sprite                                         |
| `276af6d`         | Catch-up for lost webhooks, README rewrite              | PR reviewed with the webhook paused                          |
| `85049d7`         | One comment per PR, retries, 1-minute catch-up          | Fix pushed, comment revised in 10s, still one comment        |
| `0ab94bb`         | Repeat-offense price capped at 2x                       | Repeat billed at $120 (major range $60–150)                  |

## Testing

`npm test` is the single end-to-end test, as you asked. It runs against the live service and `gruncle-test`:
- **Setup:** it resets the test branches.
- **bugs-1:** it opens a PR, checks the comment names missing-await, secrets and off-by-one, checks the grudges were updated, and closes the PR.
- **bugs-2:** it does the same, and checks the missing-await grudge is mentioned with the earlier PR number.

It takes about 30 seconds and has passed the last 5 runs in a row. The only failure was run 1, when a webhook was lost before the catch-up existed.

**Helper scripts:**

| Command                               | What it does                                                      |
| ------------------------------------- | ----------------------------------------------------------------- |
| `npm run smoke`                       | Checks both gateway connectors and the model                      |
| `npm run review-check`                | Reviews a fixed diff with 3 planted bugs                          |
| `npm run pr-check -- owner/repo#N`    | Reviews any PR and prints the result, posting nothing             |
| `npm run post-review -- owner/repo#N` | Reviews a PR and posts the comment                                |
| `npm run fixtures`                    | Rebuilds the test branches; changes nothing if they already match |
| `npm run push`                        | Pushes commits to GitHub through the gateway                      |

## Things I worked out about the platform

- **Pushing code:** the gateway won't carry `git push`, so commits go through GitHub's API instead, with the same commit IDs.
- **Sprite holds:** the hold API isn't documented. It needs a `name` (lowercase letters, numbers and dashes) and an `expire`.
- **Compare endpoint:** the gateway rejects `...` in URLs, so GitHub's compare endpoint is unusable through it.
- **Fake keys:** GitHub blocks pushes of keys that look like real ones, so the fixtures use a made-up key format.
- **Proxy stalls:** about 1 in 30 requests to the Sprite URL is held about 11.1 seconds in the proxy before it reaches the app; the app itself answers in 0ms. This is worth reporting to Fly.io, since it breaks webhooks from any service with a timeout under 12 seconds.

## Current state

- **Service:** running and healthy, with no Sprite holds left over.
- **Open PRs:** none, in either repo.
- **`gruncle-test`** has only `main`, `bugs-1` and `bugs-2`.
- **Grudges** were reset, then rebuilt by one e2e run. `state.json` keeps the review history.
- **`.env`** has never been committed.

## Still open

- **Cold wake:** a request to a sleeping Sprite is untested, because this session keeps the Sprite awake. The 1-minute catch-up only runs while the service is up, so a delivery lost while the Sprite sleeps waits until something wakes it.
- **Very large diffs:** the fallback for diffs GitHub refuses to return has never run.
- **Proxy stall:** the fix belongs to Fly.io; the catch-up only limits the damage.
- **Ideas for more polish:** skip draft PRs or review them when marked ready, post a short note when a review fails, and show the reviewed commit range on revisions.