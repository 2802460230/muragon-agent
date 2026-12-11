import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { auditBookings } from "../src/engine/audit";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));

class FakeProvider implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(private replies: string[] = []) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(structuredClone(messages));
    return { message: { content: this.replies.shift() ?? "No worries." }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

async function setup(opts: { trust?: boolean; memory?: SqliteMemory; replies?: string[] } = {}) {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const memory = opts.memory ?? new SqliteMemory(":memory:");
  const ctx = await loadContext(conn, pack, memory);
  const provider = new FakeProvider(opts.replies);
  const s = new Session(ctx, { id: `c-${Math.random().toString(36).slice(2, 7)}`, channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(provider), trustTypedContact: opts.trust ?? true });
  return { s, conn, memory, provider };
}
const visitsOf = async (conn: FixtureServiceM8Connector, jobId: string) => (await conn.listJobs()).find((j) => j.jobId === jobId)!.visits;

describe("find_my_jobs", () => {
  it("needs the mobile, and proof it's theirs unless typed contacts are trusted", async () => {
    const strict = await setup({ trust: false });
    expect((await strict.s.callTool("find_my_jobs", {}, "1")).result).toMatchObject({ error: "unknown_customer" });
    await strict.s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "2");
    expect((await strict.s.callTool("find_my_jobs", {}, "3")).result).toMatchObject({ error: "contact_not_verified" });
    const trusted = await setup();
    await trusted.s.callTool("record_details", { fields: { mobile: "0491572549" } }, "1");
    const r = (await trusted.s.callTool("find_my_jobs", {}, "2")).result as { upcomingVisits: { visitId: string; insideNoticePeriod?: boolean }[] };
    expect(r.upcomingVisits).toEqual([expect.objectContaining({ visitId: "act-7", job: "Install 2 extra double power points in the study" })]);
    expect(r.upcomingVisits[0]!.insideNoticePeriod).toBeUndefined();
  });

  it("shows open quotes with the deposit, unpaid invoices, and flags visits inside the notice period", async () => {
    const { s } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 571 491" } }, "1");
    expect((await s.callTool("find_my_jobs", {}, "2")).result).toMatchObject({ openQuotes: [{ jobId: "job-q3", price: "$2,850", depositBeforeStart: "$570" }] });
    const morgan = await setup();
    await morgan.s.callTool("record_details", { fields: { mobile: "0491 572 983" } }, "1");
    expect((await morgan.s.callTool("find_my_jobs", {}, "2")).result).toMatchObject({ unpaidInvoices: [{ jobId: "job-c2", amount: "$380" }] });
    const priya = await setup();
    await priya.s.callTool("record_details", { fields: { mobile: "0491 570 313" } }, "1");
    expect((await priya.s.callTool("find_my_jobs", {}, "2")).result).toMatchObject({ upcomingVisits: [{ visitId: "act-1", insideNoticePeriod: true }] });
  });
});

