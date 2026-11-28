# gruncle-test

Fixture repo for [Gruncle](https://github.com/Timileyin-Agbaje/gruncle), the grumpy code review agent.

`main` is a clean base. Each `bugs-*` branch adds one file with planted bugs; the e2e test opens a PR
from each branch, waits for Gruncle's comment, and closes the PR. The branches are generated from
`test/fixtures/` in the gruncle repo by `npm run fixtures`; edit them there, not here.

| Branch | Planted bugs |
|---|---|
| `bugs-1` | fetch result used without `await`; API key string in source; loop with `i <= items.length` |
| `bugs-2` | another missing `await`; `users.find(...).name` with no check; `JSON.parse` on the request body with no `try` |
