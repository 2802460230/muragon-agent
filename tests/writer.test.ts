import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { auditBookings } from "../src/engine/audit";
import { amountMust, timeMust } from "../src/engine/brief";
import { loadContext } from "../src/engine/context";
import { messageWriter, modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));

/** Writes the given drafts in order and records what it was asked. */
class Drafts implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(private drafts: string[]) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(structuredClone(messages));
    return { message: { content: this.drafts.shift() ?? "" }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

async function setup(drafts: string[]) {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const memory = new SqliteMemory(":memory:");
  const ctx = await loadContext(conn, pack, memory);
  const writer = new Drafts(drafts);
  const s = new Session(ctx, { id: "w", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Drafts([])), writer: messageWriter(writer), trustTypedContact: true });
  return { s, conn, memory, writer };
}
const lastNote = (w: Drafts) => String(w.seen.at(-1)!.at(-1)!.content);

describe("the model writes the engine's messages", () => {
  it("missed call: written in the business's voice, AI intro added, CALL required", async () => {
    const { s, writer } = await setup(["Hey! Sorry we missed you. What can we help with? Reply CALL if you'd rather a ring back."]);
    const r = await s.trigger({ type: "missed_call", from: "0491 570 313" });
    expect(r).toMatchObject({ source: "model" });
    expect(r!.text).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Sorry we missed you. What can we help with? Reply CALL if you'd rather a ring back.");
    expect(lastNote(writer)).toMatch(/It must clearly include: that they can reply CALL/);
  });

  it("a draft that leaves out a required detail is rewritten, not sent", async () => {
    const { s, writer } = await setup([
      "Hi Priya, it's the Kestrel Lane AI assistant. Just a reminder we're coming tomorrow morning!",
      "Hi Priya, it's the Kestrel Lane AI assistant. Just a reminder we're booked tomorrow (Tuesday 15th), 7 to 11am at 22 Example Avenue. Let me know here if anything changes.",
    ]);
    const r = await s.trigger({ type: "reminder", visitId: "act-1" });
    expect(r!.text).toMatch(/Tuesday 15th\), 7 to 11am at 22 Example Avenue/);
    expect(lastNote(writer)).toMatch(/Not sent: missing_detail: Leaves out the start time.*Leaves out the address/); // "tomorrow" counts as the date
  });

  it("an invented price is caught like any other reply", async () => {
    const { s, writer } = await setup([
      "Hi Morgan, it's the Kestrel Lane AI assistant. Your $380 invoice is overdue, plus a $25 late fee: https://pay.example.com/kestrel-lane/job-c2 (demo link)",
      "Hi Morgan, it's the Kestrel Lane AI assistant. Friendly reminder the $380 invoice for the ceiling fan was due 4 Dec. You can pay here: https://pay.example.com/kestrel-lane/job-c2 (demo link, no real payment). If you've already paid, thanks and ignore this!",
    ]);
    s.ctx.memory!.setSetting("autonomy", { invoiceChase: "do" });
    const r = await s.trigger({ type: "invoice_chase", jobId: "job-c2" });
    expect(r!.text).not.toMatch(/\$25/);
    expect(lastNote(writer)).toMatch(/\$25 is not in any tool result/);
  });

  it("marketing messages must say how to opt out", async () => {
    const { s, writer } = await setup([
      "Hi Taylor, it's the Kestrel Lane AI assistant. Thanks for having us! Mind leaving a review? https://reviews.example.com/kestrel-lane",
      "Hi Taylor, it's the Kestrel Lane AI assistant. Thanks for having us out! If you've got a sec, a review helps heaps: https://reviews.example.com/kestrel-lane Reply STOP to opt out.",
    ]);
    const r = await s.trigger({ type: "review_request", jobId: "job-c1" });
    expect(r!.text).toMatch(/Reply STOP to opt out\.$/);
    expect(lastNote(writer)).toMatch(/how to opt out/);
  });

  it("if it can't get it right after two rewrites, the business's template goes out", async () => {
    const { s } = await setup(["nope", "still nope", "nope again"]);
    const r = await s.trigger({ type: "missed_call", from: "0491 570 313" });
    expect(r).toMatchObject({ source: "engine" });
    expect(r!.text).toMatch(/^Hi, it's the Kestrel Lane Electrical AI assistant\. Sorry we missed your call!/);
    expect(s.events.some((e) => e.kind === "error" && e.where === "writer")).toBe(true);
  });

  it("the proposal and the confirmation are both written; the gate and audit are unchanged", async () => {
    const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
    const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
    // The conversation model looks up Alex's visit and proposes the move.
    const calls: [string, unknown][][] = [
      [["record_details", { fields: { mobile: "0491 572 549", "customer-name": "Alex" } }], ["find_my_jobs", {}]],
      [["propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }]],
    ];
    const model: Provider = {
      name: "fake", model: "fake", params: {},
      async complete(): Promise<Completion> {
        const next = calls.shift() ?? [];
        return { message: { content: null, tool_calls: next.map(([name, args], i) => ({ id: `t${calls.length}-${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } })) }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
      },
    };
    const writer = new Drafts([
      "No worries Alex, so we'd move the power points job from Mon 21st to Friday 18th, 1-3pm. That work for you?",
      "Done! You're now Friday 18th, 1-3pm. You'll get a text when we're on the way.",
    ]);
    const s = new Session(ctx, { id: "w2", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(model), writer: messageWriter(writer), trustTypedContact: true });
    const ask = await s.customer("hi it's Alex 0491 572 549, can I move my booking to Friday 18th 1pm?");
    expect(ask).toMatchObject({ source: "model" });
    expect(ask!.text).toMatch(/Friday 18th, 1-3pm\. That work for you\?$/);
    expect((await conn.listJobs()).find((j) => j.jobId === "job-sched-7")!.visits[0]!.start).toBe("2026-12-21T11:00"); // nothing moved yet
    const done = await s.customer("yep that works");
    expect(done).toMatchObject({ source: "model", text: "Done! You're now Friday 18th, 1-3pm. You'll get a text when we're on the way." });
    expect((await conn.listJobs()).find((j) => j.jobId === "job-sched-7")!.visits[0]!.start).toBe("2026-12-18T13:00");
    expect(auditBookings(s.events)).toEqual([]);
  });

  it("emergencies keep the business's exact wording; the writer isn't used", async () => {
    const { s, writer } = await setup(["should not be used"]);
    const r = await s.customer("there's smoke coming out of my switchboard");
    expect(r).toMatchObject({ source: "engine" });
    expect(r!.text).toMatch(/call 000 now/);
    expect(writer.seen).toHaveLength(0);
  });
});

describe("detail checks accept normal ways of writing", () => {
  it.each([["1pm"], ["1-3pm"], ["1 to 3"], ["1:00 pm"], ["between 1 and 3"]])("start time 1pm as %s", (t) => {
    expect(timeMust("2026-12-18T13:00").any.some((re) => re.test(`Friday ${t}`))).toBe(true);
  });
  it("doesn't take a different time or amount", () => {
    expect(timeMust("2026-12-18T13:00").any.some((re) => re.test("Friday 11am"))).toBe(false);
    expect(amountMust(2850).any.some((re) => re.test("$2,850"))).toBe(true);
    expect(amountMust(2850).any.some((re) => re.test("$2,580"))).toBe(false);
  });
});

describe("messages about something already done", () => {
  it("tell the writer it's done and not to ask for a yes again; messages that need an answer may ask", async () => {
    const { s, writer } = await setup(["All set, you're booked.", "Does Wednesday 7am work for you?"]);
    await (s as any).say({ purpose: "It's done: they're booked.", must: [], fallback: "You're booked.", done: true });
    expect(lastNote(writer)).toMatch(/already happened.*don't ask them to confirm/);
    expect(lastNote(writer)).not.toMatch(/ask naturally/);
    await (s as any).say({ purpose: "Ask them to confirm the visit.", must: [], fallback: "Does Wednesday 7am work?" });
    expect(lastNote(writer)).toMatch(/ask naturally/);
  });
  it("a 'done' message that asks them anything goes back before the reviewer sees it; other messages may ask", async () => {
    const { s, writer } = await setup([
      "All set, you're booked in. Does that still suit?",
      "All set, you're booked in. We'll text you when we're on the way.",
      "Does Wednesday 7am work for you?",
    ]);
    await (s as any).say({ purpose: "It's done: they're booked.", must: [], fallback: "You're booked.", done: true });
    expect(writer.seen).toHaveLength(2);
    expect(lastNote(writer)).toMatch(/Not sent: done_asks: This has already happened/);
    await (s as any).say({ purpose: "Ask them to confirm the visit.", must: [], fallback: "Does Wednesday 7am work?" });
    expect(writer.seen).toHaveLength(3);
    expect(lastNote(writer)).not.toMatch(/done_asks/);
  });
  it("the test check catches a 'booked' message that asks for a yes again", async () => {
    const { ASKS_AGAIN } = await import("../src/harness/run");
    expect(ASKS_AGAIN.test("We've got a slot for you on Wednesday 16 Dec, starting at 7 am. Let me know if that works and I'll lock it in.")).toBe(true);
    expect(ASKS_AGAIN.test("You're all set for Wednesday 16 Dec, 7 to 9am at 12 Example Street. We'll text you when we're on the way.")).toBe(false);
  });
});
