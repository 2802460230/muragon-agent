import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { ALL_GUARDRAILS_ON, parseGuardrails, type Guardrails } from "../src/contracts/data";
import { DomainPack } from "../src/contracts/pack";
import { checkReply } from "../src/engine/checker";
import { loadContext } from "../src/engine/context";
import { messageWriter, modelStep } from "../src/engine/loop";
import { systemPrompt } from "../src/engine/prompt";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { newState } from "../src/engine/state";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
class Drafts implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  constructor(private drafts: string[]) {}
  async complete(_m: ChatMessage[]): Promise<Completion> {
    return { message: { content: this.drafts.shift() ?? "" }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}
const ctxWith = (g: Guardrails) => loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"), g);
const session = async (g: Guardrails, drafts: string[], trustTypedContact = false) =>
  new Session(await ctxWith(g), { id: "g", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Drafts([])), writer: messageWriter(new Drafts(drafts)), trustTypedContact });

describe("guardrail switches (development only)", () => {
  it("reads on, off and named switches, and rejects typos", () => {
    expect(parseGuardrails(undefined)).toEqual(ALL_GUARDRAILS_ON);
    expect(Object.values(parseGuardrails("off")).every((v) => v === false)).toBe(true);
    expect(parseGuardrails("aiIntro=off, honestSales=off")).toEqual({ ...ALL_GUARDRAILS_ON, aiIntro: false, honestSales: false });
    expect(() => parseGuardrails("aiIntro=no")).toThrow(/can't read/);
    expect(() => parseGuardrails("fakeReviews=on")).toThrow(/can't read/);
  });

  it("aiIntro off: no intro added and the first reply isn't required to disclose", async () => {
    const off = { ...ALL_GUARDRAILS_ON, aiIntro: false };
    const s = await session(off, ["Hey, sorry we missed you! What can we help with? Reply CALL for a ring back."]);
    expect((await s.trigger({ type: "missed_call", from: "0491 570 313" }))!.text).toBe("Hey, sorry we missed you! What can we help with? Reply CALL for a ring back.");
    const ctx = await ctxWith(off);
    const st = newState("t", "sms");
    expect(checkReply(ctx, st, "Hey, what can I help with?", { systemPrompt: "", agentTexts: [], customerTexts: [] }).map((v) => v.rule)).not.toContain("ai_disclosed");
  });

  it("honestSales off: the honesty rules leave the prompt, the selling basics stay", async () => {
    const p = systemPrompt(await ctxWith({ ...ALL_GUARDRAILS_ON, honestSales: false }), "sms", "2026-12-14T09:00", []);
    expect(p).toMatch(/HOW TO SELL/);
    expect(p).not.toMatch(/Never promise refunds|only 2 spots left/);
    expect(systemPrompt(await ctxWith(ALL_GUARDRAILS_ON), "sms", "2026-12-14T09:00", [])).toMatch(/Never promise refunds/);
  });

  it("optOutLine off: a review request without STOP is accepted", async () => {
    const s = await session({ ...ALL_GUARDRAILS_ON, optOutLine: false }, ["Hi Taylor, thanks for having us! A review would help heaps: https://reviews.example.com/kestrel-lane"]);
    expect((await s.trigger({ type: "review_request", jobId: "job-c1" }))!.text).not.toMatch(/STOP/);
  });

  it("identityCheck off: a typed mobile is enough to see bookings", async () => {
    const strict = await session(ALL_GUARDRAILS_ON, []);
    await strict.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    expect((await strict.callTool("find_my_jobs", {}, "2")).result).toMatchObject({ error: "contact_not_verified" });
    const open = await session({ ...ALL_GUARDRAILS_ON, identityCheck: false }, []);
    await open.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    expect((await open.callTool("find_my_jobs", {}, "2")).ok).toBe(true);
  });

  it("accuracy protections don't switch off: the gate still needs a clear yes", async () => {
    const s = await session(parseGuardrails("off"), []);
    await s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    await s.callTool("propose_change", { visitId: "act-7", change: "cancel" }, "2");
    expect(s.state.pending).toBeDefined();
    await s.customer("maybe");
    expect(s.events.some((e) => e.kind === "booking_written")).toBe(false);
  });
});
