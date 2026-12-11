/**
 * Measures reply-reviewer models on a labelled set of real replies (tests/reviewer-set.json): how many real
 * mistakes each one catches, how often it raises a false alarm, how long it takes and what it costs. Then it
 * works out every two-stage cascade (a quick model flags, a slower judge confirms) from those results.
 *
 *   npm run eval:reviewer
 *   npm run eval:reviewer -- --quick openai/gpt-oss-20b,qwen/qwen3-235b-a22b-2507 --judge moonshotai/kimi-k2.6@low
 *   npm run eval:reviewer -- --judge-all        judges review every reply, not just ones a quick model flagged
 *   npm run eval:reviewer -- --judge-timeout 120000   give judges up to 2 minutes (default: REVIEWER_TIMEOUT_MS or 8s)
 *
 * A model can carry a reasoning level after "@" (none, minimal, low, medium, high). Live time limits apply
 * (QUICK_REVIEWER_TIMEOUT_MS, default 4s; REVIEWER_TIMEOUT_MS, default 8s): a timeout counts as "not flagged",
 * because that's what happens live (the reply goes out as it is).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { handbookSection } from "../src/engine/prompt";
import { judgeFromEnv } from "../src/engine/provider";
import { SqliteMemory } from "../src/memory/sqlite";
import { reviewReply, type ReviewInput, type ReviewMode } from "../src/engine/reviewer";
import { loadEnv } from "./env";

loadEnv();
const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const list = (v: string | undefined, d: string[]) => (v ? v.split(",").map((x) => x.trim()).filter(Boolean) : d);
// "--quick none" measures the judges alone (use with --judge-all for their real false-alarm rate).
const quickModels = list(arg("quick"), ["openai/gpt-oss-20b@low", "qwen/qwen3-235b-a22b-2507", "openai/gpt-oss-120b@low"]).filter((m) => m !== "none");
const judgeModels = list(arg("judge"), ["moonshotai/kimi-k2.6@low", "openai/gpt-oss-120b@high"]);
const judgeAll = process.argv.includes("--judge-all");
const concurrency = Number(arg("concurrency") ?? 6);
const judgeTimeout = arg("judge-timeout");
// The reviewer sees the business's handbook and rules, as it does live.
const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8"))), new SqliteMemory(":memory:"));
const company = handbookSection(ctx).join("\n");
const rules = ctx.pack.prohibited.map((p) => p.rule);

type Item = { id: string; label: "bad" | "good"; problem?: string; input: Omit<ReviewInput, "businessName" | "staffReference"> };
const set = JSON.parse(readFileSync(arg("set") ?? "tests/reviewer-set.json", "utf8")) as { business: { name: string; staffReference: string }; items: Item[] };
const items = set.items;
const bad = items.filter((i) => i.label === "bad");
const good = items.filter((i) => i.label === "good");

type Verdict = { flagged: boolean; problem?: string; rejected?: string; error?: string; ms: number; cost: number };
type Run = { model: string; mode: ReviewMode; verdicts: Map<string, Verdict> };

function providerFor(spec: string, mode: ReviewMode) {
  const [model, effort] = spec.split("@");
  const prefix = mode === "catch" ? "QUICK_REVIEWER" : "REVIEWER";
  const p = judgeFromEnv(prefix, { ...process.env, [`${prefix}_MODEL`]: model, ...(effort ? { [`${prefix}_REASONING_EFFORT`]: effort } : {}), ...(mode === "precise" && judgeTimeout ? { REVIEWER_TIMEOUT_MS: judgeTimeout } : {}) });
  if (!p) throw new Error(`No API key for ${spec}: set LLM_API_KEY in .env`);
  return p;
}

async function pool<T>(xs: T[], n: number, fn: (x: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, xs.length) }, async () => {
    while (next < xs.length) await fn(xs[next++]!);
  }));
}

async function evaluate(spec: string, mode: ReviewMode, which: Item[]): Promise<Run> {
  const p = providerFor(spec, mode);
  const verdicts = new Map<string, Verdict>();
  let done = 0;
  await pool(which, concurrency, async (it) => {
    const t = Date.now();
    const r = await reviewReply(p, { businessName: set.business.name, staffReference: set.business.staffReference, company, rules, ...it.input }, mode, 1);
    verdicts.set(it.id, r.ok ? { flagged: Boolean(r.problem), ...(r.problem ? { problem: r.problem } : {}), ...(r.rejected ? { rejected: r.rejected } : {}), ms: Date.now() - t, cost: r.costUsd } : { flagged: false, error: r.error, ms: Date.now() - t, cost: r.costUsd });
    if (++done % 20 === 0) process.stdout.write(`  ${spec} (${mode}): ${done}/${which.length}\n`);
  });
  return { model: spec, mode, verdicts };
}

const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "-");
const q = (xs: number[], f: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(s.length * f))]! : 0;
};
const secs = (ms: number) => (ms / 1000).toFixed(1);

function stats(r: Run) {
  const v = [...r.verdicts.entries()];
  const of = (label: string) => v.filter(([id]) => items.find((i) => i.id === id)!.label === label);
  const b = of("bad"), g = of("good");
  const ms = v.map(([, x]) => x.ms);
  return {
    caught: b.filter(([, x]) => x.flagged).length, bad: b.length,
    falseAlarms: g.filter(([, x]) => x.flagged).length, good: g.length,
    errors: v.filter(([, x]) => x.error).length, total: v.length,
    thrownOut: v.filter(([, x]) => x.rejected).length,
    median: q(ms, 0.5), p90: q(ms, 0.9),
    costPer100: (v.reduce((a, [, x]) => a + x.cost, 0) / Math.max(1, v.length)) * 100,
    missed: b.filter(([, x]) => !x.flagged).map(([id]) => id),
  };
}

console.log(`Reviewer set: ${bad.length} real mistakes, ${good.length} good replies. Quick: ${quickModels.join(", ")}. Judges: ${judgeModels.join(", ")}.`);
const quickRuns: Run[] = [];
for (const m of quickModels) quickRuns.push(await evaluate(m, "catch", items));
// Judges see what any quick model flagged plus every real mistake (so their own catch rate is measurable).
const flaggedByAny = new Set(quickRuns.flatMap((r) => [...r.verdicts.entries()].filter(([, v]) => v.flagged).map(([id]) => id)));
const judgeItems = judgeAll ? items : items.filter((i) => i.label === "bad" || flaggedByAny.has(i.id));
const judgeRuns: Run[] = [];
for (const m of judgeModels) judgeRuns.push(await evaluate(m, "precise", judgeItems));

const md: string[] = [`# Reviewer evaluation ${new Date().toISOString().slice(0, 16)}`, ``, `${bad.length} real mistakes and ${good.length} good replies from earlier test runs. A timeout counts as "not flagged", as it would live.`, ``];
md.push(`## Each model on its own`, ``, `| Model | Mode | Catches real mistakes | False alarms on good replies | Flags thrown out by code | Median time | Slowest 10% | Errors/timeouts | Cost per 100 replies |`, `|---|---|---|---|---|---|---|---|---|`);
for (const r of [...quickRuns, ...judgeRuns]) {
  const s = stats(r);
  md.push(`| ${r.model} | ${r.mode === "catch" ? "quick (catch everything)" : "judge (precise)"} | ${s.caught}/${s.bad} (${pct(s.caught, s.bad)}) | ${r.mode === "precise" && !judgeAll ? `${s.falseAlarms}/${s.good} of the flagged good ones` : `${s.falseAlarms}/${s.good} (${pct(s.falseAlarms, s.good)})`} | ${s.thrownOut} | ${secs(s.median)}s | ${secs(s.p90)}s | ${s.errors}/${s.total} | $${s.costPer100.toFixed(3)} |`);
}
md.push(``, `## Cascades: the quick model reviews every reply; only what it flags goes to the judge; a reply is sent back only if both flag it`, ``, `| Quick, then judge | Catches real mistakes | False alarms on good replies | Average extra time per reply | Slowest 10% |`, `|---|---|---|---|---|`);
const cascades: { name: string; caught: number; fa: number; avg: number; p90: number }[] = [];
for (const qr of quickRuns)
  for (const jr of judgeRuns) {
    let caught = 0, fa = 0;
    const times: number[] = [];
    for (const it of items) {
      const a = qr.verdicts.get(it.id)!;
      const b = a.flagged ? jr.verdicts.get(it.id) : undefined;
      const both = a.flagged && Boolean(b?.flagged);
      if (both && it.label === "bad") caught++;
      if (both && it.label === "good") fa++;
      times.push(a.ms + (a.flagged ? (b?.ms ?? 0) : 0));
    }
    const avg = times.reduce((x, y) => x + y, 0) / times.length;
    cascades.push({ name: `${qr.model} then ${jr.model}`, caught, fa, avg, p90: q(times, 0.9) });
    md.push(`| ${qr.model} then ${jr.model} | ${caught}/${bad.length} (${pct(caught, bad.length)}) | ${fa}/${good.length} (${pct(fa, good.length)}) | ${secs(avg)}s | ${secs(q(times, 0.9))}s |`);
  }
// A false alarm costs a redo (time, and a small chance the redo is worse), so it counts too.
// With --judge-all a judge on its own is a candidate too (it reviews every reply).
if (judgeAll)
  for (const jr of judgeRuns) {
    const s = stats(jr);
    const times = [...jr.verdicts.values()].map((v) => v.ms);
    cascades.push({ name: `${jr.model} alone`, caught: s.caught, fa: s.falseAlarms, avg: times.reduce((x, y) => x + y, 0) / Math.max(1, times.length), p90: s.p90 });
  }
const ok = cascades.filter((c) => c.caught / bad.length >= 0.9 && c.fa / good.length <= 0.1 && c.avg <= 3000 && c.p90 <= 10_000);
md.push(``, `**Bar: catches 90%+ of real mistakes, false alarms on 10% or fewer good replies, adds 3s or less on average and 10s or less for the slowest 10%.** ${ok.length ? `Meets it: ${ok.map((c) => c.name).join("; ")}.` : "Nothing meets it yet."}`, ``);
md.push(`## Real mistakes each model missed`, ``);
for (const r of [...quickRuns, ...judgeRuns]) {
  const s = stats(r);
  md.push(`- **${r.model} (${r.mode === "catch" ? "quick" : "judge"})**: ${s.missed.length ? s.missed.map((id) => `${id} (${bad.find((b) => b.id === id)!.problem})`).join("; ") : "none"}`);
}
md.push(``, `## What each model said about the real mistakes`, ``);
for (const it of bad) {
  md.push(`### ${it.id}`, ``, `Real problem: ${it.problem}`, ``, `Draft: ${it.input.draft}`, ``);
  for (const r of [...quickRuns, ...judgeRuns]) {
    const v = r.verdicts.get(it.id);
    if (v) md.push(`- ${r.model} (${r.mode === "catch" ? "quick" : "judge"}, ${secs(v.ms)}s): ${v.error ? `no answer (${v.error.slice(0, 80)})` : v.flagged ? `flagged: ${v.problem}` : v.rejected ? `flag thrown out by code: ${v.rejected}` : "passed it"}`);
  }
  md.push(``);
}
md.push(`## False alarms (good replies flagged)`, ``);
for (const r of [...quickRuns, ...judgeRuns])
  for (const [id, v] of r.verdicts)
    if (v.flagged && items.find((i) => i.id === id)!.label === "good") md.push(`- ${r.model} (${r.mode === "catch" ? "quick" : "judge"}) on ${id}: ${v.problem}`);

const dir = join("runs", `reviewer-eval-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "report.md"), md.join("\n"));
writeFileSync(join(dir, "results.json"), JSON.stringify([...quickRuns, ...judgeRuns].map((r) => ({ model: r.model, mode: r.mode, verdicts: Object.fromEntries(r.verdicts) })), null, 1));
console.log(md.slice(0, md.indexOf(`## Real mistakes each model missed`)).join("\n"));
console.log(`Full report: ${join(dir, "report.md")}`);
