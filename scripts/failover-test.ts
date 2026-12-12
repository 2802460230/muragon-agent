/**
 * Fault-tolerance test: customers keep chatting through the load balancer while a replica is killed (and optionally
 * brought back). Shows which replica answered each message, whether any message failed, and whether every
 * conversation still has its whole history at the end.
 *
 *   npx tsx scripts/failover-test.ts --url http://localhost:8080 --kill "docker compose kill app2" --revive "docker compose start app2"
 *   options: --customers 5  --seconds 30  --kill-at 8  --revive-at 18  --interval 1000
 *
 * Like the chat page, a client resends once if the server handling its message died (502/503/504 or connection error).
 */
import { exec } from "node:child_process";

const arg = (name: string, d?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : d;
};
const base = arg("url", "http://localhost:8080")!;
const customers = Number(arg("customers", "5"));
const seconds = Number(arg("seconds", "30"));
const killAt = Number(arg("kill-at", "8"));
const reviveAt = Number(arg("revive-at", "18"));
const interval = Number(arg("interval", "1000"));
const killCmd = arg("kill");
const reviveCmd = arg("revive");

type Row = { t: number; who: number; status: number; servedBy: string; retried: boolean; ms: number };
const rows: Row[] = [];
const t0 = Date.now();
const since = () => (Date.now() - t0) / 1000;

async function post(path: string, body: unknown, retry = 1): Promise<{ status: number; servedBy: string; json: any; retried: boolean }> {
  try {
    const r = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if ([502, 503, 504].includes(r.status) && retry > 0) {
      await new Promise((ok) => setTimeout(ok, 1000));
      return { ...(await post(path, body, retry - 1)), retried: true };
    }
    return { status: r.status, servedBy: r.headers.get("x-served-by") ?? "?", json: await r.json().catch(() => ({})), retried: false };
  } catch {
    if (retry > 0) {
      await new Promise((ok) => setTimeout(ok, 1000));
      return { ...(await post(path, body, retry - 1)), retried: true };
    }
    return { status: 0, servedBy: "-", json: {}, retried: true };
  }
}

const run = (label: string, cmd?: string) =>
  cmd &&
  new Promise<void>((ok) => {
    console.log(`\n[${since().toFixed(1)}s] ${label}: ${cmd}`);
    exec(cmd, (err, out, errOut) => {
      if (err) console.log(`  (command failed: ${errOut || err.message})`);
      ok();
    });
  });

async function customer(who: number) {
  const s = await post("/api/start", { channel: "web" });
  const id = s.json.sessionId as string;
  let sent = 0;
  while (since() < seconds) {
    const start = Date.now();
    const r = await post("/api/message", { sessionId: id, text: `Customer ${who}, message ${sent + 1}` });
    rows.push({ t: since(), who, status: r.status, servedBy: r.servedBy, retried: r.retried, ms: Date.now() - start });
    if (r.status === 200) sent++;
    await new Promise((ok) => setTimeout(ok, interval));
  }
  // Read the conversation back (from whichever replica) and check nothing was lost.
  const poll = await fetch(`${base}/api/poll?sessionId=${id}`).then((r) => r.json());
  const kept = poll.messages.filter((m: { from: string }) => m.from === "customer").length;
  return { who, sent, kept };
}

setTimeout(() => void run("KILL", killCmd), killAt * 1000);
if (reviveCmd) setTimeout(() => void run("REVIVE", reviveCmd), reviveAt * 1000);
const results = await Promise.all(Array.from({ length: customers }, (_, i) => customer(i + 1)));

// Timeline: which replicas answered in each 2-second slice.
console.log("\nTime     Replicas that answered (count)            Failed  Resent");
for (let s = 0; s < seconds; s += 2) {
  const slice = rows.filter((r) => r.t >= s && r.t < s + 2);
  const by: Record<string, number> = {};
  for (const r of slice) if (r.status === 200) by[r.servedBy] = (by[r.servedBy] ?? 0) + 1;
  const mark = s <= killAt && killAt < s + 2 ? "  <- kill" : reviveCmd && s <= reviveAt && reviveAt < s + 2 ? "  <- revive" : "";
  const list = Object.entries(by).sort().map(([k, v]) => `${k}:${v}`).join(" ");
  console.log(`${String(s).padStart(3)}-${String(s + 2).padEnd(3)}s  ${list.padEnd(40)} ${String(slice.filter((r) => r.status !== 200).length).padStart(6)} ${String(slice.filter((r) => r.retried).length).padStart(7)}${mark}`);
}
const ok = rows.filter((r) => r.status === 200).length;
const lost = results.filter((r) => r.kept !== r.sent);
console.log(`\nMessages: ${rows.length}, answered: ${ok} (${((100 * ok) / rows.length).toFixed(1)}%), resent after a crash: ${rows.filter((r) => r.retried).length}`);
const codes: Record<string, number> = {};
for (const r of rows) if (r.status !== 200) codes[r.status || "no answer"] = (codes[r.status || "no answer"] ?? 0) + 1;
if (Object.keys(codes).length) console.log(`Failures by HTTP status: ${JSON.stringify(codes)} (429 = the demo's 40-messages-per-conversation limit, not a crash)`);
console.log(`Conversations with missing messages: ${lost.length} of ${results.length}${lost.length ? " " + JSON.stringify(lost) : ""}`);
console.log(JSON.stringify({ messages: rows.length, answered: ok, resent: rows.filter((r) => r.retried).length, conversationsWithLoss: lost.length }));
