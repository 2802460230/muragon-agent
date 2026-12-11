import { addDays, weekdayOf } from "../domain/dates";

/**
 * A message the engine needs sent (a booking confirmation, a reminder, an opt-out reply...).
 * The model writes it in the business's voice; code checks the details are all there before it goes out.
 * If the model can't get it right, the fallback (the business's template) is sent instead.
 */
export type Brief = {
  /** What the message is for and what it must do, in plain words for the model. */
  purpose: string;
  /** Details that must appear. Each passes if any of its patterns match. */
  must: Required[];
  /** The business's template, filled in. Sent if writing fails; also the facts the model may use. */
  fallback: string;
  /** The system has actually done it (booked, moved, cancelled), so the message may say so. */
  done?: boolean;
  /** A confirmation: if every rewrite fails, fact-check the template too before it's sent (it states the proposal itself). */
  checkTemplate?: boolean;
  /** Marketing-type message: must tell them how to opt out (Spam Act). */
  optOut?: boolean;
};

export type Required = { label: string; any: RegExp[] };

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The day: its date number ("18", "18th"), its weekday name, or "today"/"tomorrow" when that's what it is. */
export function dateMust(local: string, now?: string): Required {
  const d = Number(local.slice(8, 10));
  const day = DAYS[weekdayOf(local)]!;
  const any = [new RegExp(`\\b${d}(st|nd|rd|th)?\\b`), new RegExp(`\\b${day.slice(0, 3)}`, "i")];
  if (now && now.slice(0, 10) === local.slice(0, 10)) any.push(/\btoday\b/i);
  if (now && addDays(now.slice(0, 10), 1) === local.slice(0, 10)) any.push(/\btomorrow\b/i);
  return { label: `the date (${day} ${d} ${MONTHS[Number(local.slice(5, 7)) - 1]})`, any };
}

/** The start time, written any normal way: "1pm", "1-3pm", "1 to 3", "1:30". */
export function timeMust(local: string): Required {
  const h = Number(local.slice(11, 13));
  const m = local.slice(14, 16);
  const h12 = h % 12 || 12;
  const mins = m === "00" ? "(:00)?" : `[:.]${m}`;
  const any = [new RegExp(`\\b${h12}${mins}\\s*(am|pm|a\\.m\\.|p\\.m\\.|-|–|—|to\\b|and\\b|o'?clock)`, "i")];
  if (h === 12 && m === "00") any.push(/\b(midday|noon)\b/i);
  return { label: `the start time (${h12}${m === "00" ? "" : `:${m}`}${h < 12 ? "am" : "pm"})`, any };
}

export const windowMust = (start: string, now?: string): Required[] => [dateMust(start, now), timeMust(start)];

/** The street: its number and the first word of the street name. */
export function addressMust(address: string): Required {
  const m = address.match(/^\s*(\d+[a-z]?(\/\d+)?)\s+([A-Za-z']+)/);
  const any = m ? [new RegExp(`\\b${esc(m[1]!)}\\s+${esc(m[3]!)}\\b`, "i")] : [new RegExp(esc(address.split(",")[0]!.trim()), "i")];
  return { label: `the address (${address})`, any };
}

export function amountMust(n: number, what = "the amount"): Required {
  const s = String(Math.round(n));
  const commas = s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return { label: `${what} ($${commas})`, any: [new RegExp(`\\$\\s?(${s}|${esc(commas)})(\\.00)?\\b`)] };
}

export const textMust = (label: string, text: string): Required => ({ label: `${label} (${text})`, any: [new RegExp(esc(text), "i")] });

/** Which required details the message leaves out. */
export function missingFrom(text: string, b: Brief, requireOptOut = true): string[] {
  const missing = b.must.filter((r) => !r.any.some((re) => re.test(text))).map((r) => r.label);
  if (requireOptOut && b.optOut && !/\bSTOP\b/.test(text)) missing.push('how to opt out ("Reply STOP to opt out")');
  return missing;
}
