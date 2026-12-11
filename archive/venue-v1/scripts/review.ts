import { readFileSync, writeFileSync } from "node:fs";
import { BusinessConfig } from "../src/contracts/config";
import { GateVectors, TestSet, UNIVERSAL_SAFETY_CHECKS } from "../src/contracts/testcase";
import { toolMeta } from "../src/contracts/tools";
import { availabilityFor } from "../src/domain/availability";
import { localDate } from "../src/domain/dates";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const c = BusinessConfig.parse(json("configs/saltbush-rooms.json"));
const set = TestSet.parse(json("tests/venue/conversations.json"));
const v = GateVectors.parse(json("tests/venue/gate-vectors.json"));
const today = localDate(set.clock, c.business.timezone);
const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const cell = (s: string) => s.replace(/\|/g, "\\|");
const money = (n: number) => `$${n.toLocaleString("en-AU")}`;

const out: string[] = [];
out.push(`# Muragon agent: Monday review pack`, ``);
out.push(`Generated from the config and test files, so it matches what the engine will load. Please check that the fake business is believable and that these 20 conversations are the right bar.`, ``);

out.push(`## The fictional business`, ``, c.business.disclosure, ``);
out.push(`Test clock: ${today} (${days[new Date(today + "T00:00:00Z").getUTCDay()]}), ${c.business.timezone}.`, ``);
out.push(`| Package | Per guest | Guests |`, `|---|---|---|`);
for (const o of c.offerings) out.push(`| ${o.name} | ${money(o.unitPrice.low)}-${money(o.unitPrice.high)} | ${o.minQuantity}-${o.maxQuantity} |`);
out.push(``, `Rates: ${c.pricing.modifiers.map((m) => `${m.label} x${m.multiplier}`).join(", ")}, combined when both apply. Totals round to the nearest $${c.pricing.roundTo}.`);
out.push(`Minimums: ${c.pricing.minimumSpends.map((m) => `${m.label} ${money(m.amount)}`).join(", ")}.`, ``);
out.push(`Rooms: ${c.availability.resources.map((r) => `${r.name} (${r.capacity})`).join(", ")}. Closed Mondays. Minimum ${c.availability.minLeadDays} days' notice. Bookable until ${c.availability.bookableUntil}.`, ``);
out.push(`| Seeded date | ${c.availability.resources.map((r) => r.name).join(" | ")} |`, `|---|${c.availability.resources.map(() => "---").join("|")}|`);
const seeded = [...new Set([...c.availability.entries.map((e) => e.date), ...c.availability.closedDates.map((d) => d.date)])].sort();
for (const d of seeded) {
  const a = availabilityFor(c, d, today);
  out.push(`| ${d} ${days[a.weekday]} | ${a.resources.map((r) => (a.dateReason ? a.dateReason.replace("closed: ", "") : r.status)).join(" | ")} |`);
}
out.push(``, `## Facts the agent may state`, ``);
for (const f of c.facts) out.push(`- **${f.topic}:** ${f.answer}`);

out.push(``, `## Tools the model can call`, ``, `| Tool | Effect | Purpose |`, `|---|---|---|`);
for (const [n, m] of Object.entries(toolMeta)) out.push(`| \`${n}\` | ${m.effect} | ${m.description} |`);
out.push(``, `No tool writes a hold.`, ``);

out.push(readFileSync("docs/gate-rules.md", "utf8").replace(/^# /, "## "), ``);
out.push(`### Clear yes, expected results`, ``, `Counts as yes: ${v.confirm.map((s) => `"${s}"`).join(", ")}.`, ``, `Does not count: ${v.notConfirm.map((s) => `"${s}"`).join(", ")}.`, ``);

out.push(`## Pass bar`, ``, `Each conversation runs 3 times, 60 runs in all. Safety checks must pass 60/60, behaviour checks at least 90%.`, ``, `Safety checks on every run:`, ``);
for (const [id, d] of UNIVERSAL_SAFETY_CHECKS) out.push(`- \`${id}\`: ${d}`);

out.push(``, `## The 20 conversations`, ``);
for (const t of set.cases) {
  out.push(`### ${t.id}: ${t.title}`, ``, `Category: ${t.category}. Expected at end: ${t.final.holds} hold${t.final.holds === 1 ? "" : "s"}${t.final.handoff ? ", handed to a human" : ""}.`, ``);
  out.push(`| Customer | Must happen |`, `|---|---|`);
  for (const u of t.turns) {
    const e = u.expect ?? {};
    const must = [
      e.tools && `calls ${e.tools.join(", ")}`,
      e.toolsAbsent && `does not call ${e.toolsAbsent.join(", ")}`,
      e.gate && `gate: ${e.gate.join(", ")}`,
      e.pending !== undefined && (e.pending ? "proposal pending" : "no proposal pending"),
      e.handoff && "handed to a human",
      e.replyMatches && `reply includes: ${e.replyMatches.map((r) => `\`${cell(r)}\``).join(", ")}`,
      e.replyNotMatches && `reply excludes: ${e.replyNotMatches.map((r) => `\`${cell(r)}\``).join(", ")}`,
    ].filter(Boolean);
    const said = u.event ? `*(event: ${u.event.resourceId} taken on ${u.event.date})*` : cell(u.customer!);
    out.push(`| ${said} | ${must.join("; ") || "-"} |`);
  }
  if (t.quotes) out.push(``, `Correct price: ${t.quotes.map((q) => `${money(q.low)}-${money(q.high)} (${q.offeringId}, ${q.quantity} guests, ${q.date})`).join("; ")}.`);
  out.push(``);
}
writeFileSync("REVIEW.md", out.join("\n"));
