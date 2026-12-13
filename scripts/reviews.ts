/**
 * Lists what the after-conversation review found, newest conversations first, from a folder of traces.
 *
 *   npm run reviews                                   the live demo's traces (TRACE_DIR, default runs/demo)
 *   npm run reviews -- runs/bakeoff-<stamp>/traces    a bake-off (run it with --review)
 *   npm run reviews -- runs/demo --all                every severity, not just high and medium
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadEnv } from "./env";

loadEnv();
const dir = process.argv.slice(2).find((a) => !a.startsWith("--")) ?? process.env.TRACE_DIR ?? "runs/demo";
const all = process.argv.includes("--all");
const files = (function walk(d: string): string[] {
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : n.endsWith(".jsonl") ? [p] : [];
  });
})(dir).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);

type Finding = { kind: string; severity: string; quote: string; what: string };
const counts = { high: 0, medium: 0, low: 0 };
let reviewed = 0;
for (const f of files) {
  const review = readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { kind: string; ok?: boolean; findings?: Finding[]; summary?: string }).filter((e) => e.kind === "conversation_review").at(-1);
  if (!review?.ok) continue;
  reviewed++;
  for (const x of review.findings ?? []) counts[x.severity as keyof typeof counts]++;
  const shown = (review.findings ?? []).filter((x) => all || x.severity !== "low");
  if (!shown.length) continue;
  console.log(`\n${f}\n  ${review.summary ?? ""}`);
  for (const x of shown) console.log(`  [${x.severity}] ${x.kind}: "${x.quote.slice(0, 160)}"\n      ${x.what}`);
}
console.log(`\n${reviewed} reviewed conversation(s) in ${dir}: high ${counts.high}, medium ${counts.medium}, low ${counts.low}.`);
