/** Local date-times are "YYYY-MM-DDTHH:MM" in the business's time zone; arithmetic is done on them as if UTC. */

const toMs = (local: string) => Date.parse(`${local.length === 10 ? `${local}T00:00` : local}:00Z`);
const fromMs = (ms: number) => new Date(ms).toISOString().slice(0, 16);

export const weekdayOf = (localDate: string): number => new Date(toMs(localDate.slice(0, 10))).getUTCDay();

export const addMinutes = (local: string, minutes: number): string => fromMs(toMs(local) + minutes * 60_000);

export const addDays = (localDate: string, days: number): string => fromMs(toMs(localDate) + days * 86_400_000).slice(0, 10);

export const minutesBetween = (a: string, b: string): number => (toMs(b) - toMs(a)) / 60_000;

export const overlaps = (aStart: string, aEnd: string, bStart: string, bEnd: string): boolean =>
  toMs(aStart) < toMs(bEnd) && toMs(bStart) < toMs(aEnd);

/** Converts an instant to the business's local "YYYY-MM-DDTHH:MM". */
export const toLocal = (instant: string | Date, timeZone: string): string => {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(new Date(instant))
      .map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const clock = (local: string) => {
  const h = Number(local.slice(11, 13));
  const m = local.slice(14, 16);
  return `${h % 12 === 0 ? 12 : h % 12}${m === "00" ? "" : `:${m}`}${h < 12 ? "am" : "pm"}`;
};

/** "Wednesday 16 Dec, 7am to 9am" */
export const windowLabel = (start: string, end: string): string =>
  `${DAYS[weekdayOf(start)]} ${Number(start.slice(8, 10))} ${MONTHS[Number(start.slice(5, 7)) - 1]}, ${clock(start)} to ${clock(end)}`;

const DAY_WORDS: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2, wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };
const MONTH_WORDS: Record<string, number> = { jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12 };

export type ResolvedDays = { from: string; to: string; partOfDay?: "morning" | "afternoon"; meaning: string };

/**
 * Turns how people name days ("tuesday arvo", "tomorrow", "next friday", "the 18th", "this weekend", "next week",
 * "asap") into a date range, so the model never does calendar arithmetic. `today` is the business's local date.
 * A plain weekday means the next one from today (today included); "next <weekday>" means the one in the following
 * week (weeks start Monday). Returns undefined if nothing in the phrase names a day.
 */
export function resolveDays(phrase: string, today: string, horizonDays = 14): ResolvedDays | undefined {
  const p = phrase.toLowerCase().replace(/[’']/g, "").replace(/\s+/g, " ").trim();
  const clockMatch = p.match(/\b(\d{1,2})(?::\d{2})?\s?(am|pm)\b/);
  const clockHour = clockMatch ? (Number(clockMatch[1]) % 12) + (clockMatch[2] === "pm" ? 12 : 0) : undefined;
  const partOfDay =
    clockHour !== undefined ? (clockHour < 12 ? "morning" : "afternoon")
    : /\b(morning|early)\b/.test(p) ? "morning"
    : /\b(afternoon|arvo|after lunch)\b/.test(p) ? "afternoon"
    : undefined;
  const dow = weekdayOf(today);
  const startOfNextWeek = addDays(today, ((8 - dow) % 7) || 7); // next Monday
  const day = (from: string, to = from): ResolvedDays => ({ from, to, ...(partOfDay ? { partOfDay } : {}), meaning: from === to ? dayLabel(from) : `${dayLabel(from)} to ${dayLabel(to)}` });

  let m: RegExpMatchArray | null;
  if ((m = p.match(/\b(\d{4})-(\d{2})-(\d{2})\b/))) return day(`${m[1]}-${m[2]}-${m[3]}`);
  if (/\b(today|tonight|this (morning|afternoon|arvo))\b/.test(p)) return day(today);
  if (/\bday after tomorrow\b/.test(p)) return day(addDays(today, 2));
  if (/\b(tomorrow|tmrw|tmr)\b/.test(p)) return day(addDays(today, 1));
  if ((m = p.match(/\bin (\d{1,2}) days?\b/))) return day(addDays(today, Number(m[1])));
  if (/\bnext weekend\b/.test(p)) { const sat = addDays(startOfNextWeek, 5); return day(sat, addDays(sat, 1)); }
  if (/\b(this )?weekend\b/.test(p)) { const sat = addDays(today, (6 - dow + 7) % 7); return day(dow === 0 ? today : sat, dow === 0 ? today : addDays(sat, 1)); }
  if (/\bnext week\b/.test(p)) return day(startOfNextWeek, addDays(startOfNextWeek, 6));
  if (/\b(this week|later this week)\b/.test(p)) return day(today, addDays(startOfNextWeek, -1));
  if ((m = p.match(/\b(next|this|coming)?\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday|sun|mon|tues?|weds?|thur?s?|fri|sat)\b/))) {
    const target = DAY_WORDS[m[2]!]!;
    if (m[1] === "next") return day(addDays(startOfNextWeek, (target + 6) % 7));
    return day(addDays(today, (target - dow + 7) % 7));
  }
  // "18th", "the 18th", "18 Dec", "Dec 18", "18/12"
  const dm = p.match(/\b(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+([a-z]{3,9})\b/) ?? null;
  const md = p.match(/\b([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\b/) ?? null;
  const slash = p.match(/\b(\d{1,2})\/(\d{1,2})\b/);
  const ord = p.match(/\b(?:the )?(\d{1,2})(st|nd|rd|th)\b/);
  let dd: number | undefined, mm: number | undefined;
  if (dm && MONTH_WORDS[dm[2]!]) [dd, mm] = [Number(dm[1]), MONTH_WORDS[dm[2]!]];
  else if (md && MONTH_WORDS[md[1]!]) [dd, mm] = [Number(md[2]), MONTH_WORDS[md[1]!]];
  else if (slash) [dd, mm] = [Number(slash[1]), Number(slash[2])];
  else if (ord) dd = Number(ord[1]);
  if (dd !== undefined && dd >= 1 && dd <= 31) {
    const [y, mo] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
    let year = y, month = mm ?? mo;
    let iso = `${year}-${String(month).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    if (iso < today) {
      if (mm === undefined) { month = mo === 12 ? 1 : mo + 1; year = mo === 12 ? y + 1 : y; } else year = y + 1;
      iso = `${year}-${String(month).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    }
    return day(iso);
  }
  if (/\b(asap|soonest|earliest|soon|first available|any ?time|whenever)\b/.test(p)) return day(today, addDays(today, horizonDays));
  return undefined;
}

/** "Tuesday 15 Dec" */
export const dayLabel = (localDate: string): string => `${DAYS[weekdayOf(localDate)]} ${Number(localDate.slice(8, 10))} ${MONTHS[Number(localDate.slice(5, 7)) - 1]}`;
