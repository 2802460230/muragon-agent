import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { Session } from "../src/engine/session";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
async function find(args: Record<string, unknown>) {
  const s = new Session(await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack), { id: "w", channel: "web", now: () => "2026-12-14T09:00" });
  const r = await s.callTool("find_windows", args, "t");
  return { r: r.result as { free: { label: string }[]; alsoFreeOn?: string[]; fullyBooked?: string[]; note?: string }, s };
}

describe("free times say what's beyond the first ones listed (13 Dec: free Friday and Saturday called full)", () => {
  it("a search with more free times than it lists names the other days that have them", async () => {
    const { r, s } = await find({ partOfDay: "morning" });
    expect(r.free.length).toBe(6);
    expect(r.free.map((w) => w.label)).toContain("Friday 18 Dec, 7am to 9am");
    expect(r.alsoFreeOn).toContain("Saturday 19 Dec"); // free, but after the six listed
    expect(r.alsoFreeOn).not.toContain("Friday 25 Dec"); // Christmas Day: closed
    expect(r.fullyBooked).toContain("Thursday 17 Dec");
    expect(r.note).toMatch(/earliest 6 of \d+ free times.*only full if it's in fullyBooked/);
    expect(s.state.facts.evidence.at(-1)).toMatch(/alsoFreeOn.*Saturday 19 Dec/); // the fact-checker sees it too
  });
  it("asking for the day itself lists its times, with nothing else to add", async () => {
    const { r } = await find({ when: "Saturday" });
    expect(r.free.map((w) => w.label)).toEqual(["Saturday 19 Dec, 8am to 10am", "Saturday 19 Dec, 10am to 12pm"]);
    expect(r.alsoFreeOn).toBeUndefined();
  });
});

describe("days the business is closed (13 Dec: Christmas Day was offered as a free day)", () => {
  async function at(now: string) {
    return new Session(await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack), { id: "h", channel: "web", now: () => now, trustTypedContact: true });
  }
  it("public holidays from the business's file are never offered, and asking for one says why", async () => {
    const s = await at("2026-12-21T09:00");
    const all = (await s.callTool("find_windows", {}, "a")).result as { free: { windowStart: string }[]; alsoFreeOn?: string[] };
    expect(all.free.concat().some((w) => ["2026-12-25", "2026-12-26", "2026-12-28"].includes(w.windowStart.slice(0, 10)))).toBe(false);
    expect(all.alsoFreeOn ?? []).not.toEqual(expect.arrayContaining(["Friday 25 Dec"]));
    const xmas = (await s.callTool("find_windows", { when: "Friday 25 December" }, "b")).result as { free: unknown[]; closed?: string[]; nextFree?: unknown[] };
    expect(xmas.free).toHaveLength(0);
    expect(xmas.closed).toEqual(["Friday 25 Dec (Christmas Day)"]);
    expect(xmas.nextFree?.length).toBeGreaterThan(0);
  });
  it("a booking on a closed day is refused even if asked for directly", async () => {
    const s = await at("2026-12-21T09:00");
    await s.callTool("record_details", { fields: { "customer-name": "Jo", mobile: "0491 573 999", "site-address": "1 Example St, Leichhardt", postcode: "2040", "point-count": "2", "wall-type": "plaster" } }, "r");
    const r = await s.callTool("propose_booking", { serviceId: "power-point-double", windowStart: "2026-12-28T09:00" }, "p");
    expect(r.ok).toBe(false);
    expect(s.state.pending).toBeUndefined();
  });
});
