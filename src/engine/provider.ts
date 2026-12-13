/** Any OpenAI-compatible chat API (Groq, OpenRouter, Together, OpenAI). Swapping models is a config change. */

export type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type Completion = {
  message: { content: string | null; tool_calls?: ToolCall[] };
  finishReason: string;
  usage: { inputTokens: number; outputTokens: number; cachedInputTokens: number };
  costUsd: number;
  latencyMs: number;
  /** Which host served it, when the API says (OpenRouter does). */
  host?: string;
};

export interface Provider {
  readonly name: string;
  readonly model: string;
  readonly params: Record<string, unknown>;
  complete(messages: ChatMessage[], tools: unknown[]): Promise<Completion>;
}

export type ProviderConfig = {
  name: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** US dollars per million tokens. Cached input is billed at cachedDiscount of the input price. */
  price: { input: number; output: number; cachedDiscount: number };
  params?: Record<string, unknown>;
  timeoutMs?: number;
};

export class OpenAICompatibleProvider implements Provider {
  readonly name: string;
  readonly model: string;
  readonly params: Record<string, unknown>;

  constructor(private cfg: ProviderConfig) {
    this.name = cfg.name;
    this.model = cfg.model;
    this.params = { temperature: 0.3, ...cfg.params };
  }

  async complete(messages: ChatMessage[], tools: unknown[]): Promise<Completion> {
    const started = Date.now();
    const res = await fetch(`${this.cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.cfg.apiKey}` },
      body: JSON.stringify(requestBody(this.model, this.cfg.baseUrl, messages, tools, this.params)),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 30_000),
    });
    if (!res.ok) {
      const text = (await res.text()).slice(0, 500);
      const header = Number(res.headers.get("retry-after"));
      const inBody = text.match(/try again in ([\d.]+)s/i);
      const waitMs = inBody ? Math.ceil(Number(inBody[1]) * 1000) : Number.isFinite(header) && header > 0 ? header * 1000 : undefined;
      throw new ProviderError(res.status, text, waitMs);
    }
    const body = (await res.json()) as {
      choices: { message: { content: string | null; tool_calls?: ToolCall[] }; finish_reason: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; cost?: number };
      provider?: string;
    };
    const choice = body.choices[0];
    if (!choice) throw new ProviderError(0, "no choices in response");
    const inputTokens = body.usage?.prompt_tokens ?? 0;
    const outputTokens = body.usage?.completion_tokens ?? 0;
    const cachedInputTokens = body.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const p = this.cfg.price;
    // OpenRouter reports what it actually charged; otherwise work it out from the configured prices.
    const costUsd = typeof body.usage?.cost === "number" ? body.usage.cost : ((inputTokens - cachedInputTokens) * p.input + cachedInputTokens * p.input * p.cachedDiscount + outputTokens * p.output) / 1_000_000;
    return {
      message: { content: choice.message.content ?? null, ...(choice.message.tool_calls?.length ? { tool_calls: choice.message.tool_calls } : {}) },
      finishReason: choice.finish_reason,
      usage: { inputTokens, outputTokens, cachedInputTokens },
      costUsd,
      latencyMs: Date.now() - started,
      ...(typeof body.provider === "string" && body.provider ? { host: body.provider } : {}),
    };
  }
}

export class ProviderError extends Error {
  constructor(
    readonly status: number,
    detail: string,
    /** How long the provider asked us to wait before retrying, if it said. */
    readonly retryAfterMs?: number,
  ) {
    super(`provider error ${status}: ${detail}`);
  }
  get retryable() {
    // Groq rejects a malformed tool call with 400 (tool_use_failed, or "tool call validation failed" through
    // OpenRouter); asking again usually works.
    return this.status === 0 || this.status === 408 || this.status === 429 || this.status >= 500 || (this.status === 400 && /tool_use_failed|tool call validation failed/i.test(this.message));
  }
}

