// Smoke test: discover both connectors, list GitHub repos, get a one-line model reply.
// Run on the Sprite: npx tsx --env-file=.env scripts/smoke.ts
import { gateway } from "../src/gateway.ts";

const gw = await gateway();
console.log("github    ", gw.github);
console.log("anthropic ", gw.anthropic);

const repos = await fetch(`${gw.github}/user/repos?sort=updated&per_page=10`, {
  headers: { accept: "application/vnd.github+json" },
});
if (!repos.ok) throw new Error(`GitHub /user/repos -> ${repos.status}: ${await repos.text()}`);
const list = (await repos.json()) as { full_name: string }[];
console.log(`repos (${list.length}):`, list.map((r) => r.full_name).join(", "));

const model = process.env.REVIEW_MODEL;
if (!model) throw new Error("REVIEW_MODEL is not set (run with --env-file=.env)");
const msg = await fetch(`${gw.anthropic}/v1/messages`, {
  method: "POST",
  headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
  body: JSON.stringify({
    model,
    max_tokens: 1000,
    output_config: { effort: "low" },
    messages: [{ role: "user", content: "In one short line, as a grumpy great-uncle, say hello." }],
  }),
});
if (!msg.ok) throw new Error(`Anthropic /v1/messages -> ${msg.status}: ${await msg.text()}`);
const reply = (await msg.json()) as { content: { type: string; text?: string }[] };
console.log(`${model}:`, reply.content.filter((b) => b.type === "text").map((b) => b.text).join("").trim());
