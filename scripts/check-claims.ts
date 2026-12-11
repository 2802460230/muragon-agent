/**
 * Runs the claim checker against replies it has judged before (tests/electrician/checker-vectors.json):
 * correct replies it once wrongly blocked must pass, wrong replies must stay blocked. Run after any change to the
 * checker's instructions or model:  npm run live:checker
 * Compare models:  npm run live:checker -- --models openai/gpt-oss-20b,anthropic/claude-haiku-5.5,openai/gpt-6-luna
 */
import { readFileSync } from "node:fs";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { assistantFacts, businessEvidence } from "../src/engine/loop";
import { verifierFromEnv } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { verifyClaims } from "../src/engine/verifier";
import { SqliteMemory } from "../src/memory/sqlite";
import { loadEnv } from "./env";

loadEnv();
/** setup: what has already happened in the conversation, so claims about it can be judged against the record. */
type Setup = { knownVisits?: string[]; askedTeam?: string; callback?: boolean; wrote?: { kind: string; serviceId: string; windowStart: string } };
type Vector = { id: string; from: string; expect: "pass" | "flag"; customer: string[]; tools: [string, unknown][]; draft: string; setup?: Setup };
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const vectors = (JSON.parse(readFileSync("tests/electrician/checker-vectors.json", "utf8")) as { cases: Vector[] }).cases;
const i = process.argv.indexOf("--models");
const models = i > 0 ? process.argv[i + 1]!.split(",").map((m) => m.trim()).filter(Boolean) : [undefined];
const scores: string[] = [];
let anyWrong = false;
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
    const r = await verifyClaims(verifier, {
      businessName: ctx.business.name,
      draft: v.draft,
      evidence: [...(await businessEvidence(s)), `what we know about this conversation: ${await s.knownDetails()}`, ...s.state.facts.evidence],
      customerSaid: v.customer,
      assistantFacts: assistantFacts(s),
      record: s.record(),
    });
    cost += r.costUsd ?? 0;
    if (!r.ok) {
      wrong++;
      console.log(`${v.id} ERROR ${r.error}`);
      continue;
    }
    const got = r.unsupported.length ? "flag" : "pass";
    if (got !== v.expect) wrong++;
    console.log(`${v.id} (${v.from}) expected ${v.expect}, got ${got}${got !== v.expect ? "  <-- WRONG" : ""}${r.unsupported.length ? `: ${r.unsupported.map((u) => `"${u.quote}" (${u.why})`).join("; ")}` : ""}`);
  }
  anyWrong ||= wrong > 0;
  scores.push(`${verifier.model}: ${vectors.length - wrong}/${vectors.length} judged correctly, $${cost.toFixed(4)} total, ${((Date.now() - started) / vectors.length / 1000).toFixed(1)}s per check`);
}
console.log(`\n${scores.join("\n")}`);
process.exitCode = anyWrong ? 1 : 0;

function applySetup(s: Session, setup: Setup | undefined) {
  if (!setup) return;
  s.state.knownVisits.push(...(setup.knownVisits ?? []));
  if (setup.askedTeam) s.emit({ kind: "staff_request", requestId: "req-1", question: setup.askedTeam });
  if (setup.callback) s.state.callback = true;
  if (setup.wrote) s.emit({ kind: "booking_written", bookingId: "b-1", proposalId: "p-1", detailsHash: "h", confirmedByMessageId: "customer-1", details: setup.wrote });
}
