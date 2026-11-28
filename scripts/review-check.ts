// Issue 3 check: review a hardcoded diff with 3 planted bugs and confirm all 3 are found.
// Planted: missing await (line 5), null access on .find() (line 13), SQL injection (line 18).
// Run on the Sprite: npm run review-check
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

const started = Date.now();
const r = await review({ diff: DIFF });
console.log(JSON.stringify(r, null, 2));
const found = new Set(r.findings.map((f) => f.category));
const missing = EXPECTED.filter((c) => !found.has(c));
console.log(`\n${r.findings.length} findings in ${((Date.now() - started) / 1000).toFixed(1)}s; categories: ${[...found].join(", ")}`);
if (missing.length) {
  console.error(`FAIL: missing ${missing.join(", ")}`);
  process.exit(1);
}
console.log("PASS: all 3 planted bugs found");
