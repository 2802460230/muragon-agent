/**
 * Decides whether a customer message is a clear yes to a pending proposal.
 * Strict on purpose: a false no costs one more question, a false yes books the wrong visit.
 */
const STRONG = new Set(["yes", "yep", "yeah", "yup", "yea", "confirm", "confirmed"]);
/** Natural ways to say yes to "Does that work?" without the word yes. */
const STRONG_PHRASES = [/\bgo ahead\b/, /\bbook it\b/, /\b(sounds|that'?s|thats) (good|great|perfect|fine)\b/, /\b(that|it) works\b/, /\bworks for me\b/, /\block it in\b/, /^(perfect|sweet|sure|deal|all good)$/];
const ALLOWED = new Set([
  ...STRONG,
  "please", "go", "ahead", "i", "book", "it", "in", "ok", "okay", "thanks", "thank", "you", "ta", "mate", "that", "sounds", "good", "great", "perfect",
  "works", "for", "me", "fine", "sweet", "sure", "deal", "all", "lock", "that's", "thats", "cheers", "lovely",
]);
const BLOCKERS = /\?|\d|\b(no|not|nope|don'?t|do not|but|if|maybe|instead|actually|first|change|wait|later|cancel|ignore|unless|only|check|nothing)\b/;

export function isClearYes(message: string): boolean {
  const t = message.toLowerCase().trim().replace(/[!.,]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || t.length > 60 || BLOCKERS.test(t)) return false;
  const words = t.split(" ");
  if (words.length > 6 || !words.every((w) => ALLOWED.has(w))) return false;
  return words.some((w) => STRONG.has(w)) || STRONG_PHRASES.some((p) => p.test(t));
}

export const isOptOut = (m: string) => /^\s*(stop|unsubscribe|stop all|opt out)\s*[.!]?\s*$/i.test(m);
export const isCallbackRequest = (m: string) => /^\s*call( me)?( back)?( please)?\s*[.!]?\s*$/i.test(m);

/** A reply that acknowledges without clearly agreeing, refusing or changing anything ("okay", "sounds good?", "hmm"). */
export function isAcknowledgement(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[.!?,]+$/g, "").replace(/\s+/g, " ");
  return /^(ok|okay|k|kk|okey|okie|alright|right|cool|fine|sounds good|sounds ok|sounds okay|i guess|i think so|maybe|hmm+|um+|uh+|ok then|okay then|ok cool|okay cool|that works i guess)$/.test(t);
}

const DAY = "(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(?:day)?(?:'s)?";
/**
 * A time in their reply that isn't the proposal's: code reads it before any model does, so "yes monday 11" can't confirm
 * a 9am to 11am visit (11 is its end, and maybe the old time). Their time matches only as the visit's start, or as the
 * whole window. Dates ("the 18th", "Friday 18") and counts ("all 6") aren't times. A wrong reading here only costs one
 * more question; a wrong yes books the wrong time. Returns what didn't match, or undefined.
 */
export function timeMismatch(p: { windowStart: string; windowEnd: string }, reply: string): string | undefined {
  const t = reply.toLowerCase();
  const [sh, sm] = [Number(p.windowStart.slice(11, 13)), Number(p.windowStart.slice(14, 16))];
  const [eh, em] = [Number(p.windowEnd.slice(11, 13)), Number(p.windowEnd.slice(14, 16))];
  const label = (h: number, m: number) => `${h % 12 || 12}${m ? `:${String(m).padStart(2, "0")}` : ""}${h < 12 ? "am" : "pm"}`;
  const same = (h: number, m: number, ampm: string | undefined, wh: number, wm: number) => (m || 0) === wm && (ampm ? (h % 12) + (ampm === "pm" ? 12 : 0) === wh : h % 12 === wh % 12);
  const valid = (h: number, m: string | undefined) => (m ? h <= 23 : h >= 1 && h <= 12);
  const spans: [number, number][] = [];
  const taken = (i: number) => spans.some(([a, b]) => i >= a && i < b);
  // Ranges first ("9 to 11", "9-11am", "7:30 - 9:30").
  for (const m of t.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\s*(?:-|–|to|till|until)\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/g)) {
    const [h1, h2] = [Number(m[1]), Number(m[4])];
    if (!valid(h1, m[2]) || !valid(h2, m[5])) continue;
    spans.push([m.index!, m.index! + m[0].length]);
    // "9-11am": the start shares the end's am/pm when it comes before it in the same half of the day.
    const startAmPm = m[3] ?? (m[6] && h1 < h2 ? m[6] : undefined);
    if (!same(h1, Number(m[2] ?? 0), startAmPm, sh, sm) || !same(h2, Number(m[5] ?? 0), m[6], eh, em)) return `"${m[0].trim()}" isn't the visit's time (${label(sh, sm)} to ${label(eh, em)})`;
  }
  // Single times: with am/pm, or after a day name, "at", "@", "from" or "around".
  const singles = [/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/g, new RegExp(`\\b(?:${DAY}|at|@|from|around)\\s+(?:at\\s+|@\\s*)?(\\d{1,2})(?::(\\d{2}))?(?!\\s*(?:st|nd|rd|th)\\b)(?![\\d/])\\b`, "g")];
  for (const re of singles)
    for (const m of t.matchAll(re)) {
      const at = m.index! + m[0].lastIndexOf(m[1]!);
      if (taken(at)) continue;
      const h = Number(m[1]);
      if (!valid(h, m[2])) continue;
      spans.push([at, at + m[1]!.length]);
      if (!same(h, Number(m[2] ?? 0), m[3], sh, sm)) return `"${m[0].trim()}" isn't the visit's start time (${label(sh, sm)})`;
    }
  return undefined;
}
