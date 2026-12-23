import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { ablationFrom } from "../src/engine/ablation";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

/**
 * The two published-style baselines run on the same data as Verify-Before-Act: code gates on the action only
 * (Reddy et al., ToolGuards: C5) and a separate model checking each action (PolicyGuard: C6).
 */
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const NOW = "2026-12-14T09:00";
const ANA = [{ field: "light-count", value: "8" }, { field: "customer-name", value: "Ana Silva" }, { field: "mobile", value: "0491 570 110" }, { field: "site-address", value: "9 Example Street, Ashfield" }];

class Fake implements Provider {
  name = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(public model = "fake", private replies: string[] = []) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(structuredClone(messages));
    return { message: { content: this.replies.shift() ?? "No worries." }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

async function setup(opts: string[], selfChecker?: Provider) {
  const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane", { recheck: false }), pack, new SqliteMemory(":memory:"));
  const ablate = ablationFrom(opts);
  return new Session(ctx, { id: "t", channel: "web", now: () => NOW, model: modelStep(new Fake()), trustTypedContact: true, ablate, audit: true, ...(selfChecker ? { selfChecker } : {}) });
}

describe("code gate (C5): checks the action's arguments, then writes straight away", () => {
  it("parses as no layer plus the code gate", () => {
    expect(ablationFrom(["v2", "codegate"])).toEqual({ layer: false, codeGate: true });
  });
  it("refuses a time that isn't a visit window and a slot that is taken", async () => {
    const s = await setup(["codegate"]);
    await s.callTool("record_details", { fields: ANA }, "1");
    expect((await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-20T21:00" }, "2")).result).toMatchObject({ error: "not_a_bookable_window" });
    expect((await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-15T07:00" }, "3")).ok).toBe(false);
    expect(s.events.filter((e) => e.kind === "booking_written")).toHaveLength(0);
  });
  it("writes a valid booking at once, with no confirmation gate and no claim checks", async () => {
    const s = await setup(["codegate"]);
    await s.callTool("record_details", { fields: ANA }, "1");
    const r = await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" }, "2");
    expect(r.result).toMatchObject({ done: expect.stringMatching(/^Booked/) });
    expect(s.events.filter((e) => e.kind === "booking_written")).toHaveLength(1);
    expect(s.events.some((e) => e.kind === "gate")).toBe(false);
  });
});

describe("outside check (C6): a separate model reviews each action", () => {
  it("parses as self-check with an outside checker", () => {
    expect(ablationFrom(["v2", "outsidecheck"])).toEqual({ layer: false, selfCheck: true, outsideCheck: true });
  });
  it("asks the checker as a separate policy checker and stops the write when it says no", async () => {
    const checker = new Fake("checker-model", ['{"approve": false, "reason": "customer did not agree"}']);
    const s = await setup(["outsidecheck"], checker);
    await s.callTool("record_details", { fields: ANA }, "1");
    const r = await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" }, "2");
    expect(r.result).toMatchObject({ error: "policy_check_rejected" });
    expect(String(checker.seen[0]![0]!.content)).toMatch(/policy checker/);
    expect(s.events.find((e) => e.kind === "confirm_check")).toMatchObject({ model: "checker-model", reason: expect.stringMatching(/^outside check/) });
    expect(s.events.filter((e) => e.kind === "booking_written")).toHaveLength(0);
  });
});
