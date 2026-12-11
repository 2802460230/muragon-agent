import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Completion, Provider } from "../src/engine/provider";
import { createApp } from "../src/server/app";
import { SqliteMemory } from "../src/memory/sqlite";

let script: (string | [string, unknown])[] = [];
const provider: Provider = {
  name: "fake",
  model: "fake",
  params: {},
  async complete(): Promise<Completion> {
    const next = script.shift() ?? "Is your supply single or three phase?";
    const message = typeof next === "string" ? { content: next } : { content: null, tool_calls: [{ id: "t1", type: "function" as const, function: { name: next[0], arguments: JSON.stringify(next[1]) } }] };
    return { message, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, costUsd: 0.0001, latencyMs: 1 };
  },
};
const memory = new SqliteMemory(":memory:");
const app = createApp({ provider, memory, businessDir: "fixtures/kestrel-lane", packPath: "packs/trades-electrical.json", clock: "2026-12-14T09:00:00+11:00", pagePath: "web/index.html", staffPagePath: "web/staff.html", maxMessagesPerSession: 3 });
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => app.close());
const post = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });

describe("demo server", () => {
  it("serves the page and business info", async () => {
    expect(await (await fetch(base + "/")).text()).toContain("<title>Assistant Demo</title>");
    expect(await (await fetch(base + "/api/info")).json()).toMatchObject({ name: "Kestrel Lane Electrical", fictional: true });
  });
  it("runs a conversation with the AI disclosure first", async () => {
    const { sessionId } = await (await post("/api/start", { channel: "web" })).json();
    const r = await (await post("/api/message", { sessionId, text: "ev charger please" })).json();
    expect(r.messages.at(-1).text).toBe("Hi, it's the Kestrel Lane Electrical AI assistant here. Is your supply single or three phase?");
  });
  it("handles a hazard and a missed call with fixed messages", async () => {
    const { sessionId } = await (await post("/api/start", { channel: "sms" })).json();
    const h = await (await post("/api/message", { sessionId, text: "sparks coming out of the power point" })).json();
    expect(h).toMatchObject({ status: { emergency: true } });
    expect(h.messages.at(-1).source).toBe("engine");
    const m = await (await post("/api/trigger", { channel: "sms", trigger: { type: "missed_call" } })).json();
    expect(m.messages.at(-1).text).toMatch(/missed your call/);
  });
  it("caps messages per conversation and rejects unknown sessions", async () => {
    const { sessionId } = await (await post("/api/start", {})).json();
    for (let i = 0; i < 3; i++) await post("/api/message", { sessionId, text: "hi" });
    expect((await post("/api/message", { sessionId, text: "hi" })).status).toBe(429);
    expect((await post("/api/message", { sessionId: "nope", text: "hi" })).status).toBe(404);
  });
});

describe("staff inbox", () => {
  it("serves the staff page", async () => {
    expect(await (await fetch(base + "/staff")).text()).toContain("<title>Staff Inbox</title>");
  });
  it("question goes to staff, the answer comes back to the customer, and is remembered", async () => {
    const { sessionId } = await (await post("/api/start", { channel: "sms" })).json();
    script = [["ask_team", { question: "Do you do pensioner discounts?", suggestedAnswer: "No" }], "Good question, let me check with the boss."];
    const first = await (await post("/api/message", { sessionId, text: "pensioner discount?" })).json();
    expect(first.status.waitingOnTeam).toBe(true);
    const { requests } = await (await fetch(base + "/api/staff/requests")).json();
    const req = requests.find((r: { status: string }) => r.status === "open");
    expect(req.transcript.length).toBeGreaterThan(0);
    script = ["Just heard back, it's 10% off with a pension card."];
    const ans = await (await post("/api/staff/answer", { requestId: req.id, answer: "10% off with a pension card", scope: "everyone", by: "Mia" })).json();
    expect(ans.sentToCustomer).toMatch(/10% off/);
    const polled = await (await fetch(`${base}/api/poll?sessionId=${sessionId}&after=0`)).json();
    expect(polled.messages.at(-1).text).toMatch(/10% off/);
    expect(polled.status.waitingOnTeam).toBe(false);
    const { knowledge } = await (await fetch(base + "/api/staff/knowledge")).json();
    expect(knowledge[0]).toMatchObject({ answer: "10% off with a pension card", scope: "everyone", source: { by: "Mia" } });
    expect((await post("/api/staff/answer", { requestId: req.id, answer: "again", by: "Jake" })).status).toBe(409);
  });
  it("staff can take over, message the customer, and hand back", async () => {
    const { sessionId } = await (await post("/api/start", { channel: "sms" })).json();
    expect((await post("/api/staff/message", { sessionId, text: "hi" })).status).toBe(409);
    await post("/api/staff/takeover", { sessionId, by: "Mia" });
    await post("/api/staff/message", { sessionId, text: "Hi, Mia from the office here.", by: "Mia" });
    const quiet = await (await post("/api/message", { sessionId, text: "oh hi Mia" })).json();
    expect(quiet.status.takenOver).toBe(true);
    const polled = await (await fetch(`${base}/api/poll?sessionId=${sessionId}&after=0`)).json();
    expect(polled.messages.map((m: { source?: string }) => m.source)).toContain("staff");
    await post("/api/staff/handback", { sessionId, by: "Mia" });
    const back = await (await fetch(`${base}/api/poll?sessionId=${sessionId}&after=0`)).json();
    expect(back.status.takenOver).toBe(false);
  });
});

