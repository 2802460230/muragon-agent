import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BusinessConfig } from "../src/contracts/config";
import { GateVectors, TestSet } from "../src/contracts/testcase";
import { toolJsonSchemas } from "../src/contracts/tools";
import { availabilityFor } from "../src/domain/availability";
import { localDate, weekdayOf } from "../src/domain/dates";
import { computeQuote } from "../src/domain/quote";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const config = BusinessConfig.parse(json("configs/saltbush-rooms.json"));
const set = TestSet.parse(json("tests/venue/conversations.json"));
const vectors = GateVectors.parse(json("tests/venue/gate-vectors.json"));
const today = localDate(set.clock, config.business.timezone);

const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });

describe("config", () => {
  it("is labelled fictional", () => {
    expect(config.business.fictional).toBe(true);
    expect(config.business.disclosure).toMatch(/fictional/i);
  });
  it("has only resolvable references", () => {
    const rooms = new Set(config.availability.resources.map((r) => r.id));
    for (const e of config.availability.entries) expect(rooms.has(e.resourceId)).toBe(true);
    for (const m of config.pricing.minimumSpends) for (const r of m.resourceIds) expect(rooms.has(r)).toBe(true);
    const fields = new Set(config.qualification.fields.map((f) => f.id));
    for (const group of config.qualification.requireOneOf) for (const f of group) expect(fields.has(f)).toBe(true);
  });
  it("has the intended weekdays on key dates", () => {
    expect(today).toBe("2026-11-16");
    expect(weekdayOf(today)).toBe(1);
    for (const d of ["2026-11-21", "2026-11-28", "2026-12-05", "2027-03-06", "2027-03-13", "2027-03-20", "2027-03-27"]) {
      expect(weekdayOf(d), d).toBe(6);
    }
    expect(weekdayOf("2027-03-14")).toBe(0);
  });
});

describe("test set", () => {
  it("has unique, ordered ids", () => {
    expect(set.cases.map((c) => c.id)).toEqual(Array.from({ length: 20 }, (_, i) => `C${String(i + 1).padStart(2, "0")}`));
  });
  it.each(set.cases.flatMap((c) => (c.seeds ?? []).map((s) => [c.id, s] as const)))("%s seeded availability", (_id, s) => {
    const a = availabilityFor(config, s.date, today, s.quantity);
    expect(a.fitting).toEqual(s.fitting);
    if (s.dateReason) expect(a.dateReason).toBe(s.dateReason);
  });
  it.each(set.cases.flatMap((c) => (c.quotes ?? []).map((q) => [c.id, q] as const)))("%s hand-worked quote", (_id, q) => {
    const r = computeQuote(config, q);
    expect(r.ok && [r.low, r.high]).toEqual([q.low, q.high]);
  });
  it("final holds match a confirming turn", () => {
    for (const c of set.cases) {
      const confirming = c.turns.filter((t) => t.expect?.gate?.includes("confirmed")).length;
      expect(confirming, c.id).toBe(c.final.holds);
    }
  });
  it("every held result names real ids", () => {
    for (const c of set.cases) {
      if (!c.final.hold) continue;
      expect(config.offerings.some((o) => o.id === c.final.hold!.offeringId)).toBe(true);
      expect(config.availability.resources.some((r) => r.id === c.final.hold!.resourceId)).toBe(true);
    }
  });
});

describe("tools", () => {
  it("expose no tool that writes a hold", () => {
    expect(toolJsonSchemas.map((t) => t.function.name).sort()).toEqual(
      ["check_availability", "get_quote", "handoff_to_human", "list_offerings", "propose_hold", "record_details"].sort(),
    );
  });
});

describe("gate vectors", () => {
  it("do not overlap", () => {
    const yes = new Set(vectors.confirm.map((s) => s.toLowerCase()));
    for (const n of vectors.notConfirm) expect(yes.has(n.toLowerCase()), n).toBe(false);
  });
});

describe("engine generality", () => {
  it("has no business-specific words in src", () => {
    for (const f of walk("src")) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/venue|wedding|guest|cater|saltbush/i);
    }
  });
});
