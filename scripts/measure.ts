/**
 * How many tokens each part of a request costs, and what real conversations cost.
 *   npm run measure              prompt and tool sizes
 *   npm run measure -- runs/demo  plus totals from saved conversation logs
 * Token counts use the o200k encoding (the gpt-oss family's tokenizer is a close variant), so treat them as ±5%.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { encode } from "gpt-tokenizer/encoding/o200k_base";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { toolJsonSchemas } from "../src/contracts/tools";
import { loadContext } from "../src/engine/context";
import { systemPrompt } from "../src/engine/prompt";

const tok = (s: string) => encode(s).length;
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
const ctx = await loadContext(conn, pack);
const examples = await conn.listExamples();
const sms = systemPrompt(ctx, "sms", "2026-12-14T09:00", examples);
const web = systemPrompt(ctx, "web", "2026-12-15T13:30", examples);
let common = 0;
while (common < sms.length && sms[common] === web[common]) common++;
const tools = JSON.stringify(toolJsonSchemas);
const exStart = sms.indexOf("HOW THIS BUSINESS TALKS");
const exEnd = sms.indexOf("THIS CONVERSATION");

console.log("Fixed part of every model call");
console.log(`  system prompt        ${tok(sms)} tokens`);
console.log(`    of which examples  ${exStart > 0 ? tok(sms.slice(exStart, exEnd)) : 0} tokens`);
console.log(`    same for every conversation (cacheable) ${tok(sms.slice(0, common))} tokens (${Math.round((100 * tok(sms.slice(0, common))) / tok(sms))}%)`);
console.log(`  tool definitions     ${tok(tools)} tokens (${toolJsonSchemas.length} tools)`);
console.log(`  total fixed          ${tok(sms) + tok(tools)} tokens`);

const dir = process.argv[2];
if (dir && existsSync(dir)) {
  type E = { kind: string; usage?: { inputTokens: number; outputTokens: number; cachedInputTokens: number }; costUsd?: number; latencyMs?: number };
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  let calls = 0, input = 0, cached = 0, output = 0, cost = 0, latency = 0, checks = 0, checkCost = 0, replies = 0, conversations = 0;
  for (const f of files) {
    const ev = readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as E);
    if (!ev.some((e) => e.kind === "model_response" || e.kind === "agent_reply")) continue;
    conversations++;
    for (const e of ev) {
      if (e.kind === "model_response" && e.usage) {
        calls++;
        input += e.usage.inputTokens;
        cached += e.usage.cachedInputTokens;
        output += e.usage.outputTokens;
        cost += e.costUsd ?? 0;
        latency += e.latencyMs ?? 0;
      }
      if (e.kind === "claim_check") (checks++, (checkCost += e.costUsd ?? 0));
      if (e.kind === "agent_reply") replies++;
    }
  }
  if (!calls) console.log(`\nNo model calls found in ${dir}.`);
  else {
    console.log(`\nFrom ${conversations} saved conversations in ${dir}`);
    console.log(`  model calls          ${calls} (${(calls / Math.max(replies, 1)).toFixed(1)} per reply), avg ${Math.round(latency / calls)} ms`);
    console.log(`  input tokens/call    ${Math.round(input / calls)} (${Math.round((100 * cached) / Math.max(input, 1))}% served from cache)`);
    console.log(`  output tokens/call   ${Math.round(output / calls)}`);
    console.log(`  claim checks         ${checks} for ${replies} replies`);
    console.log(`  cost per conversation US$${((cost + checkCost) / conversations).toFixed(4)} (claim checks ${((100 * checkCost) / Math.max(cost + checkCost, 1e-9)).toFixed(0)}% of it)`);
  }
}
