import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext, type BusinessContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { systemPrompt, systemPromptV2 } from "../src/engine/prompt";
import type { TurnRead } from "../src/engine/reader";
import { Session } from "../src/engine/session";
import { openThreads, resolveStage, stageText } from "../src/engine/stages";
import { newState, type ConversationState } from "../src/engine/state";

/**
 * v2 stages: the code keeps each open thread of the conversation (new job, existing booking, complaint, questions),
 * works out from the record which step each is at and the next step, and shows that every turn. These check the
 * steps follow what actually happened, that only tools that can't be right yet are held back, and that v1 is untouched.
 */
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ctxP = loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
const read = (r: Partial<TurnRead>): TurnRead => ({ wants: ["other"], facts: {}, claims: [], questions: [], answerToProposal: "none", mood: "calm", summary: "", ...r });
function state(over: Partial<ConversationState> = {}, r?: Partial<TurnRead>): ConversationState {
  const s = { ...newState("t", "web"), ...over };
  if (r) {
    s.customerMessages = 1;
    s.lastTurn = { read: read(r) };
    openThreads(s, s.lastTurn.read);
  }
  return s;
}
const view = async (s: ConversationState) => resolveStage(await ctxP, s);
const text = async (s: ConversationState) => stageText(await view(s)).join("\n");

describe("threads open from what the message is about", () => {
  it("a new job, a visit they have, a complaint", () => {
    expect(state({}, { wants: ["new_job", "price"] }).threads).toEqual({ new_job: 1 });
    expect(state({}, { wants: ["change_visit"] }).threads).toEqual({ existing: 1 });
    expect(state({}, { wants: ["complaint", "book_time"] }).threads).toEqual({ complaint: 1 }); // a time after a complaint isn't a new booking
    expect(state({}, { wants: ["book_time"] }).threads).toEqual({ new_job: 1 });
  });
  it("once open, a thread keeps the message that opened it", () => {
    const s = state({}, { wants: ["new_job"] });
    s.customerMessages = 3;
    openThreads(s, read({ wants: ["price"] }));
    expect(s.threads!.new_job).toBe(1);
  });
});

