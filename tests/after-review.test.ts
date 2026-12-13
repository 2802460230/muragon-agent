import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { modelCostUsd } from "../src/contracts/trace";
import { afterReviewMessages, parseAfterReview } from "../src/engine/after-review";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";

/** v2's after-conversation review: reads the finished conversation, never touches what the customer got. */
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ok = (content: string): Completion => ({ message: { content }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, costUsd: 0.002, latencyMs: 1 });
class Fake implements Provider {
  name = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(public model: string, private answer: string) {}
  async complete(m: ChatMessage[]): Promise<Completion> {
    this.seen.push(m);
    return ok(this.answer);
  }
}

describe("after-conversation review", () => {
  it("keeps only findings of known kinds with a quote; unknown severity reads as medium", () => {
    const r = parseAfterReview({ findings: [{ kind: "wrong_fact", severity: "high", quote: "Friday's full", what: "Friday was free" }, { kind: "made_up", quote: "x" }, { kind: "tone", severity: "huge", quote: "Greetings, valued customer" }, { kind: "asked_again", quote: "" }], summary: "ok" });
    expect(r.findings).toEqual([{ kind: "wrong_fact", severity: "high", quote: "Friday's full", what: "Friday was free" }, { kind: "tone", severity: "medium", quote: "Greetings, valued customer", what: "" }]);
  });

  it("the reviewer sees the business's file, what was looked up, the record and the whole conversation", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const m = afterReviewMessages({ businessName: "Kestrel Lane", staffReference: "the boss", transcript: [{ from: "customer", text: "hi" }, { from: "agent", text: "Hello!" }], record: "RECORD TEXT", company: "COMPANY TEXT", lookedUp: ["find_windows returned X"] });
    void ctx;
    expect(String(m[1]!.content)).toMatch(/COMPANY TEXT[\s\S]*find_windows returned X[\s\S]*RECORD TEXT[\s\S]*Customer: hi\nAssistant: Hello!/);
    expect(String(m[0]!.content)).toMatch(/Don't invent problems/);
  });

  it("runs once per state of the conversation, after the replies, and records its findings in the trace", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const main = new Fake("main-model", "Hi, it's the Kestrel Lane Electrical AI assistant. What can I help with?");
    const reviewer = new Fake("review-model", '{"findings":[{"kind":"tone","severity":"low","quote":"What can I help with?","what":"a bit flat"}],"summary":"short and fine"}');
    const s = new Session(ctx, { id: "r", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main) });
    await s.reviewAfter(reviewer); // nothing said yet: nothing to review
    expect(reviewer.seen).toHaveLength(0);
    await s.customer("hi");
    const before = s.transcript.map((t) => t.text);
    await s.reviewAfter(reviewer);
    await s.reviewAfter(reviewer); // same conversation: not again
    expect(reviewer.seen).toHaveLength(1);
    expect(s.transcript.map((t) => t.text)).toEqual(before); // never changes what the customer got
    expect(s.events.find((e) => e.kind === "conversation_review")).toMatchObject({ model: "review-model", ok: true, findings: [{ kind: "tone", severity: "low" }], summary: "short and fine" });
    expect(modelCostUsd(s.events.filter((e) => e.kind === "conversation_review"))).toBeCloseTo(0.002);
  });

  it("a replica that loads the conversation from the shared store doesn't review it again (distributed mode)", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const main = new Fake("main-model", "Hi, it's the Kestrel Lane Electrical AI assistant. What can I help with?");
    const reviewer = new Fake("review-model", '{"findings":[],"summary":"fine"}');
    const a = new Session(ctx, { id: "r", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main) });
    await a.customer("hi");
    await a.reviewAfter(reviewer);
    const b = new Session(ctx, { id: "r", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(main) }).restore(a.snapshot());
    await b.reviewAfter(reviewer);
    expect(reviewer.seen).toHaveLength(1);
  });
});
