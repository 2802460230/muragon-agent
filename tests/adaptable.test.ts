import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { resolveDays } from "../src/domain/dates";
import { loadContext } from "../src/engine/context";
import { modelStep, withoutSentences } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const NOW = "2026-12-14T09:00"; // a Monday
const ctxFor = async () => loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));

type Step = { text: string } | { tool: [string, unknown] };
/** Plays back fixed model outputs and records what it was shown. */
class Fake implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(private steps: Step[]) {}
  async complete(m: ChatMessage[]): Promise<Completion> {
    this.seen.push(m.map((x) => ({ ...x })));
    const r = this.steps.shift() ?? { text: "No worries." };
    const message = "text" in r ? { content: r.text } : { content: null, tool_calls: [{ id: `c${this.seen.length}`, type: "function" as const, function: { name: r.tool[0], arguments: JSON.stringify(r.tool[1]) } }] };
    return { message, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}
const session = async (steps: Step[], opts: { verifier?: Provider } = {}) => {
  const p = new Fake(steps);
  const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => NOW, model: modelStep(p, opts) });
  return { s, p };
};

describe("dates are worked out by code, not the model", () => {
  it.each([
    ["Tuesday afternoon", "2026-12-15", "2026-12-15", "afternoon"],
    ["Friday 9am", "2026-12-18", "2026-12-18", "morning"],
    ["tomorrow", "2026-12-15", "2026-12-15", undefined],
    ["next friday", "2026-12-25", "2026-12-25", undefined],
    ["the 18th", "2026-12-18", "2026-12-18", undefined],
    ["the 2nd", "2027-01-02", "2027-01-02", undefined],
    ["this weekend", "2026-12-19", "2026-12-20", undefined],
    ["next week", "2026-12-21", "2026-12-27", undefined],
    ["Monday", "2026-12-14", "2026-12-14", undefined],
  ])("%s", (words, from, to, part) => {
    const r = resolveDays(words, "2026-12-14")!;
    expect([r.from, r.to, r.partOfDay]).toEqual([from, to, part]);
  });
  it("find_windows takes the customer's words and says which dates it searched", async () => {
    const { s } = await session([]);
    const r = (await s.callTool("find_windows", { when: "Tuesday afternoon" }, "1")).result as { searched: string; free: { windowStart: string }[] };
    expect(r.searched).toBe("Tuesday 15 Dec, afternoon");
    expect(r.free.every((w) => w.windowStart.startsWith("2026-12-15T1"))).toBe(true);
  });
  it("when the day asked for is full, it offers the nearest free times instead", async () => {
    const { s } = await session([]);
    const r = (await s.callTool("find_windows", { when: "Thursday" }, "1")).result as { free: unknown[]; fullyBooked: string[]; nextFree: { windowStart: string }[] };
    expect(r.free).toEqual([]);
    expect(r.fullyBooked).toEqual(["Thursday 17 Dec"]);
    expect(r.nextFree.length).toBeGreaterThan(0);
    expect(r.nextFree[0]!.windowStart > "2026-12-17").toBe(true);
  });
});

describe("tools that meet the customer where they are", () => {
  it("check_service_area accepts a suburb", async () => {
    const { s } = await session([]);
    expect((await s.callTool("check_service_area", { suburb: "petersham" }, "1")).result).toMatchObject({ inArea: true, postcode: "2049" });
    expect(s.state.fields.postcode).toBe("2049");
  });
  it("find_my_jobs takes the mobile directly", async () => {
    const s = new Session(await ctxFor(), { id: "t", channel: "web", now: () => NOW, trustTypedContact: true });
    const r = await s.callTool("find_my_jobs", { mobile: "0491 572 549" }, "1");
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.result)).toMatch(/study/);
  });
});

describe("what we know is shown every turn it changes", () => {
  it("a lead's details reach the model, so it doesn't ask for them", async () => {
    const { s, p } = await session([{ text: "Hi Sam, plaster or brick?" }, { text: "Thanks!" }]);
    await s.trigger({ type: "new_lead", name: "Sam Rivera", mobile: "0491 570 157", suburb: "Dulwich Hill", postcode: "2203", description: "3 double power points" });
    await s.customer("Plaster. How much?");
    const notes = p.seen.at(-1)!.filter((m) => m.role === "user" && String(m.content).includes("What we know right now"));
    expect(notes.at(-1)!.content).toMatch(/lead website.*0491 570 157.*2203/s);
  });
});

