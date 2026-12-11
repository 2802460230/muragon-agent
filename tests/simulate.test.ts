import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { runCase } from "../src/harness/run";
import { GoalSet } from "../src/harness/simulate";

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
  it("every goal parses and names its situation", () => {
    expect(goals.goals.length).toBeGreaterThanOrEqual(10);
    for (const g of goals.goals) expect(g.start.customer || g.start.trigger).toBeTruthy();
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
