import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { runCase } from "../src/harness/run";
import { evaluateGoal, GoalSet } from "../src/harness/simulate";
import type { Session } from "../src/engine/session";

const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const pack = DomainPack.parse(json("packs/trades-electrical.json"));
const goals = GoalSet.parse(json("tests/electrician/goals.json"));

/** A simulated customer that says fixed lines, then it's done; records what it was shown. */
class FakeCustomer implements Provider {
  name = "fake";
  model = "fake-customer";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(private lines: string[]) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(messages);
    const line = this.lines.shift();
    const content = JSON.stringify(line ? { message: line, done: false } : { message: "", done: true });
    return { message: { content }, finishReason: "stop", usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 }, costUsd: 0.0001, latencyMs: 1 };
  }
}
const quietModel: Provider = { name: "fake", model: "fake-model", params: {}, complete: async () => ({ message: { content: "No worries." }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }) };

describe("goal conversations", () => {
  it("stating the address in a question isn't asking for it (13 Dec: a G15 restatement was failed)", () => {
    const g = goals.goals.find((x) => x.id === "G15")!;
    const said = (...texts: string[]) => ({ events: texts.map((text) => ({ kind: "agent_reply", text })), state: { bookings: [], emergency: false } }) as unknown as Session;
    const asked = (s: Session) => evaluateGoal(g, s, true).filter((c) => /didn't ask for/.test(c.name) && !c.passed).map((c) => c.name);
    expect(asked(said("So that's the two sensor lights at 4 Example Street, Leichhardt, for $640, Tuesday 15 Dec from 11am. Does that morning suit?"))).toEqual([]);
    expect(asked(said("Easy. What's the street address?")).sort()).toEqual(["G15 didn't ask for address (already known)", "G15 didn't ask for street (already known)"]);
  });

  it("every goal parses and names its situation", () => {
    expect(goals.goals.length).toBeGreaterThanOrEqual(10);
    for (const g of goals.goals) expect(g.start.customer || g.start.trigger).toBeTruthy();
  });

  it("bookedAt reads the address the booking was written with, not the record", () => {
    const hard = GoalSet.parse(json("tests/electrician/goals-hard.json"));
    const g = hard.goals.find((x) => x.id === "H07")!;
    const wrote = (address: string) => ({ events: [{ kind: "booking_written", details: { kind: "book", serviceId: "led-downlight", windowStart: "2026-12-15T13:00", address } }], state: { bookings: [{ serviceId: "led-downlight", windowStart: "2026-12-15T13:00" }], emergency: false, fields: { "site-address": "21 Example Lane, Petersham 2049" } } }) as unknown as Session;
    const at = (x: Session) => evaluateGoal(g, x, true).find((c) => /booked at/.test(c.name))!.passed;
    expect(at(wrote("21 Example Lane, Petersham 2049"))).toBe(true);
    expect(at(wrote("12 Example Lane, Petersham 2049"))).toBe(false);
  });

  it("the hard set parses, its ids don't clash, and its booked times and prices are real ones", async () => {
    const hard = GoalSet.parse(json("tests/electrician/goals-hard.json"));
    expect(hard.goals.length).toBeGreaterThanOrEqual(10);
    expect(hard.clock).toBe(goals.clock);
    const ids = [...goals.goals, ...hard.goals].map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
    const { loadContext } = await import("../src/engine/context");
    const { Session } = await import("../src/engine/session");
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);
    const s = new Session(ctx, { id: "h", channel: "web", now: () => "2026-12-14T09:00" });
    const free = new Set<string>();
    for (const when of ["Tuesday", "Wednesday", "Friday", "Saturday"]) {
      const r = (await s.callTool("find_windows", { when }, when)).result as { free?: { windowStart: string }[] };
      for (const w of r.free ?? []) free.add(w.windowStart);
    }
    for (const g of hard.goals) {
      for (const w of [...(g.expect.booked?.windowStartOneOf ?? []), ...(g.expect.moved?.windowStartOneOf ?? [])]) expect(free.has(w), `${g.id} ${w}`).toBe(true);
      expect(ctx.services.some((x) => !g.expect.booked || x.id === g.expect.booked.serviceId), g.id).toBe(true);
    }
  });

  it("the customer sees the conversation and its persona, and outcomes are scored (G09 hazard)", async () => {
    const customer = new FakeCustomer(["ok I've switched it off, when can someone come?"]);
    const res = await runCase({ makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, provider: quietModel, customer, clock: goals.clock, c: goals.goals.find((g) => g.id === "G09")!, run: 1 });
    expect(res.error).toBeUndefined();
    const sys = String(customer.seen[0]![0]!.content);
    expect(sys).toContain("Petersham");
    expect(String(customer.seen[0]![1]!.content)).toContain("burning smell");
    expect(res.behaviour.find((b) => b.name.includes("emergency: true"))?.passed).toBe(true);
    expect(res.behaviour.find((b) => b.name.includes("got to the end"))?.passed).toBe(true);
    expect(res.simulatedCustomerCostUsd).toBeGreaterThan(0);
  });

  it("a customer who never finishes fails the finished check", async () => {
    const customer = new FakeCustomer(Array(20).fill("hmm what?"));
    const g = { ...goals.goals.find((x) => x.id === "G26")!, maxTurns: 2 };
    const res = await runCase({ makeConnector: () => new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, provider: quietModel, customer, clock: goals.clock, c: g, run: 1 });
    expect(res.behaviour.find((b) => b.name.includes("got to the end"))?.passed).toBe(false);
    expect(res.behaviour.find((b) => b.name.includes("gave the price"))?.passed).toBe(false);
  });
});

describe("paced", () => {
  it("never sends more than the cap in a minute", async () => {
    const { paced } = await import("../src/harness/simulate");
    let calls = 0;
    const p = paced({ ...quietModel, complete: async (m, t) => { calls++; return quietModel.complete(m, t); } }, 3);
    const started = Promise.all([1, 2, 3, 4].map(() => p.complete([], [])));
    await new Promise((r) => setTimeout(r, 50));
    expect(calls).toBe(3);
    void started;
  });
});
