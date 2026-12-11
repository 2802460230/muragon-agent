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

async function session(memory: SqliteMemory, replies: Reply[], conn = new FixtureServiceM8Connector("fixtures/kestrel-lane")) {
  const ctx = await loadContext(conn, pack, memory);
  const provider = new FakeProvider(replies);
  return { s: new Session(ctx, { id: `c-${Math.random().toString(36).slice(2, 7)}`, channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(provider) }), provider };
}
const notes = (p: FakeProvider) => p.seen.at(-1)!.filter((m) => m.role === "user" && String(m.content).includes("From their customer record"));

describe("returning customers", () => {
  it("the model is shown what we know once they're identified, and only once", async () => {
    const memory = new SqliteMemory(":memory:");
    const c = memory.upsertCustomer({ mobile: "0491 570 737", name: "Chris", addresses: ["12 Smith St, Marrickville"], preferences: ["prefers text over calls"] });
    memory.addSummary({ conversationId: "old", customerId: c.id, summary: "Asked about a switchboard upgrade; quoted, not yet accepted." });
    const { s, provider } = await session(memory, [
      { tools: [["record_details", { fields: { mobile: "0491570737" } }]] },
      { text: "Thanks Chris. Still keen on the switchboard?" },
      { text: "Sure thing." },
    ]);
    await s.customer("hi it's Chris, 0491570737");
    const seen = notes(provider);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.content).toMatch(/Chris/);
    expect(seen[0]!.content).toMatch(/prefers text over calls/);
    expect(seen[0]!.content).toMatch(/switchboard upgrade/);
    expect(seen[0]!.content).toMatch(/Open quote/);
    await s.customer("yeah maybe");
    expect(notes(provider)).toHaveLength(1);
  });

  it("a new customer gets no record note", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s, provider } = await session(memory, [{ tools: [["record_details", { fields: { mobile: "0400 111 222" } }]] }, { text: "Thanks!" }]);
    await s.customer("my number is 0400 111 222");
    expect(notes(provider)).toHaveLength(0);
  });
});

describe("remember_preference", () => {
  it("saves a practical preference to the customer, and needs a known customer first", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s } = await session(memory, []);
    expect((await s.callTool("remember_preference", { note: "prefers text" }, "1")).ok).toBe(false);
    await s.callTool("record_details", { fields: { mobile: "0400 111 222" } }, "2");
    expect((await s.callTool("remember_preference", { note: "dog in the backyard, use the side gate" }, "3")).ok).toBe(true);
    expect(memory.findCustomer({ mobile: "0400111222" })!.preferences).toContain("dog in the backyard, use the side gate");
  });
});

describe("conversation summaries", () => {
  it("also tag what the conversation was and how it ended, for every conversation, for the owner's results", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s } = await session(memory, [{ text: "That's about $480 to $720 for 6 downlights. Want a time?" }]);
    const tagger = new FakeProvider([{ text: JSON.stringify({ summary: "Wanted 6 downlights priced. Got the range, didn't book.", kind: "new_enquiry", outcome: "quoted", mood: "happy" }) }]);
    await s.customer("how much for 6 downlights?");
    expect(await s.summarize(tagger)).toMatch(/6 downlights/);
    const [o] = memory.listOutcomes("2000-01-01");
    expect(o).toMatchObject({ kind: "new_enquiry", outcome: "quoted", mood: "happy" });
    expect(o!.customerId).toBeUndefined(); // anonymous enquiries count too
  });

  it("are written once per stretch of conversation, for identified customers only", async () => {
    const memory = new SqliteMemory(":memory:");
    const { s } = await session(memory, [{ tools: [["record_details", { fields: { mobile: "0400 111 222" } }]] }, { text: "Got it, a quote for 6 downlights." }]);
    const summarizer = new FakeProvider([{ text: "Wanted 6 downlights quoted. Nothing booked yet." }]);
    expect(await s.summarize(summarizer)).toBeUndefined(); // nothing said yet
    await s.customer("need 6 downlights, 0400 111 222");
    expect(await s.summarize(summarizer)).toMatch(/6 downlights/);
    expect(await s.summarize(summarizer)).toBeUndefined(); // nothing new since
    const id = memory.findCustomer({ mobile: "0400111222" })!.id;
    expect(memory.recentSummaries(id)).toHaveLength(1);
  });
});

describe("shared schedule", () => {
  it("a slot booked in one conversation is taken for the next", async () => {
    const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
    const memory = new SqliteMemory(":memory:");
    const [staff] = await conn.listStaff();
    const w = { staffId: staff!.id, windowStart: "2027-03-03T13:00", windowEnd: "2027-03-03T15:00" };
    const a = await session(memory, [], conn);
    const b = await session(memory, [], conn);
    expect((await a.s.ctx.connector.createBooking({ ...w, serviceId: "x", customer: {} } as never)).ok).toBe(true);
    expect((await b.s.ctx.connector.createBooking({ ...w, serviceId: "x", customer: {} } as never)).ok).toBe(false);
  });
});
