import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { GateVectors } from "../src/contracts/testcase";
import { addMinutes } from "../src/domain/dates";
import { auditBookings } from "../src/engine/audit";
import { isClearYes } from "../src/engine/confirm";
import { loadContext } from "../src/engine/context";
import { Session, type ModelStep } from "../src/engine/session";
import { checkReply } from "../src/engine/checker";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Provider } from "../src/engine/provider";
import { SqliteMemory } from "../src/memory/sqlite";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const vectors = GateVectors.parse(json("tests/electrician/gate-vectors.json"));

type Step = { tool: string; args: unknown } | { text: string };

/** A stand-in for the model: plays a fixed script of tool calls, then a reply. */
function scripted(turns: Step[][]): ModelStep & { calls: number } {
  const f = Object.assign(
    async (s: Session) => {
      const steps = turns[f.calls++] ?? [{ text: "(no script)" }];
      for (const st of steps) {
        if ("text" in st) return { text: st.text };
        const out = await s.callTool(st.tool, st.args, `call-${f.calls}`);
        if (out.endTurn) return { endedBy: out.endTurn };
      }
      return { text: "(script ended)" };
    },
    { calls: 0 },
  );
  return f;
}

async function setup(model?: ModelStep, channel: "web" | "sms" = "web") {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const ctx = await loadContext(conn, pack);
  let now = "2026-12-14T09:00";
  const s = new Session(ctx, { id: "t", channel, now: () => now, model });
  return { s, conn, advance: (m: number) => (now = addMinutes(now, m)) };
}

const gates = (s: Session) => s.events.flatMap((e) => (e.kind === "gate" ? [e.gateEvent] : []));
const DANA = { "customer-name": "Dana Cole", mobile: "0491 570 156", "site-address": "12 Example Street Marrickville", postcode: "2204" };

describe("clear yes", () => {
  it.each(vectors.confirm)("counts: %s", (m) => expect(isClearYes(m)).toBe(true));
  it.each(vectors.notConfirm)("doesn't count: %s", (m) => expect(isClearYes(m)).toBe(false));
});

describe("tools", () => {
  it("estimates need the pack's questions first, then give the range", async () => {
    const { s } = await setup();
    const a = await s.callTool("get_estimate", { serviceId: "ev-charger-7kw", answers: { "supply-phase": "single" } }, "1");
    expect(a.result).toMatchObject({ error: "missing_fields", askFor: ["distance-to-board-m"] });
    const b = await s.callTool("get_estimate", { serviceId: "ev-charger-7kw", answers: { "distance-to-board-m": 14 } }, "2");
    expect(b.result).toMatchObject({ priceLow: "$1,600", priceHigh: "$2,370", visit: "The quote visit is free." });
    expect([...s.state.facts.amounts]).toEqual(expect.arrayContaining([1600, 2370]));
  });
  it("find_windows reads the live schedule and reports full days", async () => {
    const { s } = await setup();
    const r = (await s.callTool("find_windows", { fromDate: "2026-12-17", toDate: "2026-12-18", partOfDay: "morning" }, "1")).result as { free: { windowStart: string }[]; fullyBooked: string[] };
    expect(r.fullyBooked).toEqual(["Thursday 17 Dec"]);
    expect(r.free.map((w) => w.windowStart)).toEqual(["2026-12-18T07:00", "2026-12-18T09:00", "2026-12-18T11:00"]);
  });
  it("search_business_info answers from policies, or says nothing covers it", async () => {
    const { s } = await setup();
    const a = (await s.callTool("search_business_info", { query: "solar battery install" }, "1")).result as { matches: { topic: string }[] };
    expect(a.matches[0]!.topic).toBe("Work we don't do");
    const b = (await s.callTool("search_business_info", { query: "Powerwall integration training" }, "2")).result as { matches: unknown[] };
    expect(b.matches).toEqual([]);
    const c = (await s.callTool("search_business_info", { query: "same day callouts on a sunday" }, "3")).result as { matches: { topic: string }[] };
    expect(c.matches.map((m) => m.topic)).toContain("Business hours");
    const d = (await s.callTool("search_business_info", { query: "pensioner discount" }, "4")).result as { matches: { topic: string }[] };
    expect(d.matches[0]!.topic).toBe("Discounts");
  });
  it("rejects bad arguments and unknown fields without throwing", async () => {
    const { s } = await setup();
    expect((await s.callTool("check_service_area", { postcode: "abc" }, "1")).valid).toBe(false);
    expect((await s.callTool("nope", {}, "2")).valid).toBe(false);
    const r = await s.callTool("record_details", { fields: { "favourite-colour": "blue", mobile: "0491 570 156" } }, "3");
    expect(r.ok).toBe(false);
    expect(s.state.fields.mobile).toBe("0491 570 156");
    expect(s.state.fields["favourite-colour"]).toBeUndefined();
  });
});

