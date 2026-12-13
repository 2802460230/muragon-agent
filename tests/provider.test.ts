import { afterEach, describe, expect, it, vi } from "vitest";
import { judgeFromEnv, OpenAICompatibleProvider, providerFor, readersFromEnv, requestBody } from "../src/engine/provider";
import { replyLatencies } from "../src/harness/run";
import { judgeVoice } from "../src/harness/grader";
import type { TraceEvent } from "../src/contracts/trace";

const OR = "https://openrouter.ai/api/v1";
const msgs = [{ role: "system" as const, content: "You are the front desk." }, { role: "user" as const, content: "hi" }];

describe("requests to any model", () => {
  it("never let OpenRouter use a host that keeps data, whether or not hosts are picked", () => {
    const a = providerFor("anthropic/claude-haiku-5.5", { LLM_API_KEY: "k", LLM_BASE_URL: OR, LLM_HOSTS: "groq,cerebras" });
    expect(a.params.provider).toEqual({ data_collection: "deny" }); // gpt-oss hosts aren't forced on other models
    const b = providerFor("openai/gpt-oss-120b", { LLM_API_KEY: "k", LLM_BASE_URL: OR, LLM_HOSTS: "groq,cerebras" });
    expect(b.params.provider).toEqual({ order: ["groq", "cerebras"], allow_fallbacks: true, data_collection: "deny" });
  });
  it("gpt-oss keeps reasoning_effort; other models get the unified reasoning field; Anthropic caches the system prompt", () => {
    const oss = requestBody("openai/gpt-oss-120b", OR, msgs, [], { reasoning_effort: "high", temperature: 0 });
    expect(oss).toMatchObject({ reasoning_effort: "high", temperature: 0 });
    const claude = requestBody("anthropic/claude-sonnet-5.5", OR, msgs, [], { reasoning_effort: "low", temperature: 0.3 });
    expect(claude).toMatchObject({ reasoning: { effort: "low" } });
    expect(claude).not.toHaveProperty("temperature");
    expect((claude.messages as { content: unknown }[])[0]!.content).toEqual([{ type: "text", text: "You are the front desk.", cache_control: { type: "ephemeral" } }]);
    const luna = requestBody("openai/gpt-6-luna", OR, msgs, [], { temperature: 0.3 });
    expect((luna.messages as { content: unknown }[])[0]!.content).toBe("You are the front desk.");
  });
});

describe("faster host, same model (13 Dec: the reader held up every turn, median 1.41 s)", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("READER_SORT asks OpenRouter for its fastest no-training host; the model and the other seats don't change", () => {
    const r = readersFromEnv({ ENGINE: "v2", LLM_API_KEY: "k", LLM_BASE_URL: OR, READER_SORT: "throughput" });
    expect(r.reader!.model).toBe("qwen/qwen4-35b-a3b");
    expect(r.reader!.params.provider).toEqual({ sort: "throughput", data_collection: "deny" });
    expect(r.hazardChecker!.params.provider).not.toHaveProperty("sort");
  });
  it("REVIEWER_SORT works the same for the reviewer; an unknown value is ignored, never sent", () => {
    const a = judgeFromEnv("REVIEWER", { LLM_API_KEY: "k", LLM_BASE_URL: OR, REVIEWER_MODEL: "openai/gpt-oss-120b", REVIEWER_HOSTS: "", REVIEWER_SORT: "Latency" });
    expect(a!.params.provider).toEqual({ sort: "latency", data_collection: "deny" });
    const b = judgeFromEnv("REVIEWER", { LLM_API_KEY: "k", LLM_BASE_URL: OR, REVIEWER_MODEL: "openai/gpt-oss-120b", REVIEWER_HOSTS: "", REVIEWER_SORT: "fastest" });
    expect(b!.params.provider).toEqual({ data_collection: "deny" });
  });
  it("records which host answered, when the API says", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ provider: "Cerebras", choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 })));
    const p = new OpenAICompatibleProvider({ name: "openrouter", baseUrl: OR, apiKey: "k", model: "m", price: { input: 0, output: 0, cachedDiscount: 0 } });
    expect((await p.complete(msgs, [])).host).toBe("Cerebras");
  });
});

describe("bake-off measures", () => {
  it("reply time runs from the customer's message to the reply", () => {
    const ev = [
      { kind: "customer_message", ts: "2026-12-11T00:00:00.000Z" },
      { kind: "tool_call", ts: "2026-12-11T00:00:01.000Z" },
      { kind: "agent_reply", ts: "2026-12-11T00:00:03.500Z" },
      { kind: "customer_message", ts: "2026-12-11T00:01:00.000Z" },
      { kind: "agent_reply", ts: "2026-12-11T00:01:02.000Z" },
    ] as unknown as TraceEvent[];
    expect(replyLatencies(ev)).toEqual([3500, 2000]);
  });
  it("the voice judge's scores are read and averaged, and kept within 1 to 5", async () => {
    const judge = { name: "j", model: "j", params: {}, complete: async () => ({ message: { content: '{"human": 4, "makesYouWantToBuy": 5, "clear": 9, "note": "Vary the openings."}' }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 }) };
    const v = await judgeVoice(judge, { businessName: "X", transcript: [{ from: "customer", text: "hi" }, { from: "agent", text: "Hey!" }] });
    expect(v).toMatchObject({ human: 4, makesYouWantToBuy: 5, clear: 5, overall: 4.7, note: "Vary the openings." });
  });
});
