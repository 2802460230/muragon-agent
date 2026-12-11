import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { modelSchema, toolArgs, toolJsonSchemas } from "../src/contracts/tools";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import { OwnerReply } from "../src/engine/owner-chat";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { ProviderError } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { fromPairs } from "../src/engine/tools";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const context = () => loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack);

/** What some hosts read differently. Through OpenRouter, Groq read a free-key object as "no keys allowed". */
function problems(s: unknown, path: string, out: string[] = []): string[] {
  if (Array.isArray(s)) s.forEach((x, i) => problems(x, `${path}[${i}]`, out));
  else if (s && typeof s === "object") {
    const o = s as Record<string, unknown>;
    if ("propertyNames" in o) out.push(`${path}: propertyNames`);
    if ("oneOf" in o) out.push(`${path}: oneOf`);
    if (o.type === "object" && o.additionalProperties !== false) out.push(`${path}: object with free keys`);
    for (const [k, v] of Object.entries(o)) problems(v, `${path}.${k}`, out);
  }
  return out;
}

describe("schemas sent to the model", () => {
  it("use only the plain subset every host reads the same way", () => {
    const all = [...toolJsonSchemas.map((t) => problems(t.function.parameters, t.function.name)), problems(modelSchema(OwnerReply), "OwnerReply")].flat();
    expect(all).toEqual([]);
  });
  it("send answers as {field, value} pairs, and still accept the old object form", () => {
    const params = toolJsonSchemas.find((t) => t.function.name === "get_estimate")!.function.parameters as any;
    expect(params.properties.answers.type).toBe("array");
    const pairs = { serviceId: "x", answers: [{ field: "distance-to-board-m", value: "14" }] };
    expect(toolArgs.get_estimate.parse(pairs).answers).toEqual([{ field: "distance-to-board-m", value: "14" }]);
    expect(toolArgs.get_estimate.parse({ serviceId: "x", answers: { "distance-to-board-m": 14 } }).answers).toEqual([{ field: "distance-to-board-m", value: "14" }]);
    expect(toolArgs.get_estimate.parse({ serviceId: "x", answers: [{ field: "supply-phase", value: 3 }] }).answers[0]!.value).toBe("3");
  });
  it("turn pairs back into typed values using the pack", async () => {
    const ctx = await context();
    expect(fromPairs(ctx, [
      { field: "distance-to-board-m", value: "14" },
      { field: "supply-phase", value: "single" },
      { field: "switchboard-photo", value: "yes" },
      { field: "mobile", value: "0491 570 156" },
    ])).toEqual({ "distance-to-board-m": 14, "supply-phase": "single", "switchboard-photo": true, mobile: "0491 570 156" });
  });
  it("owner chat overrides are a list, and the old object form still applies", () => {
    const list = OwnerReply.parse({ reply: "ok", featureRequests: [], refusals: [], changes: [{ type: "setRule", action: "cancel", when: [{ condition: "insideNotice", level: "never" }] }] });
    const obj = OwnerReply.parse({ reply: "ok", featureRequests: [], refusals: [], changes: [{ type: "setRule", action: "cancel", when: { insideNotice: "never" } }] });
    expect(obj).toEqual(list);
  });
});

describe("the E01 price question with pairs", () => {
  it("prices the EV charger from the customer's answers", async () => {
    const ctx = await context();
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: async () => ({ text: "x" }) });
    const r = await s.callTool("get_estimate", { serviceId: "ev-charger-7kw", answers: [{ field: "supply-phase", value: "single" }, { field: "distance-to-board-m", value: "14" }] }, "1");
    expect(r.ok).toBe(true);
    expect(JSON.stringify(r.result)).toMatch(/1,?600/);
    expect(JSON.stringify(r.result)).toMatch(/2,?370/);
  });
});

/** Plays back fixed model outputs. */
class Fake implements Provider {
  name = "fake";
  model = "fake";
  params = {};
  calls = 0;
  constructor(private replies: ({ text: string } | { tool: [string, unknown] })[]) {}
  async complete(_m: ChatMessage[]): Promise<Completion> {
    const r = this.replies[this.calls++] ?? { text: "Sorry, could you say that again?" };
    const message = "text" in r ? { content: r.text } : { content: null, tool_calls: [{ id: `c${this.calls}`, type: "function" as const, function: { name: r.tool[0], arguments: JSON.stringify(r.tool[1]) } }] };
    return { message, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 };
  }
}

describe("repeated failed calls", () => {
  const empty = { tool: ["get_estimate", { serviceId: "ev-charger-7kw", answers: [] }] as [string, unknown] };

  it("aren't run again; the model is told to ask the customer instead", async () => {
    const ctx = await context();
    const p = new Fake([empty, empty, { text: "Is your supply single or three phase, and how far is the board from where the charger goes?" }]);
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(p) });
    const r = await s.customer("How much for an EV charger?");
    expect(r!.text).toMatch(/single or three phase/);
    expect(s.state.handoff).toBeFalsy();
    expect(p.calls).toBe(3);
  });
  it("hand over after the model keeps repeating, well before the step limit", async () => {
    const ctx = await context();
    const p = new Fake([empty, empty, empty, empty, empty, empty, empty, empty]);
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(p) });
    await s.customer("How much for an EV charger?");
    expect(s.state.handoff).toBeTruthy();
    expect(p.calls).toBe(4); // first call, then 3 repeats
  });
  it("can be run again once a new detail has been saved", async () => {
    const ctx = await context();
    const p = new Fake([
      empty,
      { tool: ["record_details", { fields: [{ field: "supply-phase", value: "single" }, { field: "distance-to-board-m", value: "14" }] }] },
      empty,
      { text: "That'd be about $1,600 to $2,370 for single phase at 14 metres." },
    ]);
    const s = new Session(ctx, { id: "t", channel: "web", now: () => "2026-12-14T09:00", model: modelStep(p) });
    await s.customer("EV charger, single phase, 14 metres from the board. How much?");
    expect(s.state.handoff).toBeFalsy();
    expect(s.state.facts.amounts.has(1600)).toBe(true);
  });
});

describe("provider errors", () => {
  it("retries Groq's tool validation errors that come through OpenRouter", () => {
    expect(new ProviderError(400, 'Upstream error from Groq: Tool call validation failed: parameters for tool record_details did not match schema').retryable).toBe(true);
    expect(new ProviderError(400, "invalid api key").retryable).toBe(false);
  });
});

describe("provider settings", () => {
  it("send OpenRouter's host routing only to OpenRouter", async () => {
    const { providerFromEnv, verifierFromEnv } = await import("../src/engine/provider");
    const or = { LLM_API_KEY: "k", LLM_BASE_URL: "https://openrouter.ai/api/v1", LLM_HOSTS: "groq,cerebras" };
    expect(providerFromEnv(or).params.provider).toEqual({ order: ["groq", "cerebras"], allow_fallbacks: true, data_collection: "deny" });
    expect(verifierFromEnv(or)!.params.provider).toBeDefined();
    const groq = { GROQ_API_KEY: "k", LLM_HOSTS: "groq" };
    expect(providerFromEnv(groq).params.provider).toBeUndefined();
    expect(verifierFromEnv(groq)!.params.provider).toBeUndefined();
  });
});