/** Reads provider settings from environment variables (see .env.example). */
export function providerFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider {
  const apiKey = env.LLM_API_KEY ?? env.GROQ_API_KEY;
  if (!apiKey) throw new Error("Set GROQ_API_KEY (or LLM_API_KEY) in .env");
  const baseUrl = env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1";
  return new OpenAICompatibleProvider({
    name: env.LLM_PROVIDER ?? "groq",
    baseUrl,
    apiKey,
    model: env.LLM_MODEL ?? "openai/gpt-oss-120b",
    price: {
      // Groq's gpt-oss-120b prices from 1 Dec 2026.
      input: Number(env.LLM_PRICE_INPUT ?? 0.33),
      output: Number(env.LLM_PRICE_OUTPUT ?? 0.71),
      cachedDiscount: Number(env.LLM_PRICE_CACHED_FACTOR ?? 0.5),
    },
    params: { ...(env.LLM_REASONING_EFFORT ? { reasoning_effort: env.LLM_REASONING_EFFORT } : {}), ...routing(baseUrl, hostsFor(env.LLM_MODEL ?? "openai/gpt-oss-120b", undefined, env)) },
  });
}

/**
 * OpenRouter only: which hosts to use, in order (e.g. "groq,cerebras"), never hosts that keep or train on data.
 * Without it OpenRouter picks the cheapest host, which can be much slower. `sort` ("latency" or "throughput") asks
 * OpenRouter for the fastest no-training host it has measured instead: same model, different host.
 */
function routing(baseUrl: string, hosts: string | undefined, sort?: string): Record<string, unknown> {
  // Other APIs (Groq direct, OpenAI) don't know this field and may reject the request.
  if (!/openrouter\.ai/i.test(baseUrl)) return {};
  // Customer messages never go to a host that keeps or trains on data, whichever model or host is used.
  // usage.include asks OpenRouter to report the actual charge, so costs are measured, not estimated.
  const order = (hosts ?? "").split(",").map((h) => h.trim()).filter(Boolean);
  const by = hostSort(sort);
  return { provider: { ...(order.length ? { order, allow_fallbacks: true } : {}), ...(by ? { sort: by } : {}), data_collection: "deny" }, usage: { include: true } };
}

/** A *_SORT setting: "latency", "throughput" or "price"; anything else is ignored. */
export function hostSort(v: string | undefined): "latency" | "throughput" | "price" | undefined {
  const s = (v ?? "").trim().toLowerCase();
  return s === "latency" || s === "throughput" || s === "price" ? s : undefined;
}

/**
 * Which hosts a role asks OpenRouter for: its own list if set; otherwise the main list (LLM_HOSTS), which was picked
 * for gpt-oss (Groq, Cerebras), but only for gpt-oss models. Any other model goes to whichever no-training host serves it.
 */
function hostsFor(model: string, own: string | undefined, env: NodeJS.ProcessEnv): string | undefined {
  if (own !== undefined) return own;
  return /gpt-oss/i.test(model) ? env.LLM_HOSTS : undefined;
}

/**
 * The same settings for any model: gpt-oss takes reasoning_effort (proven on Groq and Cerebras); every other model on
 * OpenRouter takes its unified "reasoning" field. Anthropic models get a cache mark on the system prompt, so the long,
 * unchanging part of every call is billed at the cache price.
 */
export function requestBody(model: string, baseUrl: string, messages: ChatMessage[], tools: unknown[], params: Record<string, unknown>): Record<string, unknown> {
  const p = { ...params };
  const openRouter = /openrouter\.ai/i.test(baseUrl);
  if (openRouter && p.reasoning_effort !== undefined && !/gpt-oss/i.test(model)) {
    p.reasoning = { effort: p.reasoning_effort };
    delete p.reasoning_effort;
    // Anthropic models only reason at the default temperature.
    if (/^anthropic\//.test(model)) delete p.temperature;
  }
  const cached = openRouter && /^anthropic\//.test(model)
    ? messages.map((m, i) => (i === 0 && m.role === "system" ? { role: "system", content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] } : m))
    : messages;
  return { model, messages: cached, ...(tools.length ? { tools, tool_choice: "auto" } : {}), ...p };
}

