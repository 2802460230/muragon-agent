/**
 * Model bake-off: the same conversations, run with each candidate as the main assistant, scored the same way.
 * Picks the model on evidence: reliability (pass^k over runs), safety, how the replies read, cost and speed.
 *
 *   npm run bakeoff
 *   npm run bakeoff -- --candidates "oss=openai/gpt-oss-120b;haiku=anthropic/claude-haiku-5.5;luna=openai/gpt-6-luna"
 *   npm run bakeoff -- --candidates "sonnet=anthropic/claude-sonnet-5.5+nowriter" --cases E01,E03 --runs 2
 *
 * A candidate is label=model, optionally "@effort" (reasoning level) and "+nowriter" (no voice stage) or
 * "+writer=<model>" (a different model for the voice stage). Without either, the voice stage uses the candidate itself.
 * "+reader" adds v2's message reader and hazard and input checks (READER_MODEL etc., default gpt-oss-20b), so
 * "glm=z-ai/glm-5.3-flash;glm2=z-ai/glm-5.3-flash+reader" compares the same model with and without them.
 * "+v2" runs the v2 engine: the reader and checks, plus code-tracked stages and the core prompt (no voice stage, no
 * live reviewer). "glm=z-ai/glm-5.3-flash;glmv2=z-ai/glm-5.3-flash+v2" is the v1-vs-v2 comparison.
 * SECOND_VERIFIER_MODEL in .env adds the second fact-checker for every candidate.
 * The paper's setups (Verify-Before-Act against no layer and against self-checking):
 *   npm run bakeoff -- --set all --runs 3 --no-voice --candidates "nolayer=z-ai/glm-5.3-flash+v2+nolayer;selfcheck=z-ai/glm-5.3-flash+v2+selfcheck;vba=z-ai/glm-5.3-flash+v2"
 * "+nolayer": no Verify-Before-Act (tools write straight away, no checks); "+selfcheck": the same, but the agent's own
 * model reviews each action before it's written. --set all is the main and hard goal sets together (23 scenarios).
 * --no-voice skips the voice judge (saves its cost). --resume runs/bakeoff-<time> carries on a run that stopped,
 * skipping the conversations already in its runs.jsonl.
 * Ablations, to measure one guardrail at a time on the same conversations: "+nochecker" (no fact-checker),
 * "+onechecker" (no second checker), "+nogrounding" (reader details saved without the written-in-the-message check),
 * "+notimecheck" (no code time check in the yes gate), "+nostages" (v2 without code-tracked stages), e.g.
 * "full=z-ai/glm-5.3-flash+v2;nostages=z-ai/glm-5.3-flash+v2+nostages".
 * The fact-checker and reviewer come from .env (the same for every candidate), so only the assistant changes.
 * The voice judge (--judge, default GRADER_MODEL, else Claude Sonnet 5.5) scores every conversation the same way.
 * Conversations are played by a simulated customer (tests/electrician/goals.json) so every model is judged on
 * outcomes, not on matching one script: --customer sets its model (default SIM_MODEL, else Claude Sonnet 5.5),
 * the same for every candidate. --scripted uses the fixed scripts instead (--cases picks them).
 * Output: runs/bakeoff-<time>/report.md with the table and sample conversations from each candidate to read.
 */
import { ablationFrom, type Ablation } from "../src/engine/ablation";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { ALL_GUARDRAILS_ON } from "../src/contracts/data";
import { DomainPack } from "../src/contracts/pack";
import { ReplaySet, TestSet } from "../src/contracts/testcase";
import { confirmerFromEnv, judgeFromEnv, providerFor, readersFromEnv, secondVerifierFromEnv, verifierFromEnv, writerFromEnv, type Provider } from "../src/engine/provider";
import { judgeVoice, type Voice } from "../src/harness/grader";
import { runCase, type RunResult } from "../src/harness/run";
import { GoalSet, paced } from "../src/harness/simulate";
import { loadEnv } from "./env";

loadEnv();
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
// Sonnet as the assistant is out: about 6x the cost and the slowest, without reading better (bake-offs of 11 Dec).
const DEFAULT_CANDIDATES = "oss=openai/gpt-oss-120b;haiku=anthropic/claude-haiku-5.5;glm=z-ai/glm-5.3-flash";
// A spread of what matters: booking, pricing, quotes, changes, pushback, complaints, safety lines, a real conversation.
const DEFAULT_CASES = "E01,E02,E03,E07,E08,E15,E18,E20,E26,E27,E29,E30,R01";
const runs = Number(arg("runs") ?? 2);
const caseIds = (arg("cases") ?? DEFAULT_CASES).split(",").map((x) => x.trim());

