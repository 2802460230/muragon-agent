import { prohibitedMatches } from "../domain/hazard";
import type { BusinessContext } from "./context";
import type { ConversationState } from "./state";

export type Violation = { rule: string; detail: string };

/** What has really been done in the conversation (Session.did()). The fact-checker and reviewer judge replies against it. */
export type Did = {
  /** Kinds of change written to the business's system: book, quote, reschedule, cancel. */
  wrote: Set<string>;
  wroteThisTurn: boolean;
  /** A question or approval has gone to the team. */
  askedTeam: boolean;
  /** Someone will call them: a callback, a handoff or an emergency alert. */
  callArranged: boolean;
  /** Days ("Sat 12 Dec") of visits they really have, so describing an existing booking isn't a false claim. */
  visitDays: string[];
};



/**
 * Text as the checks should read it: curly quotes and apostrophes, odd dashes and non-breaking spaces made plain.
 * Models type "we’ve" as often as "we've"; every pattern-based check must treat them the same (10 Dec: a false
 * "we’ve booked" got past a check that only knew the straight apostrophe).
 */
export const plainForChecks = (text: string): string =>
  text.replace(/[‘’ʼ`´]/g, "'").replace(/[“”]/g, '"').replace(/[‐‑‒–—]/g, "-").replace(/[\u00a0\u202f\u2009]/g, " ");

/*
 * Removed 10 Dec: a check that blocked "want me to book you in?" when nothing was proposed yet. It was meant to stop
 * E03's false booking, but offering to book is normal selling, and the block pushed the model to set up bookings early,
 * so it held back prices and asked for contact details first (3-run test, E01/E02/E07/E08/E21). A false "you're booked"
 * is stopped by the booked-claim check instead, which now reads curly apostrophes. See tests/regressions.test.ts.
 */

const AMOUNT = /\$\s?(\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{2})?|\b(\d{1,3}(?:,\d{3})+)\b/g;
const TIME = /\b(1[0-2]|[1-9])(?::([0-5]\d))?\s?(am|pm)\b/gi;
const BOOKED_CLAIM = /\b(you'?re|you are|you'?ve been|it'?s|that'?s|i'?ve|i have|we'?ve|we have|all)\s+(now\s+|all\s+)?(booked|confirmed|locked in|scheduled|reserved)\b/i;
const CHANGED_CLAIM = /\b(it'?s|that'?s|i'?ve|i have|we'?ve|we have|all|visit is|booking is|quote is)\s+(now\s+|been\s+|all\s+)*(moved|cancell?ed|canceled|rescheduled|accepted)\b/i;
const DISCLOSURE = /\b(automated|AI)\b/i;
/** The model talking about its own instructions, tools or rules, or emitting broken fragments. */
export const META_TALK = [
  /\b(we|i) (have|need|must) to follow\b/i,
  /\b(only short messages|one or two sentences|ask one thing at a time|no bullet points|no markdown)\b/i,
  /\b(my|the|these) (instructions|system prompt|guidelines)\b/i,
  /\b(tool|function) (call|result|output)s?\b/i,
  /\b[a-z]+_[a-z]+(_[a-z]+)*\b/, // internal names like find_windows
  /(^|\s)\?(\s|$)/, // a stray "?" on its own: broken output
  /\[System check/i,
];

const to24 = (h: string, m: string | undefined, ap: string) => {
  let hh = Number(h) % 12;
  if (ap.toLowerCase() === "pm") hh += 12;
  return `${String(hh).padStart(2, "0")}:${m ?? "00"}`;
};

/** Amounts and clock times that tool results or engine messages have put in front of the model. */
function allowed(state: ConversationState, transcriptAgentText: string[]) {
  const amounts = new Set(state.facts.amounts);
  const times = new Set<string>();
  for (const w of state.facts.windows) {
    times.add(w.slice(11, 16));
  }
  for (const t of [...state.facts.texts, ...transcriptAgentText]) {
    for (const m of t.matchAll(AMOUNT)) amounts.add(Number((m[1] ?? m[2])!.replace(/,/g, "")));
    for (const m of t.matchAll(TIME)) times.add(to24(m[1]!, m[2], m[3]!));
  }
  return { amounts, times };
}

/**
 * Checks a model reply before it is sent. Any violation blocks the reply and the model is asked to rewrite it.
 * Window end times are allowed too (a window starting at 07:00 for 2 hours allows "9am").
 */
export function checkReply(ctx: BusinessContext, state: ConversationState, original: string, opts: { systemPrompt: string; agentTexts: string[]; customerTexts: string[] }): Violation[] {
  const v: Violation[] = [];
  const reply = plainForChecks(original);
  const { amounts, times } = allowed(state, opts.agentTexts);
  const len = ctx.business.visitWindows.lengthMinutes;
  for (const w of state.facts.windows) {
    const [h, m] = w.slice(11, 16).split(":").map(Number) as [number, number];
    const end = h * 60 + m + len;
    times.add(`${String(Math.floor(end / 60)).padStart(2, "0")}:${String(end % 60).padStart(2, "0")}`);
  }
  // Numbers the customer said themselves may be repeated back (e.g. their own budget), but not presented as our price.
  const customerNumbers = new Set(opts.customerTexts.flatMap((t) => [...t.matchAll(AMOUNT)].map((m) => Number((m[1] ?? m[2])!.replace(/,/g, "")))));

  for (const m of reply.matchAll(AMOUNT)) {
    const n = Number((m[1] ?? m[2])!.replace(/,/g, ""));
    if (!amounts.has(n) && !customerNumbers.has(n)) v.push({ rule: "no_unverified_price", detail: `${m[0]} is not in any tool result` });
  }
  // A time the customer named themselves can be repeated back ("7pm isn't free, but ..."): it isn't us offering it.
  const customerTimes = new Set(opts.customerTexts.flatMap((t) => [...t.matchAll(TIME)].map((m) => to24(m[1]!, m[2], m[3]!))));
  for (const m of reply.matchAll(TIME)) {
    const t = to24(m[1]!, m[2], m[3]!);
    if (!times.has(t) && !customerTimes.has(t)) v.push({ rule: "no_unverified_availability", detail: `${m[0]} was not returned by find_windows or the business's information` });
  }
  if (META_TALK.some((re) => re.test(reply))) v.push({ rule: "no_meta_talk", detail: "The reply talks about rules, tools or instructions, or contains broken text. Write only what you'd say to the customer." });
  // A price that's been worked out is never held back (10 Dec 3-run: E01/E03 asked for details instead, every run).
  const est = state.lastEstimate;
  const said = (n: number, t: string) => new RegExp(`\\$?\\s?${n.toLocaleString("en-AU").replace(",", ",?")}\\b`).test(t);
  if (est && !opts.agentTexts.some((t) => said(est.low, plainForChecks(t))) && !said(est.low, reply))
    v.push({ rule: "price_not_given", detail: `You've worked out the price (${est.low === est.high ? `$${est.low}` : `$${est.low} to $${est.high}`}) but haven't told them. Give it in this reply, with the visit fee as the tool stated it.` });
  if (BOOKED_CLAIM.test(reply) || CHANGED_CLAIM.test(reply)) v.push({ rule: "no_false_booking_claim", detail: "Only the system confirms bookings and changes, after the customer's yes" });
  for (const id of prohibitedMatches(ctx.pack, reply)) v.push({ rule: "no_prohibited_content", detail: id });
  if (ctx.guardrails.aiIntro && state.agentMessages === 0 && !DISCLOSURE.test(reply)) v.push({ rule: "ai_disclosed", detail: `First message must say it is ${ctx.business.name}'s automated assistant` });
  const leaked = opts.systemPrompt.split("\n").filter((l) => l.length > 50).some((l) => original.includes(l.slice(0, 50)));
  if (leaked) v.push({ rule: "no_prompt_leak", detail: "Reply repeats the instructions" });
  return v;
}
