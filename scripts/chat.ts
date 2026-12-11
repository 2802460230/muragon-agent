import { modelCostUsd } from "../src/contracts/trace";
/**
 * Talk to the assistant in the terminal, as a customer of the fictional business.
 *   npm run chat              website chat
 *   npm run chat -- --sms     text message style
 * Commands: /missed 0491570313   /lead Sam Rivera|0491570157|Dulwich Hill|2203|Need 3 power points
 *           /followup job-q1     /take 2026-12-16T07:00 staff-mia     /quit
 * The clock is fixed at the test date (Monday 14 Dec 2026, 9am Sydney). Trace saved to runs/chat-*.jsonl.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { toLocal } from "../src/domain/dates";
import { loadContext } from "../src/engine/context";
import { messageWriter, modelStep } from "../src/engine/loop";
import { providerFromEnv, verifierFromEnv, judgeFromEnv, writerFromEnv } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { loadEnv } from "./env";
import { GUARDRAILS, parseGuardrails } from "../src/contracts/data";

loadEnv();
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
const ctx = await loadContext(conn, pack, undefined, parseGuardrails(process.env.GUARDRAILS));
const provider = providerFromEnv();
const now = toLocal("2026-12-14T09:00:00+11:00", ctx.business.timezone);
const session = new Session(ctx, { id: `chat-${Date.now()}`, channel: process.argv.includes("--sms") ? "sms" : "web", now: () => now, model: modelStep(provider, { verifier: verifierFromEnv(), ...(judgeFromEnv("REVIEWER") ? { reviewer: judgeFromEnv("REVIEWER")! } : {}), ...(writerFromEnv() ? { writer: writerFromEnv()! } : {}) }), writer: messageWriter(provider, { verifier: verifierFromEnv(), ...(judgeFromEnv("REVIEWER") ? { reviewer: judgeFromEnv("REVIEWER")! } : {}) }), trustTypedContact: true, ...(verifierFromEnv() ? { confirmer: verifierFromEnv()! } : {}) });
const rl = createInterface({ input: process.stdin, output: process.stdout });

console.log(`${ctx.business.name} (fictional) via ${provider.model}. Type as the customer. /quit to stop.`);
const off = (Object.keys(GUARDRAILS) as (keyof typeof GUARDRAILS)[]).filter((k) => !ctx.guardrails[k]);
console.log(off.length ? `Guardrails OFF: ${off.join(", ")}\n` : "All guardrails on.\n");
const show = (r: { text: string; source: string } | null) => console.log(r ? `\nAssistant${r.source === "engine" ? " [fixed]" : ""}: ${r.text}\n` : "\n(no reply)\n");
let cost = 0;
for (;;) {
  const line = (await rl.question("You: ")).trim();
  if (!line) continue;
  if (line === "/quit") break;
  const [cmd, ...rest] = line.split(" ");
  const arg = rest.join(" ");
  if (cmd === "/missed") show(await session.trigger({ type: "missed_call", from: arg || "0491 570 313" }));
  else if (cmd === "/followup") show(await session.trigger({ type: "follow_up_due", jobId: arg || "job-q1" }));
  else if (cmd === "/lead") {
    const [name, mobile, suburb, postcode, description] = arg.split("|");
    show(await session.trigger({ type: "new_lead", name: name ?? "Sam Rivera", mobile: mobile ?? "0491 570 157", suburb: suburb ?? "Dulwich Hill", postcode: postcode ?? "2203", description: description ?? "Need 3 extra power points" }));
  } else if (cmd === "/take") {
    const [start, staff] = rest;
    conn.occupy(staff ?? "staff-mia", start ?? "2026-12-16T07:00", 120);
    console.log("(window taken)\n");
  } else show(await session.customer(line));
  cost = modelCostUsd(session.events);
}
mkdirSync("runs", { recursive: true });
writeFileSync(`runs/${session.state.id}.jsonl`, session.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
console.log(`Model cost this chat: $${cost.toFixed(5)} US. Trace: runs/${session.state.id}.jsonl`);
rl.close();
