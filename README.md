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

State lives in `~/gruncle-data`: `state.json` maps each PR to the last head SHA reviewed (a SHA is never
reviewed twice), and `grudges.json` counts past offenses per repo and category with the last PR number.
Grudges go into the prompt; repeat offenses cost at least double.

## Pushing

The Sprite has no git credentials and the gateway doesn't proxy git transport, so
`npm run push` replays local commits through the GitHub Git Data API (via the gateway). It keeps
the same tree, author, dates and message, so remote commit SHAs match local ones. Use
`npm run push -- --force` after amending a pushed commit.
