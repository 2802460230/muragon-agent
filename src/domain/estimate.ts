import type { PricingRules, ServiceItem } from "../contracts/data";
import type { DomainPack } from "../contracts/pack";

export type Estimate =
  | {
      ok: true;
      serviceId: string;
      kind: ServiceItem["pricing"]["kind"];
      low: number;
      high: number;
      per?: string;
      visit: ServiceItem["visit"];
      notes: string[];
      source: string;
    }
  | { ok: false; reason: "unknown_service" | "missing_fields" | "invalid_answer" | "above_maximum"; fields?: string[] };

/** Fields the pack says must be known before a price can be given for this service. */
export const estimateFields = (pack: DomainPack, item: ServiceItem): string[] =>
  (pack.categories.find((c) => c.id === item.categoryId)?.fields ?? []).filter((f) => f.requiredForEstimate).map((f) => f.id);

export function computeEstimate(
  items: ServiceItem[],
  rules: PricingRules,
  pack: DomainPack,
  serviceId: string,
  answers: Record<string, string | number | boolean>,
): Estimate {
  const item = items.find((i) => i.id === serviceId);
  if (!item) return { ok: false, reason: "unknown_service" };
  const missing = estimateFields(pack, item).filter((f) => answers[f] === undefined || answers[f] === "");
  if (missing.length) return { ok: false, reason: "missing_fields", fields: missing };

  const round = (n: number) => Math.round(n / rules.roundTo) * rules.roundTo;
  const num = (field: string) => Number(answers[field]);
  const p = item.pricing;
  const base = { ok: true as const, serviceId, kind: p.kind, visit: item.visit, notes: item.notes, source: item.source.record };

  switch (p.kind) {
    case "fixed":
      return { ...base, low: p.amount, high: p.amount };
    case "rate":
      return { ...base, low: p.amount, high: p.amount, per: p.per };
    case "per_unit": {
      const q = num(p.quantityField);
      if (!Number.isInteger(q) || q < 1) return { ok: false, reason: "invalid_answer", fields: [p.quantityField] };
      if (q > p.maxQuantity) return { ok: false, reason: "above_maximum", fields: [p.quantityField] };
      return { ...base, low: round(p.low * q), high: round(p.high * q) };
    }
    case "range": {
      let extraLow = 0;
      let extraHigh = 0;
      if (p.extra) {
        const q = num(p.extra.field);
        if (!Number.isFinite(q) || q < 0) return { ok: false, reason: "invalid_answer", fields: [p.extra.field] };
        const over = Math.max(0, Math.ceil(q - p.extra.included));
        extraLow = over * p.extra.low;
        extraHigh = over * p.extra.high;
      }
      return { ...base, low: round(p.low + extraLow), high: round(p.high + extraHigh) };
    }
  }
}
