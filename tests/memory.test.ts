import { describe, expect, it } from "vitest";
import { ftsQuery, normMobile, questionKey, SqliteMemory } from "../src/memory/sqlite";

let clock = new Date("2026-12-14T09:00:00Z");
const mem = () => new SqliteMemory(":memory:", { now: () => clock, reviewAfterDays: 180 });
const staff = (by = "Mia") => ({ kind: "staff" as const, by });

describe("customers", () => {
  it("are found by mobile in any format, or by email", () => {
    const m = mem();
    const c = m.upsertCustomer({ mobile: "0491 570 156", name: "Dana Cole", addresses: ["12 Example Street Marrickville 2204"] });
    expect(m.findCustomer({ mobile: "+61491570156" })?.id).toBe(c.id);
    m.upsertCustomer({ mobile: "0491570156", email: "Dana@Example.com" });
    expect(m.findCustomer({ email: "dana@example.com" })?.id).toBe(c.id);
  });
  it("merge new details instead of overwriting, and cap list sizes", () => {
    const m = mem();
    m.upsertCustomer({ mobile: "0491 570 156", preferences: ["prefers text"] });
    const c = m.upsertCustomer({ mobile: "0491 570 156", preferences: ["Prefers text", "side gate is locked"], addresses: ["a", "b", "c", "d", "e", "f"] });
    expect(c.preferences).toEqual(["Prefers text", "side gate is locked"]);
    expect(c.addresses).toHaveLength(5);
  });
  it("can be deleted with their summaries and private answers", () => {
    const m = mem();
    const c = m.upsertCustomer({ mobile: "0491 570 156" });
    m.addSummary({ conversationId: "c1", customerId: c.id, summary: "Asked about an EV charger" });
    m.saveKnowledge({ topic: "pricing", question: "discount for me?", answer: "10% for Dana", scope: "customer", customerId: c.id, source: staff() });
    m.deleteCustomer(c.id);
    expect(m.findCustomer({ mobile: "0491 570 156" })).toBeUndefined();
    expect(m.recentSummaries(c.id)).toEqual([]);
    expect(m.listKnowledge()).toEqual([]);
  });
  it("need a mobile or email", () => {
    expect(() => mem().upsertCustomer({ name: "x" })).toThrow();
  });
});

describe("learned answers", () => {
  it("are found by meaning-adjacent words, with plurals matched", () => {
    const m = mem();
    m.saveKnowledge({ topic: "discounts", question: "Is there a discount if I buy 5 or more downlights?", answer: "20% off for 5 or more downlights", scope: "everyone", source: staff() });
    m.saveKnowledge({ topic: "access", question: "Do you work on weekends?", answer: "Saturdays 8 to 12 only", scope: "everyone", source: staff() });
    const r = m.searchKnowledge("any discounts on downlights?");
    expect(r.map((k) => k.answer)).toEqual(["20% off for 5 or more downlights"]);
    expect(m.searchKnowledge("hello")).toEqual([]);
  });
  it("keep one-off answers private to that customer", () => {
    const m = mem();
    const dana = m.upsertCustomer({ mobile: "0491 570 156" });
    const sam = m.upsertCustomer({ mobile: "0491 570 157" });
    m.saveKnowledge({ topic: "discounts", question: "discount on switchboard?", answer: "10% off for Dana as a repeat customer", scope: "customer", customerId: dana.id, source: staff() });
    expect(m.searchKnowledge("switchboard discount", { customerId: dana.id })).toHaveLength(1);
    expect(m.searchKnowledge("switchboard discount", { customerId: sam.id })).toHaveLength(0);
    expect(m.searchKnowledge("switchboard discount")).toHaveLength(0);
  });
  it("update instead of duplicating when the same question is answered again", () => {
    const m = mem();
    m.saveKnowledge({ topic: "discounts", question: "Do you do a pensioner discount?", answer: "No", scope: "everyone", source: staff() });
    m.saveKnowledge({ topic: "discounts", question: "do you do pensioner discounts", answer: "Yes, 10% with a pension card", scope: "everyone", source: staff("Jake") });
    const all = m.listKnowledge();
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ answer: "Yes, 10% with a pension card", source: { by: "Jake" } });
    expect(m.searchKnowledge("pensioner discount")[0]!.answer).toBe("Yes, 10% with a pension card");
  });
  it("stop being used after their review date or when retired", () => {
    const m = mem();
    const k = m.saveKnowledge({ topic: "pricing", question: "price for 5 downlights?", answer: "$400", scope: "everyone", source: staff() });
    expect(m.searchKnowledge("downlights price")).toHaveLength(1);
    clock = new Date("2027-07-01T00:00:00Z");
    expect(m.searchKnowledge("downlights price")).toHaveLength(0);
    clock = new Date("2026-12-14T09:00:00Z");
    m.updateKnowledge(k.id, { status: "retired" });
    expect(m.searchKnowledge("downlights price")).toHaveLength(0);
  });
  it("are never taught by customers (enforced by the type: staff or system only)", () => {
    const m = mem();
    // @ts-expect-error customers can't be a knowledge source
    expect(() => m.saveKnowledge({ topic: "x", question: "q", answer: "a", scope: "everyone", source: { kind: "customer", by: "Dana" } })).toThrow();
  });
  it("search input can't break the query", () => {
    const m = mem();
    m.saveKnowledge({ topic: "t", question: "solar install?", answer: "no", scope: "everyone", source: staff() });
    expect(() => m.searchKnowledge('solar" OR 1=1 -- NEAR(*)')).not.toThrow();
  });
});

describe("staff requests", () => {
  it("can be answered once, taken over, or expired", () => {
    const m = mem();
    const a = m.createStaffRequest({ conversationId: "c1", question: "Pensioner discount?", context: "Customer asked about a pensioner discount", suggestedAnswer: "Our prices follow the guide." });
    expect(m.listStaffRequests("open").map((r) => r.id)).toEqual([a.id]);
    expect(m.answerStaffRequest(a.id, { answer: "10% with a pension card", scope: "everyone", answeredBy: "Mia" })).toMatchObject({ status: "answered" });
    expect(m.answerStaffRequest(a.id, { answer: "again", scope: "everyone", answeredBy: "Jake" })).toBeUndefined();
    const b = m.createStaffRequest({ conversationId: "c2", question: "q", context: "c" });
    expect(m.takeOverStaffRequest(b.id, "Jake")).toMatchObject({ status: "taken_over", answeredBy: "Jake" });
    const c = m.createStaffRequest({ conversationId: "c3", question: "q", context: "c" });
    expect(m.expireStaffRequest(c.id)).toMatchObject({ status: "expired" });
  });
});

describe("helpers", () => {
  it("normalise mobiles", () => {
    expect(normMobile("+61 491 570 156")).toBe("0491570156");
    expect(normMobile("(02) 9000 0000")).toBe("0290000000");
    expect(normMobile("12")).toBeUndefined();
  });
  it("build safe search queries and question keys", () => {
    expect(ftsQuery("Is there a discount on downlights?")).toBe('"discount" OR "downlights"');
    expect(ftsQuery("the and a")).toBeUndefined();
    expect(questionKey("Do you do pensioner discounts?")).toBe(questionKey("do you do a pensioner discount"));
  });
});
