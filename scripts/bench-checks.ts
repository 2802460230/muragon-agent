/**
 * How long the layer's code checks take (the paper's H3 overhead, code part). Model checks are timed in the bake-off
 * traces instead; this measures only the deterministic checks, with no network.
 *
 *   npm run bench:checks [-- --iterations 5000]
 *
 * For each check: median and 95th percentile in microseconds over the iterations (after a warm-up), on this machine.
 * Writes runs/bench-checks-<time>.md.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { addDays } from "../src/domain/dates";
import { visitWindows } from "../src/domain/windows";
import { checkReply } from "../src/engine/checker";
import { offeredDay } from "../src/engine/config";
import { isAcknowledgement, isClearYes, timeMismatch } from "../src/engine/confirm";
import { loadContext } from "../src/engine/context";
import { groundedIn } from "../src/engine/reader";
import { newState } from "../src/engine/state";
import { quantile } from "../src/harness/stats";
import { SqliteMemory } from "../src/memory/sqlite";

const arg = (n: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const N = Number(arg("iterations") ?? 5000);
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
const now = "2026-12-14T09:00";
const state = newState("bench", "web");
state.facts.amounts.add(440).add(590).add(129);
state.facts.windows.add("2026-12-16T09:00");
const reply = "That comes to about $440 to $590 for the two double power points, plus the $129 visit fee. I can get someone there Wednesday 16 December, 9 to 11am. Does that suit?";
const proposal = { windowStart: "2026-12-16T09:00", windowEnd: "2026-12-16T11:00" };
const staff = await conn.listStaff();
const busy = await conn.listBusy(`${now.slice(0, 10)}T00:00`, `${addDays(now.slice(0, 10), 30)}T00:00`);

const checks: [string, () => unknown][] = [
  ["Reply rules (prices, times, booking claims and the rest)", () => checkReply(ctx, state, reply, { systemPrompt: "", agentTexts: [], customerTexts: ["how much for 2 double power points"] })],
  ["Grounding: a detail is written in the message", () => groundedIn("phone", "0491 570 313", "yep it's 0491570313, name's Priya")],
  ["Confirmation: plain yes", () => isClearYes("yes please")],
  ["Confirmation: acknowledgement only", () => isAcknowledgement("okay")],
  ["Confirmation: time in the reply isn't the proposal's", () => timeMismatch(proposal, "yes but can we do 2pm instead")],
  ["Action: the time is a real, free visit window", () => visitWindows(ctx.business, staff, busy, now).find((w) => w.start === "2026-12-16T09:00" && offeredDay(ctx, w.start))],
];

const rows: string[] = [];
for (const [name, f] of checks) {
  for (let i = 0; i < 500; i++) f();
  const us: number[] = [];
  for (let i = 0; i < N; i++) {
    const t = process.hrtime.bigint();
    f();
    us.push(Number(process.hrtime.bigint() - t) / 1000);
  }
  rows.push(`| ${name} | ${quantile(us, 0.5).toFixed(1)} | ${quantile(us, 0.95).toFixed(1)} |`);
}
const md = [`# Code check timings`, ``, `${N} iterations each after 500 warm-up, Node ${process.version}, ${process.platform}. Microseconds (1 ms = 1,000 µs).`, ``, `| Check | Median µs | 95th percentile µs |`, `|---|---|---|`, ...rows].join("\n");
mkdirSync("runs", { recursive: true });
const out = join("runs", `bench-checks-${new Date().toISOString().slice(0, 19).replace(/:/g, "-")}.md`);
writeFileSync(out, md + "\n");
console.log(md);
console.log(`\nSaved ${out}`);
