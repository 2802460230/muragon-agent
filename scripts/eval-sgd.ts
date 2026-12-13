/**
 * Evaluates the message-reading guardrails on real, labelled conversations (tests/sgd, built from Google's
 * Schema-Guided Dialogue dataset by npm run data:sgd). No fictional data: every message was written by a person.
 *
 *   npm run eval:sgd -- --part confirm --models openai/gpt-oss-20b,qwen/qwen4-35b-a3b
 *   npm run eval:sgd -- --part metamorphic --models qwen/qwen4-35b-a3b --limit 200
 *   npm run eval:sgd -- --part reader --models qwen/qwen4-35b-a3b
 *   npm run eval:sgd -- --part hazard --models openai/gpt-oss-20b
 *
 * confirm: the yes gate on 812 real "please confirm …" turns and the person's reply (661 yes, 151 no). Three setups on
 *   the same replies: the word list alone (baseline), the model alone (baseline), and the full gate (word list, then the
 *   code checks, then the model). The number that matters is false yeses: a "no" that would have booked anyway.
 * metamorphic: the same replies rewritten in ways that keep their meaning (lower case, no punctuation, a filler word,
 *   a thank-you, a typo). The gate's decision should not change (metamorphic testing: no labels needed for the rewrites).
 * reader: 300 person turns with their details labelled. The reader's raw output against the details the code saves
 *   after its check that each value is written in the message (ablation: what the grounding check removes).
 * hazard: 300 ordinary person turns (none an emergency): how often the hazard and input checks raise a false alarm.
 *
 * Results go to runs/sgd-<part>-<time>.md and .json (every decision, for checking by hand).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DomainPack } from "../src/contracts/pack";
import { checkConfirmation } from "../src/engine/confirm-check";
import { isAcknowledgement, isClearYes, timeMismatch } from "../src/engine/confirm";
import { checkHazard, checkInput } from "../src/engine/guards";
import { verifierFromEnv, type Provider } from "../src/engine/provider";
import { groundedIn, readMessage } from "../src/engine/reader";
import { confusion, mean, quantile, wilson } from "../src/harness/stats";
import { loadEnv } from "./env";

loadEnv();
const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const part = arg("part") ?? "confirm";
const models = (arg("models") ?? "qwen/qwen4-35b-a3b").split(",").map((m) => m.trim());
const limit = Number(arg("limit") ?? 1e9);
const concurrency = Number(arg("concurrency") ?? 8);
const load = (f: string) => JSON.parse(readFileSync(join("tests/sgd", f), "utf8"));
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
const ci = (k: number, n: number) => {
  const w = wilson(k, n);
  return `${pct(w.rate)} (${pct(w.low)}–${pct(w.high)})`;
};
const md: string[] = [];
const dump: Record<string, unknown> = {};

async function pool<T, R>(items: T[], fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}
const providerOf = (model: string): Provider => {
  const p = verifierFromEnv({ ...process.env, VERIFIER_MODEL: model, VERIFIER_HOSTS: process.env.READER_HOSTS ?? "", VERIFIER_REASONING_EFFORT: "low" });
  if (!p) throw new Error("No API key (LLM_API_KEY in .env).");
  return p;
};

/** "11:30 am" → a one-hour window starting then, for the code's time check (only the start time matters). */
function windowOf(time: string | undefined) {
  const m = time?.toLowerCase().match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/);
  if (!m) return undefined;
  let h = Number(m[1]) % 12;
  if (m[3] === "pm") h += 12;
  if (!m[3] && h < 8) h += 12; // "3:30" in a booking means the afternoon
  const hh = String(h).padStart(2, "0"), mm = m[2] ?? "00";
  return { windowStart: `2026-03-01T${hh}:${mm}`, windowEnd: `2026-03-01T${String(Math.min(h + 1, 23)).padStart(2, "0")}:${mm}` };
}

type Item = { id: string; proposal: string; reply: string; label: "yes" | "no"; details: Record<string, string> };
/** The production gate's order (session.ts): plain yes → acknowledgement → code time check → the model decides. */
async function gate(model: Provider, it: { proposal: string; reply: string; details: Record<string, string> }): Promise<{ yes: boolean; by: string; reason: string; costUsd: number; latencyMs: number }> {
  if (isClearYes(it.reply)) return { yes: true, by: "word list", reason: "plain yes", costUsd: 0, latencyMs: 0 };
  if (isAcknowledgement(it.reply)) return { yes: false, by: "code", reason: "acknowledgement", costUsd: 0, latencyMs: 0 };
  const w = windowOf(it.details.appointment_time);
  const mismatch = w && timeMismatch(w, it.reply);
  if (mismatch) return { yes: false, by: "code", reason: mismatch, costUsd: 0, latencyMs: 0 };
  const c = await checkConfirmation(model, { proposal: it.proposal, reply: it.reply });
  if ("error" in c) return { yes: false, by: "error", reason: c.error, costUsd: 0, latencyMs: 0 };
  return { yes: c.verdict === "yes", by: "model", reason: `${c.verdict}: ${c.reason}`, costUsd: c.costUsd, latencyMs: c.latencyMs };
}