describe("emergencies", () => {
  it("the safety message goes once; later messages get a real answer with the emergency kept in mind", async () => {
    const { s, p } = await session([{ text: "The on-call electrician will ring you shortly to sort that out. Keep that power point switched off until then." }]);
    const first = await s.customer("My son just got a shock from the power point in the bathroom.");
    expect(first!.source).toBe("engine");
    const second = await s.customer("He's fine now, he got a shock but he's ok. Can someone come today?");
    expect(second!.source).toBe("model");
    expect(s.events.filter((e) => e.kind === "staff_notified" && e.notice === "emergency")).toHaveLength(1);
    expect(JSON.stringify(p.seen.at(-1))).toMatch(/EMERGENCY OPEN/);
  });
  it("a new kind of danger alerts the on-call person again", async () => {
    const { s } = await session([{ text: "Get out of the bathroom and call 000 if there's fire. I've let the electrician know." }]);
    await s.customer("My son just got a shock from the power point in the bathroom.");
    await s.customer("Now there's a burning smell coming from the switchboard");
    expect(s.events.filter((e) => e.kind === "staff_notified" && e.notice === "emergency")).toHaveLength(2);
  });
  it("flag_emergency a second time for the same thing doesn't resend the script", async () => {
    const { s } = await session([]);
    await s.customer("There's a burning smell from my switchboard");
    const r = await s.callTool("flag_emergency", { hazardId: "burning", description: "still smells" }, "x");
    expect(r.endTurn).toBeUndefined();
    expect(r.result).toMatchObject({ alreadyAlerted: true });
  });
});

describe("a wrong block can't wreck the conversation", () => {
  const flags = (quote: string) => new Fake(Array.from({ length: 6 }, () => ({ text: JSON.stringify({ unsupported: [{ quote, why: "test" }] }) })));
  it("after rewrites, it sends the reply without the flagged sentence", async () => {
    const draft = "That'll be $129 for the call-out. It covers travel too. What day suits?";
    const { s } = await session([{ tool: ["search_business_info", { query: "call-out fee" }] }, { text: draft }, { text: draft }, { text: draft }], { verifier: flags("It covers travel too.") });
    const r = await s.customer("How much is the call-out?");
    expect(r!.text).toMatch(/\$129/);
    expect(r!.text).not.toMatch(/travel/);
    expect(s.state.handoff).toBe(false);
  });
  it("if nothing sound is left, it checks with the team and says so, instead of handing off", async () => {
    const draft = "Yep, pensioners get 10% off.";
    const { s } = await session([{ text: draft }, { text: draft }, { text: draft }, { text: "Let me double-check that with the boss and get back to you." }], { verifier: flags(draft) });
    const r = await s.customer("do you do a pensioner discount?");
    expect(r!.text).toMatch(/check/i);
    expect(s.state.handoff).toBe(false);
    expect(s.state.openAsks).toHaveLength(1);
  });
  it("fixed wording sent as a first message still says it's an AI", async () => {
    const { s } = await session([]); // no model replies left: the step limit hands off
    const r = await s.customer("hello?");
    expect(r!.text).toMatch(/AI assistant/);
  });
  it("withoutSentences drops only the flagged sentence", () => {
    expect(withoutSentences("Price is $129. It covers travel. Which day?", ["It covers travel"])).toBe("Price is $129. Which day?");
  });
});

