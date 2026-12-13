import { ProviderError, type ChatMessage, type Provider } from "./provider";

export type ConfirmVerdict = "yes" | "no" | "unclear";
export type ConfirmCheck = { verdict: ConfirmVerdict; reason: string; costUsd: number; inputTokens: number; outputTokens: number; latencyMs: number } | { error: string };

/**
 * Reads the customer's reply to an exact proposal and decides whether it's a yes to exactly that. Used when the reply
 * isn't a plain "yes": customers repeat details back ("yes, Friday at 1pm"), add thanks, or say it their own way.
 * The code still owns the gate: this only answers "did they agree to this?"; nothing is written unless the
 * proposal is still the pending one, the reply came straight after it, and the slot is still free.
 */
export async function checkConfirmation(provider: Provider, input: { proposal: string; reply: string }): Promise<ConfirmCheck> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `A customer was asked to confirm an exact proposal from a small business. Decide whether their reply agrees to exactly that proposal, so it can be carried out now.`,
        `"yes": they clearly agree. They don't have to repeat any details; if they mention some, only those need to match the proposal ("friday 11" matches Friday 18 Dec, 11am; "all 6" matches 6 items). A time they mention matches only if it's the visit's start time or the whole window: a time that is only the window's end, or the old time being changed, doesn't match. Naming only the day, or no details at all, is fine. A mentioned detail that differs is not a yes. Thanks, small talk or a sign-off alongside a clear yes is fine.`,
        `"no": they decline, or change, add or contradict anything (a different day or time, a different job or quantity, a condition like "yes but" or "only if"), or ask for something else first.`,
        `"unclear": anything else: a question, hesitation, an acknowledgement that doesn't commit ("ok", "hmm", "I think so"), or a reply you can't tie to this proposal.`,
        `When in doubt, it's not "yes": a missed yes costs one more question, a wrong yes books the wrong thing.`,
        `Reply with JSON only: {"verdict": "yes" | "no" | "unclear", "reason": "a few words"}.`,
      ].join("\n"),
    },
    { role: "user", content: `PROPOSAL THEY WERE ASKED TO CONFIRM:\n${input.proposal}\n\nTHEIR REPLY:\n${input.reply}` },
  ];
  const started = Date.now();
  let last: unknown;
  for (let i = 0; i < 2; i++) {
    try {
      const c = await provider.complete(messages, []);
      const raw = c.message.content ?? "";
      const p = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { verdict?: unknown; reason?: unknown };
      const verdict: ConfirmVerdict = p.verdict === "yes" ? "yes" : p.verdict === "no" ? "no" : "unclear";
      return { verdict, reason: String(p.reason ?? "").slice(0, 200), costUsd: c.costUsd, inputTokens: c.usage.inputTokens, outputTokens: c.usage.outputTokens, latencyMs: Date.now() - started };
    } catch (e) {
      last = e;
      if (e instanceof ProviderError && !e.retryable) break;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  return { error: String(last) };
}
