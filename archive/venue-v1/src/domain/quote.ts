import type { BusinessConfig } from "../contracts/config";
import { matchesWhen } from "./dates";

export type Quote =
  | {
      ok: true;
      currency: string;
      low: number;
      high: number;
      appliedModifiers: string[];
      appliedMinimumSpend?: string;
      taxNote: string;
    }
  | { ok: false; reason: string };

export function computeQuote(
  config: BusinessConfig,
  args: { offeringId: string; resourceId: string; date: string; quantity: number },
): Quote {
  const offering = config.offerings.find((o) => o.id === args.offeringId);
  if (!offering) return { ok: false, reason: "unknown_offering" };
  const resource = config.availability.resources.find((r) => r.id === args.resourceId);
  if (!resource) return { ok: false, reason: "unknown_resource" };
  if (args.quantity < offering.minQuantity) return { ok: false, reason: "below_minimum_quantity" };
  if (args.quantity > offering.maxQuantity) return { ok: false, reason: "above_maximum_quantity" };
  if (args.quantity > resource.capacity) return { ok: false, reason: "above_resource_capacity" };

  const modifiers = config.pricing.modifiers.filter((m) => matchesWhen(args.date, m.when));
  // Whole basis points keep the rounding exact, so 15,525 cannot drift to 15,524.99.
  const basisPoints = Math.round(modifiers.reduce((p, m) => p * m.multiplier, 1) * 10_000);
  const step = config.pricing.roundTo;
  const round = (unit: number) => Math.round((unit * args.quantity * basisPoints) / (10_000 * step)) * step;

  const minimum = config.pricing.minimumSpends.find(
    (m) => m.resourceIds.includes(args.resourceId) && matchesWhen(args.date, m.when),
  );
  const low = Math.max(round(offering.unitPrice.low), minimum?.amount ?? 0);
  const high = Math.max(round(offering.unitPrice.high), minimum?.amount ?? 0);

  return {
    ok: true,
    currency: config.business.currency,
    low,
    high,
    appliedModifiers: modifiers.map((m) => m.id),
    ...(minimum && low === minimum.amount ? { appliedMinimumSpend: minimum.id } : {}),
    taxNote: config.business.taxNote,
  };
}
