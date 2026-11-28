# Gruncle

A code review agent that acts like a grumpy American great-uncle. When a PR opens he posts one
review comment naming real bugs, with an itemized "invoice", and he holds grudges.

Runs as a service on the `gruncle` Fly.io Sprite. All GitHub and Anthropic calls go through the
Sprites connector gateway; there are no API keys in this repo.

## Run

```sh
npm install
# .env (not committed): REVIEW_MODEL, WEBHOOK_SECRET, POLL_SECRET
sprite-env services create gruncle --dir /home/sprite/gruncle \
  --cmd /home/sprite/gruncle/node_modules/.bin/tsx \
  --args --env-file=/home/sprite/gruncle/.env,src/server.ts --http-port 8080
```

Smoke test (on the Sprite): `npm run smoke` finds both gateway connectors, lists your GitHub
repos, and gets a one-line reply from `REVIEW_MODEL`.

`npm run review-check` reviews a hardcoded diff with three planted bugs and checks all three are found.

`npm run pr-check -- owner/repo#123` fetches a real PR through the gateway and prints the review (posts nothing).
Diffs over 60k characters are cut; Gruncle reviews the first part and complains about the size.

`npm run post-review -- owner/repo#123` reviews a PR and posts one Gruncle comment on it.

## Test repo

[`gruncle-test`](https://github.com/Timileyin-Agbaje/gruncle-test) has a webhook to this service and two
fixture branches built from `test/fixtures/` by `npm run fixtures` (idempotent; resets a branch only
if it drifted from its fixture on top of `main`):

- `bugs-1`: fetch result used without `await`, API key string in source, `i <= items.length` loop
- `bugs-2`: another missing `await`, `users.find(...).name` with no check, `JSON.parse` on the request body with no `try`

## Test

`npm test` runs the one e2e test (`test/e2e.test.ts`, Node's built-in runner) against the live service and
`gruncle-test`: it opens a PR from `bugs-1`, waits for the comment, checks it names missing-await, secrets
and off-by-one and that `grudges.json` changed, closes the PR, then does the same for `bugs-2` and checks
the missing-await grudge (repeat-offense label plus the earlier PR number) is mentioned. Run it on the Sprite.

## Endpoints

- `POST /webhook`: GitHub `pull_request` events (opened, reopened, synchronize). The
  `X-Hub-Signature-256` header is checked against `WEBHOOK_SECRET`; the reply is 202 straight away and
  the review runs in the background inside a Sprite task hold (`src/hold.ts`), released when done.
- `POST /poll`: manual fallback. `Authorization: Bearer <POLL_SECRET>`, body `{"pr": "owner/repo#12"}`
  or `{"repo": "owner/repo"}` (all open PRs). Already-reviewed SHAs are skipped.
- `GET /health`

Webhook setup: content type `application/json`, secret = `WEBHOOK_SECRET`, events: Pull requests,
URL `https://gruncle-b622f.sprites.app/webhook`.

State lives in `~/gruncle-data`: `state.json` maps each PR to the last head SHA reviewed (a SHA is never
reviewed twice), and `grudges.json` counts past offenses per repo and category with the last PR number.
Grudges go into the prompt; repeat offenses cost at least double.

## Pushing

The Sprite has no git credentials and the gateway doesn't proxy git transport, so
`npm run push` replays local commits through the GitHub Git Data API (via the gateway). It keeps
the same tree, author, dates and message, so remote commit SHAs match local ones. Use
`npm run push -- --force` after amending a pushed commit.
