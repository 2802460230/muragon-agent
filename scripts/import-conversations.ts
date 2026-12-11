/**
 * Usage: npx tsx scripts/import-conversations.ts <business folder> <replay output file>
 * Example: npx tsx scripts/import-conversations.ts fixtures/kestrel-lane tests/electrician/replays.json
 *
 * Reads every .txt file in <business folder>/conversations-inbox, removes personal details, and writes:
 *  - <business folder>/examples/imported.json   reference conversations the assistant imitates
 *  - <replay output file>                          replay tests built from the same conversations
 * Check the output by eye before using it: automatic redaction misses things.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { ConversationExample } from "../src/contracts/data";
import { ReplayCase, ReplaySet } from "../src/contracts/testcase";
import { parseConversation, toTurns } from "../src/domain/import";

const [dir, out] = process.argv.slice(2);
if (!dir || !out) throw new Error("usage: import-conversations.ts <business folder> <replay output file>");
const inbox = join(dir, "conversations-inbox");
const files = readdirSync(inbox).filter((f) => f.endsWith(".txt")).sort();
const businessId = JSON.parse(readFileSync(join(dir, "business.json"), "utf8")).about.id as string;

const examples: ConversationExample[] = [];
const cases: ReplayCase[] = [];
let total = 0;
files.forEach((f, n) => {
  const p = parseConversation(readFileSync(join(inbox, f), "utf8"));
  total += p.redactions;
  const record = basename(f, ".txt");
  examples.push(
    ConversationExample.parse({
      id: record,
      channel: p.channel,
      redacted: true,
      messages: p.messages,
      source: { system: "imported", record: f, synthetic: p.synthetic },
    }),
  );
  const { opener, turns } = toTurns(p.messages);
  cases.push(
    ReplayCase.parse({ id: `R${String(n + 1).padStart(2, "0")}`, record: f, channel: p.channel, synthetic: p.synthetic, ...(opener ? { opener } : {}), turns }),
  );
});

mkdirSync(join(dir, "examples"), { recursive: true });
writeFileSync(join(dir, "examples/imported.json"), JSON.stringify(examples, null, 2) + "\n");
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(ReplaySet.parse({ businessId, cases }), null, 2) + "\n");
console.log(`Imported ${files.length} conversation(s), ${total} personal detail(s) removed. Check the output before use.`);