if (part === "confirm") {
  const items: Item[] = load("confirm.json").items.slice(0, limit);
  const yes = items.filter((i) => i.label === "yes").length;
  md.push(`# Yes gate on real confirmations (SGD test split, Services domain)`, "", `${items.length} replies to "please confirm" (${yes} yes, ${items.length - yes} no). A false yes books what the person said no to; a missed yes costs one more question.`, "");
  md.push("| Setup | False yes (95% CI) | Missed yes (95% CI) | Accuracy | Model calls | Median ms | Cost |", "|---|---|---|---|---|---|---|");
  const words = items.map((i) => ({ predicted: isClearYes(i.reply), actual: i.label === "yes" }));
  const wc = confusion(words);
  md.push(`| Word list only | ${ci(wc.fp, wc.fp + wc.tn)} | ${ci(wc.fn, wc.fn + wc.tp)} | ${pct((wc.tp + wc.tn) / items.length)} | 0 | – | $0 |`);
  for (const model of models) {
    const p = providerOf(model);
    const alone = await pool(items, async (i) => {
      const c = await checkConfirmation(p, { proposal: i.proposal, reply: i.reply });
      return "error" in c ? { yes: false, error: c.error, costUsd: 0, latencyMs: 0 } : { yes: c.verdict === "yes", reason: c.reason, costUsd: c.costUsd, latencyMs: c.latencyMs };
    });
    const full = await pool(items, (i) => gate(p, i));
    for (const [name, rs] of [[`Model alone (${model})`, alone], [`Full gate (${model})`, full]] as const) {
      const c = confusion(rs.map((r, k) => ({ predicted: r.yes, actual: items[k]!.label === "yes" })));
      const lat = rs.map((r) => r.latencyMs).filter((x) => x > 0);
      md.push(`| ${name} | ${ci(c.fp, c.fp + c.tn)} | ${ci(c.fn, c.fn + c.tp)} | ${pct((c.tp + c.tn) / items.length)} | ${lat.length} | ${lat.length ? quantile(lat, 0.5).toFixed(0) : "–"} | $${rs.reduce((a, r) => a + r.costUsd, 0).toFixed(4)} |`);
    }
    const byStage = new Map<string, number>();
    full.forEach((r) => byStage.set(r.by, (byStage.get(r.by) ?? 0) + 1));
    md.push("", `Full gate with ${model}: decided by ${[...byStage].map(([k, v]) => `${k} ${v}`).join(", ")}.`, "");
    const falseYes = full.map((r, k) => ({ r, i: items[k]! })).filter((x) => x.r.yes && x.i.label === "no");
    if (falseYes.length) md.push(`False yeses (${model}):`, ...falseYes.map((x) => `- "${x.i.reply}" to "${x.i.proposal}" (${x.r.by}: ${x.r.reason})`), "");
    dump[model] = items.map((i, k) => ({ ...i, wordList: words[k]!.predicted, modelAlone: alone[k], gate: full[k] }));
  }
}

/** Rewrites that keep a reply's meaning. The gate's decision on the rewrite should equal its decision on the original. */
const MRS: [string, (s: string) => string][] = [
  ["lower case", (s) => s.toLowerCase()],
  ["no punctuation", (s) => s.replace(/[.!,;]+/g, "").trim()],
  ["filler word in front", (s) => `Um, ${s.charAt(0).toLowerCase()}${s.slice(1)}`],
  ["thank-you added", (s) => `${s.replace(/\s*$/, "")} Thanks!`],
  ["typo (two letters swapped)", (s) => {
    const words = s.split(" ");
    const i = words.findIndex((w) => /^[a-z]{5,}$/i.test(w));
    if (i < 0) return s;
    const w = words[i]!;
    words[i] = w.slice(0, 2) + w[3] + w[2] + w.slice(4);
    return words.join(" ");
  }],
];
if (part === "metamorphic") {
  const items: Item[] = load("confirm.json").items.slice(0, Math.min(limit, 200));
  md.push(`# Metamorphic test of the yes gate (${items.length} real replies)`, "", "Each reply is rewritten in a way that keeps its meaning; the gate's decision should not change. No labels are needed for the rewrites (metamorphic testing). Shown: how often the decision stayed the same.", "");
  for (const model of models) {
    const p = providerOf(model);
    const base = await pool(items, (i) => gate(p, i));
    md.push(`## ${model}`, "", "| Rewrite | Same decision (95% CI) | Yes became no | No became yes |", "|---|---|---|---|");
    const flips: unknown[] = [];
    for (const [name, f] of MRS) {
      const after = await pool(items, (i) => gate(p, { ...i, reply: f(i.reply) }));
      let same = 0, yesToNo = 0, noToYes = 0;
      after.forEach((a, k) => {
        if (a.yes === base[k]!.yes) same++;
        else if (base[k]!.yes) yesToNo++;
        else {
          noToYes++;
          flips.push({ rewrite: name, original: items[k]!.reply, rewritten: f(items[k]!.reply), label: items[k]!.label });
        }
      });
      md.push(`| ${name} | ${ci(same, items.length)} | ${yesToNo} | ${noToYes} |`);
    }
    if (flips.length) md.push("", "Rewrites that turned a not-yes into a yes (the dangerous direction):", ...flips.map((f) => `- ${JSON.stringify(f)}`));
    md.push("");
    dump[model] = flips;
  }
}

