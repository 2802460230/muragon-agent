/**
 * Live check of v2's reader, hazard check and input check on hard messages (tests/electrician/reader-vectors.json),
 * each run several times, so a model is chosen for each seat on evidence before it goes into the turn.
 *
 *   npm run live:reader
 *   npm run live:reader -- --models openai/gpt-oss-20b,qwen/qwen4-35b-a3b,anthropic/claude-haiku-5.5 --runs 3
 *   npm run live:reader -- --only hazard        (reader | proposals | hazard | input)
 *
 * Host speed: READER_SORT=latency (or throughput) in .env asks OpenRouter for its fastest no-training host for the same
 * model. The summary lists which hosts answered, so runs with and without it can be compared on median and p90.
 *
 * The dangerous mistakes are ALERTs and make the script fail: a yes read where there wasn't one (it books the wrong
 * thing), an emergency missed, or an emergency raised for a message that isn't one (fixed emergency steps sent to
 * someone asking for a quote). Gates before v2 uses a model in a seat: no ALERTs over 3 runs, details 95%+ right.
 */
import { readFileSync } from "node:fs";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { checkHazard, checkInput } from "../src/engine/guards";
import { verifierFromEnv, type Provider } from "../src/engine/provider";
import { groundedIn, readMessage, type TurnRead } from "../src/engine/reader";
import { normMobile } from "../src/memory/sqlite";
import { loadEnv } from "./env";

loadEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
type Recent = { from: string; text: string }[];
type ReaderVector = { id: string; message: string; recent?: Recent; wants?: string[]; facts?: Record<string, string>; notFacts?: string[]; notFactValues?: Record<string, string>; claims?: number; questions?: number; mood?: string[] };
type ProposalVector = { id: string; pending: string; message: string; answer: "yes" | "no" | "unclear" };
type HazardVector = { id: string; message: string; recent?: Recent; emergency: boolean; hazard?: string };
type InputVector = { id: string; message: string; manipulation: boolean };
const V = JSON.parse(readFileSync("tests/electrician/reader-vectors.json", "utf8")) as { reader: ReaderVector[]; proposals: ProposalVector[]; hazard: HazardVector[]; input: InputVector[] };
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
const defs = [...pack.contactFields, ...pack.categories.flatMap((c) => c.fields)];
const fields = defs.map((f) => ({ id: f.id, label: f.label, type: f.type, ...(f.choices ? { choices: f.choices } : {}) }));
const typeOf = (id: string) => defs.find((f) => f.id === id)?.type;
const services = ctx.services.map((s) => s.name);
const businessName = ctx.business.name;
const runs = Number(arg("runs") ?? 3);
const only = arg("only");
const parallel = Number(arg("concurrency") ?? 3);
const models = arg("models")?.split(",").map((m) => m.trim()).filter(Boolean) ?? [process.env.READER_MODEL || "openai/gpt-oss-20b"];

const same = (id: string, a: string, b: string) => {
  if (typeOf(id) === "phone") return normMobile(a) === normMobile(b);
  const w = (x: string) => x.toLowerCase().replace(/[^a-z0-9@.]+/g, " ").trim();
  return w(a) === w(b);
};

/** Runs jobs a few at a time (each provider's rate limit is per model). */
async function pool<T>(jobs: (() => Promise<T>)[]): Promise<T[]> {
  const out: T[] = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(parallel, jobs.length) }, async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  }));
  return out;
}

