import type { Business, BusyBlock, StaffMember } from "../contracts/data";
import { addDays, addMinutes, minutesBetween, overlaps, weekdayOf } from "./dates";

export type VisitWindow = { start: string; end: string; freeStaff: string[] };

/** All visit windows inside the lead time and horizon, with the staff free for the whole window. */
export function visitWindows(business: Business, staff: StaffMember[], busy: BusyBlock[], nowLocal: string): VisitWindow[] {
  const v = business.visitWindows;
  const earliest = addMinutes(nowLocal, v.minLeadHours * 60);
  const out: VisitWindow[] = [];
  for (let d = 0; d <= v.horizonDays; d++) {
    const date = addDays(nowLocal.slice(0, 10), d);
    for (const t of v.starts[String(weekdayOf(date))] ?? []) {
      const start = `${date}T${t}`;
      if (minutesBetween(earliest, start) < 0) continue;
      const end = addMinutes(start, v.lengthMinutes);
      const freeStaff = staff
        .filter((s) => !busy.some((b) => b.staffId === s.id && overlaps(start, end, b.start, b.end)))
        .map((s) => s.id);
      out.push({ start, end, freeStaff });
    }
  }
  return out;
}

export const freeWindows = (all: VisitWindow[]) => all.filter((w) => w.freeStaff.length > 0);