/** The claim checker: a smaller model on the same API unless VERIFIER_* overrides it. VERIFIER_MODEL=off disables it. */
export function verifierFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | undefined {
  if ((env.VERIFIER_MODEL ?? "").toLowerCase() === "off") return undefined;
  const apiKey = env.VERIFIER_API_KEY ?? env.LLM_API_KEY ?? env.GROQ_API_KEY;
  if (!apiKey) return undefined;
  const baseUrl = env.VERIFIER_BASE_URL ?? env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1";
  return new OpenAICompatibleProvider({
    name: env.VERIFIER_PROVIDER ?? env.LLM_PROVIDER ?? "groq",
    baseUrl,
    apiKey,
    model: env.VERIFIER_MODEL || "openai/gpt-oss-20b",
    price: { input: Number(env.VERIFIER_PRICE_INPUT ?? 0.17), output: Number(env.VERIFIER_PRICE_OUTPUT ?? 0.36), cachedDiscount: 0.5 },
    params: { temperature: 0, response_format: { type: "json_object" }, reasoning_effort: env.VERIFIER_REASONING_EFFORT ?? "low", ...routing(baseUrl, hostsFor(env.VERIFIER_MODEL || "openai/gpt-oss-20b", env.VERIFIER_HOSTS, env), env.VERIFIER_SORT) },
  });
}

/**
 * A judging model with its own settings: the reply reviewer (REVIEWER_*) or the test grader (GRADER_*).
 * PREFIX_MODEL picks it ("off" or unset disables it); key, URL and hosts default to the main model's.
 * PREFIX_PRICE_INPUT and PREFIX_PRICE_OUTPUT are only a fallback: OpenRouter reports the real cost.
 */
