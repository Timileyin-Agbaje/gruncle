// Smoke test: discover the connectors, list GitHub repos, get a one-line reply from the review model.
// Run on the Sprite: npm run smoke
import { gateway } from "../src/gateway.ts";
import { model } from "../src/model.ts";

const gw = await gateway();
console.log("github    ", gw.github);
for (const [p, base] of Object.entries(gw.models)) console.log(`${p.padEnd(10)} ${base}`);

const repos = await fetch(`${gw.github}/user/repos?sort=updated&per_page=10`, { headers: { accept: "application/vnd.github+json" } });
if (!repos.ok) throw new Error(`GitHub /user/repos -> ${repos.status}: ${await repos.text()}`);
const list = (await repos.json()) as { full_name: string }[];
console.log(`repos (${list.length}):`, list.map((r) => r.full_name).join(", "));

const m = await model();
const c = await m.complete("You are a grumpy great-uncle.", "In one short line, say hello.");
console.log(`${m.provider}/${m.model} (${m.chosenBy}): ${c.text.trim()}  [${c.inputTokens} in, ${c.outputTokens} out]`);