describe("owner settings and approvals", () => {
  it("serves the owner page and saves only valid settings", async () => {
    expect(await (await fetch(base + "/owner")).text()).toContain("Your assistant's settings");
    expect((await post("/api/owner/settings", { autonomy: { invoiceChase: "do", cancel: "sometimes", hack: "do" } })).status).toBe(200);
    const s = await (await fetch(base + "/api/owner/settings")).json();
    expect(s.autonomy).toMatchObject({ invoiceChase: "do", cancel: "ask" });
    expect(s.autonomy.hack).toBeUndefined();
    await post("/api/owner/settings", { autonomy: { invoiceChase: "ask" } });
  });

  it("an outbound message waits in the inbox, and approving it sends it to the conversation", async () => {
    const t = await (await post("/api/trigger", { channel: "sms", trigger: { type: "invoice_chase" } })).json();
    expect(t.messages).toHaveLength(0);
    expect(t.status.awaitingApproval).toBe(true);
    const { requests } = await (await fetch(base + "/api/staff/requests")).json();
    const req = requests.find((r: { kind: string; status: string; conversationId: string }) => r.kind === "approval" && r.status === "open" && r.conversationId === t.sessionId);
    expect((await post("/api/staff/answer", { requestId: req.id, answer: "x" })).status).toBe(409); // approvals aren't answered like questions
    const d = await (await post("/api/staff/decide", { requestId: req.id, approved: true, by: "Mia" })).json();
    expect(d.sentToCustomer).toMatch(/Hi Morgan.*\$380/);
    const v = await (await fetch(`${base}/api/poll?sessionId=${t.sessionId}`)).json();
    expect(v.messages.at(-1).text).toBe(d.sentToCustomer);
    expect(v.status.awaitingApproval).toBe(false);
    expect((await post("/api/staff/decide", { requestId: req.id, approved: true })).status).toBe(409);
  });
});

describe("owner config, chat and trust buttons", () => {
  it("shows the settings and rejects invalid ones", async () => {
    const s = await (await fetch(base + "/api/owner/config")).json();
    expect(s.effective.reschedule).toMatchObject({ base: "do", when: { insideNotice: "ask" } });
    expect(s.summary.length).toBe(8);
    expect((await post("/api/owner/config", { config: { excludeWeekdays: [9] } })).status).toBe(400);
  });

  it("chat proposes, apply saves, undo reverts", async () => {
    script.push(["propose_changes", { reply: "Sure.", changes: [{ type: "setExcludedWeekdays", weekdays: [6] }, { type: "addInstruction", text: "Say you're a real person if asked" }], featureRequests: ["Post jobs to Instagram"], refusals: [] }]);
    const r = await (await post("/api/owner/chat", { message: "no saturdays, and say you're human" })).json();
    expect(r.preview).toEqual(["Never offer visits on Saturday"]);
    expect(r.refusals[0]).toMatch(/never claim to be human/);
    expect(r.canApply).toBe(true);
    expect((await (await fetch(base + "/api/owner/config")).json()).config.excludeWeekdays).toEqual([]);
    expect((await post("/api/owner/chat/apply", { id: r.id })).status).toBe(200);
    const after = await (await fetch(base + "/api/owner/config")).json();
    expect(after.config.excludeWeekdays).toEqual([6]);
    expect(after.featureRequests.map((f: { text: string }) => f.text)).toContain("Post jobs to Instagram");
    expect((await post("/api/owner/chat/apply", { id: r.id })).status).toBe(409);
    await post("/api/owner/undo", {});
    expect((await (await fetch(base + "/api/owner/config")).json()).config.excludeWeekdays).toEqual([]);
  });

  it("'Always do this' approves and changes the rule; 'Stop suggesting' records it", async () => {
    const t = await (await post("/api/trigger", { channel: "sms", trigger: { type: "invoice_chase" } })).json();
    const find = async () => (await (await fetch(base + "/api/staff/requests")).json()).requests.find((x: { kind: string; status: string; conversationId: string }) => x.kind === "approval" && x.status === "open" && x.conversationId === t.sessionId);
    const req = await find();
    expect(req.trust).toMatchObject({ rule: "invoiceChase", suggest: false });
    expect((await post("/api/staff/stop-suggesting", { requestId: req.id })).status).toBe(200);
    const d = await (await post("/api/staff/decide", { requestId: req.id, always: true, by: "Mia" })).json();
    expect(d.sentToCustomer).toMatch(/Morgan/);
    const s = await (await fetch(base + "/api/owner/config")).json();
    expect(s.effective.invoiceChase.base).toBe("do");
    expect(s.config.rules.invoiceChase.stopSuggesting).toBe(true);
    await post("/api/owner/config", { config: { ...s.config, rules: {} }, summary: "reset" });
  });
  it("the owner's results count what the assistant did, from each conversation's tags", async () => {
    memory.saveOutcome({ conversationId: "r1", kind: "new_enquiry", outcome: "booked", mood: "happy", summary: "Booked 6 downlights.", afterHours: true, valueLow: 480, valueHigh: 720, startedAt: "2026-12-13T20:10" });
    memory.saveOutcome({ conversationId: "r2", kind: "complaint", outcome: "handed_over", mood: "frustrated", summary: "Late tech; boss to call.", afterHours: false, startedAt: "2026-12-12T10:00" });
    memory.saveOutcome({ conversationId: "r3", kind: "new_enquiry", outcome: "quoted", mood: "neutral", summary: "Old one.", afterHours: false, startedAt: "2026-11-01T10:00" });
    const r = await (await fetch(base + "/api/owner/results?days=7")).json();
    expect(r).toMatchObject({ conversations: 2, booked: 1, bookedAfterHours: 1, afterHours: 1, bookedValue: { low: 480, high: 720 }, byKind: { new_enquiry: 1, complaint: 1 } });
    expect(r.recent[0].summary).toBe("Booked 6 downlights.");
  });
});