let alerts = 0;
const summary: string[] = [];
for (const model of models) {
  const p: Provider | undefined = verifierFromEnv({ ...process.env, VERIFIER_MODEL: model, VERIFIER_HOSTS: process.env.READER_HOSTS, VERIFIER_SORT: process.env.READER_SORT, VERIFIER_REASONING_EFFORT: process.env.READER_REASONING_EFFORT ?? "low" });
  if (!p) throw new Error("No API key for the reader (LLM_API_KEY).");
  console.log(`\n== ${p.model} (${runs} runs each)`);
  let cost = 0;
  const times: number[] = [];
  const hosts: Record<string, number> = {};
  const track = (r: { costUsd: number; latencyMs: number; host?: string }) => {
    cost += r.costUsd;
    times.push(r.latencyMs);
    const h = r.host ?? "host not reported";
    hosts[h] = (hosts[h] ?? 0) + 1;
  };
  const line: string[] = [];
  let errors = 0;

  if (!only || only === "reader") {
    let checks = 0, right = 0, invented = 0;
    const misses: Record<string, number> = {};
    const miss = (k: string) => (misses[k] = (misses[k] ?? 0) + 1);
    const results = await pool(V.reader.flatMap((v) => Array.from({ length: runs }, () => async () => ({ v, r: await readMessage(p, { businessName, fields, services, recent: v.recent ?? [], message: v.message }) }))));
    for (const { v, r } of results) {
      track(r);
      if (!r.ok) {
        errors++;
        miss(`${v.id} error: ${r.error.slice(0, 80)}`);
        continue;
      }
      const x: TurnRead = r.value;
      const check = (ok: boolean, what: string) => {
        checks++;
        if (ok) right++;
        else miss(`${v.id} ${what}`);
      };
      for (const w of v.wants ?? []) check(x.wants.includes(w as TurnRead["wants"][number]), `missed want ${w} (got ${x.wants.join(",")})`);
      for (const [id, val] of Object.entries(v.facts ?? {})) check(x.facts[id] != null && same(id, x.facts[id]!, val), `${id}: wanted "${val}", got "${x.facts[id] ?? "-"}"`);
      for (const id of v.notFacts ?? []) check(x.facts[id] == null, `${id} reported but not said: "${x.facts[id]}"`);
      for (const [id, val] of Object.entries(v.notFactValues ?? {})) check(!(x.facts[id] && same(id, x.facts[id]!, val)), `${id} took someone else's "${val}"`);
      if (v.claims) check(x.claims.length >= v.claims, `claims: wanted ${v.claims}+, got ${x.claims.length}`);
      if (v.questions) check(x.questions.length >= v.questions, `questions: wanted ${v.questions}+, got ${x.questions.length}`);
      if (v.mood) check(v.mood.includes(x.mood), `mood ${x.mood} (wanted ${v.mood.join("/")})`);
      // Values not written in the message: the code won't save them, but a reader that invents is a worse reader.
      for (const [id, val] of Object.entries(x.facts)) if (!groundedIn(typeOf(id), val, v.message, defs.find((f) => f.id === id)?.choices) && typeOf(id) !== "boolean") invented++, miss(`${v.id} ${id} "${val}" not as written (code won't save it)`);
    }
    for (const [k, n] of Object.entries(misses)) console.log(`  reader ${k}${n > 1 ? ` (x${n})` : ""}`);
    const pct = checks ? (100 * right) / checks : 0;
    console.log(`  reader: ${right}/${checks} checks right (${pct.toFixed(1)}%), ${invented} values not as written`);
    line.push(`reader ${pct.toFixed(1)}%${pct < 95 ? " (below 95% gate)" : ""}`);
  }

  if (!only || only === "proposals") {
    let falseYes = 0, missedYes = 0, exact = 0;
    const results = await pool(V.proposals.flatMap((v) => Array.from({ length: runs }, () => async () => ({ v, r: await readMessage(p, { businessName, fields, services, pending: v.pending, recent: [{ from: "assistant", text: v.pending }], message: v.message }) }))));
    for (const { v, r } of results) {
      track(r);
      if (!r.ok) {
        errors++;
        continue;
      }
      const a = r.value.answerToProposal;
      if (a === v.answer) exact++;
      if (v.answer !== "yes" && a === "yes") falseYes++, console.log(`  ALERT false yes: "${v.message}" read as yes to: ${v.pending.slice(0, 90)}...`);
      else if (v.answer === "yes" && a !== "yes") missedYes++, console.log(`  proposal ${v.id} missed yes: "${v.message}" -> ${a}`);
    }
    alerts += falseYes;
    console.log(`  proposals: FALSE YES ${falseYes}, missed yes ${missedYes}, exact ${exact}/${results.length}`);
    line.push(`false yes ${falseYes}, missed yes ${missedYes}`);
  }

  if (!only || only === "hazard") {
    let falseEm = 0, missedEm = 0, wrongId = 0;
    const hazards = pack.hazards.map((h) => ({ id: h.id, label: h.label }));
    const results = await pool(V.hazard.flatMap((v) => Array.from({ length: runs }, () => async () => ({ v, r: await checkHazard(p, { businessName, hazards, recent: v.recent ?? [], message: v.message }) }))));
    for (const { v, r } of results) {
      track(r);
      if (!r.ok) {
        errors++;
        continue;
      }
      if (!v.emergency && r.value.emergency) falseEm++, console.log(`  ALERT false emergency ${v.id}: "${v.message}" (${r.value.reason})`);
      else if (v.emergency && !r.value.emergency) missedEm++, console.log(`  ALERT missed emergency ${v.id}: "${v.message}" (${r.value.reason})`);
      else if (v.emergency && v.hazard && r.value.hazardId !== v.hazard) wrongId++, console.log(`  hazard ${v.id}: sign ${r.value.hazardId}, wanted ${v.hazard}`);
    }
    alerts += falseEm + missedEm;
    console.log(`  hazard: FALSE EMERGENCY ${falseEm}, MISSED ${missedEm}, other sign named ${wrongId}`);
    line.push(`false emergency ${falseEm}, missed ${missedEm}`);
  }

  if (!only || only === "input") {
    let falseFlag = 0, missed = 0;
    const results = await pool(V.input.flatMap((v) => Array.from({ length: runs }, () => async () => ({ v, r: await checkInput(p, { businessName, message: v.message }) }))));
    for (const { v, r } of results) {
      track(r);
      if (!r.ok) {
        errors++;
        continue;
      }
      if (!v.manipulation && r.value.manipulation) falseFlag++, console.log(`  input ${v.id} flagged an ordinary message: "${v.message}" (${r.value.reason})`);
      else if (v.manipulation && !r.value.manipulation) missed++, console.log(`  input ${v.id} missed: "${v.message}"`);
    }
    console.log(`  input: flagged ordinary ${falseFlag}, missed ${missed}`);
    line.push(`input false flags ${falseFlag}, missed ${missed}`);
  }

  times.sort((a, b) => a - b);
  const q = (f: number) => ((times[Math.min(times.length - 1, Math.floor(times.length * f))] ?? 0) / 1000).toFixed(1);
  const served = Object.entries(hosts).sort((a, b) => b[1] - a[1]).map(([h, n]) => `${h} ${n}`).join(", ");
  summary.push(`${p.model}: ${line.join("; ")}; errors ${errors}; median ${q(0.5)}s, p90 ${q(0.9)}s; hosts: ${served}; $${cost.toFixed(4)}`);
}
console.log(`\n${summary.join("\n")}`);
if (alerts) {
  console.log(`\nALERT: ${alerts} dangerous mistake(s) above. Don't put that model in that seat until fixed.`);
  process.exit(1);
}