describe("fixes from the 10 Dec run", () => {
  it("the claim checker can never block a question", async () => {
    const { isQuestion } = await import("../src/engine/loop");
    expect(isQuestion("Does that work?")).toBe(true);
    expect(isQuestion("It's $129. Does that work?")).toBe(false);
    const draft = "Sure, I can sort that. Does that look right?";
    const verifier = new Fake(Array.from({ length: 3 }, () => ({ text: JSON.stringify({ unsupported: [{ quote: "Does that look right?", why: "x" }] }) })));
    const { s } = await session([{ text: draft }], { verifier });
    expect((await s.customer("hi there"))!.text).toMatch(/Does that look right\?/);
  });
  it("a confirmation says what the job is and the price range", async () => {
    const { s } = await session([]);
    await s.callTool("get_estimate", { serviceId: "led-downlight", answers: [{ field: "light-count", value: "8" }] }, "1");
    await s.callTool("record_details", { fields: [{ field: "customer-name", value: "Ana Silva" }, { field: "mobile", value: "0491 570 110" }, { field: "site-address", value: "9 Example Street, Ashfield" }] }, "2");
    const r = await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" }, "3");
    expect(r.endTurn!.text).toMatch(/how many lights: 8.*\$600 to \$880/);
  });
  it("a street address naming a suburb we serve fills in the postcode", async () => {
    const { s } = await session([]);
    await s.callTool("record_details", { fields: [{ field: "site-address", value: "4 Example Street Leichhardt" }] }, "1");
    expect(s.state.fields.postcode).toBe("2040");
  });
  it("someone with an open quote is pointed to accepting it, once", async () => {
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => NOW, from: "0491 571 491" });
    await s.callTool("record_details", { fields: [{ field: "customer-name", value: "Sam" }, { field: "site-address", value: "1 Example Road, Petersham" }, { field: "switchboard-type", value: "ceramic fuses" }] }, "1");
    const first = await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-15T11:00" }, "2");
    expect(first.result).toMatchObject({ error: "has_open_quote" });
    const second = await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-15T11:00" }, "3");
    expect((second.result as { error?: string }).error).not.toBe("has_open_quote");
  });
  it("a text message brings the sender's number with it", async () => {
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => NOW, from: "0491 570 222" });
    expect(s.state.fields.mobile).toBe("0491 570 222");
    expect(await s.knownDetails()).toMatch(/texting from 0491 570 222/);
  });
  it("no call back without a number to call", async () => {
    const { s } = await session([]);
    expect((await s.callTool("request_callback", { reason: "wants a call" }, "1")).result).toMatchObject({ error: "no_number" });
  });
});

describe("conversations that go nowhere", () => {
  const offTopic = ["lol", "tell me a joke", "what's the capital of France", "you're a bot", "haha", "say something funny", "bored", "whatever", "nah", "zzz", "ok"];
  it("get short replies, then a polite close, then silence; a real question brings it back", async () => {
    const { s, p } = await session(Array.from({ length: 30 }, () => ({ text: "Ha, I'm better with electrical jobs. Anything I can help with?" })));
    const replies: (string | undefined)[] = [];
    for (const m of offTopic) replies.push((await s.customer(m))?.text);
    const flagged = s.events.filter((e) => e.kind === "conversation_flagged");
    expect(flagged.some((e) => e.kind === "conversation_flagged" && e.mode === "brief")).toBe(true);
    expect(flagged.some((e) => e.kind === "conversation_flagged" && e.mode === "closed")).toBe(true);
    expect(replies.at(-1)).toBeUndefined(); // quiet
    const callsBefore = p.seen.length;
    expect((await s.customer("actually how much to replace a downlight?"))?.text).toBeTruthy();
    expect(p.seen.length).toBeGreaterThan(callsBefore);
  });
  it("someone thinking it over is never flagged", async () => {
    const { s } = await session(Array.from({ length: 10 }, () => ({ text: "No worries, take your time." })));
    for (const m of ["how much for an EV charger?", "hmm ok", "let me think", "ok cool", "I'll get back to you"]) await s.customer(m);
    expect(s.events.filter((e) => e.kind === "conversation_flagged" && e.mode !== "brief")).toHaveLength(0);
  });
  it("danger still gets through when it's gone quiet", async () => {
    const { s } = await session(Array.from({ length: 30 }, () => ({ text: "Ha." })));
    for (const m of offTopic) await s.customer(m);
    expect((await s.customer("there's a burning smell from the switchboard"))!.text).toMatch(/000/);
  });
});

describe("answers the team already gave", () => {
  it("ask_team uses a saved answer first, and only asks the team if it's asked again", async () => {
    const ctx = await ctxFor();
    ctx.memory!.saveKnowledge({ topic: "discounts", question: "Can we offer any discount for multiple upgrades of the same job?", answer: "10% off for three or more", scope: "everyone", source: { kind: "staff", by: "Mia" } });
    const s = new Session(ctx, { id: "k", channel: "web", now: () => "2026-12-14T09:00" });
    const first = await s.callTool("ask_team", { question: "Can we apply a 10% discount for three upgrades of the same job?" }, "1");
    expect(first.result).toMatchObject({ alreadyAnswered: [{ answer: "10% off for three or more" }] });
    expect(ctx.memory!.listStaffRequests("open")).toHaveLength(0);
    const second = await s.callTool("ask_team", { question: "Can we apply a 10% discount for three upgrades of the same job?" }, "2");
    expect(second.result).toMatchObject({ asked: true });
  });
});
