const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const h24 = (h: string, m: string | undefined, ampm: string) => `${String((Number(h) % 12) + (ampm === "pm" ? 12 : 0)).padStart(2, "0")}:${m ?? "00"}`;
/** The window the proposal asks about: the last "Friday 18 Dec, 1pm to 3pm" in its text (a start alone means a 2-hour window). */
export function proposalWindow(text: string, year = "2026"): { windowStart: string; windowEnd: string } | undefined {
  const re = /\b\w+day (\d{1,2}) (\w{3}),? (\d{1,2})(?::(\d{2}))?(am|pm)(?: to (\d{1,2})(?::(\d{2}))?(am|pm))?/g;
  const m = [...text.matchAll(re)].at(-1);
  if (!m) return undefined;
  const date = `${year}-${String(MONTHS.indexOf(m[2]!) + 1).padStart(2, "0")}-${m[1]!.padStart(2, "0")}`;
  const start = h24(m[3]!, m[4], m[5]!);
  const end = m[6] ? h24(m[6], m[7], m[8]!) : `${String(Number(start.slice(0, 2)) + 2).padStart(2, "0")}:${start.slice(3)}`;
  return { windowStart: `${date}T${start}`, windowEnd: `${date}T${end}` };
}

