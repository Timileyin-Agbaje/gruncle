// Review a PR and post one Gruncle comment on it. Usage: npm run post-review -- owner/repo#123
import { parsePrRef } from "../src/github.ts";
import { reviewPullRequest } from "../src/pipeline.ts";

const ref = process.argv[2];
if (!ref) throw new Error("usage: post-review owner/repo#123");
const res = await reviewPullRequest(parsePrRef(ref));
console.log(JSON.stringify(res, null, 2));
