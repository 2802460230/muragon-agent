import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Connector } from "../src/contracts/connector";
import { readHandbook } from "../src/contracts/handbook";
import { DomainPack } from "../src/contracts/pack";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { loadContext } from "../src/engine/context";
import { systemPrompt } from "../src/engine/prompt";
import { Session } from "../src/engine/session";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const kestrel = () => JSON.parse(readFileSync("fixtures/kestrel-lane/business.json", "utf8"));

/** Kestrel Lane's live data with a different handbook: how a second business would look. */
function withHandbook(h: unknown): Connector {
  const base = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const d = readHandbook(h, pack);
  return Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
    getBusiness: async () => d.business, listServices: async () => d.services, getPricingRules: async () => d.rules,
    getServiceArea: async () => d.area, listPolicies: async () => d.policies, getTemplates: async () => d.templates, listFees: async () => d.fees,
  });
}

describe("the business handbook", () => {
  it("Kestrel Lane's file loads and checks out against its pack", () => {
    const d = readHandbook(kestrel(), pack);
    expect(d.services.length).toBeGreaterThan(5);
    expect(d.fees.map((f) => f.id)).toEqual(["call-out", "labour"]);
  });

  it("a business with no fees never mentions one", async () => {
    const h = kestrel();
    h.fees = [];
    for (const s of h.services) {
      if (s.visit === "call-out") s.visit = "free quote";
      s.notes = s.notes.filter((n: string) => !/call-out/i.test(n)); // the business's own wording mentioned it
    }
    h.policies = { Warranty: "12 months on all work." };
    const ctx = await loadContext(withHandbook(h), pack);
    const p = systemPrompt(ctx, "sms", "2026-12-14T09:00", []);
    expect(p).toMatch(/Fees: none\./);
    expect(p).not.toMatch(/call-out/i);
    const s = new Session(ctx, { id: "t", channel: "sms", now: () => "2026-12-14T09:00" });
    const r = (await s.callTool("get_estimate", { serviceId: "led-downlight", answers: [{ field: "light-count", value: "3" }] }, "1")).result as { fees: unknown; visit: string };
    expect(r.fees).toBe("no fees apply to this job");
    expect(r.visit).not.toMatch(/call-out/i);
  });

  it("a different fee is described in the business's own words", async () => {
    const h = kestrel();
    h.fees = [{ id: "booking", name: "booking fee", amount: 49, say: "There's a $49 booking fee, taken off the final bill." }];
    for (const s of h.services) if (s.visit === "call-out") s.visit = "booking";
    const ctx = await loadContext(withHandbook(h), pack);
    const s = new Session(ctx, { id: "t", channel: "sms", now: () => "2026-12-14T09:00" });
    const r = (await s.callTool("get_estimate", { serviceId: "led-downlight", answers: [{ field: "light-count", value: "3" }] }, "1")).result as { fees: string[]; visit: string };
    expect(r.visit).toBe("There's a $49 booking fee, taken off the final bill.");
    expect(r.fees[0]).toMatch(/booking fee: \$49, charged on top/);
  });

  it("setup mistakes fail when the file loads, naming the problem, never in front of a customer", () => {
    const noFee = kestrel();
    noFee.fees = [];
    expect(() => readHandbook(noFee, pack)).toThrow(/"Replace a downlight with LED" has visit "call-out"/);
    const badType = kestrel();
    badType.services[0].type = "plumbing";
    expect(() => readHandbook(badType, pack)).toThrow(/type "plumbing", which the .* pack doesn't know/);
    const closedDay = kestrel();
    closedDay.visits.windowStarts.sun = ["09:00"];
    expect(() => readHandbook(closedDay, pack)).toThrow(/Visits start on sun, but the business is closed/);
    const pricedNotFixed = kestrel();
    pricedNotFixed.services[0].visit = "included in the price";
    expect(() => readHandbook(pricedNotFixed, pack)).toThrow(/needs a fixed price/);
  });
});