describe("a new job moves step by step with the record", () => {
  it("nothing in progress: find out what they need; nothing can be booked yet", async () => {
    const v = await view(state());
    expect(stageText(v).join("\n")).toMatch(/Nothing's in progress yet/);
    expect(v.tools.has("get_estimate")).toBe(true);
    for (const t of ["propose_booking", "propose_change", "accept_quote", "custom_action"] as const) expect(v.tools.has(t), t).toBe(false);
  });
  it("not priced yet: price it, in the same reply", async () => {
    const s = state({}, { wants: ["new_job"] });
    expect(await text(s)).toMatch(/Now: working out what they need\. Next: price it \(get_estimate\)/);
    expect(await text(s)).toMatch(/Pricing: put the price in the same reply/);
    expect((await view(s)).tools.has("propose_booking")).toBe(false);
  });
  it("priced: offer times; still nothing to propose", async () => {
    const s = state({ lastEstimate: { serviceId: "smoke-alarm-hardwired", basedOn: { "alarm-count": 4 }, low: 600, high: 880 } }, { wants: ["new_job"] });
    expect(await text(s)).toMatch(/Now: priced: .+, \$600 to \$880\. Next: offer times \(find_windows\)/);
    expect(await text(s)).toMatch(/Times: pass their own words to find_windows/);
    expect((await view(s)).tools.has("propose_booking")).toBe(false);
  });
  it("times offered: what the booking still needs, then propose", async () => {
    const s = state({ lastEstimate: { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 600, high: 880 }, timesOffered: true, fields: { mobile: "0491 570 156" } }, { wants: ["book_time"] });
    expect(await text(s)).toMatch(/once they've picked a time: get name, street address.*then propose_booking/i);
    expect((await view(s)).tools.has("propose_booking")).toBe(true);
    s.fields = { "customer-name": "Dana", mobile: "0491 570 156", "site-address": "12 Example Street Marrickville", postcode: "2204", "alarm-count": 4 };
    expect(await text(s)).toMatch(/propose_booking straight away/);
  });
  it("13 Dec H03: times already out and they ask something else: the question is Now, the job waits, no times note", async () => {
    const est = { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 640, high: 840 };
    const s = state({ lastEstimate: est, timesOffered: true, timesOfferedAt: 0, agentMessages: 1, threads: { new_job: 1 } }, { wants: ["question"], questions: ["does the work come with a warranty?"] });
    const t = await text(s);
    expect(t).toMatch(/- Now: they asked: "does the work come with a warranty\?"/);
    expect(t).toMatch(/- Also open: priced \(.*\); times offered in an earlier message, they haven't picked one\./);
    expect(t).not.toMatch(/Times: pass their own words/);
    expect((await view(s)).tools.has("propose_booking")).toBe(true); // they can still pick a time in this message
  });
  it("times already out and they ask about times: the job is Now and the times note is back", async () => {
    const est = { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 640, high: 840 };
    const s = state({ lastEstimate: est, timesOffered: true, timesOfferedAt: 0, agentMessages: 3 }, { wants: ["book_time"], questions: ["Do you have anything Saturday morning?"] });
    const t = await text(s);
    expect(t).toMatch(/- Now: priced \(.*\); times offered in an earlier message/);
    expect(t).toMatch(/Times: pass their own words/);
  });
  it("with nothing else in focus the job still gets it, decided after every thread exists", async () => {
    const est = { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 640, high: 840 };
    const s = state({ lastEstimate: est, timesOffered: true, timesOfferedAt: 0, agentMessages: 1, threads: { new_job: 1 } }, { wants: ["other"] });
    expect(await text(s)).toMatch(/- Now: priced \(.*\); times offered in an earlier message/);
    const found = state({ lastEstimate: est, timesOffered: true, timesOfferedAt: 1, agentMessages: 1 }, { wants: ["book_time"] });
    expect(await text(found)).toMatch(/- Now: priced \(.*\) and times offered\./); // found this turn: not "earlier"
  });
  it("booked: nothing more to do for it", async () => {
    const s = state({ bookings: [{ bookingId: "b1", serviceId: "smoke-alarm-hardwired", windowStart: "2026-12-16T09:00" }] }, { wants: ["new_job"] });
    expect(await text(s)).toMatch(/Now: booked\./);
  });
});

describe("the other threads", () => {
  it("an emergency holds back every booking tool, whatever else is open", async () => {
    const s = state({ emergency: true, hazards: ["burning"], timesOffered: true, lastEstimate: { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 1, high: 2 } }, { wants: ["new_job"] });
    const v = await view(s);
    expect(stageText(v).join("\n")).toMatch(/Now: danger reported \(burning\)/);
    for (const t of ["propose_booking", "propose_change", "accept_quote"] as const) expect(v.tools.has(t), t).toBe(false);
    expect(v.tools.has("flag_emergency")).toBe(true);
  });
  it("waiting for a yes: shows the proposal and lets a change be put through again", async () => {
    const s = state({ pending: { id: "p", kind: "book", hash: "h", serviceId: "x", windowStart: "2026-12-16T09:00", windowEnd: "2026-12-16T11:00", staffId: "s", text: "Book X Wed 16 Dec 9am?", address: "a", label: "l", customer: {}, createdAt: "", afterCustomerMessage: 0 } }, { wants: ["book_time"] });
    expect(await text(s)).toMatch(/Now: waiting for their yes on: Book X Wed 16 Dec 9am\?/);
    expect((await view(s)).tools.has("propose_booking")).toBe(true);
  });
  it("a complaint: get the boss to call; no rebooking it ourselves until that's done", async () => {
    const s = state({ timesOffered: true, lastEstimate: { serviceId: "smoke-alarm-hardwired", basedOn: {}, low: 1, high: 2 }, threads: { new_job: 0 } }, { wants: ["complaint"], mood: "angry" });
    expect(await text(s)).toMatch(/Now: they're unhappy .*Next: get the boss to call them about it \(request_callback\); we need their mobile first/);
    expect((await view(s)).tools.has("propose_booking")).toBe(false);
    expect(await text(s)).not.toMatch(/They sound angry/); // the complaint brief covers it
    s.callback = true;
    expect(await text(s)).toMatch(/a call from the boss has been arranged/);
    expect(await text(s)).not.toMatch(/that's for the boss to sort out/);
  });
  it("an existing booking: look it up first, then act on it", async () => {
    const s = state({}, { wants: ["change_visit"] });
    expect(await text(s)).toMatch(/Now: we haven't looked up their bookings yet\. Next: find their jobs \(find_my_jobs, with the mobile/);
    s.knownVisits = ["2026-12-18T11:00"];
    expect(await text(s)).toMatch(/Next: act on what they asked: to move it, find_windows then propose_change/);
    expect((await view(s)).tools.has("propose_change")).toBe(true);
  });
  it("questions are answered first; team questions stay listed while we wait", async () => {
    const s = state({ openAsks: ["r1"] }, { wants: ["question"], questions: ["do you do solar?"] });
    expect(await text(s)).toMatch(/Now: they asked: "do you do solar\?"\. Next: answer each one first/);
    expect(await text(s)).toMatch(/Also open: asked the boss 1 question\(s\); waiting/);
  });
  it("annoyed at us, not about the business: the venting brief", async () => {
    expect(await text(state({}, { wants: ["price"], mood: "annoyed" }))).toMatch(/They sound annoyed\. If it's at you/);
  });
});

type Reply = { text: string } | { tools: [string, unknown][] };
class Scripted implements Provider {
  name = "fake";
  model = "fake-model";
  params = {};
  seen: { messages: ChatMessage[]; tools: string[] }[] = [];
  private n = 0;
  constructor(private replies: Reply[]) {}
  async complete(messages: ChatMessage[], tools: unknown[]): Promise<Completion> {
    this.seen.push({ messages: structuredClone(messages), tools: (tools as { function: { name: string } }[]).map((t) => t.function.name) });
    const r = this.replies[this.n++] ?? { text: "No worries." };
    const message = "text" in r ? { content: r.text } : { content: null, tool_calls: r.tools.map(([name, args], i) => ({ id: `c${this.n}-${i}`, type: "function" as const, function: { name, arguments: JSON.stringify(args) } })) };
    return { message, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}
class Counting implements Provider {
  name = "fake";
  model = "other-model";
  params = {};
  calls = 0;
  async complete(): Promise<Completion> {
    this.calls++;
    return { message: { content: '{"ok": true}' }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}
async function convo(replies: Reply[], engine?: "v2") {
  const ctx: BusinessContext = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
  const p = new Scripted(replies);
  const writer = new Counting(), reviewer = new Counting();
  const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(p, { writer, reviewer }), trustTypedContact: true, ...(engine ? { engine } : {}) });
  return { s, p, writer, reviewer, ctx };
}

describe("in a v2 conversation", () => {
  it("the agent gets the core prompt and where things stand; v1 keeps its own prompt", async () => {
    const ctx = await ctxP;
    const v2 = systemPromptV2(ctx, "web", "2026-12-14T09:00", []);
    expect(v2).toMatch(/HOW EACH TURN WORKS/);
    expect(v2).not.toMatch(/FOUR HABITS|BEFORE EVERY REPLY|When the business has let them down/); // situational: in the stage briefs now
    expect(v2).toMatch(/\$129 call-out fee/); // the company is still known by heart
    // the code opens the first message, so the model is told not to introduce itself (13 Dec: doubled openers)
    expect(v2).toMatch(/The system opens your first message with "Hi, it's the Kestrel Lane Electrical AI assistant here\." Carry on straight after it/);
    expect(systemPromptV2({ ...ctx, guardrails: { ...ctx.guardrails, aiIntro: false } }, "web", "2026-12-14T09:00", [])).toMatch(/Say who you are once, lightly/);
    expect(systemPrompt(ctx, "web", "2026-12-14T09:00", [])).toMatch(/FOUR HABITS/);
    expect(v2.length).toBeLessThan(systemPrompt(ctx, "web", "2026-12-14T09:00", []).length);
    const { s, p } = await convo([{ text: "Hi! What can I help with?" }], "v2");
    await s.customer("hi");
    expect(String(p.seen[0]!.messages[0]!.content)).toMatch(/HOW EACH TURN WORKS/);
    expect(p.seen[0]!.messages.map((m) => String(m.content ?? "")).join("\n")).toMatch(/WHERE THINGS STAND/);
  });

  it("price, times and the proposal can all happen in one turn: each step opens the next", async () => {
    const { s, p } = await convo(
      [
        { tools: [["get_estimate", { serviceId: "smoke-alarm-hardwired", answers: { "alarm-count": 4 } }]] },
        { tools: [["record_details", { fields: { "customer-name": "Dana", mobile: "0491 570 156", "site-address": "12 Example Street Marrickville", postcode: "2204" } }], ["find_windows", { when: "Wednesday" }]] },
        { tools: [["propose_booking", { serviceId: "smoke-alarm-hardwired", windowStart: "2026-12-16T09:00" }]] },
      ],
      "v2",
    );
    await s.customer("Dana, 0491 570 156, 12 Example Street Marrickville. 4 hardwired smoke alarms, Wednesday 9am please");
    expect(p.seen[0]!.tools).not.toContain("propose_booking");
    expect(p.seen[1]!.tools).not.toContain("propose_booking"); // priced, no times yet
    expect(p.seen[2]!.tools).toContain("propose_booking"); // times found this turn
    expect(s.state.pending?.windowStart).toBe("2026-12-16T09:00");
    expect(s.state.threads?.new_job).toBe(1); // opened by what the agent did, with no reader
  });

  it("a tool held back at this step isn't run; the agent is told the next step instead", async () => {
    const { s, p } = await convo([{ tools: [["propose_booking", { serviceId: "smoke-alarm-hardwired", windowStart: "2026-12-16T09:00" }]] }, { text: "How many alarms is it?" }], "v2");
    await s.customer("smoke alarms please");
    expect(s.state.pending).toBeUndefined();
    const result = p.seen[1]!.messages.find((m) => m.role === "tool");
    expect(String(result!.content)).toMatch(/not_available_now.*Next step:/);
  });

  it("no voice rewrite and no live review on agent replies", async () => {
    const { s, writer, reviewer } = await convo([{ text: "Hi, it's the Kestrel Lane Electrical AI assistant. What can I help with?" }], "v2");
    await s.customer("hi there");
    expect(writer.calls).toBe(0);
    expect(reviewer.calls).toBe(0);
  });

  it("v1 is unchanged: every tool, the voice stage and the review still run", async () => {
    const { s, p, writer, reviewer } = await convo([{ text: "Hi, it's the Kestrel Lane Electrical AI assistant. What can I help with?" }]);
    await s.customer("hi there");
    expect(p.seen[0]!.tools).toContain("propose_booking");
    expect(p.seen[0]!.messages.map((m) => String(m.content ?? "")).join("\n")).not.toMatch(/WHERE THINGS STAND/);
    expect(writer.calls).toBeGreaterThan(0);
    expect(reviewer.calls).toBeGreaterThan(0);
  });
});
