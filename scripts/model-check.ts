// For install.sh: one tiny call to the review model (the same check as gruncle doctor), printed as
// JSON {ok, detail, fix}. Usage: tsx --env-file=.env scripts/model-check.ts <sprite-name>
import { checkModel } from "../src/model.ts";

const sprite = process.argv[2] || "<sprite>";
const result = await checkModel((cmd) => `sprite exec -s ${sprite} -- ${cmd}`).catch((err: unknown) => ({
  ok: false,
  detail: err instanceof Error ? err.message : String(err),
}));
console.log(JSON.stringify(result));
