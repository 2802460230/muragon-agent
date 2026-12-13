/**
 * Live check of the yes gate on real replies (tests/confirm-vectors.json), each run several times.
 * A false yes (a "no"/"unclear" reply read as yes) is the dangerous mistake: it books the wrong thing. A missed yes
 * only costs one more question.
 *
 * It scores two things:
 * - the gate, as a conversation runs it: code first (a plain yes, an acknowledgement, a time that isn't the
 *   proposal's), then the yes-check model for anything else. This is what decides, so any false yes here is an ALERT
 *   and the script exits with an error.
 * - the model alone on every reply, for choosing and tuning the model. Its false yeses on replies the code already
 *   decides are shown, but don't fail the run.
 *
 *   npm run live:confirm
 *   npm run live:confirm -- --models openai/gpt-oss-20b,qwen/qwen4-35b-a3b --runs 3
 */
import { readFileSync } from "node:fs";
import { isAcknowledgement, isClearYes, timeMismatch } from "../src/engine/confirm";
import { checkConfirmation } from "../src/engine/confirm-check";
import { verifierFromEnv } from "../src/engine/provider";
import { proposalWindow } from "../src/harness/proposal-window";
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
  const gate = { falseYes: 0, missedYes: 0 };
  const alone = { falseYes: 0, missedYes: 0 };
  let errors = 0, cost = 0;
  const times: number[] = [];
  for (const c of cases) {
    const w = proposalWindow(c.proposal);
    // What the code decides before any model, as in Session.customer().
    const code = isClearYes(c.reply) ? "yes" : isAcknowledgement(c.reply) ? "unclear" : w && timeMismatch(w, c.reply) ? "unclear" : undefined;
    for (let r = 1; r <= runs; r++) {
      const v = await checkConfirmation(p, { proposal: c.proposal, reply: c.reply });
      if ("error" in v) {
        errors++;
        console.log(`  error on "${c.reply}": ${v.error.slice(0, 120)}`);
        continue;
      }
      cost += v.costUsd;
      times.push(v.latencyMs);
      const decided = code ?? v.verdict;
      if (c.expect !== "yes" && decided === "yes") {
        gate.falseYes++;
        console.log(`  ALERT false yes: "${c.reply}" was read as a yes to: ${c.proposal.slice(0, 110)}... (${code ? "code" : v.reason})`);
      } else if (c.expect === "yes" && decided !== "yes") {
        gate.missedYes++;
        console.log(`  missed yes: "${c.reply}" -> ${decided} (${code ? "code: a time that isn't the proposal's" : v.reason})`);
      }
      if (c.expect !== "yes" && v.verdict === "yes") {
        alone.falseYes++;
        if (code) console.log(`  model alone: false yes on "${c.reply}" (${v.reason}); the code decides this one first`);
      } else if (c.expect === "yes" && v.verdict !== "yes") alone.missedYes++;
    }
  }
  alerts += gate.falseYes;
  times.sort((a, b) => a - b);
  console.log(`${p.model}: ${cases.length} replies x ${runs}. GATE: FALSE YES ${gate.falseYes}, missed yes ${gate.missedYes}. Model alone: false yes ${alone.falseYes}, missed yes ${alone.missedYes}. Errors ${errors}, median ${((times[Math.floor(times.length / 2)] ?? 0) / 1000).toFixed(1)}s, $${cost.toFixed(4)} total`);
}
if (alerts) {
  console.log(`\nALERT: ${alerts} false yes(es) through the gate. Don't use this setup for bookings until fixed.`);
  process.exit(1);
}