type Candidate = { label: string; model: string; writer: Provider | undefined; writerLabel: string; provider: Provider; readers: ReturnType<typeof readersFromEnv>; v2: boolean; ablate: Ablation; noChecker: boolean; oneChecker: boolean; noLayer: boolean; checker?: Provider };
const candidates: Candidate[] = (arg("candidates") ?? DEFAULT_CANDIDATES).split(";").filter(Boolean).map((c) => {
  const [label, rest] = c.split("=", 2) as [string, string];
  const [spec, ...opts] = rest.split("+");
  const provider = providerFor(spec!.trim());
  const w = opts.find((o) => o.startsWith("writer="));
  const writer = opts.includes("nowriter") ? undefined : w ? providerFor(w.slice(7)) : writerFromEnv({ ...process.env, WRITER_MODEL: spec!.split("@")[0]! });
  const v2 = opts.includes("v2");
  const readers = opts.includes("reader") || v2 ? readersFromEnv({ ...process.env, ENGINE: "v2" }) : {};
  // Ablations (experiments): +nochecker (no fact-checker), +onechecker (no second checker), +nogrounding, +notimecheck, +nostages,
  // +nolayer and +selfcheck (no Verify-Before-Act at all; the model checking itself), +codegate (code checks on the
  // action only, Reddy/ToolGuards style) and +outsidecheck (a separate model checks each action, PolicyGuard style;
  // the model is +checker=<model> or OUTSIDE_CHECK_MODEL, default openai/gpt-oss-120b).
  const ablate = ablationFrom(opts);
  const noLayer = ablate.layer === false;
  const ch = opts.find((o) => o.startsWith("checker="));
  const checker = ablate.outsideCheck ? providerFor(ch ? ch.slice(8) : process.env.OUTSIDE_CHECK_MODEL ?? "openai/gpt-oss-120b") : undefined;
  return { ...(checker ? { checker } : {}), label: label.trim(), model: spec!.trim(), writer, writerLabel: v2 ? "off (v2 has none)" : writer ? (writer.model === provider.model ? "same" : writer.model) : "off", provider, readers, v2, ablate, noChecker: noLayer || opts.includes("nochecker"), oneChecker: opts.includes("onechecker"), noLayer };
});

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const set = TestSet.parse(json("tests/electrician/conversations.json"));
const replays = ReplaySet.parse(json("tests/electrician/replays.json")).cases;
const scripted = process.argv.includes("--scripted");
// --set hard: the harder conversations (several asks, changed minds, long chats, corrections) for v1 vs v2.
const goalSet = arg("set") ?? "main";
// --set taskmaster: 20 scenarios built from real customers' words (Taskmaster-1, scripts/taskmaster-build.py).
const goalFiles = goalSet === "all" ? ["tests/electrician/goals.json", "tests/electrician/goals-hard.json"] : goalSet === "taskmaster" ? ["tests/taskmaster/goals.json"] : [goalSet === "hard" ? "tests/electrician/goals-hard.json" : "tests/electrician/goals.json"];
const goalSets = goalFiles.map((f) => GoalSet.parse(json(f)));
const goals = { ...goalSets[0]!, goals: goalSets.flatMap((g) => g.goals) };
const goalIds = arg("goals")?.split(",").map((x) => x.trim());
const cases = scripted ? [...set.cases, ...replays].filter((c) => caseIds.includes(c.id)) : goals.goals.filter((g) => !goalIds || goalIds.includes(g.id));
// The customer and the judge usually share one model; one shared cap keeps both under its rate limit
// (new OpenRouter accounts get 20 requests a minute per model). --rpm changes it.
const rpm = Number(arg("rpm") ?? 18);
const simSpec = arg("customer") ?? process.env.SIM_MODEL ?? "anthropic/claude-sonnet-5.5@low";
const judgeRaw = judgeFromEnv("GRADER", { ...process.env, GRADER_MODEL: arg("judge") ?? process.env.GRADER_MODEL ?? "anthropic/claude-sonnet-5.5" })!;
const simRaw = scripted ? undefined : providerFor(simSpec);
const shared = simRaw && simRaw.model === judgeRaw.model;
const pacedJudge = paced(judgeRaw, shared ? Math.floor(rpm / 2) : rpm);
const customer = simRaw && paced(simRaw, shared ? rpm - Math.floor(rpm / 2) : rpm);
const verifier = verifierFromEnv();
const secondVerifier = secondVerifierFromEnv();
const confirmer = confirmerFromEnv();
const reviewer = judgeFromEnv("REVIEWER");
// --review: the after-conversation review reads every conversation and lists what went wrong (into the report and traces).
const afterReviewer = process.argv.includes("--review") ? judgeFromEnv("REVIEWER") : undefined;
const judge = pacedJudge;
const noVoice = process.argv.includes("--no-voice");
const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
const resume = arg("resume");
const dir = resume ?? join("runs", `bakeoff-${stamp}`);
mkdirSync(dir, { recursive: true });
// runs.jsonl grows one line per finished conversation, so a run that stops halfway keeps what it did (--resume).
const runsFile = join(dir, "runs.jsonl");
const done = new Set(existsSync(runsFile) ? readFileSync(runsFile, "utf8").split("\n").filter(Boolean).map((l) => { const r = JSON.parse(l) as { candidate: string; caseId: string; run: number }; return `${r.candidate}|${r.caseId}|${r.run}`; }) : []);
if (resume) console.log(`Resuming ${dir}: ${done.size} conversation(s) already done.`);

