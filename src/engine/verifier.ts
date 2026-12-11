import { ProviderError, type ChatMessage, type Provider } from "./provider";

export type Unsupported = { quote: string; why: string };
export type Verdict = { ok: true; unsupported: Unsupported[] } | { ok: false; error: string };

/**
 * A second model reads a draft reply and lists every claim about the business that the
 * evidence does not support. Evidence is only what tools returned and what the business's fixed
 * messages said in this conversation. Catches untrue claims that rule checks cannot, such as
 * "the quote visit is free" for a job that has a visit fee.
 */
export async function verifyClaims(
  provider: Provider,
  input: { businessName: string; draft: string; evidence: string[]; customerSaid: string[]; assistantFacts?: string[]; record?: string },
): Promise<Verdict & { costUsd?: number; inputTokens?: number; outputTokens?: number }> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `You check replies written by an assistant for ${input.businessName} before they are sent to a customer.`,
        `Your job: catch statements a customer would rely on that the business never said. Look only for these kinds of fact about the business: prices, fees and what they include; whether a visit or anything else is free; services offered or not offered; dates, times and availability; policies, warranties, licences and guarantees; promises about what the business will do; and statements that something HAS BEEN DONE (booked, moved, cancelled, a quote accepted, the boss or team asked, a call arranged).`,
        `For anything said to be done, the RECORD is the only evidence: it's the system's own log of what happened in this conversation. If the draft says something was booked, moved, cancelled, accepted, asked or arranged and the RECORD doesn't show it, flag it, whatever the wording ("you're all set", "you're on the schedule", "I've passed it on", "someone will ring you"). Describing a visit the RECORD lists as one they already had is fine. Only a claim that something has already happened needs the RECORD. Offers, questions, and what will happen next ("once you pick a time I'll lock it in", "I'll send it through for you to confirm") are promises, not claims, and need no record.`,
        `Flag a statement only if the EVIDENCE contradicts it, or it adds a specific fact of those kinds that nothing in the EVIDENCE gives.`,
        `Each EVIDENCE line from a tool shows what it was asked and what it returned. A result answers what was asked: a price returned for 4 items is the price for 4 items, a time returned for Tuesday is a Tuesday time.`,
        `These are never flagged: greetings, empathy, questions; anything the customer said themselves, or their details combined with the evidence; the assistant saying what it is, what it can or will do for them (see ASSISTANT FACTS), or offering to book, check, find a time or pass something on; refusals and "we can't"; saying the business doesn't offer something its policies list as work it doesn't do, or something plainly outside its trade (a trade business doesn't sell phones or headphones); general safety advice; rewording the evidence. (Amounts and times are checked separately by code.)`,
        `ASSISTANT FACTS are true by definition.`,
        `Reply with JSON only: {"unsupported": [{"quote": "the exact words from the draft", "why": "what the evidence says instead, or what's missing, in a few words"}]}. Use an empty list if nothing needs flagging.`,
        `Check every part of each sentence against the evidence. If any part conflicts with it (a fee the evidence says doesn't apply, a different price, something free that isn't), flag that sentence even if the rest is right. Only things the evidence is silent on and that a customer wouldn't rely on can be let through.`,
      ].join("\n"),
    },
    {
      role: "user",
      content: `ASSISTANT FACTS:\n${(input.assistantFacts ?? []).join("\n") || "(none)"}\n\nRECORD:\n${input.record ?? "(none)"}\n\nEVIDENCE:\n${input.evidence.map((e, i) => `[${i + 1}] ${e}`).join("\n") || "(none)"}\n\nCUSTOMER SAID:\n${input.customerSaid.join("\n") || "(nothing)"}\n\nDRAFT:\n${input.draft}`,
    },
  ];
  try {
    const c = await completeRetrying(provider, messages);
    const raw = c.message.content ?? "";
    const json = raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1);
    const parsed = JSON.parse(json) as { unsupported?: unknown };
    if (!Array.isArray(parsed.unsupported)) return { ok: false, error: `unexpected verifier output: ${raw.slice(0, 200)}` };
    const items = parsed.unsupported
      .map((u): Unsupported => (typeof u === "string" ? { quote: u, why: "not in the evidence" } : { quote: String((u as Unsupported)?.quote ?? ""), why: String((u as Unsupported)?.why ?? "not in the evidence") }))
      .filter((u) => u.quote.trim());
    return {
      ok: true,
      unsupported: items,
      costUsd: c.costUsd,
      inputTokens: c.usage.inputTokens,
      outputTokens: c.usage.outputTokens,
    };
  } catch (e) {
    return { ok: false, error: String(e) };
  }
}

async function completeRetrying(provider: Provider, messages: ChatMessage[]) {
  for (let i = 0; ; i++) {
    try {
      return await provider.complete(messages, []);
    } catch (e) {
      const wait = e instanceof ProviderError ? e.retryAfterMs : undefined;
      const retryable = !(e instanceof ProviderError) || e.retryable;
      if (!retryable || i >= 4 || (wait ?? 0) > 30_000) throw e;
      await new Promise((r) => setTimeout(r, (wait ?? 1000 * 2 ** i) + 250));
    }
  }
}
