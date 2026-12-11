import type { BusinessConfig } from "../contracts/config";
import { daysBetween, weekdayOf } from "./dates";

export type DateAvailability = {
  date: string;
  weekday: number;
  /** Set when the whole date cannot be held. */
  dateReason?: string;
  resources: { resourceId: string; status: "free" | "booked" | "held" | "too_small" }[];
  fitting: string[];
};

export function availabilityFor(
  config: BusinessConfig,
  date: string,
  today: string,
  quantity?: number,
): DateAvailability {
  const a = config.availability;
  const closed = a.closedDates.find((d) => d.date === date);
  const lead = daysBetween(today, date);
  let dateReason: string | undefined;
  if (lead < 0) dateReason = "in_the_past";
  else if (lead < a.minLeadDays) dateReason = "too_soon";
  else if (date > a.bookableUntil) dateReason = "beyond_bookable_window";
  else if (closed) dateReason = `closed: ${closed.reason}`;
  else if (!a.openWeekdays.includes(weekdayOf(date))) dateReason = "closed_weekday";

  const resources = a.resources.map((r) => {
    const entry = a.entries.find((e) => e.date === date && e.resourceId === r.id);
    const status: "free" | "booked" | "held" | "too_small" = entry
      ? entry.status
      : quantity !== undefined && quantity > r.capacity
        ? "too_small"
        : "free";
    return { resourceId: r.id, status };
  });

  return {
    date,
    weekday: weekdayOf(date),
    ...(dateReason ? { dateReason } : {}),
    resources,
    fitting: dateReason ? [] : resources.filter((r) => r.status === "free").map((r) => r.resourceId),
  };
}
