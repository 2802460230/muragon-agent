import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));

type Reply = { text: string } | { tools: [string, unknown][] };
class FakeProvider implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  private n = 0;
  constructor(private replies: Reply[]) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(structuredClone(messages));
    const r = this.replies[this.n++] ?? { text: "Anything else I can help with?" };
    const message = "text" in r
      ? { content: r.text }
      : { content: null, tool_calls: r.tools.map(([name, args], i) => ({ id: `c${this.n}-${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } })) };
    return { message, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

async function session(memory: SqliteMemory, replies: Reply[], now = "2026-12-14T09:00") {
  const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, memory);
  const provider = new FakeProvider(replies);
  return { s: new Session(ctx, { id: `c-${Math.random().toString(36).slice(2, 7)}`, channel: "sms", now: () => now, model: modelStep(provider) }), provider };
}

describe("asking the team", () => {
  it("asks, gets an answer, passes it on, and remembers it for the next customer", async () => {
    const memory = new SqliteMemory(":memory:");
    // Conversation 1: nothing covers it, so the assistant asks.
    const one = await session(memory, [
      { tools: [["record_details", { fields: { mobile: "0491 570 156", "customer-name": "Dana" } }], ["search_business_info", { query: "bulk discount downlights" }]] },
      { tools: [["ask_team", { question: "Is there a discount for 10 or more downlights?", suggestedAnswer: "No bulk discount" }]] },
      { text: "Good question, let me check with the boss and get back to you." },
      { text: "Just heard back: it's 10% off for 10 or more downlights." },
    ]);
    const first = await one.s.customer("any discount if I do 10 downlights?");
    expect(first!.text).toMatch(/check with the boss/);
    const [req] = memory.listStaffRequests("open");
    expect(req).toMatchObject({ question: "Is there a discount for 10 or more downlights?", suggestedAnswer: "No bulk discount", customerId: one.s.state.customerId });

    memory.answerStaffRequest(req!.id, { answer: "10% off for 10 or more downlights", scope: "everyone", answeredBy: "Mia" });
    const resumed = await one.s.resumeWithStaffAnswer(req!.id);
    expect(resumed!.text).toMatch(/10% off/);
    expect(one.provider.seen.at(-1)!.at(-1)!.content).toMatch(/answered your question.*10% off/);
    expect(memory.listKnowledge()).toHaveLength(1);

    // Conversation 2, different customer: the answer is found without asking anyone.
    const two = await session(memory, [{ tools: [["search_business_info", { query: "discount for lots of downlights" }]] }, { text: "Yep, 10% off once you're at 10 or more." }]);
    await two.s.customer("do you do a discount for lots of downlights");
    const result = two.s.events.find((e) => e.kind === "tool_result" && e.name === "search_business_info");
    expect(JSON.stringify(result)).toContain("10% off for 10 or more downlights");
    expect(memory.listStaffRequests("open")).toHaveLength(0);
  });

  it("keeps a one-off answer private to that customer", async () => {
    const memory = new SqliteMemory(":memory:");
    const dana = await session(memory, [
      { tools: [["record_details", { fields: { mobile: "0491 570 156" } }], ["ask_team", { question: "Can I get a discount on the switchboard upgrade?" }]] },
      { text: "Let me check with the boss." },
      { text: "Good news, the boss said 5% off for you." },
    ]);
    await dana.s.customer("can I get a discount on the switchboard?");
    const [req] = memory.listStaffRequests("open");
    memory.answerStaffRequest(req!.id, { answer: "5% off as a repeat customer", scope: "customer", answeredBy: "Mia" });
    await dana.s.resumeWithStaffAnswer(req!.id);
    const danaId = dana.s.state.customerId!;
    expect(memory.searchKnowledge("switchboard discount", { customerId: danaId })).toHaveLength(1);
    expect(memory.searchKnowledge("switchboard discount")).toHaveLength(0);
  });

  it("doesn't ask the same question twice while waiting", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s } = await session(memory, [
      { tools: [["ask_team", { question: "Do you do pensioner discounts?" }], ["ask_team", { question: "Do you do pensioner discounts?" }]] },
      { text: "Let me check with the boss." },
    ]);
    await s.customer("pensioner discount?");
    expect(memory.listStaffRequests("open")).toHaveLength(1);
  });

  it("tells the customer someone will follow up if nobody answers, and says 'next business day' after hours", async () => {
    const memory = new SqliteMemory(":memory:");
    const day = await session(memory, [{ tools: [["ask_team", { question: "q1?" }]] }, { text: "Let me check." }, { text: "Someone will get back to you shortly." }]);
    await day.s.customer("q1?");
    await day.s.askTimedOut(memory.listStaffRequests("open")[0]!.id);
    expect(day.provider.seen.at(-1)!.at(-1)!.content).toMatch(/shortly/);

    const night = await session(memory, [{ tools: [["ask_team", { question: "q2?" }]] }, { text: "Let me check." }, { text: "Someone will get back to you tomorrow." }], "2026-12-14T21:00");
    await night.s.customer("q2?");
    await night.s.askTimedOut(memory.listStaffRequests("open")[0]!.id);
    expect(night.provider.seen.at(-1)!.at(-1)!.content).toMatch(/first thing next business day/);
  });

  it("goes quiet when a person takes over, and picks up again when handed back", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s, provider } = await session(memory, [{ tools: [["ask_team", { question: "Is this possible?" }]] }, { text: "Let me check." }, { text: "Thanks Mia, anything else?" }]);
    await s.customer("is this possible?");
    s.takeOver("Mia");
    expect(memory.listStaffRequests("taken_over")).toHaveLength(1);
    expect(s.staffMessage("Hi, it's Mia from the office. Happy to do 10% for you.")).toMatchObject({ source: "staff" });
    expect(await s.customer("great thanks")).toBeNull();
    const calls = provider.seen.length;
    s.handBack("Mia");
    const r = await s.customer("can you book it in?");
    expect(r).toMatchObject({ source: "model" });
    expect(provider.seen.length).toBe(calls + 1);
    // The model sees what the staff member said and the hand-back note.
    const sent = JSON.stringify(provider.seen.at(-1));
    expect(sent).toContain("Happy to do 10% for you");
    expect(sent).toContain("handed back to you");
  });

  it("recognises a returning customer by mobile", async () => {
    const memory = new SqliteMemory(":memory:");
    memory.upsertCustomer({ mobile: "0491 570 313", name: "Priya" });
    const { s } = await session(memory, []);
    await s.trigger({ type: "missed_call", from: "+61 491 570 313" });
    const linked = s.events.find((e) => e.kind === "customer_linked");
    expect(linked).toMatchObject({ returning: true });
  });

  it("accepts null for optional fields, and the schema sent to the model allows null", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s } = await session(memory, []);
    const r = await s.callTool("ask_team", { question: "Do you do pensioner discounts?", suggestedAnswer: null }, "1");
    expect(r.ok).toBe(true);
    const { toolJsonSchemas } = await import("../src/contracts/tools");
    const ask = toolJsonSchemas.find((t) => t.function.name === "ask_team")!;
    expect(JSON.stringify(ask.function.parameters)).toContain("null");
  });

  it("retries a tool call the provider rejected for its format", async () => {
    const { ProviderError } = await import("../src/engine/provider");
    expect(new ProviderError(400, '{"code":"tool_use_failed"}').retryable).toBe(true);
    expect(new ProviderError(400, '{"code":"invalid_request"}').retryable).toBe(false);
  });

  it("falls back to a person when there's no memory to ask through", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const s = new Session(ctx, { id: "x", channel: "sms", now: () => "2026-12-14T09:00" });
    const r = await s.callTool("ask_team", { question: "Is this possible?" }, "1");
    expect(r.result).toMatchObject({ error: "no_team_inbox" });
  });
});
