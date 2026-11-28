# Gruncle

A code review agent that acts like a grumpy American great-uncle. When a PR opens he posts one review
comment that names real bugs in his voice, with an itemized "invoice": each bug has a price, the total
is at the bottom, and repeat offenses cost more. He remembers past mistakes per repo and brings them up.

Runs as a service on the `gruncle` Fly.io Sprite. Every GitHub and Anthropic call goes through the
Sprites connector gateway; there are no API keys in this repo or its environment.

## Adopt your own Gruncle

You need a Fly.io account with the `sprite` CLI, and two connectors on your account
(sprites.dev → Connectors): GitHub, and one model provider (Anthropic, OpenRouter or Ollama).

```sh
sprite create --skip-console gruncle && sprite use gruncle
sprite config update --url-auth public
sprite exec -- bash -c "curl -fsSL https://raw.githubusercontent.com/Timileyin-Agbaje/gruncle/main/install.sh | bash"
```

The install prints a ✓/✗ checklist with the exact fix for anything missing. Then point him at a repo
you own:

```sh
sprite exec -- gruncle watch <owner/repo>
```

### The `gruncle` command

| Command | What it does |
|---|---|
| `gruncle watch <owner/repo>` | Adds the `pull_request` webhook through the GitHub connector, then reviews the repo's open PRs |
| `gruncle unwatch <owner/repo>` / `--all` | Removes the webhook; the catch-up stops looking at the repo |
| `gruncle status` | Service, model, watched repos, recent reviews with scores and tokens, live Sprite holds |
| `gruncle review <owner/repo#N>` | Dry run: prints the comment it would post; `--post` posts it |
| `gruncle ledger <owner/repo>` / `gruncle forgive <owner/repo>` | Show / clear a repo's grudges |
| `gruncle doctor` | Connectors, service, public URL, and each watched repo's latest webhook deliveries, with what any failure means |
| `gruncle update` | Pulls the latest Gruncle and restarts the service |

## How a review runs

1. GitHub sends a `pull_request` event (opened, reopened, synchronize) to `POST /webhook`. The signature
   is checked against `WEBHOOK_SECRET`, GitHub gets a 202 at once, and the rest runs in the background
   inside a Sprite task hold so the Sprite stays awake until it's done.
2. If that PR's head SHA was already reviewed, stop. Same SHA is never reviewed twice. Reviews of one PR
   run one at a time, and a commit that newer pushes have superseded is skipped (checked before the
   review and again before posting), so rapid pushes produce one comment billing the last commit.
3. Fetch the diff and changed files. Diffs over 60k characters are cut; Gruncle reviews the first part
   and complains about the size.
4. Call `REVIEW_MODEL` with the prompt in `prompts/gruncle.md`, the repo's grudges, and the diff (each
   line labeled with its new-file line number). The reply is JSON-only and validated:
   `{ opener, findings: [{ category, severity, locations: [{ file, line }], problem, grumble, price }], verdict }`.
   The model reports every bug, one finding per category with all its locations.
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

A catch-up reviews open PRs, in repos Gruncle has reviewed before, whose head SHA is not reviewed yet.
It holds a Sprite task until those reviews have posted, then releases it, and appends one line to
`~/gruncle-data/events.log`:

```
2026-11-28T11:32:06.308Z catch-up reason=resume open=2 found=1 [owner/repo#19@e74ffa6] reviewed=1 [owner/repo#19@e74ffa6 posted] took=9.4s
```

The webhook handler replies 202 as soon as the signature checks out, before parsing the event, and the
server listens before gateway discovery finishes, so a request that wakes the Sprite is answered at once.

## Model providers

Gruncle reviews with whichever model connector the Sprite has, found in `/v1/gateway/list` by the
provider in `gateway_base_url`, in this order:

| Provider | API shape | Default model |
|---|---|---|
| `anthropic` | Anthropic Messages, JSON schema enforced by the API | `claude-sonnet-5-5` |
| `openrouter` | OpenAI-compatible chat completions | newest `anthropic/claude-sonnet*` in the account's model list |
| `ollama` | OpenAI-compatible chat completions | strongest coding model in the account's list (qwen3-coder, deepseek-v3, kimi-k2, …) |

`REVIEW_PROVIDER` picks a provider when several are connected; `REVIEW_MODEL` overrides the model.
The startup log says which is in use (`model: anthropic / claude-sonnet-5-5 (default)`). On the
OpenAI-compatible APIs, Gruncle asks for a JSON schema, falls back to JSON mode, then to plain output
(remembering what the endpoint accepts), and strips code fences; the same validation and retries apply.
`npm run review-check` runs the planted-bug check through every connected provider, side by side.

## Layout

| File | What it does |
|---|---|
| `install.sh` | Installer: code, dependencies, secrets, connector check, service, CLI, public URL |
| `src/cli.ts`, `bin/gruncle` | The `gruncle` command |
| `src/server.ts` | HTTP service: `POST /webhook`, `POST /poll`, `GET /health`, catch-up |
| `src/gateway.ts` | Finds the GitHub and Anthropic base URLs in `/v1/gateway/list` by provider path |
| `src/github.ts` | PR diff, changed files, open PRs, posting the comment |
| `src/model.ts` | Provider detection and the two API shapes (Anthropic Messages, OpenAI-compatible) |
| `src/review.ts` | Model call, JSON validation, merge by category, fill the 5-item bill, price caps |
| `src/format.ts` | Review JSON to the invoice comment |
| `src/store.ts` | `state.json` and `grudges.json` in `~/gruncle-data` |
| `src/hold.ts` | Sprite Tasks API hold on `/.sprite/api.sock` |
| `src/pipeline.ts` | Steps 2–6 above |
| `prompts/gruncle.md` | System prompt |
| `test/e2e.test.ts` | The one test (end-to-end) |
| `test/fixtures/` | Sources for the `gruncle-test` branches |

## Setup on the Sprite

```sh
npm install
# .env (gitignored): WEBHOOK_SECRET, POLL_SECRET (from `openssl rand -hex 32`); optional REVIEW_PROVIDER, REVIEW_MODEL
sprite-env services create gruncle --dir /home/sprite/gruncle \
  --cmd /home/sprite/gruncle/node_modules/.bin/tsx \
  --args --env-file=/home/sprite/gruncle/.env,src/server.ts --http-port 8080
```

The service refuses to start if a variable is missing or either gateway connector is absent. The Sprite
URL must be public (`sprite -s gruncle config update --url-auth public`) for GitHub to reach it;
everything except `/health` is protected by a secret.

Webhook on each repo to review: URL `https://gruncle-b622f.sprites.app/webhook`, content type
`application/json`, secret = `WEBHOOK_SECRET`, events: Pull requests.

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
| `npm run smoke` | Finds both connectors, lists your repos, gets a one-line model reply |
| `npm run review-check` | Reviews a hardcoded diff with 3 planted bugs; fails unless all 3 are found |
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
