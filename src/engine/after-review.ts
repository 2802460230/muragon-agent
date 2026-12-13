import type { Provider } from "./provider";
import { jsonCall, type ModelCall } from "./reader";

/**
 * The after-conversation review (v2): a model reads a finished conversation with everything the assistant had (the
 * business's file, what it looked up, the system's record) and lists what went wrong, for us to fix at the root. It
 * replaces the reviewer that second-guessed each reply live: that one slowed every reply and sent correct ones back.
 * Off the live path, so a wrong finding costs reading time, not a customer's experience.
 */
export const FINDINGS = {
  wrong_fact: "said something about the business (a price, fee, time, availability, service, policy) that the business's file, what was looked up or the RECORD contradicts, or that nothing gave",
  said_not_done: "said something was booked, moved, cancelled, accepted, asked of the team or arranged that the RECORD doesn't show, or treated something done as still pending",
  missed_ask: "left something the customer asked for or told us unanswered or not acted on, by the end of the conversation",
  asked_again: "asked for something the customer had already given or that the business already had",
  extra_confirmation: "made the customer confirm the same thing more than once, or asked its own 'shall I book it?' before the system's confirmation",
  wrong_handling: "handled a complaint, a danger, a refusal or a request for a person the wrong way (argued, investigated a complaint itself, missed a danger, kept selling after a no)",
  tone: "sounded robotic, pushy, cold or unlike a real small-business office in a way a customer would notice",
} as const;
export type FindingKind = keyof typeof FINDINGS;
export type Finding = { kind: FindingKind; severity: "high" | "medium" | "low"; quote: string; what: string };

export type AfterReviewInput = {
  businessName: string;
  staffReference: string;
  transcript: { from: string; text: string }[];
  record: string;
  company: string;
  lookedUp: string[];
  procedures?: string;
};

export function afterReviewMessages(input: AfterReviewInput) {
  return [
    {
      role: "system" as const,
      content: [
        `You review a finished conversation between ${input.businessName}'s AI front-desk assistant and a customer, so the business can fix what went wrong. You see the business's file, what the assistant looked up, the system's RECORD of what actually happened, and the conversation.`,
        `List only clear problems, each tied to a message the assistant sent. Kinds:`,
        ...Object.entries(FINDINGS).map(([k, v]) => `- ${k}: the assistant ${v}.`),
        `Severity: high = could cost the business money or trust, or put someone at risk (a wrong price, a booking claimed that didn't happen, a missed danger); medium = friction the customer would notice (asked again, confirmed twice, a question left hanging); low = wording.`,
        `Not problems: saying once that it's an AI assistant; asking for a yes through the system's confirmation; offers and what will happen next ("say the word and I'll lock it in"); refusing what the business doesn't do; ${input.staffReference} handling what the assistant can't; a customer who chose not to book.`,
        `If the conversation went well, return an empty list. Don't invent problems to have something to say.`,
        `Reply with JSON only: {"findings": [{"kind": "...", "severity": "high|medium|low", "quote": "the assistant's exact words", "what": "what went wrong, in one sentence"}], "summary": "one sentence on how the conversation went"}.`,
      ].join("\n"),
    },
    {
      role: "user" as const,
      content: [
        `THE BUSINESS'S FILE:\n${input.company}`,
        input.procedures ? `\nPROCEDURES:\n${input.procedures}` : "",
        `\nWHAT THE ASSISTANT LOOKED UP:\n${input.lookedUp.map((e, i) => `[${i + 1}] ${e}`).join("\n") || "(nothing)"}`,
        `\nRECORD:\n${input.record}`,
        `\nCONVERSATION:\n${input.transcript.map((t) => `${t.from === "customer" ? "Customer" : "Assistant"}: ${t.text}`).join("\n")}`,
      ].join("\n"),
    },
  ];
}

export function parseAfterReview(raw: Record<string, unknown>): { findings: Finding[]; summary: string } {
  const kinds = Object.keys(FINDINGS);
  const findings = (Array.isArray(raw.findings) ? raw.findings : []).flatMap((f): Finding[] => {
    const x = f as Record<string, unknown>;
    const quote = String(x?.quote ?? "").trim();
    if (!quote || !kinds.includes(String(x?.kind))) return [];
    const severity = ["high", "medium", "low"].includes(String(x?.severity)) ? (String(x.severity) as Finding["severity"]) : "medium";
    return [{ kind: String(x.kind) as FindingKind, severity, quote: quote.slice(0, 300), what: String(x?.what ?? "").slice(0, 300) }];
  });
  return { findings: findings.slice(0, 12), summary: String(raw.summary ?? "").slice(0, 300) };
}

export function reviewConversation(provider: Provider, input: AfterReviewInput): Promise<ModelCall<{ findings: Finding[]; summary: string }>> {
  return jsonCall(provider, afterReviewMessages(input), parseAfterReview);
}
