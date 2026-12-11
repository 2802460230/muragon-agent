import type { Connector } from "../contracts/connector";
import { ALL_GUARDRAILS_ON, type Business, type Fee, type Guardrails, type Policy, type PricingRules, type ServiceArea, type ServiceItem, type Templates } from "../contracts/data";
import type { Memory } from "../contracts/memory";
import type { DomainPack } from "../contracts/pack";

/** Read-mostly business data loaded once per conversation. Schedule is always read live. */
export type BusinessContext = {
  connector: Connector;
  pack: DomainPack;
  business: Business;
  services: ServiceItem[];
  rules: PricingRules;
  area: ServiceArea;
  templates: Templates;
  /** Charges on top of job prices, as the business describes them. */
  fees: Fee[];
  /** What the business says about itself: warranty, licence, payment terms, work it doesn't do... */
  policies: Policy[];
  /** What the assistant has learnt. Optional: without it, questions go to a person instead of being asked and remembered. */
  memory?: Memory;
  /** Development switches; all on unless a run turns some off. */
  guardrails: Guardrails;
};

export async function loadContext(connector: Connector, pack: DomainPack, memory?: Memory, guardrails: Guardrails = ALL_GUARDRAILS_ON): Promise<BusinessContext> {
  const [business, services, rules, area, templates, fees, policies] = await Promise.all([
    connector.getBusiness(),
    connector.listServices(),
    connector.getPricingRules(),
    connector.getServiceArea(),
    connector.getTemplates(),
    connector.listFees(),
    connector.listPolicies(),
  ]);
  return { connector, pack, business, services, rules, area, templates, fees, policies, guardrails, ...(memory ? { memory } : {}) };
}

export const money = (n: number) => `$${n.toLocaleString("en-AU")}`;

/** The fee that applies to a service's visit, if any. */
export const visitFee = (ctx: BusinessContext, item: ServiceItem): Fee | undefined => ctx.fees.find((f) => f.id === item.visit);

/** What the business says about the visit for this job, in its own words. */
export function visitFeeLine(ctx: BusinessContext, item: ServiceItem): string {
  const t = ctx.templates;
  if (item.visit === "free_quote") return t.visitFeeFree;
  if (item.visit === "priced" && item.pricing.kind === "fixed") return t.visitFeePriced.replace("{amount}", money(item.pricing.amount));
  return visitFee(ctx, item)?.say ?? "";
}

/** A price or fee as a phrase: "$129", "$118 an hour". */
export const feeAmount = (f: Fee) => `${money(f.amount)}${f.per ? ` per ${f.per}` : ""}`;

/** Fields that must be recorded before a booking can be proposed for this service. */
export function bookingFields(ctx: BusinessContext, item: ServiceItem): string[] {
  const cat = ctx.pack.categories.find((c) => c.id === item.categoryId);
  return [...ctx.pack.contactFields, ...(cat?.fields ?? [])].filter((f) => f.requiredForBooking).map((f) => f.id);
}

export const knownFieldIds = (ctx: BusinessContext) =>
  new Set([...ctx.pack.contactFields, ...ctx.pack.categories.flatMap((c) => c.fields)].map((f) => f.id));
