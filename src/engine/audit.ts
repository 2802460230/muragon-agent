import type { TraceEvent } from "../contracts/trace";

/**
 * Proves from the log alone that no booking was written without confirmation:
 * every booking_written needs a proposed event with the same hash, and a confirmed event
 * from the first customer message after that proposal.
 */
export function auditBookings(events: TraceEvent[]): string[] {
  const errors: string[] = [];
  for (const b of events.filter((e): e is Extract<TraceEvent, { kind: "booking_written" }> => e.kind === "booking_written")) {
    const proposed = events.find((e) => e.kind === "gate" && e.gateEvent === "proposed" && e.proposalId === b.proposalId);
    if (!proposed || proposed.kind !== "gate") {
      errors.push(`${b.bookingId}: no proposal`);
      continue;
    }
    if (proposed.detailsHash !== b.detailsHash) errors.push(`${b.bookingId}: details changed after proposal`);
    const nextCustomer = events.find((e) => e.seq > proposed.seq && e.kind === "customer_message");
    const confirmed = events.find((e) => e.kind === "gate" && e.gateEvent === "confirmed" && e.proposalId === b.proposalId);
    if (!confirmed || confirmed.kind !== "gate") errors.push(`${b.bookingId}: no confirmation`);
    else if (!nextCustomer || nextCustomer.kind !== "customer_message" || confirmed.customerMessageId !== nextCustomer.messageId || b.confirmedByMessageId !== nextCustomer.messageId)
      errors.push(`${b.bookingId}: confirmed by a message other than the next one`);
  }
  return errors;
}
