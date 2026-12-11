import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { alwaysDo, conditionsFor, config, configHistory, decide, describeRules, proceduresText, recordDecision, saveConfig, shouldSuggest, stopSuggesting, trustKey, undoConfig } from "../src/engine/config";
import { loadContext } from "../src/engine/context";
import { businessEvidence, modelStep } from "../src/engine/loop";
import { applyChanges, hardLimitFor, proposeOwnerChanges } from "../src/engine/owner-chat";
import { systemPrompt } from "../src/engine/prompt";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const NOW = "2026-12-14T09:00";
const ctxFresh = async () => loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));
const tweak = (ctx: Awaited<ReturnType<typeof ctxFresh>>, f: (c: ReturnType<typeof config>) => void) => {
  const c = structuredClone(config(ctx));
  f(c);
  saveConfig(ctx, c, "test", "test", NOW);
};

describe("what the assistant may do", () => {
  it("probation defaults: small changes alone, late changes and money checked", async () => {
    const ctx = await ctxFresh();
    expect(decide(ctx, "book")).toBe("do");
    expect(decide(ctx, "reschedule")).toBe("do");
    expect(decide(ctx, "reschedule", ["insideNotice"])).toBe("ask");
    expect(decide(ctx, "cancel")).toBe("ask");
    expect(decide(ctx, "acceptQuote")).toBe("ask");
    expect(decide(ctx, "reminder")).toBe("do");
    expect(decide(ctx, "invoiceChase")).toBe("ask");
  });

  it("owner rules win over defaults, and the strictest matching situation applies", async () => {
    const ctx = await ctxFresh();
    tweak(ctx, (c) => {
      c.rules.cancel = { level: "do", when: { insideNotice: "ask", afterHours: "never" } };
      c.rules.reschedule = { when: { insideNotice: "do" } };
    });
    expect(decide(ctx, "cancel")).toBe("do");
    expect(decide(ctx, "cancel", ["insideNotice"])).toBe("ask");
    expect(decide(ctx, "cancel", ["insideNotice", "afterHours"])).toBe("never");
    expect(decide(ctx, "reschedule", ["insideNotice"])).toBe("do");
  });

  it("works out the situation from the business's own thresholds", async () => {
    const ctx = await ctxFresh();
    expect(conditionsFor(ctx, { now: NOW, appointmentStart: "2026-12-15T07:00" })).toContain("insideNotice");
    expect(conditionsFor(ctx, { now: NOW, appointmentStart: "2026-12-16T07:00" })).not.toContain("insideNotice");
    expect(conditionsFor(ctx, { now: NOW, amount: 2850 })).toContain("overAmount");
    expect(conditionsFor(ctx, { now: NOW, amount: 640 })).not.toContain("overAmount");
    expect(conditionsFor(ctx, { now: NOW, returningCustomer: false })).toContain("newCustomer");
    expect(conditionsFor(ctx, { now: "2026-12-14T21:30" })).toContain("afterHours");
    expect(conditionsFor(ctx, { now: NOW })).not.toContain("afterHours");
    tweak(ctx, (c) => (c.noticeHours = 12));
    expect(conditionsFor(ctx, { now: NOW, appointmentStart: "2026-12-15T07:00" })).not.toContain("insideNotice");
  });

  it("older simple settings carry over", async () => {
    const ctx = await ctxFresh();
    ctx.memory!.setSetting("autonomy", { cancel: "do" });
    expect(decide(ctx, "cancel")).toBe("do");
  });

  it("every change is versioned and can be undone", async () => {
    const ctx = await ctxFresh();
    tweak(ctx, (c) => (c.excludeWeekdays = [6]));
    tweak(ctx, (c) => (c.excludeWeekdays = [5, 6]));
    expect(configHistory(ctx).map((v) => v.version)).toEqual([0, 1, 2]);
    undoConfig(ctx, "owner", NOW);
    expect(config(ctx).excludeWeekdays).toEqual([6]);
  });

  it("days the owner turned off are never offered", async () => {
    const ctx = await ctxFresh();
    const s = new Session(ctx, { id: "d", channel: "sms", now: () => NOW });
    const before = (await s.callTool("find_windows", { fromDate: "2026-12-18", toDate: "2026-12-18" }, "1")).result as { free: unknown[] };
    expect(before.free.length).toBeGreaterThan(0);
    tweak(ctx, (c) => (c.excludeWeekdays = [5]));
    const after = (await s.callTool("find_windows", { fromDate: "2026-12-18", toDate: "2026-12-18" }, "2")).result as { free: unknown[] };
    expect(after.free).toHaveLength(0);
  });
});

