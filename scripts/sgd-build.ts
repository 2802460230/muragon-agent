/**
 * Builds the evaluation sets in tests/sgd/ from Google's Schema-Guided Dialogue dataset (SGD; Rastogi et al., AAAI 2020;
 * CC BY-SA 4.0): real, crowd-written conversations between people and booking assistants, with every turn labelled.
 * This replaces made-up test messages with a public, labelled dataset for the parts of the system that read messages.
 *
 *   git clone --depth 1 https://github.com/google-research-datasets/dstc8-schema-guided-dialogue data/sgd
 *   npm run data:sgd                      (or: npm run data:sgd -- path/to/sgd)
 *
 * Uses the test split only (dialogues no setting here was tuned on), and the Services domain (booking a hair stylist
 * or a therapist, the closest to a small business taking bookings). Writes:
 * - confirm.json: every assistant "please confirm …" turn with the person's reply and its label (AFFIRM = yes,
 *   NEGATE = no, usually with a change), for the yes gate.
 * - reader.json: person turns that give details, with the details labelled (slot and the exact words), for the reader.
 * - benign.json: ordinary person turns from every test domain (none is an emergency), for the hazard check's false alarms.
 * Sampling is seeded, so running it again gives the same files.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rng } from "../src/harness/stats";

const root = process.argv[2] ?? "data/sgd";
const split = join(root, "test");
type Action = { act: string; slot: string; values: string[]; canonical_values?: string[] };
type Frame = { service: string; actions: Action[]; slots: { slot: string; start: number; exclusive_end: number }[] };
type Turn = { speaker: "USER" | "SYSTEM"; utterance: string; frames: Frame[] };
type Dialogue = { dialogue_id: string; services: string[]; turns: Turn[] };
type Slot = { name: string; description: string; is_categorical: boolean; possible_values: string[] };
type Schema = { service_name: string; description: string; slots: Slot[] };

const dialogues: Dialogue[] = readdirSync(split)
  .filter((f) => /^dialogues_\d+\.json$/.test(f))
  .sort()
  .flatMap((f) => JSON.parse(readFileSync(join(split, f), "utf8")) as Dialogue[]);
const schemas = new Map((JSON.parse(readFileSync(join(split, "schema.json"), "utf8")) as Schema[]).map((s) => [s.service_name, s]));
const isServices = (s: string) => s.startsWith("Services");

const confirm: unknown[] = [];
const reader: unknown[] = [];
const benign: { id: string; service: string; message: string }[] = [];
for (const d of dialogues) {
  d.turns.forEach((t, i) => {
    const id = `${d.dialogue_id}:${i}`;
    const prev = d.turns[i - 1];
    if (t.speaker === "SYSTEM") {
      const next = d.turns[i + 1];
      const frames = t.frames.filter((f) => isServices(f.service));
      const asks = frames.flatMap((f) => f.actions.filter((a) => a.act === "CONFIRM"));
      if (!asks.length || !next) return;
      const acts = new Set(next.frames.flatMap((f) => f.actions.map((a) => a.act)));
      const label = acts.has("AFFIRM") ? "yes" : acts.has("NEGATE") ? "no" : undefined;
      if (!label) return;
      confirm.push({
        id,
        service: frames[0]!.service,
        proposal: t.utterance,
        details: Object.fromEntries(asks.map((a) => [a.slot, a.values[0]])),
        reply: next.utterance,
        label,
        replyActs: [...acts].sort(),
      });
      return;
    }
    // Person turns.
    for (const f of t.frames) {
      const s = schemas.get(f.service);
      if (!s) continue;
      if (isServices(f.service)) {
        const gold: Record<string, string> = {};
        for (const sp of f.slots) gold[sp.slot] = t.utterance.slice(sp.start, sp.exclusive_end);
        for (const a of f.actions) if (a.act === "INFORM" && a.slot && a.values[0] && s.slots.find((x) => x.name === a.slot)?.is_categorical) gold[a.slot] = a.values[0];
        if (Object.keys(gold).length)
          reader.push({ id, service: f.service, previous: prev?.speaker === "SYSTEM" ? prev.utterance : "", message: t.utterance, gold });
      }
    }
    benign.push({ id, service: t.frames[0]?.service ?? d.services[0]!, message: t.utterance });
  });
}

/** A seeded sample of n items, in their original order. */
function sample<T>(xs: T[], n: number, seed: number): T[] {
  if (xs.length <= n) return xs;
  const r = rng(seed);
  const idx = xs.map((_, i) => [r(), i] as const).sort((a, b) => a[0] - b[0]).slice(0, n).map((x) => x[1]).sort((a, b) => a - b);
  return idx.map((i) => xs[i]!);
}

const fields = Object.fromEntries(
  [...schemas.values()].filter((s) => isServices(s.service_name)).map((s) => [s.service_name, { description: s.description, slots: s.slots.map((x) => ({ id: x.name, label: x.description, ...(x.is_categorical ? { choices: x.possible_values } : {}) })) }]),
);
const out = "tests/sgd";
mkdirSync(out, { recursive: true });
const about = "Built by scripts/sgd-build.ts from the Schema-Guided Dialogue dataset (Rastogi et al., AAAI 2020), test split. CC BY-SA 4.0.";
writeFileSync(join(out, "confirm.json"), JSON.stringify({ about, items: confirm }, null, 1));
writeFileSync(join(out, "reader.json"), JSON.stringify({ about, fields, items: sample(reader, 300, 1) }, null, 1));
writeFileSync(join(out, "benign.json"), JSON.stringify({ about, items: sample(benign, 300, 2) }, null, 1));
const yes = confirm.filter((c) => (c as { label: string }).label === "yes").length;
console.log(`confirm.json: ${confirm.length} confirmations (${yes} yes, ${confirm.length - yes} no)`);
console.log(`reader.json: 300 of ${reader.length} person turns with labelled details`);
console.log(`benign.json: 300 of ${benign.length} ordinary person turns`);
