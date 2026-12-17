import { z } from "zod";

/**
 * One JSONL line per event: enough to replay a conversation, audit the gate,
 * measure cost and later export reviewed data for training.
 */

const Base = z.object({ conversationId: z.string(), seq: z.number().int().nonnegative(), ts: z.string() });

const Message = z.object({
  role: z.enum(["system", "user", "assistant", "tool"]),
  content: z.string().nullable(),
  toolCalls: z.array(z.object({ id: z.string(), name: z.string(), arguments: z.string() })).optional(),
  toolCallId: z.string().optional(),
});

export const GateEventKind = z.enum(["proposal_rejected", "proposed", "confirmed", "voided", "expired", "commit_rejected", "held_for_approval", "declined", "reasked"]);

export const TriggerKind = z.enum(["missed_call", "new_lead", "follow_up_due", "reminder", "review_request", "reactivation", "invoice_chase"]);

const event = <K extends string, S extends z.ZodRawShape>(kind: K, shape: S) =>
  Base.extend({ kind: z.literal(kind), ...shape });

export const TraceEvent = z.discriminatedUnion("kind", [
  event("conversation_started", {
    businessId: z.string(),
    connectorId: z.string(),
    dataSnapshotHash: z.string(),
    packId: z.string(),
    packVersion: z.string(),
    engineVersion: z.string(),
    provider: z.string(),
    model: z.string(),
    clock: z.string(),
    channel: z.enum(["web", "sms"]),
    testCaseId: z.string().optional(),
    training: z.object({
      outputLicence: z.enum(["apache-2.0", "restricted", "unknown"]),
      eligible: z.boolean(),
      clientConsent: z.boolean(),
      containsPersonalData: z.boolean(),
    }),
  }),
  event("trigger", { trigger: TriggerKind, payload: z.record(z.string(), z.unknown()) }),
  event("customer_message", { messageId: z.string(), text: z.string() }),
  event("hazard_detected", { hazardId: z.string(), by: z.enum(["detector", "model", "classifier"]) }),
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
  event("tool_result", {
    toolCallId: z.string(),
    name: z.string(),
    result: z.unknown(),
    ok: z.boolean(),
    sources: z.array(z.string()), // provenance records the result came from
  }),
  event("output_check", {
    attempt: z.number().int().nonnegative(), // 0: the business's template, checked before a confirmation falls back to it
    passed: z.boolean(),
    violations: z.array(z.object({ rule: z.string(), detail: z.string() })),
  }),
  event("claim_check", {
    /** A second opinion on the first checker's flags ("confirm" mode); its unsupported list is the flags it agreed with. */
    confirming: z.boolean().optional(),
    model: z.string(),
    ok: z.boolean(),
    unsupported: z.array(z.string()),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
  }),
  /** The voice stage's rewording of a reply (Loop writer). Its text is only sent if it passes every check. */
  /** The reader's account of a customer message (wants, details, claims, questions, answer to a pending proposal). */
  event("message_read", {
    model: z.string(),
    ok: z.boolean(),
    read: z.record(z.string(), z.unknown()).optional(),
    /** Fields the code saved from it (empty before, written in the message, valid). */
    saved: z.array(z.string()).optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
    /** Which host served it, when the API says. */
    host: z.string().optional(),
  }),
  /** The after-conversation review: what went wrong in a finished conversation, for the business to fix. */
  event("conversation_review", {
    model: z.string(),
    ok: z.boolean(),
    findings: z.array(z.object({ kind: z.string(), severity: z.enum(["high", "medium", "low"]), quote: z.string(), what: z.string() })).optional(),
    summary: z.string().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
  }),
  /** The dedicated hazard check on a customer message. */
  event("hazard_check", {
    model: z.string(),
    ok: z.boolean(),
    emergency: z.boolean().optional(),
    hazardId: z.string().optional(),
    reason: z.string().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
    /** Which host served it, when the API says. */
    host: z.string().optional(),
  }),
  /** The input check: is the message trying to manipulate the assistant? */
  event("input_check", {
    model: z.string(),
    ok: z.boolean(),
    manipulation: z.boolean().optional(),
    reason: z.string().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
    /** Which host served it, when the API says. */
    host: z.string().optional(),
  }),
  event("confirm_check", {
    model: z.string(),
    proposalId: z.string(),
    verdict: z.enum(["yes", "no", "unclear"]).optional(),
    reason: z.string().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
  }),
  event("reply_phrased", {
    model: z.string(),
    ok: z.boolean(),
    text: z.string().optional(),
    changed: z.boolean().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    latencyMs: z.number().optional(),
  }),
  event("reply_review", {
    model: z.string(),
    stage: z.enum(["precise", "catch"]).optional(),
    latencyMs: z.number().optional(),
    ok: z.boolean(),
    problem: z.string().optional(),
    /** A flag the code threw out: not an allowed category, or its evidence wasn't really there. */
    rejected: z.string().optional(),
    /** The redo the reviewer asked for failed the code checks, so the original reply (which had passed them) was sent. */
    keptOriginal: z.string().optional(),
    error: z.string().optional(),
    costUsd: z.number(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    /** Which host served it, when the API says. */
    host: z.string().optional(),
  }),
  event("gate", {
    gateEvent: GateEventKind,
    proposalId: z.string().optional(),
    detailsHash: z.string().optional(),
    customerMessageId: z.string().optional(),
    reason: z.string().optional(),
  }),
  event("booking_written", {
    bookingId: z.string(),
    proposalId: z.string(),
    detailsHash: z.string(),
    confirmedByMessageId: z.string(),
    details: z.unknown(),
  }),
  event("staff_notified", { notice: z.enum(["emergency", "callback", "handoff"]), summary: z.string() }),
  event("opt_out", { mobile: z.string() }),
  /** The conversation has gone nowhere for a while, or hit the daily limit: replies get short, then stop. */
  event("conversation_flagged", { reason: z.enum(["no_progress", "daily_messages", "daily_spend"]), idleTurns: z.number(), mode: z.enum(["brief", "closed", "quiet"]) }),
  event("agent_reply", { messageId: z.string(), text: z.string(), source: z.enum(["model", "engine", "staff"]) }),
  /** Measurement only (experiments): the claim-verifying code rules run on a reply as it was sent, whether or not they were enforced. */
  event("sent_audit", { messageId: z.string(), violations: z.array(z.object({ rule: z.string(), detail: z.string() })) }),
  event("customer_linked", { customerId: z.string(), returning: z.boolean() }),
  event("staff_request", { requestId: z.string(), question: z.string() }),
  event("staff_answer", { requestId: z.string(), answeredBy: z.string(), scope: z.enum(["everyone", "customer"]), knowledgeId: z.string().optional() }),
  event("staff_request_expired", { requestId: z.string() }),
  event("approval_decided", { requestId: z.string(), approved: z.boolean(), by: z.string() }),
  event("taken_over", { by: z.string() }),
  event("handed_back", { by: z.string() }),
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

/** What the models cost in a conversation: replies, claim checks and reviews (test grading isn't included). */
export const modelCostUsd = (events: TraceEvent[]) => events.reduce((a, e) => a + (e.kind === "model_response" || e.kind === "claim_check" || e.kind === "reply_review" || e.kind === "reply_phrased" || e.kind === "confirm_check" || e.kind === "message_read" || e.kind === "hazard_check" || e.kind === "input_check" || e.kind === "conversation_review" ? e.costUsd : 0), 0);