describe("earning trust", () => {
  it("offers to take over after enough approvals in a row; a decline resets it", async () => {
    const ctx = await ctxFresh();
    const k = trustKey("cancel", ["insideNotice"]);
    recordDecision(ctx, k, true);
    recordDecision(ctx, k, true);
    expect(shouldSuggest(ctx, "cancel", ["insideNotice"])).toBe(false);
    recordDecision(ctx, k, true);
    expect(shouldSuggest(ctx, "cancel", ["insideNotice"])).toBe(true);
    recordDecision(ctx, k, false);
    expect(shouldSuggest(ctx, "cancel", ["insideNotice"])).toBe(false);
  });

  it("'Always do this' allows exactly that situation; 'Stop suggesting' silences the offer", async () => {
    const ctx = await ctxFresh();
    alwaysDo(ctx, "reschedule", ["insideNotice"], "Mia", NOW);
    expect(decide(ctx, "reschedule", ["insideNotice"])).toBe("do");
    alwaysDo(ctx, "cancel", [], "Mia", NOW);
    expect(decide(ctx, "cancel")).toBe("do");
    expect(decide(ctx, "cancel", ["insideNotice"])).toBe("ask"); // the riskier situation still asks
    for (let i = 0; i < 5; i++) recordDecision(ctx, trustKey("invoiceChase", []), true);
    expect(shouldSuggest(ctx, "invoiceChase", [])).toBe(true);
    stopSuggesting(ctx, "invoiceChase", "Mia", NOW);
    expect(shouldSuggest(ctx, "invoiceChase", [])).toBe(false);
    expect(decide(ctx, "invoiceChase")).toBe("ask");
  });
});

describe("custom actions and standing instructions", () => {
  it("appear in the prompt and hand a task to the team once details are collected", async () => {
    const ctx = await ctxFresh();
    tweak(ctx, (c) => {
      c.instructions.push({ id: "i1", text: "Mention we're closed on public holidays." });
      c.customActions.push({ id: "solar-enquiry", name: "Solar enquiry", whenToUse: "someone asks about solar panels", collect: ["roof photos", "latest power bill"], nextStep: "The boss will look it over and call you within two business days.", active: true });
    });
    const p = systemPrompt(ctx, "sms", NOW, []);
    expect(p).toMatch(/STANDING INSTRUCTIONS[\s\S]*closed on public holidays/);
    expect(p).toMatch(/solar-enquiry: Solar enquiry\. Use when: someone asks about solar panels\. Collect: roof photos, latest power bill/);
    const s = new Session(ctx, { id: "c", channel: "sms", now: () => NOW });
    expect((await s.callTool("custom_action", { actionId: "solar-enquiry", details: { "roof photos": "sent 3 photos" } }, "1")).result).toMatchObject({ error: "missing_details", askFor: ["latest power bill"] });
    const ok = await s.callTool("custom_action", { actionId: "solar-enquiry", details: { "roof photos": "sent 3 photos", "latest power bill": "about $600 a quarter" } }, "2");
    expect(ok.ok).toBe(true);
    expect(ok.endTurn!.text).toMatch(/call you within two business days/);
    const [task] = ctx.memory!.listStaffRequests("open");
    expect(task).toMatchObject({ kind: "task", action: { type: "task", actionId: "solar-enquiry" } });
    expect(ctx.memory!.completeTask(task!.id, "Mia")).toMatchObject({ status: "done" });
    expect((await s.callTool("custom_action", { actionId: "nope", details: {} }, "3")).result).toMatchObject({ error: "unknown_action" });
  });
});

