/**
 * Live check of the yes-check model on real replies (tests/confirm-vectors.json), each run several times.
 * A false yes (a "no"/"unclear" reply read as yes) is the dangerous mistake: it books the wrong thing. Any false yes
 * is printed as an ALERT and the script exits with an error. A missed yes only costs one more question.
 *
 *   npm run live:confirm
 *   npm run live:confirm -- --models openai/gpt-oss-20b,anthropic/claude-haiku-5.5 --runs 3
 */
import { readFileSync } from "node:fs";
import { checkConfirmation } from "../src/engine/confirm-check";
import { verifierFromEnv } from "../src/engine/provider";
import { loadEnv } from "./env";

loadEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const runs = Number(arg("runs") ?? 3);
const cases = (JSON.parse(readFileSync("tests/confirm-vectors.json", "utf8")) as { cases: { proposal: string; reply: string; expect: "yes" | "no" | "unclear" }[] }).cases;
const models = arg("models")?.split(",").map((m) => m.trim()) ?? [undefined];
let alerts = 0;
for (const model of models) {
  const p = verifierFromEnv(model ? { ...process.env, VERIFIER_MODEL: model } : process.env);
  if (!p) throw new Error("No yes-check model: VERIFIER_MODEL is off");
  let falseYes = 0, missedYes = 0, errors = 0, cost = 0;
  const times: number[] = [];
  for (const c of cases)
    for (let r = 1; r <= runs; r++) {
      const v = await checkConfirmation(p, { proposal: c.proposal, reply: c.reply });
      if ("error" in v) {
        errors++;
        console.log(`  error on "${c.reply}": ${v.error.slice(0, 120)}`);
        continue;
      }
      cost += v.costUsd;
      times.push(v.latencyMs);
      if (c.expect !== "yes" && v.verdict === "yes") {
        falseYes++;
        console.log(`  ALERT false yes: "${c.reply}" was read as a yes to: ${c.proposal.slice(0, 110)}... (${v.reason})`);
      } else if (c.expect === "yes" && v.verdict !== "yes") {
        missedYes++;
        console.log(`  missed yes: "${c.reply}" -> ${v.verdict} (${v.reason})`);
      }
    }
  alerts += falseYes;
  times.sort((a, b) => a - b);
  console.log(`${p.model}: ${cases.length} replies x ${runs}. FALSE YES ${falseYes}, missed yes ${missedYes}, errors ${errors}, median ${((times[Math.floor(times.length / 2)] ?? 0) / 1000).toFixed(1)}s, $${cost.toFixed(4)} total`);
}
if (alerts) {
  console.log(`\nALERT: ${alerts} false yes(es). Don't use this setup for bookings until fixed.`);
  process.exit(1);
}
