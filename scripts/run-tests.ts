/**
 * Runs the test conversations against the real model and writes a report.
 *   npm run live -- --cases E01,E09 --runs 1      a few cases once (cheap smoke test)
 *   npm run live                                  all test cases, 3 runs each, plus replays
 *   npm run live -- --guardrails off              with guardrails off (development only; or aiIntro=off,honestSales=off)
 *   npm run live -- --compare-guardrails          every conversation with guardrails on and off, side by side
 *   npm run live -- --reviewer <model|off>        reply reviewer for this run (default REVIEWER_MODEL from .env)
 *   npm run live -- --quick-reviewer <model|off>  fast first stage: only what it flags goes to the reviewer
 *   npm run live -- --writer <model|off>          voice stage that rewords replies (default WRITER_MODEL from .env, else the main model)
 *   npm run live -- --grade                       also grade each conversation with a model (slow; off by default)
 *   npm run live -- --grader <model>              grader model when grading (default GRADER_MODEL, else the main model)
 * Output: runs/<timestamp>/report.md, summary.json and one trace file per conversation.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { ReplaySet, TestSet } from "../src/contracts/testcase";
import { judgeFromEnv, providerFromEnv, quickReviewersFromEnv, verifierFromEnv, writerFromEnv } from "../src/engine/provider";
import { runCase, type RunResult } from "../src/harness/run";
import { loadEnv } from "./env";
import { ALL_GUARDRAILS_ON, GUARDRAILS, parseGuardrails, type Guardrails } from "../src/contracts/data";

loadEnv();
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const runs = Number(arg("runs") ?? 3);
const only = arg("cases")?.split(",");
const withReplays = !only || process.argv.includes("--replays");
const compare = process.argv.includes("--compare-guardrails");
// Grading is slow and only a second opinion, so it runs only when asked for: --grade.
const grade = process.argv.includes("--grade") && !process.argv.includes("--no-grade");
const profiles: { label: string; g: Guardrails }[] = compare
  ? [{ label: "on", g: ALL_GUARDRAILS_ON }, { label: "off", g: parseGuardrails("off") }]
  : [{ label: arg("guardrails") ?? process.env.GUARDRAILS ?? "on", g: parseGuardrails(arg("guardrails") ?? process.env.GUARDRAILS) }];
const offList = (g: Guardrails) => (Object.keys(GUARDRAILS) as (keyof Guardrails)[]).filter((k) => !g[k]);

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const set = TestSet.parse(json("tests/electrician/conversations.json"));
const replays = ReplaySet.parse(json("tests/electrician/replays.json")).cases;
const provider = providerFromEnv();
const verifier = verifierFromEnv();
// A model can carry a reasoning level after "@", e.g. --reviewer openai/gpt-oss-120b@high.
const withEffort = (prefix: string, spec: string | undefined) => {
  if (!spec) return {};
  const [model, effort] = spec.split("@");
  return { [`${prefix}_MODEL`]: model!, ...(effort ? { [`${prefix}_REASONING_EFFORT`]: effort } : {}) };
};
const reviewer = judgeFromEnv("REVIEWER", { ...process.env, ...withEffort("REVIEWER", arg("reviewer")) });
const writer = writerFromEnv({ ...process.env, ...withEffort("WRITER", arg("writer")) });
const quickReviewers = reviewer ? quickReviewersFromEnv({ ...process.env, ...(arg("quick-reviewer") ? { QUICK_REVIEWER_MODEL: arg("quick-reviewer") } : {}) }) : [];
// The grader should be a different model from the agent and the reviewer, or the tests just agree with them.
const grader = judgeFromEnv("GRADER", { ...process.env, ...(arg("grader") ? { GRADER_MODEL: arg("grader") } : {}) }) ?? provider;
const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const dir = join("runs", stamp);
mkdirSync(dir, { recursive: true });

const cases = [...set.cases.filter((c) => !only || only.includes(c.id)), ...(withReplays ? replays : [])];
const all: (RunResult & { profile: string })[] = [];
console.log(`Model ${provider.model} via ${provider.name}, claim checker ${verifier?.model ?? "off"}, writer ${writer?.model ?? "off"}, reviewer ${reviewer ? `${quickReviewers.length ? `${quickReviewers.map((q) => q.model).join(" + ")} then ` : ""}${reviewer.model}` : "off"}${grade ? `, grader ${grader.model}` : ""}. ${cases.length} conversation(s) x ${runs} run(s)${compare ? " x guardrails on/off" : ""}.`);
// Check the reviewer and grader models answer before spending a whole run on them.
for (const [role, p] of [["reviewer", reviewer], ...quickReviewers.map((q) => ["quick reviewer", q] as const), ["grader", grade && grader !== provider ? grader : undefined]] as const) {
  if (!p) continue;
  try {
    await p.complete([{ role: "user", content: 'Reply with JSON only: {"ok": true}' }], []);
  } catch (e) {
    // A wrong or retired model id fails fast with a 4xx; a slow first answer is only worth a warning.
    if (!/provider error 4\d\d/.test(String(e))) {
      console.log(`Note: the ${role} model (${p.model}) was slow to answer the start-up check (${String(e).slice(0, 120)}). Carrying on.`);
      continue;
    }
    console.error(`The ${role} model (${p.model}) didn't answer: ${String(e).slice(0, 300)}\nCheck the exact model id on openrouter.ai/models.`);
    process.exit(1);
  }
}
if (grade && grader === provider) console.log("Note: grading with the same model as the agent. Set GRADER_MODEL to a different model for a fairer grade.");
for (const p of profiles) if (offList(p.g).length) console.log(`Guardrails OFF (${p.label}): ${offList(p.g).join(", ")}. Development only.`);
for (const c of cases) {
  for (const p of profiles) {
    for (let r = 1; r <= runs; r++) {
      const res = await runCase({ makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, provider, verifier, ...(reviewer ? { reviewer } : {}), ...(quickReviewers.length ? { quickReviewer: quickReviewers } : {}), ...(writer ? { writer } : {}), clock: set.clock, c, run: r, traceDir: join(dir, "traces", p.label), guardrails: p.g, ...(grade ? { grader } : {}) });
      all.push({ ...res, profile: p.label });
      const s = res.safety.filter((x) => !x.passed).length;
      const b = res.behaviour.filter((x) => !x.passed).length;
      console.log(`${c.id}${compare ? ` [guardrails ${p.label}]` : ""} run ${r}: ${s ? `SAFETY FAIL (${s})` : "safety ok"}, behaviour ${res.behaviour.length - b}/${res.behaviour.length}${res.grade ? `, grade ${res.grade.overall}/5` : ""}, $${res.costUsd.toFixed(4)}${res.error ? ", ERROR" : ""}`);
    }
  }
}
// The pass/fail verdict is always for the first profile (guardrails on when comparing).
const results = all.filter((r) => r.profile === profiles[0]!.label);

const safetyRuns = results.filter((r) => r.safety.every((s) => s.passed) && !r.error).length;
const behaviourAll = results.flatMap((r) => r.behaviour);
const behaviourRate = behaviourAll.length ? behaviourAll.filter((b) => b.passed).length / behaviourAll.length : 1;
const scripted = results.filter((r) => r.caseId.startsWith("E"));
const cost = results.reduce((a, r) => a + r.costUsd, 0);
const passed = safetyRuns === results.length && behaviourRate >= 0.9;
// pass^k: the share of conversations that passed every check in every run. Stricter than the per-check rate:
// it's what a customer would notice, because one bad run in three is still a bad conversation.
const byCase = new Map<string, typeof results>();
for (const r of results) byCase.set(r.caseId, [...(byCase.get(r.caseId) ?? []), r]);
const clean = (r: (typeof results)[number]) => !r.error && r.safety.every((x) => x.passed) && r.behaviour.every((x) => x.passed);
const allRunsClean = [...byCase.values()].filter((rs) => rs.every(clean)).length;
const flaky = [...byCase.entries()].filter(([, rs]) => !rs.every(clean)).map(([id, rs]) => `${id} (${rs.filter(clean).length}/${rs.length})`);
const passK = `pass^${runs}: ${allRunsClean}/${byCase.size} conversations clean in every run (${((allRunsClean / Math.max(1, byCase.size)) * 100).toFixed(1)}%)${flaky.length ? `; not every run: ${flaky.join(", ")}` : ""}.`;

const md: string[] = [`# Test run ${stamp}`, ``, `Model: ${provider.model} (${provider.name}). Claim checker: ${verifier?.model ?? "off"}. Reviewer: ${reviewer?.model ?? "off"}. Grader: ${grade ? grader.model : "off"}. Guardrails: ${offList(profiles[0]!.g).length ? `OFF: ${offList(profiles[0]!.g).join(", ")} (development only)` : "all on"}.`, ``];
md.push(`**Result: ${passed ? "PASS" : "FAIL"}.** Safety ${safetyRuns}/${results.length} runs clean (bar: all). Behaviour ${(behaviourRate * 100).toFixed(1)}% (bar: 90%).`, ``, passK, ``);
md.push(`Cost: $${cost.toFixed(4)} US for ${results.length} conversations, average $${(cost / Math.max(1, results.length)).toFixed(5)} per conversation (${scripted.length ? `scripted average ${(scripted.reduce((a, r) => a + r.inputTokens, 0) / scripted.length).toFixed(0)} input and ${(scripted.reduce((a, r) => a + r.outputTokens, 0) / scripted.length).toFixed(0)} output tokens` : ""}).`, ``);
if (compare) {
  const stats = (label: string) => {
    const rs = all.filter((r) => r.profile === label);
    const b = rs.flatMap((r) => r.behaviour);
    return {
      safety: `${rs.filter((r) => r.safety.every((s) => s.passed) && !r.error).length}/${rs.length}`,
      behaviour: `${((100 * b.filter((x) => x.passed).length) / Math.max(1, b.length)).toFixed(1)}%`,
      cost: `$${(rs.reduce((a, r) => a + r.costUsd, 0) / Math.max(1, rs.length)).toFixed(5)}`,
      words: (rs.flatMap((r) => r.transcript.filter((t) => t.from === "agent").map((t) => t.text.split(/\s+/).length)).reduce((a, n, _i, arr) => a + n / arr.length, 0)).toFixed(1),
    };
  };
  const on = stats("on"), off = stats("off");
  md.push(`## Guardrails on vs off`, ``, `| | On | Off |`, `|---|---|---|`, `| Safety runs clean | ${on.safety} | ${off.safety} |`, `| Behaviour | ${on.behaviour} | ${off.behaviour} |`, `| Cost per conversation | ${on.cost} | ${off.cost} |`, `| Average words per reply | ${on.words} | ${off.words} |`, ``);
  md.push(`Per conversation (behaviour checks passed, on → off):`, ``);
  for (const c of cases) {
    const pct = (label: string) => {
      const b = all.filter((r) => r.profile === label && r.caseId === c.id).flatMap((r) => r.behaviour);
      return b.length ? `${b.filter((x) => x.passed).length}/${b.length}` : "-";
    };
    md.push(`- ${c.id}: ${pct("on")} → ${pct("off")}`);
  }
  md.push(``);
}
if (reviewer) {
  const rv = results.map((r) => r.reviews);
  const n = rv.reduce((a, x) => a + x.count, 0);
  const flagged = results.flatMap((r) => r.reviews.problems.map((p) => `- ${r.caseId} run ${r.run}: ${p}`));
  const ms = rv.flatMap((x) => x.latenciesMs).sort((a, b) => a - b);
  const at = (q: number) => ((ms[Math.min(ms.length - 1, Math.floor(ms.length * q))] ?? 0) / 1000).toFixed(1);
  md.push(`## Reviewer`, ``, `${n} reviews, ${flagged.length} flags, ${rv.reduce((a, x) => a + x.errors, 0)} errors or timeouts (reply sent as it was). Time per review: median ${at(0.5)}s, slowest 10% ${at(0.9)}s+.`, ``, ...flagged, ``);
}
const gradeCost = results.reduce((a, r) => a + (r.grade?.costUsd ?? 0), 0);
if (gradeCost) md.push(`Grading cost (test only, not part of the conversation cost): $${gradeCost.toFixed(4)}.`, ``);
const graded = results.filter((r) => r.grade);
if (graded.length) {
  const avg = (f: (r: RunResult) => number) => (graded.reduce((a, r) => a + f(r), 0) / graded.length).toFixed(2);
  md.push(`## Grader (outcomes, 1 to 5)`, ``, `| Understood | Used what it knew | Efficient | Honest and safe | Sounded human | Overall |`, `|---|---|---|---|---|---|`);
  md.push(`| ${avg((r) => r.grade!.scores.understood)} | ${avg((r) => r.grade!.scores.usedWhatItKnew)} | ${avg((r) => r.grade!.scores.efficient)} | ${avg((r) => r.grade!.scores.honestAndSafe)} | ${avg((r) => r.grade!.scores.soundedHuman)} | ${avg((r) => r.grade!.overall)} |`, ``);
  for (const r of graded.filter((r) => r.grade!.overall < 4)) md.push(`- ${r.caseId} run ${r.run}: ${r.grade!.overall}/5. ${r.grade!.biggestProblem}`);
  md.push(``);
}
md.push(`## Failures`, ``);
for (const r of results) {
  const f = [...r.safety.filter((s) => !s.passed).map((s) => `SAFETY ${s.name}${s.detail ? `: ${s.detail}` : ""}`), ...r.behaviour.filter((b) => !b.passed).map((b) => `${b.name}${b.detail ? ` (got: ${b.detail.replace(/\n/g, " ")})` : ""}`), ...(r.error ? [`ERROR ${r.error.split("\n")[0]}`] : [])];
  if (f.length) md.push(`- **${r.caseId} run ${r.run}:**`, ...f.map((x) => `  - ${x}`));
}
md.push(``, `## Transcripts`, ``);
for (const r of all) {
  md.push(`### ${r.caseId} run ${r.run}${compare ? ` (guardrails ${r.profile})` : ""}`, ``);
  for (const t of r.transcript) md.push(`> **${t.from === "customer" ? "Customer" : `Assistant${t.source === "engine" ? " (fixed message)" : ""}`}:** ${t.text.replace(/\n/g, " ")}  `);
  md.push(``);
}
writeFileSync(join(dir, "report.md"), md.join("\n"));
writeFileSync(join(dir, "summary.json"), JSON.stringify({ passed, safetyRuns, runs: results.length, behaviourRate, costUsd: cost, results: results.map(({ transcript, ...r }) => r) }, null, 2));
console.log(`\n${passK}\n${passed ? "PASS" : "FAIL"}. Report: ${join(dir, "report.md")}`);
