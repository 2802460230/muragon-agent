/** Dates here are calendar dates in the business's own time zone, so UTC maths is safe. */

export const weekdayOf = (iso: string): number => new Date(`${iso}T00:00:00Z`).getUTCDay();

export const monthOf = (iso: string): number => Number(iso.slice(5, 7));

export const daysBetween = (from: string, to: string): number =>
  Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

export const localDate = (instant: string | Date, timeZone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(instant),
  );

export const matchesWhen = (iso: string, when: { weekdays?: number[]; months?: number[] }): boolean =>
  (when.weekdays === undefined || when.weekdays.includes(weekdayOf(iso))) &&
  (when.months === undefined || when.months.includes(monthOf(iso)));
