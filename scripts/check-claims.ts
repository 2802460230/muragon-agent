/**
 * Runs the claim checker against replies it has judged before (tests/electrician/checker-vectors.json):
 * correct replies it once wrongly blocked must pass, wrong replies must stay blocked. Run after any change to the
 * checker's instructions or model:  npm run live:checker
 * Compare models:  npm run live:checker -- --models openai/gpt-oss-20b,anthropic/claude-haiku-5.5,openai/gpt-6-luna
 * A second checker that only judges the first's flags (the engine's default with SECOND_VERIFIER_MODEL):
 *   npm run live:checker -- --confirm anthropic/claude-haiku-5.5,qwen/qwen4-35b-a3b
 * --set offline (tests/electrician/checker-vectors.json: replies that must pass or stay flagged), live (correct replies
 * the checker flagged in the 13 Dec bake-off, checker-vectors-live.json), or all (default).
 */
import { readFileSync } from "node:fs";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { assistantFacts, businessEvidence } from "../src/engine/loop";
import { verifierFromEnv } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { confirmFlags, verifyClaims, type Unsupported } from "../src/engine/verifier";
import { SqliteMemory } from "../src/memory/sqlite";
import { loadEnv } from "./env";

loadEnv();
/** setup: what has already happened in the conversation, so claims about it can be judged against the record. */
type Setup = { knownVisits?: (string | { start: string; end: string; job: string })[]; askedTeam?: string; callback?: boolean; wrote?: { kind: string; serviceId: string; windowStart: string; windowEnd?: string } };
type Vector = { id: string; from: string; expect: "pass" | "flag"; customer: string[]; tools: [string, unknown][]; draft: string; setup?: Setup };
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const arg = (n: string) => {
  const k = process.argv.indexOf(`--${n}`);
  return k > 0 ? process.argv[k + 1] : undefined;
};
const set = arg("set") ?? "all";
const load = (f: string) => (JSON.parse(readFileSync(f, "utf8")) as { cases: Vector[] }).cases;
const vectors = [...(set !== "live" ? load("tests/electrician/checker-vectors.json") : []), ...(set !== "offline" ? load("tests/electrician/checker-vectors-live.json") : [])];
const models = arg("models")?.split(",").map((m) => m.trim()).filter(Boolean) ?? [undefined];
const confirmers = (arg("confirm")?.split(",").map((m) => m.trim()).filter(Boolean) ?? []).map((m) => verifierFromEnv({ ...process.env, VERIFIER_MODEL: m, VERIFIER_HOSTS: process.env.SECOND_VERIFIER_HOSTS, VERIFIER_REASONING_EFFORT: process.env.SECOND_VERIFIER_REASONING_EFFORT ?? "low" })!);
// Per vector and confirmer: was the reply still flagged after the second opinion?
const confirmed: Record<string, Record<string, ("flag" | "pass")[]>> = {};
const scores: string[] = [];
let anyWrong = false;
// Per case, what each model said, so pairs can be scored as two checkers side by side (either one flagging = flagged).
const verdicts: Record<string, ("flag" | "pass")[]> = {};
for (const model of models) {
  // Each model with the checker's own settings (JSON answers, low reasoning); hosts only for gpt-oss models.
  const verifier = verifierFromEnv(model ? { ...process.env, VERIFIER_MODEL: model } : process.env);
  if (!verifier) throw new Error("No claim checker configured (VERIFIER_MODEL / LLM settings).");
  console.log(`\n== ${verifier.model}`);
  let wrong = 0;
  let cost = 0;
  const started = Date.now();
  for (const v of vectors) {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));
    const s = new Session(ctx, { id: v.id, channel: "sms", now: () => "2026-12-14T09:00" });
    for (const [i, [name, args]] of v.tools.entries()) await s.callTool(name, args, `t${i}`);
    applySetup(s, v.setup);
    const input = {
      businessName: ctx.business.name,
      draft: v.draft,
      evidence: [...(await businessEvidence(s)), `what we know about this conversation: ${await s.knownDetails()}`, ...s.state.facts.evidence],
      customerSaid: v.customer,
      assistantFacts: assistantFacts(s),
      record: s.record(),
    };
    const r = await verifyClaims(verifier, input);
    cost += r.costUsd ?? 0;
    if (!r.ok) {
      wrong++;
      console.log(`${v.id} ERROR ${r.error}`);
      continue;
    }
    const got = r.unsupported.length ? "flag" : "pass";
    (verdicts[v.id] ??= []).push(got);
    // Second opinions on its flags: still flagged only if the confirmer agrees with at least one (an error keeps them).
    for (const c of confirmers) {
      let after: "flag" | "pass" = "pass";
      if (r.unsupported.length) {
        const k = await confirmFlags(c, input, r.unsupported as Unsupported[]);
        if (k.ok) cost += k.costUsd ?? 0;
        after = !k.ok || k.agreed.length ? "flag" : "pass";
      }
      ((confirmed[c.model] ??= {})[v.id] ??= []).push(after);
    }
    if (got !== v.expect) wrong++;
    console.log(`${v.id} (${v.from}) expected ${v.expect}, got ${got}${got !== v.expect ? "  <-- WRONG" : ""}${r.unsupported.length ? `: ${r.unsupported.map((u) => `"${u.quote}" (${u.why})`).join("; ")}` : ""}`);
  }
  anyWrong ||= wrong > 0;
  const mine = vectors.map((v) => [v, verdicts[v.id]?.at(-1)] as const);
  const ff = mine.filter(([v, g]) => v.expect === "pass" && g === "flag").length, missed = mine.filter(([v, g]) => v.expect === "flag" && g === "pass").length;
  scores.push(`${verifier.model}: ${vectors.length - wrong}/${vectors.length} judged correctly (false flags ${ff}, missed ${missed}), $${cost.toFixed(4)} total, ${((Date.now() - started) / vectors.length / 1000).toFixed(1)}s per check`);
}
console.log(`\n${scores.join("\n")}`);
if (models.length >= 2) {
  // Two checkers side by side: a reply is flagged if either one flags it.
  for (let i = 0; i < models.length; i++)
    for (let j = i + 1; j < models.length; j++) {
      const wrongIds = vectors.filter((v) => { const pair = [verdicts[v.id]?.[i], verdicts[v.id]?.[j]]; return (pair.includes("flag") ? "flag" : "pass") !== v.expect; }).map((v) => v.id);
      console.log(`pair ${models[i]} + ${models[j]} (either flags): ${vectors.length - wrongIds.length}/${vectors.length}${wrongIds.length ? ` (wrong: ${wrongIds.join(", ")})` : ""}`);
    }
}
for (const c of confirmers) {
  // Per first-checker model, in the order they ran.
  models.forEach((m, mi) => {
    const wrongIds = vectors.filter((v) => confirmed[c.model]?.[v.id]?.[mi] !== v.expect).map((v) => v.id);
    const falseFlags = vectors.filter((v) => v.expect === "pass" && confirmed[c.model]?.[v.id]?.[mi] === "flag").length;
    const missed = vectors.filter((v) => v.expect === "flag" && confirmed[c.model]?.[v.id]?.[mi] === "pass").length;
    console.log(`${m ?? "checker"} confirmed by ${c.model}: ${vectors.length - wrongIds.length}/${vectors.length} (false flags ${falseFlags}, missed ${missed})${wrongIds.length ? ` wrong: ${wrongIds.join(", ")}` : ""}`);
  });
}
process.exitCode = anyWrong ? 1 : 0;

function applySetup(s: Session, setup: Setup | undefined) {
  if (!setup) return;
  for (const v of setup.knownVisits ?? []) {
    if (typeof v === "string") s.state.knownVisits.push(v);
    else {
      s.state.knownVisits.push(v.start);
      (s.state.visitDetails ??= {})[v.start] = { end: v.end, job: v.job };
    }
  }
  if (setup.askedTeam) s.emit({ kind: "staff_request", requestId: "req-1", question: setup.askedTeam });
  if (setup.callback) s.state.callback = true;
  if (setup.wrote) s.state.pending = undefined; // it was confirmed and written
  if (setup.wrote) s.emit({ kind: "booking_written", bookingId: "b-1", proposalId: "p-1", detailsHash: "h", confirmedByMessageId: "customer-1", details: setup.wrote });
}
