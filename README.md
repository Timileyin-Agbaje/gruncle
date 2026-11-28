# Gruncle

A code review agent that acts like a grumpy American great-uncle. When a PR opens he posts one review
comment that names real bugs in his voice, with an itemized "invoice": each bug has a price, the total
is at the bottom, and repeat offenses cost more. He remembers past mistakes per repo and brings them up.

Runs as a service on the `gruncle` Fly.io Sprite. Every GitHub and Anthropic call goes through the
Sprites connector gateway; there are no API keys in this repo or its environment.

## How a review runs

1. GitHub sends a `pull_request` event (opened, reopened, synchronize) to `POST /webhook`. The signature
   is checked against `WEBHOOK_SECRET`, GitHub gets a 202 at once, and the rest runs in the background
   inside a Sprite task hold so the Sprite stays awake until it's done.
2. If that PR's head SHA was already reviewed, stop. Same SHA is never reviewed twice.
3. Fetch the diff and changed files. Diffs over 60k characters are cut; Gruncle reviews the first part
   and complains about the size.
4. Call `REVIEW_MODEL` with the prompt in `prompts/gruncle.md`, the repo's grudges, and the diff (each
   line labeled with its new-file line number). The reply is JSON-only and validated:
   `{ opener, findings: [{ file, line, severity, category, problem, grumble, price }], verdict }`.
5. Format one markdown comment (invoice total computed in code) and post it.
6. Record the SHA and update the grudges.

One comment per PR: when new commits arrive, Gruncle edits his existing comment into a revised invoice
for the new head commit instead of posting another one. Gateway calls that are safe to repeat are
retried on network errors, 429 and 5xx.

GitHub gives up on a webhook delivery after 10s and never retries, and the Sprite proxy sometimes holds
a request ~11s before it reaches the service, so some deliveries are lost. The service catches up at
startup and every minute while awake: open PRs in repos it has reviewed before whose head SHA is new
get reviewed.

## Layout

| File | What it does |
|---|---|
| `src/server.ts` | HTTP service: `POST /webhook`, `POST /poll`, `GET /health`, reconcile loop |
| `src/gateway.ts` | Finds the GitHub and Anthropic base URLs in `/v1/gateway/list` by provider path |
| `src/github.ts` | PR diff, changed files, open PRs, posting the comment |
| `src/review.ts` | Model call, JSON validation, 5-finding cap (secrets, null-access, injection always kept) |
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
# .env (gitignored): REVIEW_MODEL, WEBHOOK_SECRET, POLL_SECRET (secrets from `openssl rand -hex 32`)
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

- `POST /webhook`: see above. Bad signature → 401; other events and actions → 202, ignored.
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
| `npm run pr-check -- owner/repo#123` | Reviews a real PR and prints the JSON; posts nothing |
| `npm run post-review -- owner/repo#123` | Reviews a PR and posts the comment |
| `npm run fixtures` | Builds the `gruncle-test` branches |
| `npm run push [-- --force]` | Pushes commits to GitHub (see below) |

## Gateway notes

- The gateway doesn't proxy git transport, and the Sprite has no git credentials. `npm run push`
  replays local commits through the GitHub Git Data API with the same tree, author, dates and message,
  so remote SHAs match local ones. Use `--force` after amending a pushed commit.
- The gateway rejects `...` in a URL path ("path traversal"), so GitHub's `compare/a...b` endpoint
  can't be used through it.
- The Sprite proxy periodically holds an incoming request ~11s before it reaches the service (measured
  every ~15-20s under steady traffic). GitHub's webhook timeout is 10s, hence the catch-up loop.
- GitHub secret scanning blocks pushes of real-looking provider keys; fixtures use a made-up format.
