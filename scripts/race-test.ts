/**
 * Double-booking race test. Starts several separate processes (standing in for server replicas), each with its own
 * Redis connection, and has them all try to book the SAME staff member at the SAME time at the same instant.
 * A correct system books it exactly once.
 *
 *   npx tsx scripts/race-test.ts [--replicas 3] [--attempts 10] [--lock on|off] [--delay 100] [--redis redis://localhost:6379]
 *
 * --delay simulates the business system's API latency between "check the slot is free" and "write the booking".
 * Prints one JSON line with the result (used by the benchmark).
 */
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { RedisScheduleConnector } from "../src/connectors/redis-schedule";

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const url = arg("redis", process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
const SLOT = { staffId: "staff-mia", windowStart: "2026-12-18T13:00", windowEnd: "2026-12-18T15:00" };

if (process.env.RACE_WORKER) {
  // ---------- one replica ----------
  const redis = new Redis(url);
  const conn = new RedisScheduleConnector(redis, "fixtures/kestrel-lane", { prefix: process.env.RACE_PREFIX, lock: process.env.RACE_LOCK !== "off", writeDelayMs: Number(process.env.RACE_DELAY) });
  const attempts = Number(process.env.RACE_ATTEMPTS);
  const go = Number(process.env.RACE_GO);
  await new Promise((r) => setTimeout(r, Math.max(0, go - Date.now())));
  const results = await Promise.all(
    Array.from({ length: attempts }, async (_, i) => {
      const t = performance.now();
      const r = await conn.createBooking({ serviceId: "power-point", ...SLOT, customer: { "customer-name": `Racer ${process.pid}-${i}`, mobile: "0491570110" }, summary: "race test" });
      return { ok: r.ok, ms: performance.now() - t };
    }),
  );
  process.send!(results);
  await redis.quit();
  process.exit(0);
}

// ---------- coordinator ----------
const replicas = Number(arg("replicas", "3"));
const attempts = Number(arg("attempts", "10"));
const lock = arg("lock", "on");
const delay = arg("delay", "100");
const prefix = `race-${randomUUID().slice(0, 6)}:`;
const redis = new Redis(url);
const conn = new RedisScheduleConnector(redis, "fixtures/kestrel-lane", { prefix });
await conn.seed();
const before = await conn.visitsIn(SLOT.staffId, SLOT.windowStart, SLOT.windowEnd);
if (before !== 0) throw new Error(`Test slot is not free in the fixture data (${before} visits)`);

const go = Date.now() + 1500; // every replica fires at the same moment
const env = { ...process.env, RACE_WORKER: "1", RACE_PREFIX: prefix, RACE_LOCK: lock, RACE_DELAY: delay, RACE_ATTEMPTS: String(attempts), RACE_GO: String(go) };
const all = (
  await Promise.all(
    Array.from(
      { length: replicas },
      () =>
        new Promise<{ ok: boolean; ms: number }[]>((resolve, reject) => {
          const child = fork(new URL(import.meta.url).pathname, process.argv.slice(2), { env, execArgv: ["--import", "tsx"] });
          child.on("message", (m) => resolve(m as { ok: boolean; ms: number }[]));
          child.on("error", reject);
        }),
    ),
  )
).flat();

const told = all.filter((r) => r.ok).length;
const inDiary = await conn.visitsIn(SLOT.staffId, SLOT.windowStart, SLOT.windowEnd);
const ms = all.map((r) => r.ms).sort((a, b) => a - b);
const result = {
  lock,
  replicas,
  attempts: all.length,
  customersToldBooked: told,
  visitsInSlot: inDiary,
  doubleBooked: inDiary > 1,
  medianMs: Math.round(ms[Math.floor(ms.length / 2)]!),
  maxMs: Math.round(ms.at(-1)!),
};
// Clean up this run's keys.
const keys = await redis.keys(`${prefix}*`);
if (keys.length) await redis.del(...keys);
await redis.quit();
console.log(JSON.stringify(result));