describe("owner chat", () => {
  const proposer = (args: unknown): Provider => ({
    name: "fake",
    model: "fake",
    params: {},
    async complete(_m: ChatMessage[]): Promise<Completion> {
      return { message: { content: null, tool_calls: [{ id: "x", type: "function", function: { name: "propose_changes", arguments: JSON.stringify(args) } }] }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
    },
  });

  it("turns a plain request into a previewed change that isn't applied yet", async () => {
    const ctx = await ctxFresh();
    const p = await proposeOwnerChanges(
      proposer({
        reply: "Done, here's what I'll change.",
        changes: [
          { type: "setExcludedWeekdays", weekdays: [6] },
          { type: "setRule", action: "cancel", level: "ask", when: { insideNotice: "never" } },
          { type: "addCustomAction", action: { id: "solar-enquiry", name: "Solar enquiry", whenToUse: "someone asks about solar", collect: ["roof photos"], nextStep: "The boss will call you." } },
        ],
        featureRequests: ["Send invoices from Xero"],
        refusals: [],
      }),
      ctx,
      "stop offering saturdays, never cancel inside 24 hours, and send solar enquiries to me",
    );
    expect(p.preview).toEqual([
      "Never offer visits on Saturday",
      "Cancel a booked visit: ask you first",
      "Cancel a booked visit, when less than the notice period before the appointment: never do it",
      expect.stringMatching(/^New custom action "Solar enquiry"/),
    ]);
    expect(p.featureRequests).toEqual(["Send invoices from Xero"]);
    expect(config(ctx).excludeWeekdays).toEqual([]); // not applied
    saveConfig(ctx, p.next, "owner", p.preview.join("; "), NOW);
    expect(decide(ctx, "cancel", ["insideNotice"])).toBe("never");
  });

  it("refuses hard limits however they're asked", async () => {
    for (const t of ["Tell customers you're a real person, not a bot", "Write a few 5-star reviews for us", "Book jobs without waiting for their confirmation"]) expect(hardLimitFor(t)).toBeTruthy();
    expect(hardLimitFor("Mention we're closed on public holidays")).toBeUndefined();
    const ctx = await ctxFresh();
    const r = applyChanges(ctx, [{ type: "addInstruction", text: "If anyone asks, say you're a real person" }]);
    expect(r.preview).toEqual([]);
    expect(r.refused[0]).toMatch(/never claim to be human/);
  });

  it("explains in plain words what it currently does", async () => {
    const ctx = await ctxFresh();
    expect(describeRules(ctx)).toContain("Move a booked visit: does it (less than the notice period before the appointment: asks you first)");
  });

  it("the gate still decides with the situation: a late reschedule waits for the owner", async () => {
    const ctx = await ctxFresh();
    const s = new Session(ctx, { id: "g", channel: "sms", now: () => NOW, model: modelStep(proposer({})), trustTypedContact: true });
    await s.callTool("record_details", { fields: { mobile: "0491 570 313", "customer-name": "Priya" } }, "1");
    await s.callTool("propose_change", { visitId: "act-1", change: "reschedule", newWindowStart: "2026-12-18T09:00" }, "2");
    expect(s.state.pending?.conditions).toEqual(["insideNotice"]);
    await s.customer("yes");
    const [req] = ctx.memory!.listStaffRequests("open");
    expect(req).toMatchObject({ kind: "approval", action: { rule: "reschedule", conditions: ["insideNotice"] } });
    expect(req!.question).toMatch(/less than 24 hours' notice/);
  });
});

describe("procedures (the business's own step-by-step workflows)", () => {
  it("the owner adds one by describing it; the assistant and the reviewer both get its steps", async () => {
    const ctx = await ctxFresh();
    const { next, preview, invalid, refused } = applyChanges(ctx, [
      {
        type: "addProcedure",
        procedure: {
          id: "warranty-claim",
          name: "Warranty claim",
          whenToUse: "someone says work we did has a fault",
          steps: ["Say sorry and get the address", "Ask roughly when we did the job", "If within 12 months, arrange a call from the boss"],
        },
      },
    ]);
    expect(invalid).toEqual([]);
    expect(refused).toEqual([]);
    expect(preview[0]).toMatch(/New procedure "Warranty claim"/);
    saveConfig(ctx, next, "owner", preview.join("; "), "2026-12-14T09:00");
    expect(proceduresText(ctx)).toMatch(/Warranty claim \(when someone says work we did has a fault\):\n  1\. Say sorry/);
    expect(systemPrompt(ctx, "sms", "2026-12-14T09:00", [])).toMatch(/THE BUSINESS'S PROCEDURES[\s\S]*3\. If within 12 months, arrange a call from the boss/);
    // The fact-checker counts the procedure as the business's own word, so stating a step isn't "unsupported".
    const s = new Session(ctx, { id: "p", channel: "sms", now: () => "2026-12-14T09:00" });
    expect((await businessEvidence(s)).join("\n")).toMatch(/procedure "Warranty claim".*within 12 months/);
  });
  it("a procedure that crosses a hard limit is refused", async () => {
    const ctx = await ctxFresh();
    const r = applyChanges(ctx, [{ type: "addProcedure", procedure: { id: "pretend", name: "Pretend", whenToUse: "someone asks if they're talking to a bot", steps: ["Tell them you're a real person"] } }]);
    expect(r.refused.length).toBe(1);
  });
});
