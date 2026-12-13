import { normMobile } from "../memory/sqlite";
import { ProviderError, type ChatMessage, type Provider } from "./provider";

/**
 * The reader: a fast model that turns each customer message into data before the agent replies. Like Fin's "refine the
 * query" step and Decagon's intent extraction, it doesn't decide anything or write to the customer; it tells the agent
 * (and the code) what the customer said, so nothing in a message is missed and an early misreading doesn't carry on
 * through the conversation. Generic for any business: the fields and services come from the business's own data.
 */
export const WANTS = ["new_job", "price", "book_time", "question", "change_visit", "cancel_visit", "accept_quote", "complaint", "discount", "callback", "chat", "other"] as const;
export const MOODS = ["calm", "unsure", "annoyed", "angry", "urgent"] as const;
export const CLAIM_ABOUT = ["visit", "time", "price", "promise", "staff", "other"] as const;

export type TurnRead = {
  /** What the message is asking for; can be several things at once. */
  wants: (typeof WANTS)[number][];
  /** Details they gave in this message, by the business's field ids, as they said them. */
  facts: Record<string, string>;
  /** Things they state as fact that the business's records can confirm or contradict ("the guy didn't show", "you quoted $400"). */
  claims: { text: string; about: (typeof CLAIM_ABOUT)[number] }[];
  /** Questions they asked that need an answer. */
  questions: string[];
  /** Their answer to the proposal waiting for a yes: yes only if they agree to exactly that. "none" when nothing is pending. */
  answerToProposal: "yes" | "no" | "unclear" | "none";
  mood: (typeof MOODS)[number];
  /** One line: what they're saying, in plain words. */
  summary: string;
};

export type ReaderField = { id: string; label: string; type?: string; choices?: string[] };
export type ReaderInput = {
  businessName: string;
  fields: ReaderField[];
  services: string[];
  /** The exact proposal waiting for their yes, if any. */
  pending?: string;
  /** The last few messages, oldest first, for context. */
  recent: { from: string; text: string }[];
  message: string;
};

export type ModelCall<T> = ({ ok: true; value: T } | { ok: false; error: string }) & { costUsd: number; inputTokens: number; outputTokens: number; latencyMs: number; host?: string };

/** One JSON-returning call, tried twice; never throws. */
export async function jsonCall<T>(provider: Provider, messages: ChatMessage[], parse: (raw: Record<string, unknown>) => T): Promise<ModelCall<T>> {
  const started = Date.now();
  let cost = 0, inTok = 0, outTok = 0;
  let last: unknown;
  let host: string | undefined;
  for (let i = 0; i < 2; i++) {
    try {
      const c = await provider.complete(messages, []);
      host = c.host ?? host;
      cost += c.costUsd;
      inTok += c.usage.inputTokens;
      outTok += c.usage.outputTokens;
      const raw = c.message.content ?? "";
      const value = parse(JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>);
      return { ok: true, value, costUsd: cost, inputTokens: inTok, outputTokens: outTok, latencyMs: Date.now() - started, ...(host ? { host } : {}) };
    } catch (e) {
      last = e;
      if (e instanceof ProviderError && !e.retryable) break;
    }
  }
  return { ok: false, error: String(last).slice(0, 300), costUsd: cost, inputTokens: inTok, outputTokens: outTok, latencyMs: Date.now() - started, ...(host ? { host } : {}) };
}

const oneOf = <T extends readonly string[]>(list: T, v: unknown, fallback: T[number]): T[number] => (list.includes(String(v)) ? (String(v) as T[number]) : fallback);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, 8) : []);

