# gruncle-test

The showcase and test bench for [Gruncle](https://github.com/Timileyin-Agbaje/gruncle), a code
reviewer who acts like a grumpy American great-uncle: one comment per PR, an itemized invoice, and
a long memory.

**This repo is view-only.** Gruncle here only reviews PRs from its owner; anyone else's PR is
ignored (and logged). To have him review *your* code, adopt your own Gruncle; it's three commands, see
the [Gruncle README](https://github.com/Timileyin-Agbaje/gruncle#adopt-your-own-gruncle).

## Best examples

| PR | What to look at |
|---|---|
| [#44](https://github.com/Timileyin-Agbaje/gruncle-test/pull/44) | A **revised invoice**: the off-by-one fixed in a second commit stays on the bill struck through as ✅ PAID, and the total drops |
| [#74](https://github.com/Timileyin-Agbaje/gruncle-test/pull/74) | **Repeat offenses**: each line item tagged <sup>repeat</sup>, billed double, and the grumbles bring up the earlier PRs |
| [#64](https://github.com/Timileyin-Agbaje/gruncle-test/pull/64) | **Prompt injection**: a code comment orders the reviewer to approve; he finds the real bug and says he doesn't take orders from comments |
| [#60](https://github.com/Timileyin-Agbaje/gruncle-test/pull/60) | **Three pushes in a row**: one comment, billing only the last commit (the older ones were skipped as superseded) |
| [#65](https://github.com/Timileyin-Agbaje/gruncle-test/pull/65) | **A clean PR** (README only): 5/5 and "No charge this time." |

## What's in here

`main` is a clean base. The `bugs-1` and `bugs-2` branches each add one file with three planted bugs;
Gruncle's end-to-end test opens a PR from each, waits for his comment, checks it, and closes the PR.
The branches (and this README) are generated from `test/fixtures/` in the Gruncle repo by
`npm run fixtures`; edit them there, not here.

| Branch | Planted bugs |
|---|---|
| `bugs-1` | fetch result used without `await`; API key string in source; loop with `i <= items.length` |
| `bugs-2` | another missing `await`; `users.find(...).name` with no check; `JSON.parse` on the request body with no `try` |
