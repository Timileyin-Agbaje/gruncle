<p align="center"><img src="docs/icon.svg" width="120" alt="Gruncle"></p>

# Gruncle

A code reviewer who acts like a grumpy American great-uncle: one comment per PR, real bugs only, an itemized invoice, and a long memory for repeat offenses.

**Site:** [gruncle.vercel.app](https://gruncle.vercel.app)

![A real Gruncle invoice: roadworthiness 1/5, two billed bugs, a fixed off-by-one marked PAID](docs/invoice.png)

<sub>A real comment from [gruncle-test#44](https://github.com/Timileyin-Agbaje/gruncle-test/pull/44), after the off-by-one was fixed. More in the [showcase](https://github.com/Timileyin-Agbaje/gruncle-test#best-examples).</sub>

## Adopt your own Gruncle

From a fresh laptop to the first review in under 10 minutes, dashboard setup included.

You need a [Fly.io](https://fly.io) account and two connectors on it, set up in the
[Sprites dashboard](https://sprites.dev/account) under Connectors: **GitHub**, and one model connector:
**Anthropic**, **OpenAI** or **Ollama**.

Run these on your own machine, not inside the Sprite console:

```sh
# Install the Sprites CLI and log in
curl -fsSL https://sprites.dev/install.sh | sh && sprite login

# Create a Sprite for him and let GitHub reach it
sprite create --skip-console gruncle
sprite -s gruncle config update --url-auth public

# Install Gruncle on it
sprite exec -s gruncle -- bash -c "curl -fsSL https://raw.githubusercontent.com/Timileyin-Agbaje/gruncle/main/install.sh | bash"
```

If `sprite` is not found, open a new terminal or add `~/.local/bin` to your PATH.

Every command names the Sprite with `-s gruncle`, so it works from any folder.

The install prints a ✓/✗ checklist with the exact fix for anything missing: a connector it can't find
comes with its setup link, and it makes one tiny call to the model, so a connector without credits shows
up here and not on your first PR. Then point him at a repo you own:

```sh
sprite exec -s gruncle -- gruncle watch <owner/repo>
```

He reviews the repo's open PRs at once, and every new one within seconds of it opening. `<owner/repo>`
can also be the repo's URL, as copied from the browser.

Tip: a shortcut for your machine, so it's just `gruncle watch <owner/repo>`. Add it to `~/.bashrc` or
`~/.zshrc` to keep it:

```sh
alias gruncle='sprite exec -s gruncle -- gruncle'
```

## The `gruncle` command

It runs on the Sprite: from your machine, `sprite exec -s gruncle -- gruncle …`; inside a `sprite console -s gruncle`, just `gruncle …`.
Its hints print the from-your-machine form with your Sprite's name filled in. Repos can be given as
`owner/repo` or the repo's URL, PRs as `owner/repo#N` or the PR's URL.

| Command | What it does |
|---|---|
| `gruncle watch <owner/repo>` | Adds the `pull_request` webhook through the GitHub connector, then reviews the repo's open PRs |
| `gruncle unwatch <owner/repo>` / `--all` | Removes the webhook; the catch-up stops looking at the repo |
| `gruncle status` | Service, model, watched repos, recent reviews with scores and tokens, live Sprite holds |
| `gruncle review <owner/repo#N>` | Dry run: prints the comment it would post; `--post` posts it |
| `gruncle ledger <owner/repo>` / `gruncle forgive <owner/repo>` | Show / clear a repo's grudges |
| `gruncle doctor` | Connectors, one tiny model call, service, public URL, and each watched repo's latest webhook deliveries, with what any failure means |
| `gruncle update` | Pulls the latest Gruncle and restarts the service |

## Model providers

Gruncle reviews with whichever model connector the Sprite has, found in `/v1/gateway/list` by the
provider in `gateway_base_url`, in this order:

| Provider | API shape | Default model | Tested |
|---|---|---|---|
| `anthropic` | Anthropic Messages, JSON schema enforced by the API | `claude-sonnet-5-5` | ✓ live: this repo's own reviews and tests |
| `openai` | OpenAI chat completions, structured outputs (`json_schema`) | newest flagship GPT in the account's live model list, preferring ones with structured outputs | not yet against the live API (against a fake API that behaves like it) |
| `ollama` | OpenAI-compatible chat completions | strongest coding model in the account's list: code-tuned flagships first (qwen-coder, kimi-code), then kimi, glm, deepseek, …; within a family the full model at the highest version | not yet against the live API (against a fake API) |

Reviewing with a different model family than the one that wrote the code catches different mistakes.

Ollama's hosted models need usage credits or a plan on the Ollama account
([ollama.com/plans](https://ollama.com/plans)). Without them the connector still lists models but every
call returns 402; Gruncle reports that plainly in the log and in `gruncle doctor`.

`REVIEW_PROVIDER` picks a provider when several are connected; `REVIEW_MODEL` overrides the model
(both in `~/gruncle/.env`, then `gruncle update`). The startup log and `gruncle status` say which is in
use. On the OpenAI-compatible APIs Gruncle asks for a JSON schema, falls back to JSON mode, then to plain
output (remembering what the endpoint accepts), and strips code fences; the same validation and retries
apply. `npm run review-check` runs the planted-bug check through every connected provider, side by side.

## How it works

- **A Sprite service.** `install.sh` registers `gruncle` as a Sprite service, so the runtime starts it on
  boot, keeps it through a warm wake, and restarts it after a cold one. The public Sprite URL serves it.
- **A webhook per repo.** `gruncle watch` adds a `pull_request` webhook pointing at `<sprite-url>/webhook`,
  signed with a secret generated at install. A delivery gets its 202 at once; the review runs after.
- **Holds.** Every review and catch-up holds the Sprite awake through the Sprite Tasks API, renewed
  every 10s and released when the work is done, so the Sprite doesn't nap mid-review.
- **Catch-up.** GitHub gives up on a delivery after 10s and never retries, and a sleeping Sprite can be
  slower than that to wake. So on startup, on any request, on resume from a pause, and every minute,
  Gruncle looks for open PRs in watched repos whose latest commit he hasn't reviewed.
- **Connectors, no keys anywhere.** Every GitHub and model call goes through the Sprites connector
  gateway, which adds credentials on the way out. There are no API keys in this repo, its `.env` or the
  Sprite; `.env` holds only the two secrets Gruncle generated for himself.

The details follow.

### Who gets reviewed

Only PRs opened by the GitHub account behind the connector, by default: on a public repo, strangers'
PRs would otherwise turn into model spend. Set `GRUNCLE_ALLOWED_AUTHORS` in `.env` to a comma-separated
list of logins, or `*` for everyone. Ignored PRs are logged to `~/gruncle-data/events.log`.

### A review, step by step

1. GitHub sends a `pull_request` event (opened, reopened, synchronize) to `POST /webhook`. The signature
   is checked against `WEBHOOK_SECRET`, GitHub gets a 202 at once, and the rest runs in the background
   inside a Sprite task hold so the Sprite stays awake until it's done.
2. If the author isn't allowed (above), or that PR's head SHA was already reviewed, stop. Reviews of one
   PR run one at a time, and a commit that newer pushes have superseded is skipped (checked before the
   review and again before posting), so rapid pushes produce one comment billing the last commit.
3. Fetch the diff and changed files. Diffs over 60k characters are cut; Gruncle reviews the first part
   and complains about the size. Whatever the diff leaves of that 60k budget goes to read-only context
   (`src/context.ts`): first the signatures of local functions and types the changed files import, one
   level deep (e.g. `export async function listNotes(): Promise<Note[]>`, never bodies), then the full
   content of modified source files (20k each at most; new files are already whole in the diff). Context
   is dropped before the diff is, and the model must still only report lines the diff adds or changes.
4. Call the review model with the prompt in `prompts/gruncle.md`, the repo's grudges, and the diff (each
   line labeled with its new-file line number). The reply is JSON-only and validated:
   `{ summary, findings: [{ category, severity, locations: [{ file, line }], problem, grumble, fix, price }], verdict }`.
   The model reports every bug, one finding per category with all its locations. Unusable locations
   are dropped (and logged with what the model sent); if every billed finding ends up with none, the
   model is asked once more before the bill is posted.
5. Fill the bill: at most 5 line items, one per category. Secrets, injection and null-access go on first,
   then the rest by severity. Anything that doesn't fit is listed under "Also spotted, not billed"
   (category and links only), never dropped. Duplicate categories are merged in code as a backstop.
   Prices are clamped to the severity's range, doubled for a repeat offense.
6. Format one markdown comment (see below; scores and totals computed in code) and post it.
7. Record the SHA and update the grudges (billed and unbilled categories both count).

### The comment

Built to scan in about 20 lines before anything is expanded (`src/format.ts`), with section headings
(**What you did**, **The bill**, **The damage**) under the title so the eye can jump between them:

1. **Gruncle's Invoice — Roadworthiness: N/5 ▰▱▱▱▱**, computed from the findings, never by the model: any
   critical 1, more than one major 2, one major 3, only minor 4, clean 5. Then the verdict, quoted.
2. **What you did**: one or two sentences on what the PR changes, in his voice.
3. The invoice table: severity marker (🔴 critical, 🟠 major, 🟡 minor), category in plain words
   ("Missing await") with a <sup>repeat</sup> tag for repeat offenses, `file:line` links, price in whole
   dollars, then **Total due**.
4. One collapsed `<details>` per line item: severity marker, number, category and the one-line grumble
   as its summary; inside, the locations, **What's wrong** and **The fix** (a short code snippet).
5. **Also spotted, not billed (N)**, collapsed.
6. **Gruncle's ledger**, collapsed: this repo's grudge counts per category with the latest PR.

Model-written text is untrusted (a reviewed PR can steer it), so outside code spans @mentions are
defused and HTML is escaped; fix snippets get a fence longer than any backtick run inside them.

The comment carries its bill in a hidden HTML comment. On a revision, a category from the previous
bill that no longer shows up stays on the invoice struck through as **PAID** (✅) and drops out of the
total; if the bug comes back it is billed again.

One comment per PR: when new commits arrive, Gruncle edits his existing comment into a revised invoice
for the new head commit instead of posting another one. Gateway calls that are safe to repeat are
retried on network errors, 429 and 5xx.

### Sprite holds

Background work (every review, every catch-up) runs inside a Sprite task hold (`src/hold.ts`, the
[Tasks API](https://docs.fly.io/sprites/keeping-sprites-running)) so the Sprite doesn't pause mid-review.
A hold taken right as the Sprite wakes was not always honored (a review on 2026-11-28 paused 390s with
its hold in place), so each hold is re-asserted every 10s with a 2-minute expiry (the documented heartbeat
pattern: a crashed process frees the Sprite within 2 minutes). Hold names get a random suffix so two
reviews of the same commit never release each other's hold, and each Tasks API call uses a fresh
socket connection, because pooled connections went stale across a pause. On shutdown (SIGTERM) every
hold is released before exiting, so a restart mid-review leaves none behind; the catch-up redoes the work.

### Catch-up for lost webhooks

GitHub gives up on a webhook delivery after 10s and never retries. Deliveries are lost when the Sprite
is asleep (waking takes longer than GitHub waits) and occasionally when the Sprite proxy holds a request
~11s. A paused Sprite resumes rather than restarts, and pauses again ~30s after its last request, so a
catch-up runs on every trigger that can follow a wake:

| Reason | When |
|---|---|
| `startup` | the process starts |
| `request` | any incoming HTTP request (any path, even a bad signature), at most once per 20s |
| `resume` | a 5s timer sees more than 15s pass between ticks: the Sprite was paused |
| `interval` | every minute while awake |

A catch-up reviews open PRs, in watched repos (or, on installs from before `gruncle watch`, repos with a
reviewed PR), whose head SHA is not reviewed yet.
It holds a Sprite task until those reviews have posted, then releases it, and appends one line to
`~/gruncle-data/events.log`:

```
2026-11-28T11:32:06.308Z catch-up reason=resume open=2 found=1 [owner/repo#19@e74ffa6] reviewed=1 [owner/repo#19@e74ffa6 posted] took=9.4s
```

The webhook handler replies 202 as soon as the signature checks out, before parsing the event, and the
server listens before gateway discovery finishes, so a request that wakes the Sprite is answered at once.

## Uninstall

```sh
sprite exec -s gruncle -- gruncle unwatch --all   # removes the webhooks from your repos
sprite destroy gruncle                             # deletes the Sprite and everything on it
```

To keep the Sprite and remove only Gruncle, inside `sprite console -s gruncle`: `gruncle unwatch --all`, then
`sprite-env services delete gruncle` and `rm -rf ~/gruncle ~/gruncle-data ~/.local/bin/gruncle`.

## Layout

| File | What it does |
|---|---|
| `install.sh` | Installer: code, dependencies, secrets, connector check, service, CLI, public URL |
| `src/cli.ts`, `bin/gruncle` | The `gruncle` command |
| `src/server.ts` | HTTP service: `POST /webhook`, `POST /poll`, `GET /health`, catch-up |
| `src/gateway.ts` | Finds the GitHub and model connectors in `/v1/gateway/list` by provider path |
| `src/github.ts` | PR diff, changed files, open PRs, posting the comment |
| `src/model.ts` | Provider detection and the two API shapes (Anthropic Messages, OpenAI-compatible) |
| `src/context.ts` | Read-only review context: full changed files and imported signatures, within the budget |
| `src/review.ts` | Model call, JSON validation, merge by category, fill the 5-item bill, price caps |
| `src/format.ts` | Review JSON to the invoice comment |
| `src/store.ts` | `state.json`, `grudges.json`, `watched.json`, `reviews.jsonl`, `events.log` in `~/gruncle-data` |
| `src/hold.ts` | Sprite Tasks API hold on `/.sprite/api.sock` |
| `src/pipeline.ts` | Steps 2–6 above |
| `prompts/gruncle.md` | System prompt |
| `test/e2e.test.ts` | The one test (end-to-end) |
| `test/fixtures/` | Sources for the `gruncle-test` branches |

## Manual setup

`install.sh` does all of this; by hand it is: clone to `~/gruncle`, `npm install`, a `.env` with
`WEBHOOK_SECRET` and `POLL_SECRET` (from `openssl rand -hex 32`; optional `REVIEW_PROVIDER`,
`REVIEW_MODEL`, `GRUNCLE_ALLOWED_AUTHORS`), then

```sh
sprite-env services create gruncle --dir ~/gruncle --cmd ~/gruncle/node_modules/.bin/tsx \
  --args --env-file=$HOME/gruncle/.env,src/server.ts --http-port 8080
```

The service refuses to start without the GitHub connector or a usable model. The Sprite URL must be
public for GitHub to reach it; everything except `/health` is protected by a secret.

## Endpoints

- `POST /webhook`: see above. Bad signature → 401; any validly signed delivery → 202 at once, then filtered.
- `POST /poll`: manual fallback. `Authorization: Bearer <POLL_SECRET>`, body `{"pr": "owner/repo#12"}`
  or `{"repo": "owner/repo"}` (all open PRs). Already-reviewed SHAs are skipped.
- `GET /health`

## State

`~/gruncle-data` (the Sprite's disk persists across sleeps):

- `state.json`: `"owner/repo#12"` → last reviewed head SHA.
- `grudges.json`: per repo, `category` → `{ count, lastPr }`. Each category counts once per PR. Grudges go
  into the prompt; repeat offenses are labeled on the invoice and cost double.
  Prices are clamped in code to the severity's range (critical $150–400, major $60–150, minor $15–60),
  times 2 for a repeat offense, however many times it has happened.
- `watched.json`: repos `gruncle watch` added, with their webhook ids; the catch-up covers these.
- `reviews.jsonl`: one line per posted review (score, findings, total, provider, model, tokens, time,
  comment URL), read by `gruncle status`.
- `events.log`: one line per catch-up run (time, reason, PRs found, PRs reviewed); one line per detected
  pause (`resume paused=Ns holds_during_pause=[...] tasks_now=[...]`, flagged `PAUSED_DESPITE_HOLD` if
  the Sprite paused while this process held a task); and any Sprite hold that fails to create, refresh or
  release, or vanishes before release.

## Test

`npm test` runs `test/e2e.test.ts` (Node's built-in runner) on the Sprite against the live service and
[`gruncle-test`](https://github.com/Timileyin-Agbaje/gruncle-test). It opens a PR from `bugs-1`, waits for
the comment, checks it names missing-await, secrets and off-by-one and that `grudges.json` changed, and
closes the PR; then does the same for `bugs-2` and checks the missing-await grudge is mentioned
(repeat-offense label plus the earlier PR number).

`npm run fixtures` builds `gruncle-test`'s `main`, `bugs-1` and `bugs-2` from `test/fixtures/`. It is
idempotent and resets a branch only if it drifted. The e2e test runs it first.

- `bugs-1`: fetch result used without `await`, API key string in source, `i <= items.length` loop
- `bugs-2`: another missing `await`, `users.find(...).name` with no check, `JSON.parse` on the request body with no `try`

## Scripts

| Command | What it does |
|---|---|
| `npm run smoke` | Finds the connectors, lists your repos, gets a one-line reply from the review model |
| `npm run review-check [-- provider]` | Reviews a hardcoded diff with 3 planted bugs through every connected provider, side by side; fails unless all 3 are found |
| `npm run pr-check -- owner/repo#123` | Reviews a real PR as the service would (grudges, prices) and prints the comment; posts nothing |
| `npm run post-review -- owner/repo#123` | Reviews a PR and posts the comment |
| `npm run fixtures` | Builds the `gruncle-test` branches |
| `npm run push [-- [--force] owner/repo branch]` | Pushes the current branch to GitHub (see Contributing) |

## Gateway notes

- The gateway doesn't proxy git transport, and the Sprite has no git credentials. `npm run push`
  replays local commits through the GitHub Git Data API with the same tree, author, dates and message,
  so remote SHAs match local ones. A new branch sends only the commits GitHub doesn't have yet. Use
  `--force` after amending a pushed commit.
- The gateway rejects `...` in a URL path ("path traversal"), so GitHub's `compare/a...b` endpoint
  can't be used through it.
- The Sprite proxy periodically holds an incoming request ~11s before it reaches the service (measured
  every ~15-20s under steady traffic). GitHub's webhook timeout is 10s, hence the catch-up.
- GitHub secret scanning blocks pushes of real-looking provider keys; fixtures use a made-up format.

## Contributing

Changes land through pull requests, never by pushing to `main`, so they get reviewed (Greptile is
enabled on this account). Keep each PR to one coherent, medium-sized change. From the Sprite:

```sh
git switch -c my-change
# ...commit...
npm run push -- Timileyin-Agbaje/gruncle my-change   # creates the branch on GitHub
```

then open the PR against `main` (on github.com, or through the gateway's `POST /repos/{owner}/{repo}/pulls`).