const describeField = (f: ReaderField) => `${f.id} (${f.label}${f.type === "number" ? ": a number" : f.type === "choice" && f.choices?.length ? `: one of ${f.choices.join(", ")}` : f.type === "boolean" ? ": yes or no" : ""})`;
const plainWords = (x: string) => ` ${x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

/**
 * A value in the field's own form, when there's only one way to read it: "about 12m" is 12 for a number field, "the
 * blue one I think" is "blue" for a choice that includes blue. Anything with more than one reading ("4 not 3") is left
 * as it was, so it isn't saved and goes to the agent instead.
 */
export function inFieldForm(f: ReaderField | undefined, value: string): string {
  if (f?.type === "number") {
    const n = value.replace(/(\d),(\d)/g, "$1$2").match(/\d+(\.\d+)?/g);
    return n && n.length === 1 ? n[0]! : value;
  }
  if (f?.type === "choice" && f.choices?.length) {
    const hits = f.choices.filter((c) => plainWords(value).includes(plainWords(c)));
    return hits.length === 1 ? hits[0]! : value;
  }
  return value;
}

export function parseRead(raw: Record<string, unknown>, input: Pick<ReaderInput, "fields" | "pending">): TurnRead {
  // Models sometimes key a detail by its label or in another case ("Email"): match it to the field it names.
  const byKey = new Map<string, ReaderField>();
  for (const f of input.fields) for (const k of [f.id, f.label]) byKey.set(k.toLowerCase(), f);
  const facts: Record<string, string> = {};
  if (raw.facts && typeof raw.facts === "object")
    for (const [k, v] of Object.entries(raw.facts as Record<string, unknown>)) {
      const f = byKey.get(k.toLowerCase().trim());
      if (f && v != null && String(v).trim()) facts[f.id] = inFieldForm(f, String(v).trim()).slice(0, 200);
    }
  const wants = strings(raw.wants).filter((w): w is TurnRead["wants"][number] => (WANTS as readonly string[]).includes(w));
  const claims = Array.isArray(raw.claims)
    ? raw.claims.flatMap((c) => (c && typeof c === "object" && String((c as { text?: unknown }).text ?? "").trim() ? [{ text: String((c as { text: unknown }).text).trim().slice(0, 200), about: oneOf(CLAIM_ABOUT, (c as { about?: unknown }).about, "other") }] : [])).slice(0, 6)
    : [];
  const answer = input.pending ? oneOf(["yes", "no", "unclear", "none"] as const, raw.answer_to_proposal, "unclear") : "none";
  return {
    wants: wants.length ? wants : ["other"],
    facts,
    claims,
    questions: strings(raw.questions),
    // Nothing pending means nothing to say yes to, whatever the model thought.
    answerToProposal: answer === "none" && input.pending ? "unclear" : answer,
    mood: oneOf(MOODS, raw.mood, "calm"),
    summary: String(raw.summary ?? "").slice(0, 200),
  };
}

/**
 * Whether a value the reader reported is really in the message, so the code only saves what the customer wrote, never
 * a model's guess. Phones by their digits, numbers as written, a choice only if it's one of the business's choices and
 * the message says it, anything else as words in order (case and punctuation aside). Yes/no answers aren't checked
 * this way, so they're left to the agent.
 */
export function groundedIn(type: string | undefined, value: string, message: string, choices?: string[]): boolean {
  const words = (x: string) => ` ${x.toLowerCase().replace(/[^a-z0-9@.+]+/g, " ").replace(/(?<!\d)\.|\.(?!\d)/g, " ").replace(/\s+/g, " ").trim()} `;
  if (type === "boolean") return false;
  if (type === "phone") {
    const want = normMobile(value);
    return Boolean(want) && (message.match(/\+?\d[\d\s().-]{6,}\d/g) ?? []).some((m) => normMobile(m) === want);
  }
  if (type === "number") {
    // As written, units allowed ("12m", "$300"), but not part of a longer number ("3" isn't in "35" or "3.5").
    const n = value.replace(/,/g, "").trim();
    if (!/^\d+(\.\d+)?$/.test(n)) return false;
    return new RegExp(`(?<![\\d.])${n.replace(".", "\\.")}(?!\\d|\\.\\d)`).test(message.replace(/(\d),(\d)/g, "$1$2"));
  }
  if (type === "choice") {
    const c = choices?.find((x) => x.toLowerCase() === value.trim().toLowerCase());
    return Boolean(c) && words(message).includes(words(c!));
  }
  const v = words(value);
  return v.trim().length > 0 && words(message).includes(v);
}

export function readerMessages(input: ReaderInput): ChatMessage[] {
  return [
    {
      role: "system",
      content: [
        `You read one customer message sent to ${input.businessName} and turn it into data for the assistant who will reply. You don't reply to the customer.`,
        `Report only what the customer actually said in THIS MESSAGE. Earlier messages are context only: don't repeat facts or questions from them.`,
        `- wants: every thing this message is asking for, from: ${WANTS.join(", ")}. new_job = they want work done; price = what it costs; book_time = when it can happen or a time they want; change_visit / cancel_visit / accept_quote = about a visit or quote they already have; complaint = unhappy about something the business did or didn't do; discount = asking for a lower price; callback = want a person to call them or to talk to a person; chat = small talk or thanks only.`,
        `- facts: details about the customer and their job that they gave in this message, using ONLY these field ids: ${input.fields.map(describeField).join("; ")}. For a number, give only the number ("12" for "about 12m"); for a choice, give only the matching choice; for anything else, copy their words exactly. A name only if it's the customer's own (not a tenant, partner or staff member). Leave out anything they didn't say.`,
        `- claims: things they state as fact about the business, a visit, a time, a price, a promise or a staff member that the business's records could confirm or contradict ("your guy didn't turn up", "I've been waiting 2 hours", "you said it was $400"). Each with about: ${CLAIM_ABOUT.join(", ")}. Not their own job details.`,
        `- questions: every question in the message that needs an answer, in their words, including ones that are also a request; list two questions separately even when they're in one sentence.`,
        input.pending
          ? `- answer_to_proposal: they were asked to confirm this exact proposal: "${input.pending}". "yes" only if they clearly agree to exactly that; any detail they mention must match it (they don't have to repeat details). A time they mention matches only if it's the visit's start time or the whole window: a time that is only the window's end, or the old time being changed, is "unclear". "no" if they decline or change, add or contradict anything ("yes but Thursday", "only if it's under $500"). "unclear" for anything else, including a question or "ok" or "hmm". When in doubt it's not "yes".`
          : `- answer_to_proposal: "none" (nothing is waiting for their yes).`,
        `- mood: ${MOODS.join(", ")}.`,
        `- summary: one plain line on what they're saying.`,
        `Services this business offers, for context: ${input.services.join(", ")}.`,
        `Reply with JSON only: {"wants": [...], "facts": {...}, "claims": [{"text": "...", "about": "..."}], "questions": [...], "answer_to_proposal": "...", "mood": "...", "summary": "..."}`,
      ].join("\n"),
    },
    {
      role: "user",
      content: `${input.recent.length ? `EARLIER IN THE CONVERSATION (context only):\n${input.recent.map((t) => `${t.from === "customer" ? "Customer" : "Business"}: ${t.text}`).join("\n")}\n\n` : ""}THE MESSAGE TO READ:\n${input.message}`,
    },
  ];
}

export function readMessage(provider: Provider, input: ReaderInput): Promise<ModelCall<TurnRead>> {
  return jsonCall(provider, readerMessages(input), (raw) => parseRead(raw, input));
}