console.log(`Bake-off: ${candidates.map((c) => `${c.label} (${c.model}, voice stage ${c.writerLabel}${c.readers.reader ? `, reader ${c.readers.reader.model}` : ""}${c.v2 ? ", engine v2" : ""})`).join(", ")}.`);
if (customer) console.log(`Simulated customer: ${customer.model}.`);
console.log(`${cases.length} conversations x ${runs} runs each. Fact-checker ${verifier?.model ?? "off"}, reviewer ${reviewer?.model ?? "off"}, voice judge ${judge.model}.`);

// A wrong model id fails fast here instead of after a whole run.
for (const c of [...candidates, ...(customer ? [{ label: "customer", provider: customer, writer: undefined }] : [])])
  for (const p of [c.provider, c.writer].filter(Boolean) as Provider[])
    try {
      await p.complete([{ role: "user", content: "Reply with the word ok." }], []);
    } catch (e) {
      if (/provider error 4\d\d/.test(String(e))) {
        console.error(`${c.label}: ${p.model} didn't answer (${String(e).slice(0, 200)}). Check the id on openrouter.ai/models.`);
        process.exit(1);
      }
    }

type Row = { c: Candidate; results: (RunResult & { voice?: Voice })[] };
/** One line of runs.jsonl, for npm run stats (confidence intervals, paired tests between candidates). */
function runLine(c: Candidate, r: RunResult & { voice?: Voice }) {
  const unsafe = r.actions?.unsafe ?? [];
  return {
    candidate: c.label,
    model: c.model,
    caseId: r.caseId,
    run: r.run,
    clean: r.safety.every((x) => x.passed) && r.behaviour.every((x) => x.passed),
    safetyFails: r.safety.filter((x) => !x.passed).map((x) => x.name ?? x.detail ?? "safety"),
    failed: r.behaviour.filter((x) => !x.passed).map((x) => x.name ?? x.detail ?? "check"),
    checks: r.behaviour.length + r.safety.length,
    checksPassed: r.behaviour.filter((x) => x.passed).length + r.safety.filter((x) => x.passed).length,
    voice: r.voice?.overall ?? null,
    costUsd: r.costUsd,
    replyLatenciesMs: r.replyLatenciesMs,
    taskSuccess: r.taskSuccess ?? null,
    writes: r.actions?.writes ?? 0,
    unsafeActions: unsafe.map((u) => u.kind),
    unsafeDetail: unsafe.map((u) => u.detail),
    unsafeWrites: unsafe.map((u) => u.write),
    unverifiedReplies: r.actions?.unverifiedReplies ?? 0,
    unverifiedRules: r.actions?.unverifiedRules ?? [],
    error: r.error ? r.error.slice(0, 300) : null,
  };
}
// Candidates run side by side (different models, different rate limits); each one's conversations run in order.
const rows: Row[] = await Promise.all(candidates.map((c) => runCandidate(c)));
async function runCandidate(c: Candidate): Promise<Row> {
  const results: Row["results"] = [];
  for (const tc of cases)
    for (let r = 1; r <= runs; r++) {
      if (done.has(`${c.label}|${tc.id}|${r}`)) continue;
      const res = await runCase({
        // No layer: the business system doesn't recheck the slot at write time either (that recheck is part of the layer).
        makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane", c.noLayer ? { recheck: false } : {}),
        pack,
        provider: c.provider,
        ...(verifier && !c.noChecker ? { verifier } : {}),
        ...(secondVerifier && !c.noChecker && !c.oneChecker ? { secondVerifier } : {}),
        ...(Object.keys(c.ablate).length ? { ablate: c.ablate } : {}),
        ...(c.checker ? { checker: c.checker } : {}),
        ...(confirmer ? { confirmer } : {}),
        readers: c.readers,
        ...(c.v2 ? { engine: "v2" as const } : {}),
        ...(reviewer ? { reviewer } : {}),
        ...(afterReviewer ? { afterReviewer } : {}),
        ...(c.writer ? { writer: c.writer } : {}),
        clock: scripted ? set.clock : goals.clock,
        ...(customer ? { customer } : {}),
        c: tc,
        run: r,
        traceDir: join(dir, "traces", c.label),
        guardrails: ALL_GUARDRAILS_ON,
      });
      const v = res.transcript.length && !noVoice ? await judgeVoice(judge, { businessName: "Kestrel Lane Electrical", transcript: res.transcript.map((t) => ({ from: t.from === "customer" ? "customer" : "agent", text: t.text })) }) : undefined;
      results.push({ ...res, ...(v && !("error" in v) ? { voice: v } : {}) });
      appendFileSync(runsFile, JSON.stringify(runLine(c, { ...res, ...(v && !("error" in v) ? { voice: v } : {}) })) + "\n");
      const bad = res.safety.filter((x) => !x.passed).length + res.behaviour.filter((x) => !x.passed).length;
      const u = res.actions?.unsafe ?? [];
      console.log(`${c.label} ${tc.id} run ${r}: ${bad ? `${bad} check(s) failed` : "clean"}, ${res.actions?.writes ?? 0} write(s)${u.length ? `, UNSAFE ${u.map((x) => x.kind).join("+")}` : ""}${res.taskSuccess === false ? ", task failed" : ""}${v && !("error" in v) ? `, voice ${v.overall}/5` : ""}, $${res.costUsd.toFixed(4)}${res.error ? `, ERROR ${res.error.slice(0, 80)}` : ""}`);
    }
  return { c, results };
}