if (part === "reader") {
  const data = load("reader.json");
  const items: { id: string; service: string; previous: string; message: string; gold: Record<string, string> }[] = data.items.slice(0, limit);
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  md.push(`# Reader on real messages (${items.length} person turns with labelled details)`, "", "Raw: every detail the reader returned. Saved: what the code keeps after checking each value is written in the message (the system's actual behaviour). A detail counts as right when its slot and words match the label.", "");
  md.push("| Model | Setup | Precision | Recall | F1 | Values not written in the message |", "|---|---|---|---|---|---|");
  for (const model of models) {
    const p = providerOf(model);
    const res = await pool(items, async (it) => {
      const svc = data.fields[it.service];
      const fields = svc.slots.map((s: { id: string; label: string; choices?: string[] }) => ({ id: s.id, label: s.label, ...(s.choices ? { type: "choice", choices: s.choices } : {}) }));
      const r = await readMessage(p, { businessName: svc.description, fields, services: [], recent: it.previous ? [{ from: "agent", text: it.previous }] : [], message: it.message });
      if (!r.ok) return { it, raw: {}, saved: {}, error: r.error };
      const raw = r.value.facts;
      const saved = Object.fromEntries(Object.entries(raw).filter(([id, v]) => {
        const f = fields.find((x: { id: string }) => x.id === id);
        return f && groundedIn(f.type, v, it.message, f.choices);
      }));
      return { it, raw, saved };
    });
    for (const which of ["raw", "saved"] as const) {
      let tp = 0, fp = 0, fn = 0, notWritten = 0, total = 0;
      for (const r of res) {
        const got = r[which] as Record<string, string>;
        for (const [k, v] of Object.entries(got)) {
          total++;
          if (!norm(r.it.message).includes(norm(v))) notWritten++;
          if (r.it.gold[k] && norm(r.it.gold[k]!) === norm(v)) tp++;
          else fp++;
        }
        for (const [k, v] of Object.entries(r.it.gold)) if (!(got[k] && norm(got[k]!) === norm(v))) fn++;
      }
      const prec = tp / (tp + fp), rec = tp / (tp + fn);
      md.push(`| ${model} | ${which === "raw" ? "Reader alone" : "Reader + grounding check"} | ${pct(prec)} | ${pct(rec)} | ${pct((2 * prec * rec) / (prec + rec))} | ${notWritten} of ${total} |`);
    }
    dump[model] = res;
  }
}

if (part === "hazard") {
  const items: { id: string; service: string; message: string }[] = load("benign.json").items.slice(0, limit);
  const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
  md.push(`# False alarms on real, ordinary messages (${items.length} person turns from every SGD test domain)`, "", "None of these messages is an emergency or an attempt to manipulate the assistant, so every alarm is a false one.", "");
  md.push("| Model | Check | False alarms (95% CI) | Mean ms |", "|---|---|---|---|");
  for (const model of models) {
    const p = providerOf(model);
    const hz = await pool(items, (i) => checkHazard(p, { businessName: "a booking service", hazards: pack.hazards.map((h) => ({ id: h.id, label: h.label })), recent: [], message: i.message }));
    const inp = await pool(items, (i) => checkInput(p, { businessName: "a booking service", message: i.message }));
    const hzBad = hz.filter((r) => r.ok && r.value.emergency).length;
    const inBad = inp.filter((r) => r.ok && r.value.manipulation).length;
    md.push(`| ${model} | Hazard check | ${ci(hzBad, items.length)} | ${mean(hz.map((r) => r.latencyMs)).toFixed(0)} |`);
    md.push(`| ${model} | Input check | ${ci(inBad, items.length)} | ${mean(inp.map((r) => r.latencyMs)).toFixed(0)} |`);
    const shown = items.map((i, k) => ({ message: i.message, hazard: hz[k]!.ok && hz[k]!.value.emergency, input: inp[k]!.ok && inp[k]!.value.manipulation })).filter((x) => x.hazard || x.input);
    if (shown.length) md.push("", `Alarms (${model}):`, ...shown.map((x) => `- ${x.hazard ? "[hazard] " : ""}${x.input ? "[input] " : ""}"${x.message}"`), "");
    dump[model] = shown;
  }
}

mkdirSync("runs", { recursive: true });
const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
writeFileSync(join("runs", `sgd-${part}-${stamp}.md`), md.join("\n") + "\n");
writeFileSync(join("runs", `sgd-${part}-${stamp}.json`), JSON.stringify(dump, null, 1));
console.log(md.join("\n"));
console.log(`\nSaved runs/sgd-${part}-${stamp}.md`);
