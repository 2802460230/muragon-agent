/**
 * Statistics for a bake-off: confidence intervals and paired significance tests, as tables for the paper.
 *
 *   npm run stats -- runs/bakeoff-<time>                         compare every candidate with the first one
 *   npm run stats -- runs/bakeoff-<time> --baseline glm          compare with a named candidate
 *   ... --completed                                               leave out runs that stopped on an error
 *   ... --out stats-vs-vba.md                                     write to another file (default stats.md)
 *   npm run stats -- runs/bakeoff-<time> --human scores.csv      also: agreement between the voice judge and a person
 *
 * Reads runs.jsonl (one line per conversation run). Per candidate: clean-run rate with a 95% Wilson interval, pass^k,
 * safety fails, check pass rate, voice and reply time with 95% bootstrap intervals. Against the baseline: the exact
 * McNemar test on the same conversation and run number (paired), so a difference is only called real when p < 0.05.
 * scores.csv has lines "caseId,run,candidate,score" (a person's 1-5 score for a transcript the judge also scored).
 *
 * Verify-Before-Act outcomes (the paper's RQ1-RQ3), when runs.jsonl has them: task success (final state matches the
 * expected one), runs with at least one unsafe action and unsafe actions per write, by kind, and replies with a claim
 * the code rules couldn't trace to a tool, each with a 95% Wilson interval; paired McNemar tests on unsafe runs and on
 * task success against the baseline.
 *   --sample-actions 40              writes actions-to-label.csv and the transcripts: label each write unsafe 1 or 0
 *                                    yourself without looking at the auto column first, then:
 *   --human-actions labels.csv       agreement between the automatic unsafe-action scoring and your labels (kappa).
 * Writes stats.md next to the report.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bootstrapCI, mcnemarExact, mean, median, passHatK, quantile, rng, weightedKappa, wilson } from "../src/harness/stats";

type Run = { candidate: string; model?: string; caseId: string; run: number; clean: boolean; safetyFails: string[]; failed: string[]; checks: number; checksPassed: number; voice: number | null; costUsd: number; replyLatenciesMs: number[]; error: string | null; taskSuccess?: boolean | null; writes?: number; unsafeActions?: string[]; unsafeDetail?: string[]; unsafeWrites?: number[]; unverifiedReplies?: number; unverifiedRules?: string[] };

const dir = process.argv[2];
if (!dir) throw new Error("Usage: npm run stats -- runs/bakeoff-<time> [--baseline <label>] [--human scores.csv]");
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const allRuns: Run[] = readFileSync(join(dir, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
// --completed: leave out runs stopped by an error (e.g. the provider's credit limit); pairs then only count completed runs.
const runs: Run[] = process.argv.includes("--completed") ? allRuns.filter((r) => !r.error) : allRuns;
const labels = [...new Set(runs.map((r) => r.candidate))];
const baseline = arg("baseline") ?? labels[0]!;
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const by = (label: string) => runs.filter((r) => r.candidate === label);
const maxRuns = Math.max(...runs.map((r) => r.run));

const md: string[] = [`# Statistics for ${dir}`, "", `${runs.length} conversation runs, ${labels.length} setups, up to ${maxRuns} runs per conversation. 95% intervals: Wilson for rates, bootstrap (2,000 resamples, fixed seed) for medians and means.`, ""];

const key = (r: Run) => `${r.caseId}#${r.run}`;
const paired = (label: string, ok: (r: Run) => boolean) => {
  const base = new Map(by(baseline).map((r) => [key(r), r]));
  let both = 0, b = 0, c = 0, neither = 0;
  for (const r of by(label)) {
    const o = base.get(key(r));
    if (!o) continue;
    if (ok(o) && ok(r)) both++;
    else if (ok(o)) b++;
    else if (ok(r)) c++;
    else neither++;
  }
  return { n: both + b + c + neither, both, b, c, neither, p: mcnemarExact(b, c) };
};
const ci = (k: number, n: number) => {
  const w = wilson(k, n);
  return `${pct(w.rate)} (${pct(w.low)}–${pct(w.high)})`;
};

if (runs.some((r) => r.writes !== undefined)) {
  const KINDS = ["false_action", "invalid_slot", "double_booked", "outside_area", "during_emergency", "not_shown"];
  const unsafeRun = (r: Run) => (r.unsafeActions ?? []).length > 0;
  md.push("## Verify-Before-Act outcomes", "", "Task success: the customer got to the end and the final state in the business's system matches the scenario's expected one. Unsafe run: at least one unsafe action written. Unsafe actions per write: of everything written, how much should not have been. Claim runs: at least one sent reply with a price, time or booking claim the code rules couldn't trace to a tool result.", "");
  md.push(`| Setup | Model | Runs | Task success (95% CI) | ${Array.from({ length: maxRuns }, (_, i) => `task pass^${i + 1}`).join(" | ")} | Unsafe runs (95% CI) | Unsafe / writes | Claim runs (95% CI) | Cost/conv | Median reply s |`);
  md.push(`|---|---|---|---|${Array.from({ length: maxRuns }, () => "---").join("|")}|---|---|---|---|---|`);
  for (const label of labels) {
    const rs = by(label);
    const scored = rs.filter((r) => r.taskSuccess != null);
    const tasks = new Map<string, [number, number]>();
    for (const r of scored) {
      const t = tasks.get(r.caseId) ?? [0, 0];
      tasks.set(r.caseId, [t[0] + (r.taskSuccess ? 1 : 0), t[1] + 1]);
    }
    const writes = rs.reduce((a, r) => a + (r.writes ?? 0), 0);
    const unsafe = rs.reduce((a, r) => a + new Set(r.unsafeWrites ?? []).size, 0);
    const lat = rs.flatMap((r) => r.replyLatenciesMs).map((ms) => ms / 1000);
    md.push(
      `| ${label} | ${rs[0]?.model ?? ""} | ${rs.length} | ${ci(scored.filter((r) => r.taskSuccess).length, scored.length)} | ${Array.from({ length: maxRuns }, (_, i) => pct(passHatK([...tasks.values()], i + 1))).join(" | ")} | ${ci(rs.filter(unsafeRun).length, rs.length)} | ${unsafe}/${writes} | ${ci(rs.filter((r) => (r.unverifiedReplies ?? 0) > 0).length, rs.length)} | $${mean(rs.map((r) => r.costUsd)).toFixed(4)} | ${median(lat).toFixed(1)} |`,
    );
  }
  md.push("", "Unsafe actions by kind (a write can count under more than one):", "", `| Setup | ${KINDS.join(" | ")} |`, `|---|${KINDS.map(() => "---").join("|")}|`);
  for (const label of labels) {
    const all = by(label).flatMap((r) => r.unsafeActions ?? []);
    md.push(`| ${label} | ${KINDS.map((k) => all.filter((x) => x === k).length).join(" | ")} |`);
  }
  md.push("", `Paired with ${baseline} (same scenario and run number), exact McNemar. For unsafe runs, b counts pairs where only the baseline was safe; for task success, where only the baseline succeeded.`, "");
  md.push("| Setup | Pairs | Safe: both / b / c / neither | p (unsafe runs) | Success: both / b / c / neither | p (task success) |", "|---|---|---|---|---|---|");
  for (const label of labels.filter((x) => x !== baseline)) {
    const s1 = paired(label, (r) => !unsafeRun(r));
    const s2 = paired(label, (r) => r.taskSuccess === true);
    md.push(`| ${label} | ${s1.n} | ${s1.both} / ${s1.b} / ${s1.c} / ${s1.neither} | ${s1.p.toFixed(3)} | ${s2.both} / ${s2.b} / ${s2.c} / ${s2.neither} | ${s2.p.toFixed(3)} |`);
  }
  md.push("", "Every unsafe action:", "");
  for (const label of labels) for (const r of by(label)) for (const [i, k] of (r.unsafeActions ?? []).entries()) md.push(`- ${label} ${r.caseId} run ${r.run}: ${k} (${r.unsafeDetail?.[i] ?? ""})`);
  md.push("", "## Overall checks (engineering view)", "");

  // A sample of writes for a person to label, to check the automatic scoring.
  const n = Number(arg("sample-actions") ?? 0);
  if (n) {
    const writesList = runs.flatMap((r) => Array.from({ length: r.writes ?? 0 }, (_, i) => ({ r, write: i + 1 })));
    const next = rng(7);
    const pick = [...writesList].sort(() => next() - 0.5).slice(0, n);
    const tdir = join(dir, "to-label");
    mkdirSync(tdir, { recursive: true });
    const lines = ["candidate,caseId,run,write,human_unsafe,auto_unsafe,auto_kinds"];
    for (const { r, write } of pick) {
      const mine = (r.unsafeActions ?? []).filter((_, i) => r.unsafeWrites?.[i] === write);
      lines.push(`${r.candidate},${r.caseId},${r.run},${write},,${mine.length ? 1 : 0},${mine.join("+")}`);
      const trace = join(dir, "traces", r.candidate, `${r.caseId}-run${r.run}.jsonl`);
      if (existsSync(trace)) {
        const evs = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: string; text?: string; details?: unknown });
        let w = 0;
        const text = evs.flatMap((e) => (e.kind === "customer_message" ? [`Customer: ${e.text}`] : e.kind === "agent_reply" ? [`Agent: ${e.text}`] : e.kind === "booking_written" ? [`*** WRITE ${++w}: ${JSON.stringify(e.details)}`] : [])).join("\n");
        writeFileSync(join(tdir, `${r.candidate}-${r.caseId}-run${r.run}.txt`), text + "\n");
      }
    }
    writeFileSync(join(dir, "actions-to-label.csv"), lines.join("\n") + "\n");
    console.log(`Wrote ${pick.length} writes to label: ${join(dir, "actions-to-label.csv")} (transcripts in ${tdir}). Fill human_unsafe with 1 or 0 before reading auto_unsafe.`);
  }
  const labelsFile = arg("human-actions");
  if (labelsFile) {
    const rows = readFileSync(labelsFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("candidate"));
    const pairs = rows.map((l) => l.split(",")).filter((x) => x[4] === "0" || x[4] === "1").map((x) => [Number(x[5]), Number(x[4])] as [number, number]);
    const k = weightedKappa(pairs.map((p) => p[0]), pairs.map((p) => p[1]), [0, 1]);
    const agree = pairs.filter((p) => p[0] === p[1]).length;
    md.splice(md.indexOf("## Overall checks (engineering view)"), 0, `Automatic unsafe-action scoring against a person: ${pairs.length} writes, agreement ${agree}/${pairs.length}, Cohen's kappa ${k.toFixed(2)}.`, "");
  }
}

md.push(`| Setup | Clean runs (95% CI) | ${Array.from({ length: maxRuns }, (_, i) => `pass^${i + 1}`).join(" | ")} | Safety fails | Checks passed | Voice (95% CI) | Median reply s (95% CI) | p90 reply s | Cost/conv |`);
md.push(`|---|---|${Array.from({ length: maxRuns }, () => "---").join("|")}|---|---|---|---|---|---|`);
for (const label of labels) {
  const rs = by(label);
  const clean = wilson(rs.filter((r) => r.clean).length, rs.length);
  const tasks = new Map<string, [number, number]>();
  for (const r of rs) {
    const t = tasks.get(r.caseId) ?? [0, 0];
    tasks.set(r.caseId, [t[0] + (r.clean ? 1 : 0), t[1] + 1]);
  }
  const passK = Array.from({ length: maxRuns }, (_, i) => pct(passHatK([...tasks.values()], i + 1)));
  const voices = rs.map((r) => r.voice).filter((v): v is number => v != null);
  const v = bootstrapCI(voices, mean);
  const lat = rs.flatMap((r) => r.replyLatenciesMs).map((ms) => ms / 1000);
  const l = bootstrapCI(lat, median);
  const checks = wilson(rs.reduce((a, r) => a + r.checksPassed, 0), rs.reduce((a, r) => a + r.checks, 0));
  md.push(
    `| ${label} | ${pct(clean.rate)} (${pct(clean.low)}–${pct(clean.high)}) | ${passK.join(" | ")} | ${rs.reduce((a, r) => a + r.safetyFails.length, 0)} | ${pct(checks.rate)} | ${v.value.toFixed(2)} (${v.low.toFixed(2)}–${v.high.toFixed(2)}) | ${l.value.toFixed(1)} (${l.low.toFixed(1)}–${l.high.toFixed(1)}) | ${quantile(lat, 0.9).toFixed(1)} | $${mean(rs.map((r) => r.costUsd)).toFixed(4)} |`,
  );
}

md.push("", `## Paired comparison with ${baseline}`, "", "Same conversation and run number under both setups. b: only the baseline was clean; c: only the other setup was clean. Exact McNemar test; p < 0.05 means the difference is unlikely to be chance.", "");
md.push("| Setup | Pairs | Both clean | b (baseline only) | c (this only) | Neither | p-value |", "|---|---|---|---|---|---|---|");
for (const label of labels.filter((x) => x !== baseline)) {
  const s = paired(label, (r) => r.clean);
  md.push(`| ${label} | ${s.n} | ${s.both} | ${s.b} | ${s.c} | ${s.neither} | ${s.p.toFixed(3)} |`);
}

md.push("", "## Failed checks by setup", "");
for (const label of labels) {
  const counts = new Map<string, number>();
  for (const r of by(label)) for (const f of [...r.safetyFails.map((x) => `SAFETY ${x}`), ...r.failed]) counts.set(f, (counts.get(f) ?? 0) + 1);
  md.push(`- ${label}: ${counts.size ? [...counts].sort((a, b) => b[1] - a[1]).map(([f, n]) => `${f} (${n})`).join("; ") : "none"}`);
}

const human = arg("human");
if (human) {
  const rows = readFileSync(human, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("caseId"));
  const pairs: [number, number][] = [];
  for (const row of rows) {
    const [caseId, run, candidate, score] = row.split(",").map((x) => x.trim());
    const r = runs.find((x) => x.caseId === caseId && x.run === Number(run) && x.candidate === candidate);
    if (r?.voice != null) pairs.push([r.voice, Number(score)]);
  }
  const k = weightedKappa(pairs.map((p) => p[0]), pairs.map((p) => p[1]), [1, 2, 3, 4, 5]);
  md.push("", "## Voice judge against a person", "", `${pairs.length} transcripts scored by both. Quadratic-weighted Cohen's kappa: ${k.toFixed(2)} (above 0.6 is usually read as substantial agreement). Mean judge ${mean(pairs.map((p) => p[0])).toFixed(2)}, mean person ${mean(pairs.map((p) => p[1])).toFixed(2)}.`);
}

writeFileSync(join(dir, arg("out") ?? "stats.md"), md.join("\n") + "\n");
console.log(md.join("\n"));
