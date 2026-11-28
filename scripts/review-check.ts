// Issue 3 check: review a hardcoded diff with 3 planted bugs and confirm all 3 are found.
// Planted: missing await (line 5), null access on .find() (line 13), SQL injection (line 18).
// Runs through every connected model provider and prints the results side by side.
// Run on the Sprite: npm run review-check [-- anthropic|openrouter|ollama]
import { gateway, MODEL_PROVIDERS, type ModelProvider } from "../src/gateway.ts";
import { modelFor } from "../src/model.ts";
import { review, type Category } from "../src/review.ts";

const DIFF = `diff --git a/src/users.ts b/src/users.ts
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/src/users.ts
@@ -0,0 +1,21 @@
+import { db } from "./db";
+
+export async function loadProfile(id: string) {
+  const res = fetch(\`https://api.example.com/profiles/\${id}\`);
+  const profile = res.json();
+  return profile;
+}
+
+type User = { id: string; name: string; email: string };
+
+export function displayName(users: User[], id: string): string {
+  const user = users.find((u) => u.id === id);
+  return user.name.toUpperCase();
+}
+
+export async function findByEmail(email: string) {
+  const rows = await db.query(
+    "SELECT * FROM users WHERE email = '" + email + "'",
+  );
+  return rows[0];
+}
`;

const EXPECTED: Category[] = ["missing-await", "null-access", "injection"];

const only = process.argv[2] as ModelProvider | undefined;
const { models } = await gateway();
const providers = MODEL_PROVIDERS.filter((p) => models[p] && (!only || p === only));
const rows: string[][] = [];
let failed = false;
for (const p of providers) {
  // REVIEW_MODEL only overrides the provider it was meant for: the auto-detected one.
  const configured = (process.env.REVIEW_PROVIDER ?? MODEL_PROVIDERS.find((x) => models[x])) === p;
  const started = Date.now();
  try {
    const m = await modelFor(p, configured ? process.env.REVIEW_MODEL?.trim() || undefined : undefined);
    const r = await review({ diff: DIFF, model: m });
    const all = [...r.findings, ...r.alsoSpotted];
    const found = new Set(all.map((f) => f.category));
    const missing = EXPECTED.filter((c) => !found.has(c));
    const lines = EXPECTED.map((c) => `${c}@${all.find((f) => f.category === c)?.locations.map((l) => l.line).join(",") ?? "-"}`).join(" ");
    failed ||= missing.length > 0;
    rows.push([p, m.model, missing.length ? `FAIL (missing ${missing.join(", ")})` : "PASS 3/3", lines, `${((Date.now() - started) / 1000).toFixed(1)}s`, `${r.usage?.inputTokens ?? "?"} / ${r.usage?.outputTokens ?? "?"}`, `${all.length}`]);
  } catch (err) {
    failed = true;
    rows.push([p, "-", `ERROR ${err instanceof Error ? err.message.slice(0, 120) : err}`, "", `${((Date.now() - started) / 1000).toFixed(1)}s`, "", ""]);
  }
}
const head = ["provider", "model", "result", "lines (expect 5, 13, 18)", "time", "tokens in / out", "findings"];
console.log([head, ...rows].map((r) => "| " + r.join(" | ") + " |").join("\n"));
const skipped = MODEL_PROVIDERS.filter((p) => !models[p]);
if (skipped.length) console.log(`not connected: ${skipped.join(", ")}`);
if (failed) process.exit(1);
