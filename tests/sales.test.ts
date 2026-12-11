import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { checkReply } from "../src/engine/checker";
import { loadContext } from "../src/engine/context";
import { systemPrompt } from "../src/engine/prompt";
import { newState } from "../src/engine/state";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
const rules = (reply: string, texts: string[] = []) => {
  const s = newState("t", "sms");
  s.agentMessages = 1;
  s.facts.texts.push(...texts);
  return checkReply(ctx, s, reply, { systemPrompt: "", agentTexts: [], customerTexts: [] }).map((v) => v.rule);
};

describe("honest selling", () => {
  // Pressure and unbacked claims are taught by the prompt, not blocked by word lists (6 Dec, Darrus).
  it("the model can't claim a change or acceptance happened; only the system says that", () => {
    for (const r of ["All done, it's moved to Friday", "That's cancelled for you", "Your quote is accepted"]) expect(rules(r)).toContain("no_false_booking_claim");
    expect(rules("I'll send that through for you to confirm")).not.toContain("no_false_booking_claim");
  });

  it("the prompt teaches the sales priorities and the honesty limits", () => {
    const p = systemPrompt(ctx, "sms", "2026-12-14T09:00", []);
    expect(p).toMatch(/HOW TO SELL/);
    expect(p).toMatch(/Priorities, in order: anyone's safety/);
    expect(p).toMatch(/Never promise refunds/);
    expect(p).toMatch(/no "only 2 spots left"/);
  });
});
