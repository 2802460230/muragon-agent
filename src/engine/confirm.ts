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
