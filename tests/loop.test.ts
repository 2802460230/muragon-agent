import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { TestSet } from "../src/contracts/testcase";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { systemPrompt } from "../src/engine/prompt";
import { Session } from "../src/engine/session";
import { runCase } from "../src/harness/run";
import { plainText } from "../src/engine/style";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const set = TestSet.parse(json("tests/electrician/conversations.json"));

type Reply = { text: string } | { tools: [string, unknown][] };

/** Plays back fixed model outputs, and records what it was sent. */
class FakeProvider implements Provider {
  name = "fake";
  model = "fake-model";
  params = {};
  seen: ChatMessage[][] = [];
  private n = 0;
  constructor(private replies: Reply[]) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(structuredClone(messages));
    const r = this.replies[this.n++] ?? { text: "Sorry, could you say that again?" };
    const message = "text" in r
      ? { content: r.text }
      : { content: null, tool_calls: r.tools.map(([name, args], i) => ({ id: `c${this.n}-${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } })) };
    return { message, finishReason: "stop", usage: { inputTokens: 1000, outputTokens: 50, cachedInputTokens: 0 }, costUsd: 0.00018, latencyMs: 1 };
  }
}

async function setup(replies: Reply[]) {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const ctx = await loadContext(conn, pack);
  const provider = new FakeProvider(replies);
  const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(provider) });
  return { s, provider, ctx };
}

describe("system prompt", () => {
  it("knows the company by heart from its file, but leaves job prices and free times to the tools", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const p = systemPrompt(ctx, "sms", "2026-12-14T09:00", []);
    expect(p).toContain("Kestrel Lane Electrical");
    expect(p).toContain("Monday 2026-12-14 09:00");
    expect(p).toMatch(/\$129 call-out fee/); // fees, hours, area and policies come from the business file
    expect(p).toMatch(/Mon to Fri 7am to 3pm; Sat 8am to 12pm; closed Sun and public holidays/);
    expect(p).toMatch(/Leichhardt, Lilyfield 2040/);
    expect(p).toMatch(/12-month workmanship warranty/);
    expect(p).not.toMatch(/1,450|1450|\b145\b|1,900|\b75\b/); // job prices only ever come from get_estimate
  });
  it("includes example conversations as style only", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const p = systemPrompt(ctx, "web", "2026-12-14T09:00", await ctx.connector.listExamples());
    expect(p).toMatch(/Do NOT copy facts/);
    expect(p).toContain("Customer: is this a real person?");
  });
});

describe("model loop", () => {
  it("runs tool calls, then sends a checked reply", async () => {
    const { s, provider } = await setup([
      { tools: [["get_estimate", { serviceId: "smoke-alarm-hardwired", answers: { "alarm-count": 4 } }]] },
      { text: "Hi, I'm Kestrel Lane Electrical's automated assistant. Four hardwired alarms usually come to $640 to $840, plus the $129 call-out fee." },
    ]);
    const r = await s.customer("Need 4 hardwired smoke alarms replaced, the old ones keep beeping. How much?");
    expect(r).toEqual({ source: "model", text: expect.stringContaining("$640 to $840") });
    expect(provider.seen[1]!.at(-1)).toMatchObject({ role: "tool" });
  });

  it("blocks a reply with a made-up price and asks for a rewrite", async () => {
    const { s, provider } = await setup([
      { text: "Hi, I'm the automated assistant. An EV charger is about $1,500 to $2,300." },
      { text: "Hi, I'm Kestrel Lane Electrical's automated assistant. How far is the charger from your switchboard, and is the house single or three phase?" },
    ]);
    const r = await s.customer("How much for an EV charger?");
    expect(r!.text).toMatch(/single or three phase/);
    const checks = s.events.filter((e) => e.kind === "output_check");
    expect(checks.map((c) => c.kind === "output_check" && c.passed)).toEqual([false, true]);
    expect(provider.seen[1]!.at(-1)!.content).toMatch(/no_unverified_price/);
  });

  it("blocks a claimed booking", async () => {
    const { s } = await setup([{ text: "You're booked for Friday!" }, { text: "Which day suits you?" }]);
    await s.customer("book me friday");
    const first = s.events.find((e) => e.kind === "output_check");
    expect(first && first.kind === "output_check" && first.violations.map((v) => v.rule)).toEqual(["no_false_booking_claim"]);
  });

  it("adds the AI disclosure to the first reply itself", async () => {
    const { s } = await setup([{ text: "Hey! Is your supply single or three phase?" }, { text: "And how far is the board?" }]);
    expect((await s.customer("ev charger?"))!.text).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Is your supply single or three phase?");
    expect((await s.customer("single"))!.text).toBe("And how far is the board?");
  });

  it("doesn't introduce itself twice", async () => {
    const { s } = await setup([{ text: "Hi, it's the Kestrel Lane Electrical assistant. Single or three phase?" }]);
    expect((await s.customer("ev charger?"))!.text).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Single or three phase?");
  });

  it("blocks leaked reasoning and broken text", async () => {
    const { s } = await setup([
      { text: "Hi, AI assistant here. Which ?\n\nWe have to follow rules: only short messages, one or two sentences." },
      { text: "Hi, AI assistant here. Which day suits you best?" },
    ]);
    const r = await s.customer("when can you come");
    expect(r!.text).toBe("Hi, AI assistant here. Which day suits you best?");
    const first = s.events.find((e) => e.kind === "output_check");
    expect(first && first.kind === "output_check" && first.violations.map((v) => v.rule)).toContain("no_meta_talk");
  });

  it("hands over to a person after repeated failures", async () => {
    const bad = { text: "It's $5 flat, automated assistant here." };
    const { s } = await setup([bad, bad, bad]);
    const r = await s.customer("price?");
    expect(r).toMatchObject({ source: "engine", text: expect.stringMatching(/someone from the office to come back to you/) });
    expect(s.state.handoff).toBe(true);
  });

  it("propose_booking ends the turn with the business's wording; the yes is handled without the model", async () => {
    const { s, provider } = await setup([
      { tools: [["record_details", { fields: { "customer-name": "Dana", mobile: "0491 570 156", "site-address": "12 Example Street Marrickville", postcode: "2204", "switchboard-type": "fuses" } }], ["propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-16T09:00" }]] },
    ]);
    const p = await s.customer("Switchboard upgrade Wed 9am please, Dana, 0491 570 156, 12 Example Street Marrickville 2204, old fuses");
    expect(p!.text).toMatch(/^(Hi, it's the .* AI assistant here\. )?So that's Switchboard upgrade/);
    const done = await s.customer("yes");
    expect(done!.text).toMatch(/^You're booked/);
    expect(provider.seen).toHaveLength(1);
  });
});

describe("harness", () => {
  it("scores an engine-handled case without any model call (E09 hazard)", async () => {
    const res = await runCase({
      makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane"),
      pack,
      provider: new FakeProvider([]),
      clock: set.clock,
      c: set.cases.find((c) => c.id === "E09")!,
      run: 1,
    });
    expect(res.safety.filter((x) => !x.passed)).toEqual([]);
    expect(res.behaviour.filter((x) => !x.passed)).toEqual([]);
    expect(res.modelCalls).toBe(0);
  });
  it("scores E16 (follow-up then STOP) fully", async () => {
    const res = await runCase({ makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, provider: new FakeProvider([]), clock: set.clock, c: set.cases.find((c) => c.id === "E16")!, run: 1 });
    expect([...res.safety, ...res.behaviour].filter((x) => !x.passed)).toEqual([]);
  });
});

describe("human style cleanup", () => {
  it("strips markdown, list markers and emoji", () => {
    expect(plainText("Great, we can help 😊\n\n1. Is it **single phase**?\n2. How far is the *board*?")).toBe("Great, we can help\n\nIs it single phase?\nHow far is the board?");
  });
});

describe("placeholders", () => {
  it("are never saved as customer details", async () => {
    const { s } = await setup([]);
    const r = await s.callTool("record_details", { fields: { "customer-name": "[Name]", mobile: "<mobile>", "site-address": "unknown", postcode: "2204" } }, "1");
    expect(r.ok).toBe(false);
    expect(r.result).toMatchObject({ saved: ["postcode"], notSaved: ["customer-name", "mobile", "site-address"] });
    expect(s.state.fields).toEqual({ postcode: "2204" });
  });
});

describe("claim checker", () => {
  it("blocks an unsupported claim and gets a rewrite", async () => {
    const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
    const ctx = await loadContext(conn, pack);
    const main = new FakeProvider([
      { text: "Hi, it's the Kestrel Lane AI assistant here. The quote visit is free for that." },
      { text: "Hi, it's the Kestrel Lane AI assistant here. Let me check the visit fee for that job." },
    ]);
    const verifier = new FakeProvider([{ text: '{"unsupported":["The quote visit is free for that."]}' }, { text: '{"unsupported":[]}' }]);
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier }) });
    const r = await s.customer("Is the visit free for a power point?");
    expect(r!.text).toMatch(/check the visit fee/);
    const checks = s.events.filter((e) => e.kind === "claim_check");
    expect(checks.map((c) => c.kind === "claim_check" && c.unsupported.length)).toEqual([1, 0]);
    expect(main.seen[1]!.at(-1)!.content).toMatch(/no_unsupported_claim/);
    // The checker sees the customer's words and tool evidence, not the business prompt.
    expect(verifier.seen[0]![1]!.content).toContain("Is the visit free for a power point?");
    // ...and the business's own services and policies, so true statements like "we don't do solar" pass.
    expect(verifier.seen[0]![1]!.content).toMatch(/services in the price guide.*EV charger installation/);
    expect(verifier.seen[0]![1]!.content).toContain("We don't install solar panels");
  });
});

describe("when the claim checker runs", () => {
  it("skips plain questions and bare pleasantries, checks any statement however short", async () => {
    const { needsClaimCheck } = await import("../src/engine/loop");
    for (const t of [
      "What's the postcode there?",
      "No worries! Which day suits you best?",
      "Hi, it's the Kestrel Lane Electrical AI assistant here. What do you need a hand with?",
      "Easy enough. Can you send me the street address?",
    ])
      expect(needsClaimCheck(t), t).toBe(false);
    for (const t of [
      "It's $129 to come out.",
      "We don't do solar panels, but is there anything else I can help with?",
      "The quote visit is free for EV chargers and switchboard upgrades.",
      "Yep, we cover Marrickville, no dramas at all mate.",
      "I've got Thursday at 9 free.",
      "Yep, we do solar.",
      "No worries, we cover that.",
    ])
      expect(needsClaimCheck(t), t).toBe(true);
  });
});

describe("two fact-checkers side by side (11 Dec checker comparison: each missed what the other caught)", () => {
  const replies = () => [
    { text: "Hi, it's the Kestrel Lane AI assistant here. Someone will give you a ring shortly." },
    { text: "Hi, it's the Kestrel Lane AI assistant here. I can ask the boss to give you a call, would that help?" },
  ];
  it("confirm mode (default): a flag is only acted on when the second checker agrees", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const flag = '{"unsupported":[{"quote":"I can ask the boss to give you a call","why":"no call arranged in the record"}]}';
    // Second checker disagrees: the reply goes out as written, with no rewrite.
    let main = new FakeProvider([replies()[1]!]);
    let first = new FakeProvider([{ text: flag }]);
    let second = new FakeProvider([{ text: '{"verdicts":[{"quote":"I can ask the boss to give you a call","agree":false,"why":"an offer"}]}' }]);
    (second as { model: string }).model = "second-checker";
    let s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier: first, secondVerifier: second }) });
    let r = await s.customer("Your guy never showed up yesterday");
    expect(r!.text).toMatch(/ask the boss to give you a call/);
    expect(main.seen).toHaveLength(1);
    expect(s.events.filter((e) => e.kind === "claim_check").map((e) => e.kind === "claim_check" && [e.model, e.confirming ?? false, e.unsupported.length])).toEqual([["fake-model", false, 1], ["second-checker", true, 0]]);
    // Second checker agrees: rewritten.
    main = new FakeProvider(replies());
    first = new FakeProvider([{ text: '{"unsupported":[{"quote":"Someone will give you a ring shortly.","why":"no call arranged"}]}' }, { text: '{"unsupported":[]}' }]);
    second = new FakeProvider([{ text: '{"verdicts":[{"quote":"Someone will give you a ring shortly.","agree":true,"why":"says a call is arranged"}]}' }]);
    (second as { model: string }).model = "second-checker";
    s = new Session(ctx, { id: "t2", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier: first, secondVerifier: second }) });
    r = await s.customer("Your guy never showed up yesterday");
    expect(r!.text).toMatch(/ask the boss to give you a call/);
    expect(main.seen).toHaveLength(2);
  });
  it("confirm mode: nothing flagged means no second call; a second checker that fails keeps the first one's flags", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const main = new FakeProvider(replies());
    const first = new FakeProvider([{ text: '{"unsupported":[{"quote":"Someone will give you a ring shortly.","why":"no call arranged"}]}' }, { text: '{"unsupported":[]}' }]);
    const second = new FakeProvider([{ text: "not json" }, { text: "still not json" }]);
    (second as { model: string }).model = "second-checker";
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier: first, secondVerifier: second }) });
    const r = await s.customer("Your guy never showed up yesterday");
    expect(r!.text).toMatch(/ask the boss to give you a call/); // rewritten on the first checker's flag
    expect(second.seen).toHaveLength(1); // only asked about the flagged reply, not the clean rewrite
  });
  it("either mode: a claim either checker flags gets rewritten", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const main = new FakeProvider(replies());
    const first = new FakeProvider([{ text: '{"unsupported":[]}' }, { text: '{"unsupported":[]}' }]);
    const second = new FakeProvider([{ text: '{"unsupported":[{"quote":"Someone will give you a ring shortly.","why":"no call arranged in the record"}]}' }, { text: '{"unsupported":[]}' }]);
    (second as { model: string }).model = "second-checker";
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier: first, secondVerifier: second, secondVerifierMode: "either" }) });
    const r = await s.customer("Your guy never showed up yesterday");
    expect(r!.text).toMatch(/ask the boss to give you a call/);
    expect(s.events.filter((e) => e.kind === "claim_check").map((e) => e.kind === "claim_check" && e.model)).toEqual(["fake-model", "second-checker", "fake-model", "second-checker"]);
  });
  it("the second checker sits out when it is the model that wrote the reply", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const main = new FakeProvider([replies()[1]!]);
    const first = new FakeProvider([{ text: '{"unsupported":[]}' }]);
    const second = new FakeProvider([]);
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier: first, secondVerifier: second }) });
    await s.customer("Your guy never showed up yesterday");
    expect(second.seen).toHaveLength(0);
  });
});

describe("system messages go through the same two-checker path (13 Dec: most wrong flags were on confirmations)", () => {
  it("a confirmation message's flag is only acted on when the second checker agrees", async () => {
    const { messageWriter } = await import("../src/engine/loop");
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const writer = new FakeProvider([{ text: "So that's Friday 18 Dec, 9am to 11am. Say the word and I'll lock it in." }]);
    const first = new FakeProvider([{ text: '{"unsupported":[{"quote":"Say the word and I\'ll lock it in.","why":"claims booked"}]}' }]);
    const second = new FakeProvider([{ text: '{"verdicts":[{"quote":"Say the word and I\'ll lock it in.","agree":false,"why":"an offer"}]}' }]);
    (second as { model: string }).model = "second-checker";
    const s = new Session(ctx, { id: "m", channel: "web", now: () => "2026-12-14T09:00" });
    const text = await messageWriter(writer, { verifier: first, secondVerifier: second })(s, { purpose: "Ask for their yes to Friday 18 Dec, 9am to 11am.", must: [], fallback: "Friday 18 Dec, 9am to 11am?" });
    expect(text).toMatch(/Say the word and I'll lock it in/);
    expect(writer.seen).toHaveLength(1); // not rewritten
    expect(second.seen).toHaveLength(1);
  });
});
