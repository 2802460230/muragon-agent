/**
 * Load test through the load balancer: many customers chatting at once, each sending its next message as soon as the
 * last reply arrives. Measures throughput (replies per second) and latency, and how evenly replicas share the work.
 * Use the mock model (scripts/mock-llm.ts) so it costs nothing and the model's speed is the same in every run.
 *
 *   npx tsx scripts/benchmark.ts --url http://localhost:8080 --customers 20 --seconds 20 --label "3 replicas"
 * Prints a summary line and appends one JSON line to bench-results.jsonl.
 */
import { appendFileSync } from "node:fs";

const arg = (name: string, d: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : d;
};
const base = arg("url", "http://localhost:8080");
const customers = Number(arg("customers", "20"));
const seconds = Number(arg("seconds", "20"));
const label = arg("label", "");
const out = arg("out", "bench-results.jsonl");

const lat: number[] = [];
const by: Record<string, number> = {};
let errors = 0;
const t0 = Date.now();

async function post(path: string, body: unknown) {
  const t = performance.now();
  const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const json = await r.json().catch(() => ({}));
  return { r, json, ms: performance.now() - t };
}

async function customer() {
  while (Date.now() - t0 < seconds * 1000) {
    const s = await post("/api/start", { channel: "web" }).catch(() => undefined);
    const id = s?.json.sessionId as string | undefined;
    if (!id) {
      // Refused (server busy or down): count it and back off instead of spinning.
      errors++;
      await new Promise((r) => setTimeout(r, 250));
      continue;
    }
    // 30 messages per conversation, then start a new one (the demo caps a conversation at 40).
    for (let i = 0; i < 30 && Date.now() - t0 < seconds * 1000; i++) {
      try {
        const { r, ms } = await post("/api/message", { sessionId: id, text: `I need ${i + 1} power points installed` });
        if (r.status !== 200) {
          errors++;
          continue;
        }
        lat.push(ms);
        const who = r.headers.get("x-served-by") ?? "?";
        by[who] = (by[who] ?? 0) + 1;
      } catch {
        errors++;
      }
    }
  }
}

await Promise.all(Array.from({ length: customers }, customer));
const elapsed = (Date.now() - t0) / 1000;
lat.sort((a, b) => a - b);
const pct = (p: number) => Math.round(lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))] ?? 0);
const result = {
  label,
  customers,
  seconds: Math.round(elapsed),
  replies: lat.length,
  errors,
  throughputPerSec: Number((lat.length / elapsed).toFixed(1)),
  p50ms: pct(50),
  p95ms: pct(95),
  p99ms: pct(99),
  byReplica: by,
};
appendFileSync(out, JSON.stringify(result) + "\n");
console.log(`${label.padEnd(12)} ${result.throughputPerSec} replies/s   p50 ${result.p50ms} ms   p95 ${result.p95ms} ms   p99 ${result.p99ms} ms   errors ${errors}   ${JSON.stringify(by)}`);
