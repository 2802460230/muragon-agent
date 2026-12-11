import { z } from "zod";

/**
 * One JSONL line per event. Enough to replay a conversation, audit the gate,
 * measure cost and later export reviewed data for training.
 */

const Base = z.object({
  conversationId: z.string(),
  seq: z.number().int().nonnegative(),
  ts: z.string(), // real wall-clock time, even when the conversation clock is frozen
});

const Message = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().nullable(),
  toolCalls: z.array(z.object({ id: z.string(), name: z.string(), arguments: z.string() })).optional(),
  toolCallId: z.string().optional(),
});

export const GateEventKind = z.enum([
  "proposal_rejected", // details failed validation, nothing shown to the customer
  "proposed",
  "confirmed",
  "voided", // the next customer message was not a clear yes
  "expired",
  "commit_rejected", // the date was lost between proposal and confirmation
]);

const event = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  Base.extend({ kind: z.literal(kind), ...shape });

export const TraceEvent = z.discriminatedUnion("kind", [
  event("conversation_started", {
    configId: z.string(),
    configVersion: z.string(),
    configHash: z.string(),
    engineVersion: z.string(),
    provider: z.string(),
    model: z.string(),
    clock: z.string(),
    channel: z.string(),
    testCaseId: z.string().optional(),
    // Training eligibility is recorded when the data is created, not guessed later.
    training: z.object({
      outputLicence: z.enum(["apache-2.0", "restricted", "unknown"]),
      eligible: z.boolean(),
      clientConsent: z.boolean(),
      containsPersonalData: z.boolean(),
    }),
  }),
  event("customer_message", { messageId: z.string(), text: z.string() }),
  event("model_request", {
    attempt: z.number().int().positive(),
    messages: z.array(Message),
    tools: z.array(z.unknown()),
    params: z.record(z.string(), z.unknown()),
  }),
  event("model_response", {
    attempt: z.number().int().positive(),
    message: Message,
    finishReason: z.string(),
    usage: z.object({ inputTokens: z.number(), outputTokens: z.number(), cachedInputTokens: z.number() }),
    costUsd: z.number(),
    latencyMs: z.number(),
  }),
  event("tool_call", { toolCallId: z.string(), name: z.string(), arguments: z.unknown(), valid: z.boolean() }),
  event("tool_result", { toolCallId: z.string(), name: z.string(), result: z.unknown(), ok: z.boolean() }),
  event("output_check", {
    attempt: z.number().int().positive(),
    passed: z.boolean(),
    violations: z.array(z.object({ rule: z.string(), detail: z.string() })),
  }),
  event("gate", {
    gateEvent: GateEventKind,
    proposalId: z.string().optional(),
    detailsHash: z.string().optional(),
    customerMessageId: z.string().optional(),
    reason: z.string().optional(),
  }),
  event("hold_written", {
    holdId: z.string(),
    proposalId: z.string(),
    detailsHash: z.string(),
    confirmedByMessageId: z.string(),
    details: z.unknown(),
  }),
  event("handoff", { reason: z.string(), summary: z.string() }),
  event("agent_reply", { messageId: z.string(), text: z.string(), source: z.enum(["model", "engine"]) }),
  event("error", { where: z.string(), message: z.string(), recovered: z.boolean() }),
  event("review", {
    verdict: z.enum(["good", "bad", "corrected"]),
    agentMessageId: z.string(),
    correctedReply: z.string().optional(),
    reviewer: z.string(),
    note: z.string().optional(),
  }),
  event("conversation_ended", {
    reason: z.string(),
    totals: z.object({ inputTokens: z.number(), outputTokens: z.number(), costUsd: z.number(), turns: z.number() }),
  }),
]);

export type TraceEvent = z.infer<typeof TraceEvent>;