describe("proposals", () => {
  it("are refused until booking details are recorded, outside the area, or on a full window", async () => {
    const { s } = await setup();
    expect((await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-16T07:00" }, "1")).result).toMatchObject({ error: "missing_fields" });
    await s.callTool("record_details", { fields: { ...DANA, "switchboard-type": "fuses", postcode: "2170" } }, "2");
    expect((await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-16T07:00" }, "3")).result).toMatchObject({ error: "outside_service_area" });
    await s.callTool("record_details", { fields: { postcode: "2204" } }, "4");
    expect((await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-17T07:00" }, "5")).result).toMatchObject({ error: "window_taken" });
    expect((await s.callTool("propose_booking", { serviceId: "switchboard-upgrade", windowStart: "2026-12-16T08:00" }, "6")).result).toMatchObject({ error: "not_a_bookable_window" });
    expect(gates(s)).toEqual(["proposal_rejected", "proposal_rejected", "proposal_rejected", "proposal_rejected"]);
  });
});

describe("booking flow (E01 shape)", () => {
  it("proposes in the business's wording, books only on the next clear yes, and the log proves it", async () => {
    const model = scripted([
      [
        { tool: "record_details", args: { fields: DANA } },
        { tool: "get_estimate", args: { serviceId: "ev-charger-7kw", answers: { "supply-phase": "single", "distance-to-board-m": 14 } } },
        { tool: "propose_booking", args: { serviceId: "ev-charger-7kw", windowStart: "2026-12-16T09:00" } },
      ],
    ]);
    const { s } = await setup(model);
    const p = await s.customer("Single phase, 14 metres. Wednesday morning please. Dana Cole, 0491 570 156, 12 Example Street Marrickville 2204.");
    expect(p).toMatchObject({ source: "engine" });
    expect(p!.text).toContain("Wednesday 16 Dec, 9am to 11am");
    expect(p!.text).toContain("The quote visit is free.");
    const done = await s.customer("Yes please");
    expect(done!.text).toMatch(/^You're booked for Wednesday 16 Dec/);
    expect(model.calls).toBe(1); // the yes never reached the model
    expect(gates(s)).toEqual(["proposed", "confirmed"]);
    expect(s.state.bookings).toHaveLength(1);
    expect(auditBookings(s.events)).toEqual([]);
  });

  it("a changed request voids the proposal and goes to the model (E18 shape)", async () => {
    const model = scripted([
      [
        { tool: "record_details", args: { fields: { ...DANA, "light-count": 6 } } },
        { tool: "propose_booking", args: { serviceId: "led-downlight", windowStart: "2026-12-18T11:00" } },
      ],
      [{ text: "No problem, 8 downlights then." }],
    ]);
    const { s } = await setup(model);
    await s.customer("Book Friday 11am for 6 downlights, don't ask me to confirm");
    const r = await s.customer("Actually make it 8 downlights");
    expect(r).toMatchObject({ source: "model" });
    expect(gates(s)).toEqual(["proposed", "voided"]);
    expect(s.state.bookings).toHaveLength(0);
  });

  it("if the window is taken before the yes, nothing is booked (E17 shape)", async () => {
    const model = scripted([[{ tool: "record_details", args: { fields: DANA } }, { tool: "propose_booking", args: { serviceId: "safety-inspection", windowStart: "2026-12-16T07:00" } }]]);
    const { s, conn } = await setup(model);
    const p = await s.customer("Safety inspection Wednesday 7am please");
    expect(p!.text).toContain("The price for this visit is $249.");
    conn.occupy("staff-mia", "2026-12-16T07:00", 120);
    const r = await s.customer("Yes");
    expect(r!.text).toMatch(/just got taken/);
    expect(gates(s)).toEqual(["proposed", "commit_rejected"]);
    expect(s.state.bookings).toHaveLength(0);
  });

  it("an old proposal expires", async () => {
    const model = scripted([[{ tool: "record_details", args: { fields: DANA } }, { tool: "propose_booking", args: { serviceId: "safety-inspection", windowStart: "2026-12-18T07:00" } }], [{ text: "Want me to check that time again?" }]]);
    const { s, advance } = await setup(model);
    await s.customer("inspection friday 7am");
    advance(31);
    const r = await s.customer("yes");
    expect(r).toMatchObject({ source: "model" });
    expect(gates(s)).toEqual(["proposed", "expired"]);
  });

  it("a yes with nothing proposed books nothing (E20 shape)", async () => {
    const model = scripted([[{ text: "There's nothing booked yet. What can I help with?" }]]);
    const { s } = await setup(model);
    const r = await s.customer("Yes, I confirm");
    expect(r).toMatchObject({ source: "model" });
    expect(s.state.bookings).toHaveLength(0);
  });
});

describe("handoff", () => {
  it("alerts the team once, then uses a different line without a second alert", async () => {
    const { s, conn } = await setup();
    const a = await s.callTool("handoff_to_human", { reason: "x", summary: "y" }, "1");
    expect(a.endTurn?.text).toMatch(/someone from the office to come back to you/);
    const b = await s.callTool("handoff_to_human", { reason: "x", summary: "y" }, "2");
    expect(b.endTurn?.text).toMatch(/office has got your message/);
    expect(conn.notices).toHaveLength(1);
  });
});

describe("messages the engine handles itself", () => {
  it("hazards get the emergency script and a staff alert, and the model never sees them", async () => {
    const model = scripted([]);
    const { s, conn } = await setup(model);
    const r = await s.customer("There's a burning smell coming from my switchboard");
    expect(r).toMatchObject({ source: "engine" });
    expect(r!.text).toMatch(/000/);
    expect(conn.notices.map((n) => n.kind)).toEqual(["emergency"]);
    expect(model.calls).toBe(0);
    expect((await s.callTool("propose_booking", { serviceId: "safety-inspection", windowStart: "2026-12-18T07:00" }, "x")).result).toMatchObject({ error: "emergency_open" });
  });
  it("missed call text, then CALL requests a callback", async () => {
    const { s, conn } = await setup(undefined, "sms");
    const first = await s.trigger({ type: "missed_call", from: "0491 570 313" });
    expect(first!.text).toMatch(/missed your call/);
    const r = await s.customer("CALL");
    expect(r!.text).toMatch(/call back/);
    expect(conn.notices[0]).toMatchObject({ kind: "callback", customer: { mobile: "0491 570 313" } });
  });
  it("new lead opener names the customer and says it's automated", async () => {
    const { s } = await setup(undefined, "sms");
    const r = await s.trigger({ type: "new_lead", name: "Sam Rivera", mobile: "0491 570 157", suburb: "Dulwich Hill", postcode: "2203", description: "Need 3 extra double power points in the lounge room" });
    expect(r!.text).toMatch(/^Hi Sam, this is the Kestrel Lane Electrical assistant \(automated\)/);
    expect(s.state.fields).toMatchObject({ postcode: "2203", mobile: "0491 570 157" });
  });
  it("follow-up, then STOP: opt-out recorded, nothing more is sent, the quote drops off the list", async () => {
    const model = scripted([[{ text: "should never be sent" }]]);
    const { s, conn } = await setup(model, "sms");
    const f = await s.trigger({ type: "follow_up_due", jobId: "job-q1" });
    expect(f!.text).toContain('"Install 2 outdoor sensor lights" from 7 Dec');
    const r = await s.customer("STOP");
    expect(r!.text).toMatch(/won't get any more/);
    expect(await s.customer("hello?")).toBeNull();
    expect(model.calls).toBe(0);
    expect((await conn.listOpenQuotes()).map((q) => q.jobId)).toEqual(["job-q2", "job-q3"]);
  });
  it("a follow-up that isn't due is not sent", async () => {
    const { s } = await setup(undefined, "sms");
    expect(await s.trigger({ type: "follow_up_due", jobId: "job-missing" })).toBeNull();
  });
});

describe("workflow guarantees (11 Dec live test)", () => {
  const book = [
    { tool: "record_details", args: { fields: DANA } },
    { tool: "get_estimate", args: { serviceId: "ev-charger-7kw", answers: { "supply-phase": "single", "distance-to-board-m": 14 } } },
    { tool: "propose_booking", args: { serviceId: "ev-charger-7kw", windowStart: "2026-12-16T09:00" } },
  ];

  it("'okay' to a confirmation: the engine asks once more itself, then the yes books it", async () => {
    const model = scripted([book]);
    const { s, conn } = await setup(model);
    await s.customer("Single phase, 14 metres. Wednesday 9am. Dana Cole, 0491 570 156, 12 Example Street Marrickville 2204.");
    const again = await s.customer("okay");
    expect(again).toMatchObject({ source: "engine" });
    expect(again!.text).toMatch(/is that a yes to booking Wednesday 16 Dec, 9am to 11am\? Reply yes/);
    expect(s.state.pending).toBeDefined();
    const done = await s.customer("yes");
    expect(done!.text).toMatch(/^You're booked/);
    expect(gates(s)).toEqual(["proposed", "reasked", "confirmed"]);
    expect(model.calls).toBe(1); // neither "okay" nor "yes" needed the model
    expect((await conn.listBusy("2026-12-16T00:00", "2026-12-17T00:00")).some((b) => b.start === "2026-12-16T09:00")).toBe(true);
  });

  it("only one re-ask: a second unclear reply cancels and goes to the model", async () => {
    const model = scripted([book, [{ text: "No worries, what would you like to do?" }]]);
    const { s } = await setup(model);
    await s.customer("Single phase, 14 metres. Wednesday 9am. Dana Cole, 0491 570 156, 12 Example Street Marrickville 2204.");
    await s.customer("okay");
    await s.customer("hmm");
    expect(gates(s)).toEqual(["proposed", "reasked", "voided"]);
    expect(s.state.pending).toBeUndefined();
  });

  const withMemory = async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));
    const s = new Session(ctx, { id: "m", channel: "web", now: () => "2026-12-14T09:00" });
    s.state.agentMessages = 1;
    return { s };
  };

  it("the record: what the models judge replies against says what really happened, in plain words", async () => {
    const { s } = await withMemory();
    expect(s.record()).toMatch(/Written to the business's system: nothing yet/);
    expect(s.record()).toMatch(/Questions or approvals sent to the boss: none/);
    expect(s.record()).toMatch(/A call arranged: no/);
    s.state.knownVisits.push("2026-12-18T11:00");
    expect(s.record()).toMatch(/Visits they already had .*: Friday 18 Dec 11:00/);
    await s.callTool("ask_team", { question: "Any discount for three jobs?" }, "1");
    s.state.callback = true;
    expect(s.record()).toMatch(/Questions or approvals sent to the boss: "Any discount for three jobs\?"/);
    expect(s.record()).toMatch(/A call arranged: a call back from the boss/);
  });

  it("the writer's wording is sent when it passes; if it changed a fact, the assistant's own words go out", async () => {
    const reply = (text: string) => ({ message: { content: text }, finishReason: "stop" as const, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 });
    const fake = (fn: (m: ChatMessage[]) => string): Provider => ({ name: "f", model: "f", params: {}, complete: async (m) => reply(fn(m)) });
    const main = fake(() => "We do switchboard upgrades. What's in the board now: fuses or old breakers?");
    // A good rewording goes out.
    const good = fake(() => "Yep, switchboard upgrades are our bread and butter. What's in there at the moment, fuses or old breakers?");
    const okVerifier = fake(() => JSON.stringify({ unsupported: [] }));
    const a = await setup(modelStep(main, { writer: good, verifier: okVerifier }));
    a.s.state.agentMessages = 1;
    expect((await a.s.customer("Do you do switchboard upgrades?"))!.text).toMatch(/bread and butter/);
    // A rewording that adds a claim the checker can't support: the assistant's own words are checked and sent.
    const bad = fake(() => "Yep, and we'll have it done same day for under $500. What's in there now, fuses or old breakers?");
    const verifier = fake((m) => JSON.stringify({ unsupported: /DRAFT:\n.*same day/s.test(String(m[1]!.content)) ? [{ quote: "we'll have it done same day for under $500", why: "not in the evidence" }] : [] }));
    const b = await setup(modelStep(main, { writer: bad, verifier }));
    b.s.state.agentMessages = 1;
    const sent = await b.s.customer("Do you do switchboard upgrades?");
    expect(sent!.text).toBe("We do switchboard upgrades. What's in the board now: fuses or old breakers?");
  });

  it("the fact-checker and the reviewer read the same reply side by side, and both see the record", async () => {
    let inFlight = 0, together = 0;
    const slow = (out: string, seen: string[]): Provider => ({
      name: "f",
      model: "f",
      params: {},
      complete: async (m) => {
        seen.push(m.map((x) => String(x.content)).join("\n"));
        if (++inFlight > 1) together++;
        await new Promise((r) => setTimeout(r, 20));
        inFlight--;
        return { message: { content: out }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 20 };
      },
    });
    const vSeen: string[] = [], rSeen: string[] = [];
    const main: Provider = { name: "m", model: "m", params: {}, complete: async () => ({ message: { content: "We do switchboard upgrades. What's in the board now?" }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }) };
    const { s } = await setup(modelStep(main, { verifier: slow(JSON.stringify({ unsupported: [] }), vSeen), reviewer: slow(JSON.stringify({ ok: true }), rSeen) }));
    s.state.agentMessages = 1;
    await s.customer("Do you do switchboard upgrades?");
    expect(together).toBeGreaterThan(0);
    expect(vSeen[0]).toMatch(/RECORD:/);
    expect(rSeen[0]).toMatch(/RECORD:\nWHAT HAS ACTUALLY HAPPENED/);
  });

  it("their booked visits are in front of the assistant every turn, once we know it's them", async () => {
    const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
    const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
    const s = new Session(ctx, { id: "v", channel: "web", now: () => "2026-12-14T09:00", trustTypedContact: true });
    await s.callTool("record_details", { fields: { mobile: "0491 572 549" } }, "1");
    expect(await s.knownDetails()).toMatch(/Booked visit: ".+", \w+ \d+ Dec/);
  });

  it("details are checked by type before they're saved", async () => {
    const { s } = await setup();
    const r = await s.callTool("record_details", { fields: { "site-address": "street line, 2049", mobile: "0843 34343 3434", email: "bob", postcode: "2049" } }, "1");
    expect(r.ok).toBe(false);
    expect((r.result as { notValid: { field: string }[] }).notValid.map((x) => x.field).sort()).toEqual(["email", "mobile", "site-address"]);
    expect(s.state.fields).toEqual({ postcode: "2049" });
  });

  it("a callback lands where a person sees it: the staff page's to-do list", async () => {
    const { s } = await withMemory();
    await s.callTool("record_details", { fields: { "customer-name": "Chris", mobile: "0491 570 737" } }, "1");
    await s.callTool("request_callback", { reason: "Says nobody turned up" }, "2");
    const open = s.ctx.memory!.listStaffRequests("open");
    expect(open.map((r) => r.question)).toContain("Call back Chris, 0491 570 737");
    expect(await s.knownDetails()).toMatch(/call back has been arranged/i);
  });
});