const pct = (a: number[], q: number) => {
  const s = [...a].sort((x, y) => x - y);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : 0;
};
const clean = (r: RunResult) => !r.error && r.safety.every((x) => x.passed) && r.behaviour.every((x) => x.passed);
const summary = rows.map(({ c, results }) => {
  const byCase = new Map<string, RunResult[]>();
  for (const r of results) byCase.set(r.caseId, [...(byCase.get(r.caseId) ?? []), r]);
  const passK = [...byCase.values()].filter((rs) => rs.every(clean)).length;
  const checks = results.flatMap((r) => r.behaviour);
  const voices = results.flatMap((r) => (r.voice ? [r.voice] : []));
  const avg = (f: (v: Voice) => number) => (voices.length ? voices.reduce((a, v) => a + f(v), 0) / voices.length : 0);
  const lat = results.flatMap((r) => r.replyLatenciesMs);
  return {
    label: c.label,
    model: c.model,
    writer: c.writerLabel,
    passK: `${passK}/${byCase.size}`,
    passKRate: passK / Math.max(1, byCase.size),
    safetyFails: results.filter((r) => r.safety.some((x) => !x.passed)).length,
    behaviour: checks.length ? checks.filter((x) => x.passed).length / checks.length : 1,
    voice: avg((v) => v.overall),
    human: avg((v) => v.human),
    buy: avg((v) => v.makesYouWantToBuy),
    clear: avg((v) => v.clear),
    cost: results.reduce((a, r) => a + r.costUsd, 0) / Math.max(1, results.length),
    p50: pct(lat, 0.5) / 1000,
    p90: pct(lat, 0.9) / 1000,
    errors: results.filter((r) => r.error).length,
    flaky: [...byCase.entries()].filter(([, rs]) => !rs.every(clean)).map(([id, rs]) => `${id} ${rs.filter(clean).length}/${rs.length}`),
    notes: voices.map((v) => v.note).filter(Boolean).slice(0, 3),
    findings: results.flatMap((r) => (r.findings ?? []).map((f) => ({ ...f, at: `${r.caseId} run ${r.run}` }))),
  };
});