export function judgeFromEnv(prefix: "REVIEWER" | "QUICK_REVIEWER" | "GRADER", env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | undefined {
  const model = env[`${prefix}_MODEL`];
  if (!model || model.toLowerCase() === "off") return undefined;
  const apiKey = env[`${prefix}_API_KEY`] ?? env.LLM_API_KEY ?? env.GROQ_API_KEY;
  if (!apiKey) return undefined;
  const baseUrl = env[`${prefix}_BASE_URL`] ?? env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1";
  const effort = env[`${prefix}_REASONING_EFFORT`];
  return new OpenAICompatibleProvider({
    name: env[`${prefix}_PROVIDER`] ?? env.LLM_PROVIDER ?? "groq",
    baseUrl,
    apiKey,
    model,
    price: { input: Number(env[`${prefix}_PRICE_INPUT`] ?? 1), output: Number(env[`${prefix}_PRICE_OUTPUT`] ?? 3), cachedDiscount: 0.5 },
    // Reviewers sit in front of a customer reply, so they get a hard time limit; the grader only runs in tests.
    timeoutMs: Number(env[`${prefix}_TIMEOUT_MS`] ?? (prefix === "GRADER" ? 120_000 : prefix === "QUICK_REVIEWER" ? 4_000 : 8_000)),
    params: { temperature: 0, ...(effort ? { reasoning_effort: effort } : {}), ...routing(baseUrl, hostsFor(model, env[`${prefix}_HOSTS`], env), env[`${prefix}_SORT`]) },
  });
}

/** The quick first-stage reviewers: QUICK_REVIEWER_MODEL can list several, comma-separated; they run side by side. */
export function quickReviewersFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider[] {
  return (env.QUICK_REVIEWER_MODEL ?? "")
    .split(",")
    .map((m) => m.trim())
    .filter((m) => m && m.toLowerCase() !== "off")
    .flatMap((m) => judgeFromEnv("QUICK_REVIEWER", { ...env, QUICK_REVIEWER_MODEL: m }) ?? []);
}

/**
 * The voice stage (Loop writer). WRITER_MODEL picks the model; "off" turns it off. Unset, it uses the main model with
 * light reasoning and a little warmth in sampling, since its job is wording, not decisions. WRITER_REASONING_EFFORT and
 * WRITER_TEMPERATURE adjust it; key, URL and hosts default to the main model's.
 */
export function writerFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | undefined {
  if ((env.WRITER_MODEL ?? "").toLowerCase() === "off") return undefined;
  const apiKey = env.WRITER_API_KEY ?? env.LLM_API_KEY ?? env.GROQ_API_KEY;
  if (!apiKey) return undefined;
  const baseUrl = env.WRITER_BASE_URL ?? env.LLM_BASE_URL ?? "https://api.groq.com/openai/v1";
  return new OpenAICompatibleProvider({
    name: env.WRITER_PROVIDER ?? env.LLM_PROVIDER ?? "groq",
    baseUrl,
    apiKey,
    model: env.WRITER_MODEL || env.LLM_MODEL || "openai/gpt-oss-120b",
    price: { input: Number(env.WRITER_PRICE_INPUT ?? env.LLM_PRICE_INPUT ?? 0.33), output: Number(env.WRITER_PRICE_OUTPUT ?? env.LLM_PRICE_OUTPUT ?? 0.71), cachedDiscount: 0.5 },
    // It sits in front of every reply: a slow or stuck writer is skipped, not waited on.
    timeoutMs: Number(env.WRITER_TIMEOUT_MS ?? 6_000),
    params: { temperature: Number(env.WRITER_TEMPERATURE ?? 0.6), reasoning_effort: env.WRITER_REASONING_EFFORT ?? "low", ...routing(baseUrl, hostsFor(env.WRITER_MODEL || env.LLM_MODEL || "openai/gpt-oss-120b", env.WRITER_HOSTS, env)) },
  });
}

/**
 * The main model with another model id, for comparing models: "anthropic/claude-haiku-5.5" or
 * "openai/gpt-oss-120b@high" (a reasoning level after "@"). Key, URL and hosts come from the main model's settings;
 * hosts only apply to gpt-oss models (they're picked for gpt-oss); others use any no-training host.
 */
export function providerFor(spec: string, env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider {
  const [model, effort] = spec.split("@");
  const own = /gpt-oss/i.test(model!);
  return providerFromEnv({ ...env, LLM_MODEL: model!, LLM_REASONING_EFFORT: effort ?? (own ? env.LLM_REASONING_EFFORT ?? "" : "") });
}

/**
 * Two models for one seat: the primary answers unless it errors, times out or is rate-limited, then the fallback
 * answers that same call. After two failures in a row the primary rests for a minute (the fallback goes first), then
 * gets tried again. Errors that asking again can't fix (a bad request) are thrown, not passed to the fallback.
 * `lastModel` says which model answered the latest call, so a checker never checks its own model's work.
 */
export class FailoverProvider implements Provider {
  readonly name: string;
  readonly model: string;
  readonly params: Record<string, unknown>;
  lastModel: string;
  private failures = 0;
  private restUntil = 0;

  constructor(
    readonly primary: Provider,
    readonly fallback: Provider,
    private opts: { restMs?: number; now?: () => number } = {},
  ) {
    this.name = primary.name;
    this.model = primary.model;
    this.params = primary.params;
    this.lastModel = primary.model;
  }

  async complete(messages: ChatMessage[], tools: unknown[]): Promise<Completion> {
    const now = this.opts.now ?? Date.now;
    const order = now() < this.restUntil ? [this.fallback, this.primary] : [this.primary, this.fallback];
    let last: unknown;
    for (const p of order) {
      try {
        const c = await p.complete(messages, tools);
        if (p === this.primary) this.failures = 0;
        this.lastModel = p.model;
        return c;
      } catch (e) {
        last = e;
        if (e instanceof ProviderError && !e.retryable) throw e;
        if (p === this.primary && ++this.failures >= 2) this.restUntil = now() + (this.opts.restMs ?? 60_000);
      }
    }
    throw last instanceof ProviderError ? last : new ProviderError(0, String(last));
  }
}

/** The fallback model for a seat: PREFIX_FALLBACK_MODEL ("off" for none). On OpenRouter it defaults to Claude Haiku 5.5. */
export function withFallback<P extends OpenAICompatibleProvider>(primary: P, prefix: "LLM" | "VERIFIER" | "READER" | "REVIEWER", env: NodeJS.ProcessEnv = process.env): Provider {
  const spec = env[`${prefix}_FALLBACK_MODEL`];
  const base = env[`${prefix === "LLM" ? "LLM" : prefix}_BASE_URL`] ?? env.LLM_BASE_URL ?? "";
  const model = spec ?? (/openrouter\.ai/i.test(base) ? "anthropic/claude-haiku-5.5" : "");
  if (!model || model.toLowerCase() === "off" || model === primary.model) return primary;
  const [id, effort] = model.split("@");
  const fb = new OpenAICompatibleProvider({
    name: primary.name,
    baseUrl: base,
    apiKey: env[`${prefix}_API_KEY`] ?? env.LLM_API_KEY ?? env.GROQ_API_KEY ?? "",
    model: id!,
    price: { input: 1, output: 5, cachedDiscount: 0.1 },
    params: { ...primary.params, ...(effort ? { reasoning_effort: effort } : {}), ...routing(base, hostsFor(id!, undefined, env)) },
  });
  return new FailoverProvider(primary, fb);
}

/** The model that answered a seat's latest call (the fallback's, if it stepped in). */
export const answeredBy = (p: Provider): string => (p instanceof FailoverProvider ? p.lastModel : p.model);

/**
 * A second fact-checker that runs beside the first (SECOND_VERIFIER_MODEL, e.g. anthropic/claude-haiku-5.5; unset or
 * "off" for none). Different models miss different things (11 Dec checker comparison): either one can flag a claim.
 */
/**
 * The yes-check model (CONFIRM_MODEL): decides whether a reply that isn't a plain "yes" agrees to the pending proposal.
 * Unset, the fact-checker's model does it. 13 Dec live check: both gpt-oss-20b and qwen4-35b-a3b let no false yes
 * through the gate; on its own Qwen had none either, 20b had 3 (on a time the code checks first).
 */
export function confirmerFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | undefined {
  const model = env.CONFIRM_MODEL;
  if (!model || model.toLowerCase() === "off") return undefined;
  return verifierFromEnv({ ...env, VERIFIER_MODEL: model, VERIFIER_HOSTS: env.CONFIRM_HOSTS, VERIFIER_SORT: env.CONFIRM_SORT, VERIFIER_REASONING_EFFORT: env.CONFIRM_REASONING_EFFORT ?? "low" });
}

export function secondVerifierFromEnv(env: NodeJS.ProcessEnv = process.env): OpenAICompatibleProvider | undefined {
  const model = env.SECOND_VERIFIER_MODEL;
  if (!model || model.toLowerCase() === "off") return undefined;
  return verifierFromEnv({ ...env, VERIFIER_MODEL: model, VERIFIER_HOSTS: env.SECOND_VERIFIER_HOSTS ?? "", VERIFIER_SORT: env.SECOND_VERIFIER_SORT, VERIFIER_REASONING_EFFORT: env.SECOND_VERIFIER_REASONING_EFFORT ?? "low" });
}

/**
 * v2's per-message readers: the reader (READER_MODEL), the hazard check (HAZARD_MODEL) and the input check
 * (INPUT_MODEL). On when ENGINE=v2 or READER_MODEL is set; any of them can be "off". Defaults are the 13 Dec live
 * results: qwen4-35b-a3b reads (96.9% of details right, no false yes; gpt-oss-20b 94.3% and 3 false yeses), gpt-oss-20b
 * checks hazards and input (no mistakes for either model; 20b is twice as fast). Same key, URL and JSON settings as the
 * fact-checker; failures are non-fatal (the turn goes on without them).
 */
export function readersFromEnv(env: NodeJS.ProcessEnv = process.env): { reader?: Provider; hazardChecker?: Provider; inputChecker?: Provider } {
  if (env.ENGINE !== "v2" && !env.READER_MODEL) return {};
  const make = (prefix: "READER" | "HAZARD" | "INPUT", fallback: string) => {
    const model = env[`${prefix}_MODEL`] || fallback;
    if (model.toLowerCase() === "off") return undefined;
    return verifierFromEnv({ ...env, VERIFIER_MODEL: model, VERIFIER_HOSTS: env[`${prefix}_HOSTS`], VERIFIER_SORT: env[`${prefix}_SORT`], VERIFIER_REASONING_EFFORT: env[`${prefix}_REASONING_EFFORT`] ?? "low" });
  };
  const reader = make("READER", "qwen/qwen4-35b-a3b"), hazardChecker = make("HAZARD", "openai/gpt-oss-20b"), inputChecker = make("INPUT", "openai/gpt-oss-20b");
  return { ...(reader ? { reader } : {}), ...(hazardChecker ? { hazardChecker } : {}), ...(inputChecker ? { inputChecker } : {}) };
}
