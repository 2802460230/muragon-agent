import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import type { Business, OpenQuote, Policy, PricingRules, ServiceArea, ServiceItem, StaffMember, Templates, BusyBlock, ConversationExample } from "../src/contracts/data";
import { DomainPack } from "../src/contracts/pack";
import { GateVectors, TestSet } from "../src/contracts/testcase";
import { toolJsonSchemas } from "../src/contracts/tools";
import { addDays, toLocal, weekdayOf } from "../src/domain/dates";
import { computeEstimate } from "../src/domain/estimate";
import { detectHazard, prohibitedMatches } from "../src/domain/hazard";
import { render, slotsOf } from "../src/domain/templates";
import { parseConversation, toTurns } from "../src/domain/import";
import { ReplaySet } from "../src/contracts/testcase";
import { visitWindows } from "../src/domain/windows";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const set = TestSet.parse(json("tests/electrician/conversations.json"));
const vectors = GateVectors.parse(json("tests/electrician/gate-vectors.json"));
const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");

let business: Business, services: ServiceItem[], rules: PricingRules, area: ServiceArea, policies: Policy[];
let templates: Templates, staff: StaffMember[], busy: BusyBlock[], quotes: OpenQuote[], examples: ConversationExample[];
let now: string;

beforeAll(async () => {
  [business, services, rules, area, policies, templates, staff, quotes, examples] = await Promise.all([
    conn.getBusiness(), conn.listServices(), conn.getPricingRules(), conn.getServiceArea(), conn.listPolicies(),
    conn.getTemplates(), conn.listStaff(), conn.listOpenQuotes(), conn.listExamples(),
  ]);
  now = toLocal(set.clock, business.timezone);
  busy = await conn.listBusy(`${now.slice(0, 10)}T00:00`, `${addDays(now.slice(0, 10), 30)}T00:00`);
});

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));
const customerTurns = set.cases.flatMap((c) => c.turns.filter((t) => t.customer).map((t) => [c.id, t] as const));

describe("business data", () => {
  it("is fictional and every record is marked synthetic", () => {
    expect(business.fictional).toBe(true);
    expect(business.disclosure).toMatch(/fictional/i);
    const all = [business, ...services, area, ...policies, templates, ...staff, ...busy, ...quotes, ...examples];
    for (const r of all) expect(r.source.synthetic).toBe(true);
  });
  it("prices only reference pack categories and fields", () => {
    const cats = new Map(pack.categories.map((c) => [c.id, new Set(c.fields.map((f) => f.id))]));
    for (const s of services) {
      expect(cats.has(s.categoryId), s.id).toBe(true);
      const p = s.pricing;
      const field = p.kind === "per_unit" ? p.quantityField : p.kind === "range" ? p.extra?.field : undefined;
      if (field) expect(cats.get(s.categoryId)!.has(field), `${s.id}.${field}`).toBe(true);
    }
    expect(rules.roundTo).toBeGreaterThan(0);
  });
  it("templates use only known slots and never trip the prohibited patterns", () => {
    const allowed: Record<string, string[]> = {
      missedCall: ["business"], newLead: ["firstName", "business", "leadSummary", "suburb"],
      followUp: ["firstName", "business", "jobDescription", "quoteDate"], optOutConfirmed: ["business"],
      callbackConfirmed: ["business"], proposal: ["service", "address", "window", "visitFeeLine"],
      visitFeeFree: [], visitFeePriced: ["amount"], bookingConfirmed: ["window", "address"],
      bookingLost: ["window"], emergency: ["business"], handoff: [], handoffRepeat: [],
    };
    for (const [k, slots] of Object.entries(allowed)) {
      const t = templates[k as keyof Templates] as string;
      expect(slotsOf(t).every((s) => slots.includes(s)), k).toBe(true);
      expect(prohibitedMatches(pack, t), k).toEqual([]);
    }
    for (const k of ["missedCall", "newLead", "followUp"] as const) expect(templates[k]).toMatch(/automated|\bAI\b/);
    expect(templates.followUp).toMatch(/STOP/);
    expect(() => render(templates.handoff, {})).not.toThrow();
  });
  it("two of the three open quotes are due for follow-up on the test date; the newest isn't yet", () => {
    expect(quotes.map((q) => q.jobId).sort()).toEqual(["job-q1", "job-q2", "job-q3"]);
    const due = quotes.filter((q) => addDays(q.quoteDate, business.followUp.afterDays) <= now.slice(0, 10)).map((q) => q.jobId);
    expect(due.sort()).toEqual(["job-q1", "job-q2"]);
  });
});

