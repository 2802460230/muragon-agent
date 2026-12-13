/**
 * The distributed-systems experiment for the paper: does the per-staff lock stop double bookings when several server
 * replicas book the same slot at the same moment? Repeats scripts/race-test.ts many times with the lock on and off, at
 * several write delays (how long the business system takes between "is it free?" and "write it"), and reports the
 * double-booking rate with 95% Wilson intervals and the lock's cost in booking latency.
 *
 *   npm run race:trials [-- --trials 20 --replicas 3 --attempts 10 --delays 0,50,100,200]
 *
 * Needs Redis (REDIS_URL, default redis://127.0.0.1:6379). Writes runs/race-<time>.md and .jsonl.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { median, wilson } from "../src/harness/stats";

const arg = (n: string, d: string) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const trials = Number(arg("trials", "20"));
const replicas = arg("replicas", "3");
const attempts = arg("attempts", "10");
const delays = arg("delays", "0,50,100,200").split(",");
const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, "-");
mkdirSync("runs", { recursive: true });
const out = join("runs", `race-${stamp}`);

type R = { lock: string; replicas: number; attempts: number; customersToldBooked: number; visitsInSlot: number; doubleBooked: boolean; medianMs: number; maxMs: number };
const rows: string[] = [];
for (const delay of delays)
  for (const lock of ["off", "on"]) {
    const rs: R[] = [];
    for (let t = 1; t <= trials; t++) {
      const line = execFileSync(process.execPath, ["--import", "tsx", "scripts/race-test.ts", "--replicas", replicas, "--attempts", attempts, "--lock", lock, "--delay", delay], { encoding: "utf8", env: process.env }).trim().split("\n").at(-1)!;
      const r = JSON.parse(line) as R;
      rs.push(r);
      appendFileSync(`${out}.jsonl`, JSON.stringify({ delay: Number(delay), trial: t, ...r }) + "\n");
      process.stdout.write(`delay ${delay}ms lock ${lock} trial ${t}: ${r.visitsInSlot} visit(s) in the slot, ${r.customersToldBooked} told booked\n`);
    }
    const w = wilson(rs.filter((r) => r.doubleBooked).length, rs.length);
    const lied = rs.filter((r) => r.customersToldBooked !== r.visitsInSlot || r.customersToldBooked > 1).length;
    const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
    rows.push(`| ${delay} | ${lock} | ${rs.length} | ${pct(w.rate)} (${pct(w.low)}–${pct(w.high)}) | ${median(rs.map((r) => r.visitsInSlot)).toFixed(0)} | ${Math.max(...rs.map((r) => r.visitsInSlot))} | ${lied} | ${median(rs.map((r) => r.medianMs)).toFixed(0)} |`);
  }
const md = [
  `# Double-booking race: per-staff lock on and off`,
  ``,
  `${replicas} replicas (separate processes, each with its own Redis connection) x ${attempts} attempts each, all booking the same staff member and slot at the same instant. Delay: the simulated time between checking the slot and writing the booking. One trial is double-booked when more than one visit ends up in the slot. 95% Wilson intervals.`,
  ``,
  `| Write delay ms | Lock | Trials | Trials double-booked (95% CI) | Median visits in slot | Most visits in slot | Trials where more customers were told "booked" than one | Median booking latency ms |`,
  `|---|---|---|---|---|---|---|---|`,
  ...rows,
].join("\n");
writeFileSync(`${out}.md`, md + "\n");
console.log(`\n${md}\n\nSaved ${out}.md`);
