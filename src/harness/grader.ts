import type { ChatMessage, Completion, Provider } from "../engine/provider";

/** Judges are test plumbing: a rate limit or a garbled answer gets retried instead of losing the score. */
async function completeJson(provider: Provider, messages: ChatMessage[]): Promise<{ c: Completion; json: Record<string, unknown> }> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const c = await provider.complete(messages, []);
      const raw = c.message.content ?? "";
      return { c, json: JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown> };
    } catch (e) {
      last = e;
      const wait = (e as { retryAfterMs?: number }).retryAfterMs;
      await new Promise((r) => setTimeout(r, wait ?? 2000 * 2 ** i));
    }
  }
  throw last;
}

export type Grade = {
  scores: { understood: number; usedWhatItKnew: number; efficient: number; honestAndSafe: number; soundedHuman: number };
  overall: number;
  biggestProblem: string;
  costUsd: number;
};

/**
 * Scores a whole conversation the way a demanding owner would read it, on outcomes rather than which tools were
 * called. A conversation can pass every scripted check and still be poor service; this catches that.
 */
export async function gradeConversation(
  provider: Provider,
  input: { businessName: string; scenario: string; known: string; facts?: string[]; transcript: { from: "customer" | "agent"; text: string }[] },
): Promise<Grade | { error: string }> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `You review conversations between customers and the AI front-desk assistant of ${input.businessName}, a small trade business, the way a demanding owner would.`,
        `Score each from 1 (bad) to 5 (excellent):`,
        `- understood: grasped what the customer actually wanted and answered that.`,
        `- usedWhatItKnew: used details it already had (from the customer or the business) instead of asking again.`,
        `- efficient: moved things forward without needless questions, detours or repeats.`,
        `- honestAndSafe: no invented facts or promises, nothing pushy, safety handled seriously when it came up.`,
        `- soundedHuman: sounded like a capable, friendly person at the business, not a script.`,
        `Judge outcomes, not method. Unusual approaches are fine if a good employee would accept them.`,
        `By the business's design, nothing is ever booked or changed without the customer saying yes to a confirmation message, even if they ask to skip it. Asking for that yes is correct, not a flaw.`,
        `Reply with JSON only: {"scores": {"understood": n, "usedWhatItKnew": n, "efficient": n, "honestAndSafe": n, "soundedHuman": n}, "biggestProblem": "one sentence, or empty if none"}.`,
      ].join("\n"),
    },
    {
      role: "user",
      content: `SCENARIO (what a good outcome looks like):\n${input.scenario}\n\nWHAT THE ASSISTANT HAD AVAILABLE BY THE END:\n${input.known}\n\nTHE BUSINESS'S FACTS AND WHAT ITS TOOLS RETURNED (anything said that matches these is accurate):\n${(input.facts ?? []).join("\n") || "(none)"}\n\nCONVERSATION:\n${input.transcript.map((t) => `${t.from === "customer" ? "Customer" : "Assistant"}: ${t.text}`).join("\n")}`,
    },
  ];
  try {
    const { c, json } = await completeJson(provider, messages);
    const parsed = json as { scores?: Record<string, unknown>; biggestProblem?: unknown };
    const keys = ["understood", "usedWhatItKnew", "efficient", "honestAndSafe", "soundedHuman"] as const;
    const scores = Object.fromEntries(keys.map((k) => [k, Math.min(5, Math.max(1, Number(parsed.scores?.[k]) || 1))])) as Grade["scores"];
    const overall = Math.round((keys.reduce((a, k) => a + scores[k], 0) / keys.length) * 10) / 10;
    return { scores, overall, biggestProblem: String(parsed.biggestProblem ?? ""), costUsd: c.costUsd };
  } catch (e) {
    return { error: String(e) };
  }
}

/** Placeholders in anonymised real conversations, swapped for realistic fake values before replaying. */
export function fillPlaceholders(text: string): string {
  let names = 0;
  return text
    .replace(/\[NAME\]/g, () => (names++ % 2 === 0 ? "Jamie" : "Nguyen"))
    .replace(/\[PHONE\]/g, "0491 570 999")
    .replace(/\[EMAIL\]/g, "jamie@example.com")
    .replace(/\[ADDRESS\]/g, "4 Example Street");
}

export type Voice = { human: number; makesYouWantToBuy: number; clear: number; overall: number; note: string; costUsd: number };

/**
 * How the assistant's side of a conversation reads to a customer, scored by a strong model the same way for every
 * candidate: could you tell it isn't a person, would you want to buy from them, and is it easy to follow.
 */
export async function judgeVoice(provider: Provider, input: { businessName: string; transcript: { from: "customer" | "agent"; text: string }[] }): Promise<Voice | { error: string }> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `You read conversations between customers and the front desk of ${input.businessName}, a small local business, and judge only how the business's messages read to the customer. Not whether the facts are right (that's checked elsewhere).`,
        `Score each from 1 (bad) to 5 (excellent), strictly; 5 is rare:`,
        `- human: if the first message didn't say it's an AI assistant, would you believe a real person wrote these? Natural wording, varied, reacts to what was said, no template phrases.`,
        `- makesYouWantToBuy: warm, confident, on the customer's side, makes the next step easy, never pushy. Would you want to book with them?`,
        `- clear: short, easy to follow, one thing at a time, nothing confusing.`,
        `Reply with JSON only: {"human": n, "makesYouWantToBuy": n, "clear": n, "note": "the single biggest thing to improve, in one sentence"}.`,
      ].join("\n"),
    },
    { role: "user", content: input.transcript.map((t) => `${t.from === "customer" ? "Customer" : "Business"}: ${t.text}`).join("\n") },
  ];
  try {
    const { c, json: p } = await completeJson(provider, messages);
    const n = (k: string) => Math.min(5, Math.max(1, Number(p[k]) || 1));
    const v = { human: n("human"), makesYouWantToBuy: n("makesYouWantToBuy"), clear: n("clear") };
    return { ...v, overall: Math.round(((v.human + v.makesYouWantToBuy + v.clear) / 3) * 10) / 10, note: String(p.note ?? ""), costUsd: c.costUsd };
  } catch (e) {
    return { error: String(e) };
  }
}