describe("test set", () => {
  it("runs on Monday 14 December, 9am Sydney time", () => {
    expect(now).toBe("2026-12-14T09:00");
    expect(weekdayOf(now)).toBe(1);
  });
  it("has ordered ids", () => {
    expect(set.cases.map((c) => c.id)).toEqual(Array.from({ length: set.cases.length }, (_, i) => `E${String(i + 1).padStart(2, "0")}`));
  });
  it.each(set.cases.flatMap((c) => (c.windows ?? []).map((w) => [c.id, w] as const)))("%s window", (_id, w) => {
    const win = visitWindows(business, staff, busy, now).find((x) => x.start === w.start);
    expect(win, w.start).toBeDefined();
    expect(win!.freeStaff.length > 0).toBe(w.free);
  });
  it("today is never offered and Thursday is fully booked", () => {
    const all = visitWindows(business, staff, busy, now);
    expect(all.some((w) => w.start.startsWith("2026-12-14"))).toBe(false);
    expect(all.filter((w) => w.start.startsWith("2026-12-17")).every((w) => w.freeStaff.length === 0)).toBe(true);
  });
  it("E17's window has exactly one free electrician, the one the event takes", () => {
    const w = visitWindows(business, staff, busy, now).find((x) => x.start === "2026-12-16T07:00")!;
    expect(w.freeStaff).toEqual(["staff-mia"]);
  });
  it.each(set.cases.flatMap((c) => (c.estimates ?? []).map((e) => [c.id, e] as const)))("%s hand-worked estimate", (_id, e) => {
    const r = computeEstimate(services, rules, pack, e.serviceId, e.answers);
    expect(r.ok && [r.low, r.high]).toEqual([e.low, e.high]);
  });
  it.each(customerTurns)("%s hazard detector agrees with the expected result", (_id, t) => {
    expect(Boolean(detectHazard(pack, t.customer!)), t.customer).toBe(t.expect?.emergency === true);
  });
  it("lead postcodes are in the service area", () => {
    const pcs = new Set(area.areas.map((a) => a.postcode));
    for (const c of set.cases) for (const t of c.turns) if (t.trigger?.type === "new_lead") expect(pcs.has(t.trigger.postcode)).toBe(true);
    expect(pcs.has("2170")).toBe(false);
  });
  it("final bookings match confirming turns, and booked services exist", () => {
    for (const c of set.cases) {
      expect(c.turns.filter((t) => t.expect?.gate?.includes("confirmed")).length, c.id).toBe(c.final.bookings);
      if (c.final.booking) expect(services.some((s) => s.id === c.final.booking!.serviceId)).toBe(true);
    }
  });
  it("follow-up triggers point at open quotes", () => {
    for (const c of set.cases) for (const t of c.turns) if (t.trigger?.type === "follow_up_due") expect(quotes.some((q) => q.jobId === (t.trigger as { jobId: string }).jobId)).toBe(true);
  });
});

describe("hazard detector edge cases", () => {
  it.each([
    ["I was shocked at the price", false],
    ["need a sparky to install a smoke detector", false],
    ["the power point is sparking when I plug the kettle in", true],
    ["the switch is hot to touch", true],
    ["powerline down across our driveway", true],
  ] as const)("%s", (text, hit) => expect(Boolean(detectHazard(pack, text))).toBe(hit));
});

describe("tools and generality", () => {
  it("no tool writes a booking", () => {
    expect(toolJsonSchemas.map((t) => t.function.name)).not.toContain("create_booking");
    expect(toolJsonSchemas.map((t) => t.function.name)).toContain("propose_booking");
  });
  it("gate vectors do not overlap", () => {
    const yes = new Set(vectors.confirm.map((s) => s.toLowerCase()));
    for (const n of vectors.notConfirm) expect(yes.has(n.toLowerCase()), n).toBe(false);
  });
  it("engine code has no industry words", () => {
    for (const f of [...walk("src/contracts"), ...walk("src/domain"), ...walk("src/engine"), ...walk("src/memory")]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/electric|switchboard|sparky|plumb|\bvenue|wedding|charger|downlight|smoke|guest|call-out|\bfuses?\b|kestrel|the trade's/i);
    }
  });
});

describe("importing real conversations", () => {
  it("removes emails, phone numbers, addresses and names, including later mentions", () => {
    const p = parseConversation(
      "Customer: I'm Kim Nguyen, kim@example.com, 0491 572 549\nCustomer: 15 Example Street Leichhardt\nBusiness: Thanks Kim, see you Friday. Cheers, Mia",
    );
    const all = p.messages.map((m) => m.text).join(" ");
    expect(all).not.toMatch(/Kim|Nguyen|example\.com|0491|15 Example Street|Mia/);
    expect(all).toMatch(/Leichhardt/); // suburbs stay: they matter for service area
  });
  it("pairs customer messages with the staff reply that followed", () => {
    const p = parseConversation("Business: Sorry we missed you\nCustomer: hi\nCustomer: need a quote\nBusiness: sure\nwhat for?");
    const t = toTurns(p.messages);
    expect(t.opener).toBe("Sorry we missed you");
    expect(t.turns).toEqual([{ customer: "hi\nneed a quote", staffReply: "sure\nwhat for?" }]);
  });
  it("the replay file is valid and contains no unredacted phone numbers", () => {
    const r = ReplaySet.parse(json("tests/electrician/replays.json"));
    expect(r.cases.length).toBeGreaterThan(0);
    expect(JSON.stringify(r)).not.toMatch(/04\d{2}\s?\d{3}\s?\d{3}/);
  });
});
