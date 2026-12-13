import { describe, expect, it } from "vitest";
import { FailoverProvider, ProviderError, answeredBy, withFallback, providerFromEnv, type ChatMessage, type Completion, type Provider } from "../src/engine/provider";

const ok = (model: string): Completion => ({ message: { content: model }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 });
class Fake implements Provider {
  name = "fake";
  params = {};
  calls = 0;
  constructor(public model: string, private fail: (n: number) => Error | undefined = () => undefined) {}
  async complete(_m: ChatMessage[]): Promise<Completion> {
    const e = this.fail(++this.calls);
    if (e) throw e;
    return ok(this.model);
  }
}

describe("model failover", () => {
  it("the fallback answers when the primary is rate-limited, times out or errors", async () => {
    for (const err of [new ProviderError(429, "rate limited"), new ProviderError(0, "timeout"), new ProviderError(503, "down")]) {
      const p = new FailoverProvider(new Fake("main", () => err), new Fake("backup"));
      expect((await p.complete([], [])).message.content).toBe("backup");
      expect(answeredBy(p)).toBe("backup");
    }
  });
  it("a bad request isn't retried on the fallback", async () => {
    const backup = new Fake("backup");
    const p = new FailoverProvider(new Fake("main", () => new ProviderError(400, "bad request")), backup);
    await expect(p.complete([], [])).rejects.toThrow(/bad request/);
    expect(backup.calls).toBe(0);
  });
  it("after two failures the primary rests, then gets tried again", async () => {
    let t = 0;
    const main = new Fake("main", (n) => (n <= 2 ? new ProviderError(503, "down") : undefined));
    const p = new FailoverProvider(main, new Fake("backup"), { restMs: 60_000, now: () => t });
    await p.complete([], []);
    await p.complete([], []);
    expect(main.calls).toBe(2);
    await p.complete([], []); // resting: fallback goes first
    expect(main.calls).toBe(2);
    t = 61_000;
    expect((await p.complete([], [])).message.content).toBe("main");
  });
  it("defaults to Haiku on OpenRouter, and none when the seat already is that model or it's turned off", () => {
    const env = { LLM_API_KEY: "x", LLM_BASE_URL: "https://openrouter.ai/api/v1", LLM_MODEL: "z-ai/glm-5.3-flash" };
    const p = withFallback(providerFromEnv(env), "LLM", env);
    expect(p).toBeInstanceOf(FailoverProvider);
    expect((p as FailoverProvider).fallback.model).toBe("anthropic/claude-haiku-5.5");
    expect(withFallback(providerFromEnv({ ...env, LLM_MODEL: "anthropic/claude-haiku-5.5" }), "LLM", env)).not.toBeInstanceOf(FailoverProvider);
    expect(withFallback(providerFromEnv(env), "LLM", { ...env, LLM_FALLBACK_MODEL: "off" })).not.toBeInstanceOf(FailoverProvider);
  });
});
