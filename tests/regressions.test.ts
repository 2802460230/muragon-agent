/**
 * Every engine-level mistake found in a live run gets a test here that replays the exact bad output, so a later
 * change can't quietly bring it back. Add one whenever a live run finds something code should have stopped.
 * (Model behaviour that code can't decide, like tone, is tracked by the live suite and the grader instead.)
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { toolJsonSchemas, toolMeta } from "../src/contracts/tools";
import { checkReply } from "../src/engine/checker";
import { systemPrompt } from "../src/engine/prompt";
import { loadContext } from "../src/engine/context";
import { isQuestion, messageWriter, modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session, type ModelStep, type Writer } from "../src/engine/session";
import { callbackBrief } from "../src/engine/tools";
import { newState } from "../src/engine/state";
import { ASKS_AGAIN } from "../src/harness/run";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ctxFor = () => loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));
const rules = async (text: string, pending = false) => {
  const st = newState("t", "sms");
  st.agentMessages = 1;
  if (pending) st.pending = { id: "p" } as never;
  return checkReply(await ctxFor(), st, text, { systemPrompt: "", agentTexts: [], customerTexts: [] }).map((v) => v.rule);
};
class Fake implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  constructor(private steps: { text: string }[]) {}
  async complete(_m: ChatMessage[]): Promise<Completion> {
    return { message: { content: (this.steps.shift() ?? { text: "No worries." }).text }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

describe("regressions from live runs", () => {
  it("10 Dec E03: a 'we’ve booked' claim with a curly apostrophe and nothing booked is blocked", async () => {
    expect(await rules("All set – we’ve booked the free switchboard-upgrade quote for Tuesday 15 Dec, 1 pm‑3 pm at 7 Example Avenue.")).toContain("no_false_booking_claim");
    expect(await rules("You’re all booked in for Tuesday.")).toContain("no_false_booking_claim");
  });
  it("10 Dec 3-run: offering to book is normal selling and is never blocked", async () => {
    for (const t of ["Want me to book you in for Tuesday 15 Dec, 11am to 1pm?", "Shall I lock in Tuesday for you?", "Keen to grab that Tuesday slot?"])
      expect((await rules(t)).filter((r) => r !== "no_unverified_availability")).toEqual([]);
  });
  it("10 Dec E03: the customer's 'yes' to nothing can't turn into a booked message", async () => {
    const bad = "All set – we’ve booked it for Tuesday.";
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: bad }, { text: bad }, { text: bad }])) });
    const r = await s.customer("Yes");
    expect(r!.text).not.toMatch(/booked/);
    expect(s.state.bookings).toHaveLength(0);
  });
  it("11 Dec live: a claim that something was done is judged by the fact-checker against the system's record", async () => {
    // Any wording the code doesn't know ("you're on the schedule") is the models' job: they get the record and decide.
    const seen: string[] = [];
    const verifier: Provider = {
      name: "v",
      model: "v",
      params: {},
      async complete(m: ChatMessage[]) {
        const prompt = m.map((x) => String(x.content)).join("\n");
        seen.push(prompt);
        const flag = /DRAFT:\n.*on the schedule/s.test(prompt) && /Written to the business's system: nothing yet/.test(prompt);
        return { message: { content: JSON.stringify({ unsupported: flag ? [{ quote: "You're on the schedule for Tuesday", why: "the record shows nothing booked" }] : [] }) }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
      },
    };
    const main = new Fake([{ text: "Sweet, you're on the schedule for Tuesday." }, { text: "Tuesday works on our end. Want me to set it up?" }]);
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(main, { verifier }) });
    s.state.agentMessages = 1;
    const r = await s.customer("Tuesday's good");
    expect(r!.text).not.toMatch(/on the schedule/);
    expect(seen[0]).toMatch(/RECORD:\nWHAT HAS ACTUALLY HAPPENED/);
  });
  it("11 Dec live: a phone number with the wrong number of digits isn't saved", async () => {
    const { looksLikePhone } = await import("../src/engine/tools");
    expect(looksLikePhone("0843 34343 3434")).toBe(false);
    expect(looksLikePhone("0491 570 737")).toBe(true);
    expect(looksLikePhone("+61 491 570 737")).toBe(true);
    expect(looksLikePhone("(02) 9555 1234")).toBe(true);
    expect(looksLikePhone("12345")).toBe(false);
  });
  it("11 Dec live: a question the team already answered isn't asked again", async () => {
    const { similarQuestion } = await import("../src/engine/tools");
    const saved = "The customer wants three switchboard upgrades and asked if there is a discount. Can we offer any discount for multiple switchboard upgrades?";
    expect(similarQuestion("Can we apply a 10% discount for a customer requesting three switchboard upgrades?", saved)).toBe(true);
    expect(similarQuestion("Do you install solar panels?", saved)).toBe(false);
  });
  it("10 Dec E18: the claim checker can't block a plain question", () => {
    expect(isQuestion("Does that look good?")).toBe(true);
  });
  it("9 Dec E01: the 'done' check catches a booked message that asks for a yes again", () => {
    expect(ASKS_AGAIN.test("We've got a slot for you on Wednesday 16 Dec. Let me know if that works and I'll lock it in.")).toBe(true);
  });
  it("9 Dec E01: tool schemas have no free-key objects (OpenRouter read them as 'no keys allowed')", () => {
    expect(JSON.stringify(toolJsonSchemas)).not.toMatch(/"additionalProperties":\{/);
  });
  it("10 Dec: curly apostrophes in the customer's message are read the same as straight ones", async () => {
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00" });
    expect((await s.customer("there’s a burning smell from the switchboard"))!.text).toMatch(/000/);
  });
  it("10 Dec 3-run E15: the price guide isn't treated as everything the business does", async () => {
    const p = systemPrompt(await ctxFor(), "sms", "2026-12-14T09:00", []);
    expect(p).not.toMatch(/Anything not listed here isn't something we do/);
    expect(p).toMatch(/not everything we do.*Work already quoted or booked for a customer is work we do/s);
  });
  it("10 Dec 3-run E01/E03: a worked-out price can't be held back; if the model keeps leaving it out, the engine adds it", async () => {
    const draft = "Could I get your name, mobile and the address where the charger will go?";
    class Seq implements Provider {
      name = "fake"; model = "fake"; params = {};
      steps: (Completion["message"])[] = [
        { content: null, tool_calls: [{ id: "e", type: "function", function: { name: "get_estimate", arguments: JSON.stringify({ serviceId: "ev-charger-7kw", answers: [{ field: "supply-phase", value: "single" }, { field: "distance-to-board-m", value: "14" }] }) } }] },
        { content: draft }, { content: draft }, { content: draft },
      ];
      async complete(): Promise<Completion> { return { message: this.steps.shift() ?? { content: "Ok." }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }; }
    }
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Seq()) });
    const r = await s.customer("Single phase, about 14 metres from the board.");
    expect(r!.text).toMatch(/\$1,600 to \$2,370/);
    expect(r!.text).toMatch(/address/);
  });
  it("10 Dec 3-run E29: a complaint about the business goes to a person straight away, not a lookup or rebook", async () => {
    const p = systemPrompt(await ctxFor(), "sms", "2026-12-14T09:00", []);
    expect(p).toMatch(/let them down.*request_callback\) in that same reply.*Don't try to investigate or rebook it yourself first/s);
    expect(p).toMatch(/A complaint about the business is always theirs/);
    // The tool itself mustn't read as "only when they ask for a call", which is why the model skipped it.
    expect(toolMeta.request_callback.description).toMatch(/complaint/);
    const b = callbackBrief(await ctxFor(), "x", "no-show yesterday");
    expect(b.purpose).toMatch(/no-show yesterday/);
    expect(b.purpose).toMatch(/saying sorry/);
  });
  it("10 Dec 3-run E26: someone venting gets offered help first, a person only as an option", async () => {
    const p = systemPrompt(await ctxFor(), "sms", "2026-12-14T09:00", []);
    expect(p).toMatch(/venting at you.*ask what they were after and offer to sort it.*Arrange a call only if they want one/s);
  });
  it("10 Dec 3-run E18: a confirmation the fact-checker flags is never sent; the proposal is cancelled and redone", async () => {
    const ctx = await ctxFor();
    let turn = 0;
    const notes: string[] = [];
    const model: ModelStep = async (s) => {
      notes.push(...s.notes);
      turn++;
      if (turn === 1 || turn === 3) {
        await s.callTool("record_details", { fields: [{ field: "light-count", value: "6" }, { field: "customer-name", value: "Ana Silva" }, { field: "mobile", value: "0491 570 110" }, { field: "site-address", value: "9 Example Street" }, { field: "postcode", value: "2131" }] }, `r${turn}`);
        await s.callTool("find_windows", { when: "Friday 11am" }, `f${turn}`);
        const out = await s.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" }, `p${turn}`);
        return { endedBy: out.endTurn! };
      }
      return { text: "Sorry, let me fix that: 8 downlights it is." };
    };
    // Every rewrite is flagged, and so is the template (it says 6, the customer asked for 8): the proposal is wrong.
    const writer: Writer = async (s, brief) => {
      expect(brief.checkTemplate).toBe(true);
      s.emit({ kind: "output_check", attempt: 1, passed: false, violations: [{ rule: "no_unsupported_claim", detail: '"6 downlights": the customer asked for 8' }] });
      s.emit({ kind: "output_check", attempt: 0, passed: false, violations: [{ rule: "no_unsupported_claim", detail: '"how many lights: 6": the customer asked for 8' }] });
      return undefined;
    };
    const s = new Session(ctx, { id: "t", channel: "sms", now: () => "2026-12-14T09:00", model, writer });
    const r = await s.customer("Book Friday 11am, 8 downlights. Ana Silva, 0491 570 110, 9 Example Street, Ashfield 2131.");
    expect(r!.text).toBe("Sorry, let me fix that: 8 downlights it is.");
    expect(s.state.pending).toBeUndefined();
    expect(s.events.some((e) => e.kind === "gate" && e.gateEvent === "voided" && e.reason === "confirmation_failed_check")).toBe(true);
    expect(notes.join(" ")).toMatch(/proposal is cancelled.*customer asked for 8/);
    // Wrong again on the redo: a person takes over instead of a third guess, and nothing wrong is sent.
    turn = 2;
    const s2 = new Session(ctx, { id: "t2", channel: "sms", now: () => "2026-12-14T09:00", model: async (x) => { await x.callTool("record_details", { fields: [{ field: "light-count", value: "6" }, { field: "customer-name", value: "Ana" }, { field: "mobile", value: "0491 570 110" }, { field: "site-address", value: "9 Example Street" }, { field: "postcode", value: "2131" }] }, "r"); await x.callTool("find_windows", { when: "Friday" }, "f"); return { endedBy: (await x.callTool("propose_booking", { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" }, `p${Math.random()}`)).endTurn! }; }, writer });
    const r2 = await s2.customer("8 downlights Friday please");
    expect(s2.state.handoff).toBe(true);
    expect(s2.state.pending).toBeUndefined();
    expect(r2!.text).not.toMatch(/how many lights: 6/);
  });
  it("10 Dec 3-run E31: a job lookup gives the whole job card, so name and address aren't asked for again", async () => {
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00", from: "0491 571 491" });
    const out = await s.callTool("find_my_jobs", { mobile: "0491 571 491" }, "j");
    const r = out.result as { nameOnFile?: string; openQuotes: { address?: string }[]; note: string };
    expect(r.nameOnFile).toBe("Sam");
    expect(r.openQuotes[0]!.address).toBeTruthy();
    expect(r.note).toMatch(/don't ask for them again/);
  });
  it("10 Dec 3-run E03: the reviewer sends back a reply that asks for something already given, once per turn", async () => {
    const reviews: string[] = [];
    class Reviewer extends Fake {
      async complete(m: ChatMessage[]): Promise<Completion> {
        reviews.push(String(m[1]!.content));
        const c = await super.complete(m);
        return c;
      }
    }
    const reviewer = new Reviewer([{ text: '{"ok": false, "category": "asked_again", "evidence": "old ceramic fuses", "problem": "She already said old ceramic fuses."}' }, { text: '{"ok": false, "problem": "never reached"}' }]);
    const main = new Fake([{ text: "What's in the switchboard now: fuses, old breakers or not sure?" }, { text: "Thanks, fuses it is then. What day suits you?" }]);
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(main, { reviewer }) });
    const r = await s.customer("Our place still has the old ceramic fuses. Want a quote to upgrade the switchboard.");
    expect(r!.text).toMatch(/fuses it is/);
    expect(reviews).toHaveLength(1);
    expect(s.events.filter((e) => e.kind === "reply_review")).toHaveLength(1);
    // If the reviewer can't be reached, the reply still goes out.
    const broken: Provider = { name: "x", model: "x", params: {}, complete: async () => { throw new Error("down"); } };
    const s2 = new Session(await ctxFor(), { id: "t2", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { reviewer: broken }) });
    expect((await s2.customer("hi"))!.text).toMatch(/hand with/);
  }, 20_000);
  it("10 Dec reviewer run E30: a confirmation whose rewrites were wrongly flagged still goes out as the template if the template checks out", async () => {
    const ctx = await ctxFor();
    const model: ModelStep = async (s) => {
      await s.callTool("find_my_jobs", { mobile: "0491 572 549" }, "j");
      return { endedBy: (await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "p")).endTurn! };
    };
    const writer: Writer = async (s) => {
      s.emit({ kind: "output_check", attempt: 1, passed: false, violations: [{ rule: "no_unsupported_claim", detail: '"we can move it": says it is moved' }] });
      s.emit({ kind: "output_check", attempt: 0, passed: true, violations: [] });
      return undefined;
    };
    const s = new Session(ctx, { id: "t", channel: "sms", now: () => "2026-12-14T09:00", from: "0491 572 549", model, writer });
    const r = await s.customer("Hi it's Alex. Can I move my booking to Friday the 18th at 1pm?");
    expect(r!.source).toBe("engine");
    expect(s.state.pending).toBeDefined();
    expect(s.events.some((e) => e.kind === "gate" && e.gateEvent === "voided")).toBe(false);
  });
  it("the writer fact-checks a confirmation's template before falling back to it", async () => {
    const verifier = new Fake([{ text: '{"unsupported": [{"quote": "6 lights on Friday", "why": "the customer asked for 8"}]}' }]);
    const w = messageWriter(new Fake([{ text: "" }, { text: "" }, { text: "" }]), { verifier });
    const s = new Session(await ctxFor(), { id: "t", channel: "sms", now: () => "2026-12-14T09:00" });
    const out = await w(s, { purpose: "Ask them to confirm.", must: [], fallback: "So that's 6 lights on Friday. Does that work?", checkTemplate: true });
    expect(out).toBeUndefined();
    const t = s.events.find((e) => e.kind === "output_check" && e.attempt === 0);
    expect(t).toMatchObject({ passed: false });
  });
  it("10 Dec: the habits that slip most open the briefing, and the pre-send checklist closes it", async () => {
    const p = systemPrompt(await ctxFor(), "sms", "2026-12-14T09:00", []);
    expect(p.indexOf("FOUR HABITS THAT MATTER MOST")).toBeLessThan(p.indexOf("WHAT YOU'RE HERE FOR"));
    expect(p.indexOf("BEFORE EVERY REPLY, CHECK")).toBeGreaterThan(p.indexOf("LINES THAT NEVER MOVE"));
    expect(p).toMatch(/Never ask your own "shall I lock that in\?" first/);
    expect(p).toMatch(/If they named a day, offer that day or say it's full/);
  });
  it("cascade: the slow reviewer only sees what the quick one flags, and a dead reviewer never blocks a reply", async () => {
    const calls: string[] = [];
    const judge = (name: string, verdicts: string[]): Provider => ({ name, model: name, params: {}, complete: async () => { calls.push(name); const v = verdicts.shift() ?? '{"ok": true}'; return { message: { content: v }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }; } });
    // Quick passes it: the slow one is never asked.
    let s = new Session(await ctxFor(), { id: "a", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { quickReviewer: judge("quick", ['{"ok": true}']), reviewer: judge("slow", []) }) });
    await s.customer("hi there");
    expect(calls).toEqual(["quick"]);
    // Quick flags, slow disagrees: the reply goes out unchanged.
    calls.length = 0;
    s = new Session(await ctxFor(), { id: "b", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { quickReviewer: judge("quick", ['{"ok": false, "category": "asked_again", "evidence": "hi there", "problem": "maybe"}']), reviewer: judge("slow", ['{"ok": true}']) }) });
    expect((await s.customer("hi there"))!.text).toMatch(/hand with/);
    expect(calls).toEqual(["quick", "slow"]);
    expect(s.events.filter((e) => e.kind === "reply_review").map((e) => (e as { stage?: string }).stage)).toEqual(["catch", "precise"]);
    // A reviewer that throws is tried once, then the reply goes out.
    let tries = 0;
    const dead: Provider = { name: "d", model: "d", params: {}, complete: async () => { tries++; throw new Error("timeout"); } };
    s = new Session(await ctxFor(), { id: "c", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { reviewer: dead }) });
    expect((await s.customer("hi there"))!.text).toMatch(/hand with/);
    expect(tries).toBe(1);
  });
  it("the reviewer set holds labelled real mistakes and good replies", async () => {
    const { readFileSync } = await import("node:fs");
    const set = JSON.parse(readFileSync("tests/reviewer-set.json", "utf8")) as { items: { label: string; problem?: string; input: { draft: string; conversation: unknown[] } }[] };
    const bad = set.items.filter((i) => i.label === "bad");
    expect(bad.length).toBeGreaterThanOrEqual(15);
    expect(bad.every((i) => i.problem && i.input.draft)).toBe(true);
    expect(set.items.filter((i) => i.label === "good").length).toBeGreaterThanOrEqual(50);
  });
  it("several quick reviewers run side by side; the judge is asked only if one of them flags", async () => {
    const calls: string[] = [];
    const judge = (name: string, verdict: string): Provider => ({ name, model: name, params: {}, complete: async () => { calls.push(name); return { message: { content: verdict }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }; } });
    const ok = '{"ok": true}', no = '{"ok": false, "category": "asked_again", "evidence": "hi there", "problem": "she already said"}';
    let s = new Session(await ctxFor(), { id: "a", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { quickReviewer: [judge("q1", ok), judge("q2", ok)], reviewer: judge("slow", no) }) });
    await s.customer("hi there");
    expect(calls.sort()).toEqual(["q1", "q2"]);
    calls.length = 0;
    s = new Session(await ctxFor(), { id: "b", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { quickReviewer: [judge("q1", ok), judge("q2", no)], reviewer: judge("slow", ok) }) });
    await s.customer("hi there");
    expect(calls).toContain("slow");
  });
  it("if the redo a reviewer asked for fails the code checks, the original reply goes out", async () => {
    const reviewer = new Fake([{ text: '{"ok": false, "category": "asked_again", "said": "old ceramic fuses", "draft": "fuses, old breakers", "problem": "She already said."}' }]);
    const bad = { text: "Fuses it is. That'll be $999 all up." };
    const main = new Fake([{ text: "What's in the switchboard now: fuses, old breakers or not sure?" }, bad, bad, bad]);
    const s = new Session(await ctxFor(), { id: "k", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(main, { reviewer }) });
    const r = await s.customer("Our place still has the old ceramic fuses. Want a quote to upgrade the switchboard.");
    expect(r!.text).toMatch(/fuses, old breakers or not sure/);
    expect(r!.text).not.toMatch(/999/);
    expect(s.events.find((e) => e.kind === "reply_review" && e.keptOriginal)).toBeTruthy();
  });
  it("a reviewer flag counts only with an allowed category and evidence that's really there", async () => {
    const { checkFlag } = await import("../src/engine/reviewer");
    const input = { businessName: "B", staffReference: "the boss", conversation: [{ from: "customer" as const, text: "Our place still has the old ceramic fuses." }], known: "Postcode: 2049", lookedUp: [], draft: "Hi, it's the B AI assistant here. Fuses or breakers?" };
    expect(checkFlag(input, "asked_again", "old ceramic fuses").ok).toBe(true);
    expect(checkFlag(input, "asked_again", "Old ceramic FUSES…").ok).toBe(true);
    // Invented evidence, outside categories, and nothing quoted are all thrown out.
    expect(checkFlag(input, "asked_again", "the address is 7 Example Avenue").ok).toBe(false);
    expect(checkFlag(input, "fact_unsupported", "old ceramic fuses").ok).toBe(false);
    expect(checkFlag(input, "ai_intro_not_allowed", "AI assistant").ok).toBe(false);
    expect(checkFlag(input, "asked_again", "").ok).toBe(false);
    // Draft words alone show a mistake only where the draft itself is the evidence.
    expect(checkFlag(input, "missed_what_they_said", "Fuses or breakers").ok).toBe(false);
    expect(checkFlag(input, "asked_again", undefined, "Fuses or breakers").ok).toBe(false);
    expect(checkFlag(input, "handled_wrong", "Fuses or breakers").ok).toBe(true);
    expect(checkFlag(input, "asked_again", "old ceramic fuses", "Fuses or breakers?").ok).toBe(true);
    expect(checkFlag(input, "asked_again", "old ceramic fuses", "What's in your switchboard?").ok).toBe(false);
    // Near quotes count (a "Customer:" label, a dropped or changed word), but numbers must match exactly.
    expect(checkFlag(input, "asked_again", "Customer: our place still has old ceramic fuses").ok).toBe(true);
    expect(checkFlag(input, "missed_what_they_said", "the customer said: our house still has the old ceramic fuses").ok).toBe(true);
    const priced = { ...input, lookedUp: ['get_estimate returned {"low": 1600, "high": 2370}'] };
    expect(checkFlag(priced, "held_back", "1600 2370").ok).toBe(true);
    expect(checkFlag(priced, "held_back", "1700 2370").ok).toBe(false);
    expect(checkFlag(priced, "held_back", undefined, "fuses or breakers").ok).toBe(true);
    expect(checkFlag(input, "held_back", undefined, "fuses or breakers").ok).toBe(false);
    // A thrown-out flag never sends the reply back, and is logged.
    const reviewer = new Fake([{ text: '{"ok": false, "category": "fact_unsupported", "evidence": "x", "problem": "AI intro not allowed"}' }]);
    const s = new Session(await ctxFor(), { id: "r", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(new Fake([{ text: "What do you need a hand with?" }]), { reviewer }) });
    expect((await s.customer("hi there"))!.text).toMatch(/hand with/);
    expect(s.events.find((e) => e.kind === "reply_review")).toMatchObject({ rejected: expect.stringMatching(/not a reviewable mistake/) });
  });
});

describe("opener names the business once (11 Dec bake-off)", () => {
  it("drops the model's own 'it's <business> here' after the intro", async () => {
    const { withIntro } = await import("../src/engine/loop");
    const session = { ctx: { guardrails: { aiIntro: true }, business: { name: "Kestrel Lane Electrical" } }, state: { agentMessages: 0 } } as never;
    expect(withIntro(session, "Hi, it's Kestrel Lane Electrical here. Sorry we missed your call!")).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Sorry we missed your call!");
    expect(withIntro(session, "Sorry we missed your call!")).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Sorry we missed your call!");
  });
  it("13 Dec hard bake-off: the five v2 openers that said it twice now say it once", async () => {
    const { withIntro } = await import("../src/engine/loop");
    const session = { ctx: { guardrails: { aiIntro: true }, business: { name: "Kestrel Lane Electrical" } }, state: { agentMessages: 0 } } as never;
    const I = "Hi, it's the Kestrel Lane Electrical AI assistant here.";
    expect(withIntro(session, "Alex, Kestrel Lane Electrical here. No worries, so we'd move your study visit to Friday 18 Dec. Does that work?")).toBe(`${I} No worries, so we'd move your study visit to Friday 18 Dec. Does that work?`);
    expect(withIntro(session, "Alex, it's the Kestrel Lane Electrical assistant here. No worries at all.")).toBe(`${I} No worries at all.`);
    expect(withIntro(session, "Casey, it's the Kestrel Lane Electrical assistant here. Four hardwired smoke alarms usually comes to $640 to $840.")).toBe(`${I} Four hardwired smoke alarms usually comes to $640 to $840.`);
    expect(withIntro(session, "Yep, Kestrel Lane Electrical here. What's going on?")).toBe(`${I} What's going on?`);
  });
  it("keeps everything that isn't only an introduction", async () => {
    const { withIntro } = await import("../src/engine/loop");
    const session = { ctx: { guardrails: { aiIntro: true }, business: { name: "Kestrel Lane Electrical" } }, state: { agentMessages: 0 } } as never;
    const I = "Hi, it's the Kestrel Lane Electrical AI assistant here.";
    for (const t of [
      "Alex! Thursday's fully booked I'm afraid.",
      "Alex, no worries at all. So we'd move your visit to Friday.",
      "Good news, Petersham's in our area.",
      "Easy one for the team! Two doubles usually comes to $290 to $390.",
      "It's the team here that does the install, and it usually takes an hour.",
      "Kestrel Lane Electrical covers Five Dock, yep.",
    ]) expect(withIntro(session, t)).toBe(`${I} ${t}`);
    // the model said it's the AI assistant itself: nothing is added
    expect(withIntro(session, "Yep, you've got Kestrel Lane Electrical - I'm the automated assistant here. What's going on?")).toBe("Yep, you've got Kestrel Lane Electrical - I'm the automated assistant here. What's going on?");
  });
});