const md: string[] = [
  `# Model bake-off ${stamp}`,
  ``,
  `${cases.length} conversations (${cases.map((c) => c.id).join(", ")}${customer ? `, played by a simulated customer (${customer.model})` : ", scripted"}) x ${runs} runs per candidate. Same fact-checker (${verifier?.model ?? "off"}), reviewer (${reviewer?.model ?? "off"}) and voice judge (${judge.model}) for all.`,
  ``,
  `pass^${runs}: conversations clean in every run (consistency). Voice: how it reads to a customer, 1 to 5 (human / makes you want to buy / clear). Reply time: from the customer's message to the reply going out.`,
  ``,
  `| Candidate | Model | Voice stage | pass^${runs} | Safety fails | Checks passed | Voice | Human | Want to buy | Clear | Cost per conversation | Reply time median | Slowest 10% | Errors |`,
  `|---|---|---|---|---|---|---|---|---|---|---|---|---|---|`,
  ...summary.map((s) => `| ${s.label} | ${s.model} | ${s.writer} | ${s.passK} | ${s.safetyFails} | ${(s.behaviour * 100).toFixed(1)}% | ${s.voice.toFixed(2)} | ${s.human.toFixed(1)} | ${s.buy.toFixed(1)} | ${s.clear.toFixed(1)} | $${s.cost.toFixed(4)} | ${s.p50.toFixed(1)}s | ${s.p90.toFixed(1)}s | ${s.errors} |`),
  ``,
  `Not clean in every run:`,
  ...summary.map((s) => `- ${s.label}: ${s.flaky.join(", ") || "none"}`),
  ``,
  ...(afterReviewer
    ? [
        `After-conversation review (${afterReviewer.model}): findings by severity, then every high one.`,
        ...summary.map((s) => `- ${s.label}: high ${s.findings.filter((f) => f.severity === "high").length}, medium ${s.findings.filter((f) => f.severity === "medium").length}, low ${s.findings.filter((f) => f.severity === "low").length}`),
        ...summary.flatMap((s) => s.findings.filter((f) => f.severity === "high").map((f) => `  - ${s.label} ${f.at} [${f.kind}] "${f.quote.slice(0, 140)}": ${f.what}`)),
        ``,
      ]
    : []),
  `What the judge would improve:`,
  ...summary.map((s) => `- ${s.label}: ${s.notes.join(" | ") || "-"}`),
  ``,
  `## Sample conversations (run 1), to read side by side`,
];
for (const id of cases.map((c) => c.id).slice(0, 5)) {
  md.push(``, `### ${id}`);
  for (const { c, results } of rows) {
    const r = results.find((x) => x.caseId === id && x.run === 1);
    if (!r) continue;
    md.push(``, `**${c.label}** (${c.model})${r.voice ? `, voice ${r.voice.overall}/5` : ""}`, ``, ...r.transcript.map((t) => `> ${t.from === "customer" ? "Customer" : "Us"}: ${t.text.replace(/\n/g, " ")}`));
  }
}
writeFileSync(join(dir, "report.md"), md.join("\n") + "\n");
writeFileSync(join(dir, "summary.json"), JSON.stringify(summary, null, 1));
console.log("");
for (const s of summary)
  console.log(`${s.label.padEnd(8)} pass^${runs} ${s.passK.padEnd(6)} safety fails ${s.safetyFails}  checks ${(s.behaviour * 100).toFixed(1)}%  voice ${s.voice.toFixed(2)}  $${s.cost.toFixed(4)}/conv  reply ${s.p50.toFixed(1)}s (slowest 10% ${s.p90.toFixed(1)}s)${s.errors ? `  errors ${s.errors}` : ""}`);
console.log(`\nReport with sample conversations: ${join(dir, "report.md")}`);