describe("moving and cancelling", () => {
  it("moves a visit after the customer's yes, keeping its length, and the audit passes", async () => {
    const { s, conn } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 572 549", "customer-name": "Alex" } }, "1");
    expect((await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-14T09:00" }, "2")).result).toMatchObject({ error: "not_a_bookable_window" });
    const p = await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "3");
    expect(p.endTurn!.text).toMatch(/move .* to Friday 18 Dec/);
    expect((await visitsOf(conn, "job-sched-7"))[0]!.start).toBe("2026-12-21T11:00"); // nothing changed yet
    const done = await s.customer("yes");
    expect(done!.text).toMatch(/^(Hi, it's the .* AI assistant here\. )?Done, you're now Friday 18 Dec/);
    expect(await visitsOf(conn, "job-sched-7")).toEqual([expect.objectContaining({ start: "2026-12-18T13:00", end: "2026-12-18T15:00" })]);
    expect(auditBookings(s.events)).toEqual([]);
  });

  it("anything but a clear yes changes nothing", async () => {
    const { s, conn } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    await s.callTool("propose_change", { visitId: "act-7", change: "cancel" }, "2");
    await s.customer("hmm actually not sure");
    expect(await visitsOf(conn, "job-sched-7")).toHaveLength(1);
  });

  it("can't touch someone else's visit", async () => {
    const { s } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    expect((await s.callTool("propose_change", { visitId: "act-1", change: "cancel" }, "2")).result).toMatchObject({ error: "visit_not_found" });
  });

  it("inside the notice period, a yes waits for the owner's OK; approving cancels it", async () => {
    const { s, conn, memory } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 570 313", "customer-name": "Priya" } }, "1");
    memory.setSetting("autonomy", { cancel: "do" }); // even with "do", the notice period forces an OK
    expect((await s.callTool("propose_change", { visitId: "act-1", change: "cancel" }, "2")).result).toMatchObject({ needsOkFrom: "the boss" });
    const held = await s.customer("yes please");
    expect(held!.text).toMatch(/the boss just needs to give it the OK/);
    expect(await visitsOf(conn, "job-sched-1")).toHaveLength(1);
    const [req] = memory.listStaffRequests("open");
    expect(req).toMatchObject({ kind: "approval", action: { type: "commit" } });
    expect(req!.question).toMatch(/Cancel visit for Priya.*less than 24 hours' notice/);
    memory.decideStaffRequest(req!.id, { approved: true, by: "Mia" });
    expect((await s.decided(req!.id))!.text).toMatch(/^All cancelled for Tuesday 15 Dec/);
    expect(await visitsOf(conn, "job-sched-1")).toHaveLength(0);
    expect(auditBookings(s.events)).toEqual([]);
  });

  it("what the team already said in the chat is in the record and on the approval card (the Chris double-ask)", async () => {
    const { s, memory } = await setup({ replies: ["Thanks, I've asked the boss."] });
    await s.callTool("record_details", { fields: { mobile: "0491 570 313", "customer-name": "Priya" } }, "1");
    await s.callTool("ask_team", { question: "Can Priya move her visit tomorrow to Wednesday? It's inside 24 hours." }, "2");
    const [ask] = memory.listStaffRequests("open");
    memory.answerStaffRequest(ask!.id, { answer: "Yes that's fine, move her", scope: "customer", answeredBy: "Mia" });
    await s.resumeWithStaffAnswer(ask!.id);
    expect(s.record()).toMatch(/Can Priya move her visit.*answered: "Yes that's fine, move her"/);
    await s.callTool("propose_change", { visitId: "act-1", change: "reschedule", newWindowStart: "2026-12-16T07:00" }, "3");
    await s.customer("yes");
    const card = memory.listStaffRequests("open").find((r) => r.kind === "approval")!;
    expect(card.question).toMatch(/Move visit for Priya.*Earlier in this chat:.*you answered "Yes that's fine, move her"/);
    expect(s.record()).toMatch(/waiting for the boss's OK/);
  });

  it("declined: nothing changes and the assistant explains, with the owner's note", async () => {
    const { s, conn, memory, provider } = await setup({ replies: ["Sorry Priya, the boss can't cancel this late, but we could move it instead?"] });
    await s.callTool("record_details", { fields: { mobile: "0491 570 313" } }, "1");
    await s.callTool("propose_change", { visitId: "act-1", change: "cancel" }, "2");
    await s.customer("yes");
    const [req] = memory.listStaffRequests("open");
    memory.decideStaffRequest(req!.id, { approved: false, by: "Mia", note: "Too late to cancel, offer to move it" });
    const r = await s.decided(req!.id);
    expect(r!.text).toMatch(/move it instead/);
    expect(provider.seen.at(-1)!.at(-1)!.content).toMatch(/didn't approve.*Too late to cancel/);
    expect(await visitsOf(conn, "job-sched-1")).toHaveLength(1);
  });

  it("'never' stops the assistant offering the change at all", async () => {
    const { s, memory } = await setup();
    memory.setSetting("autonomy", { reschedule: "never", book: "never" });
    await s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    expect((await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "2")).result).toMatchObject({ error: "not_allowed" });
    expect((await s.callTool("propose_booking", { serviceId: "x", windowStart: "2026-12-18T13:00" }, "3")).result).toMatchObject({ error: "not_allowed" });
  });
});

describe("accepting a quote", () => {
  it("over $2,000: the confirmation states the deposit, and the yes sends the payment link", async () => {
    const { s, conn, memory } = await setup();
    memory.setSetting("autonomy", { acceptQuote: "do" });
    await s.callTool("record_details", { fields: { mobile: "0491 571 491", "customer-name": "Sam" } }, "1");
    const p = await s.callTool("accept_quote", { jobId: "job-q3", windowStart: "2026-12-18T09:00" }, "2");
    expect(p.endTurn!.text).toMatch(/\(\$2,850\).*20% deposit of \$570 before work starts/);
    const r = await s.customer("YES");
    expect(r!.text).toMatch(/locked in for Friday 18 Dec.*\$570 deposit: https:\/\/pay\.example\.com\/kestrel-lane\/job-q3 \(demo link/);
    expect((await conn.listJobs()).find((j) => j.jobId === "job-q3")).toMatchObject({ status: "scheduled", visits: [expect.objectContaining({ start: "2026-12-18T09:00" })] });
    expect((await conn.listOpenQuotes()).map((q) => q.jobId)).not.toContain("job-q3");
  });

  it("under the threshold: no deposit; by default the owner OKs it first", async () => {
    const { s, memory } = await setup();
    await s.callTool("record_details", { fields: { mobile: "0491 570 737" } }, "1");
    const p = await s.callTool("accept_quote", { jobId: "job-q1", windowStart: "2026-12-18T09:00" }, "2");
    expect(p.endTurn!.text).not.toMatch(/deposit/);
    await s.customer("yes");
    expect(memory.listStaffRequests("open")[0]).toMatchObject({ kind: "approval" });
  });
});

describe("messages the business sends first", () => {
  it("reminder and review request go straight out by default; the review one has STOP", async () => {
    const a = await setup();
    expect((await a.s.trigger({ type: "reminder", visitId: "act-1" }))!.text).toMatch(/Hi Priya.*reminder.*Tuesday 15 Dec/);
    const b = await setup();
    const review = await b.s.trigger({ type: "review_request", jobId: "job-c1" });
    expect(review!.text).toMatch(/Hi Taylor.*https:\/\/reviews\.example\.com.*Reply STOP/);
  });

  it("invoice reminders wait for the owner's OK by default, then send exactly what was approved", async () => {
    const { s, memory } = await setup();
    expect(await s.trigger({ type: "invoice_chase", jobId: "job-c2" })).toBeNull();
    const [req] = memory.listStaffRequests("open");
    expect(req).toMatchObject({ kind: "approval", action: { type: "send", autonomy: "invoiceChase" } });
    expect(req!.question).toMatch(/\(\$380\) was due on 4 Dec/);
    memory.decideStaffRequest(req!.id, { approved: true, by: "Mia" });
    const sent = await s.decided(req!.id);
    expect(sent!.text).toBe((req!.action as { text: string }).text);
  });

  it("declined outbound messages are simply not sent", async () => {
    const { s, memory } = await setup();
    await s.trigger({ type: "reactivation", jobId: "job-c3" });
    const [req] = memory.listStaffRequests("open");
    memory.decideStaffRequest(req!.id, { approved: false, by: "Mia" });
    expect(await s.decided(req!.id)).toBeNull();
    expect(s.transcript).toHaveLength(0);
  });

  it("skips what isn't due, what's turned off, and anyone who opted out", async () => {
    const paid = await setup();
    expect(await paid.s.trigger({ type: "invoice_chase", jobId: "job-c1" })).toBeNull(); // paid
    const recent = await setup();
    expect(await recent.s.trigger({ type: "reactivation", jobId: "job-c1" })).toBeNull(); // job last week
    const far = await setup();
    expect(await far.s.trigger({ type: "reminder", visitId: "act-7" })).toBeNull(); // a week away
    const off = await setup();
    off.memory.setSetting("autonomy", { reviewRequest: "never" });
    expect(await off.s.trigger({ type: "review_request", jobId: "job-c1" })).toBeNull();
    expect(off.memory.listStaffRequests()).toHaveLength(0);
    const opted = await setup();
    await opted.conn.recordOptOut("+61491572665");
    expect(await opted.s.trigger({ type: "review_request", jobId: "job-c1" })).toBeNull();
  });
});

describe("approvals and settings in memory", () => {
  it("decide works once, only on approvals; settings round-trip", () => {
    const m = new SqliteMemory(":memory:");
    const q = m.createStaffRequest({ conversationId: "c", question: "q?", context: "" });
    expect(m.decideStaffRequest(q.id, { approved: true, by: "Mia" })).toBeUndefined();
    const a = m.createStaffRequest({ kind: "approval", conversationId: "c", question: "ok?", context: "", action: { type: "send", text: "hi", autonomy: "reminder" } });
    expect(m.decideStaffRequest(a.id, { approved: true, by: "Mia" })).toMatchObject({ status: "approved", answeredBy: "Mia" });
    expect(m.decideStaffRequest(a.id, { approved: false, by: "Jake" })).toBeUndefined();
    m.setSetting("autonomy", { cancel: "do" });
    m.setSetting("autonomy", { cancel: "never" });
    expect(m.getSetting("autonomy")).toEqual({ cancel: "never" });
  });

  it("upgrades a database made before approvals existed", () => {
    const path = join(tmpdir(), `muragon-old-${Date.now()}.db`);
    const old = new DatabaseSync(path);
    old.exec("create table staff_requests (id text primary key, conversation_id text not null, customer_id text, question text not null, context text not null, suggested_answer text, status text not null default 'open', answer text, scope text, answered_by text, created_at text not null, answered_at text); insert into staff_requests (id, conversation_id, question, context, created_at) values ('ask-1', 'c', 'q?', '', '2026-12-01')");
    old.close();
    const m = new SqliteMemory(path);
    expect(m.getStaffRequest("ask-1")).toMatchObject({ kind: "question", status: "open" });
    expect(m.createStaffRequest({ kind: "approval", conversationId: "c", question: "ok?", context: "" }).kind).toBe("approval");
  });
});
