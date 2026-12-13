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

/**
 * A second opinion on another checker's flags: for each flagged part, does the evidence really contradict it, or does
 * it really add a business fact nothing gives? A reply is only sent back when both checkers agree. On 13 Dec about 24
 * of 27 live flags from one checker were wrong (offers like "just say the word and I'll lock it in" read as claiming a
 * booking; "Friday 9am is free" flagged over a fee), and each wrong flag cost a rewrite and changed a correct reply.
 * Errors here keep the first checker's flags (the safe side).
 */
export async function confirmFlags(
  provider: Provider,
  input: { businessName: string; draft: string; evidence: string[]; customerSaid: string[]; assistantFacts?: string[]; record?: string },
  flags: Unsupported[],
): Promise<{ ok: true; agreed: Unsupported[]; costUsd?: number; inputTokens?: number; outputTokens?: number } | { ok: false; error: string }> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `Another checker read a reply an assistant wrote for ${input.businessName} and flagged parts of it as not supported by the business's evidence. You give a second opinion on each flag, so a correct reply isn't changed for nothing.`,
        `Agree only if, for that exact part: the EVIDENCE contradicts it; or it states a specific business fact (a price, a fee, what's included, something free, a service, availability, a policy, a promise) that nothing in the EVIDENCE gives; or it says something HAS ALREADY BEEN DONE (booked, moved, cancelled, accepted, asked, arranged) that the RECORD doesn't show.`,
        `Disagree when it's an offer, a question, a condition or what will happen next ("say the word and I'll lock it in", "so we'd move it to Friday, does that work?", "I can ask the boss"); when it repeats or rewords the EVIDENCE, the RECORD or what the customer said; when it says something isn't done or isn't so; when the flag's reason is about something the part doesn't say; or when ASSISTANT FACTS cover it.`,
        `Reply with JSON only: {"verdicts": [{"quote": "the flagged words", "agree": true or false, "why": "a few words"}]}, one per flag, in order.`,
      ].join("\n"),
    },
    {
      role: "user",
      content: `ASSISTANT FACTS:\n${(input.assistantFacts ?? []).join("\n") || "(none)"}\n\nRECORD:\n${input.record ?? "(none)"}\n\nEVIDENCE:\n${input.evidence.map((e, i) => `[${i + 1}] ${e}`).join("\n") || "(none)"}\n\nCUSTOMER SAID:\n${input.customerSaid.join("\n") || "(nothing)"}\n\nREPLY:\n${input.draft}\n\nFLAGS TO JUDGE:\n${flags.map((f, i) => `${i + 1}. "${f.quote}" (flagged because: ${f.why})`).join("\n")}`,
    },
  ];
  try {
    const c = await completeRetrying(provider, messages);
    const raw = c.message.content ?? "";
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { verdicts?: unknown };
    if (!Array.isArray(parsed.verdicts)) return { ok: false, error: `unexpected output: ${raw.slice(0, 200)}` };
    const v = parsed.verdicts as { quote?: unknown; agree?: unknown }[];
    // By position, falling back to the quote: a verdict that isn't a clear "no" keeps the flag.
    const agreed = flags.filter((f, i) => {
      const x = v.find((y) => String(y?.quote ?? "").trim() === f.quote.trim()) ?? v[i];
      return !x || x.agree !== false;
    });
    return { ok: true, agreed, costUsd: c.costUsd, inputTokens: c.usage.inputTokens, outputTokens: c.usage.outputTokens };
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
