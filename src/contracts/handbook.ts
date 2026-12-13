import { z } from "zod";
import { Business, Fee, Id, Policy, ServiceArea, ServiceItem, Templates, type PricingRules } from "./data";
import type { DomainPack } from "./pack";

/**
 * The business handbook: everything the agent needs to know about one company, in one plain file an owner can read
 * and edit (fixtures/<business>/business.json). It holds facts and preferences only; how to sell, reason and stay
 * safe lives in the engine. The engine never assumes anything about a business that isn't written here.
 *
 * Live operational data (jobs, customers, schedule, quotes, invoices, staff) is not in this file: it's read from the
 * business's own system through its connector.
 */

const Time = z.string().regex(/^\d{2}:\d{2}$/);
const Day = z.enum(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);
const Hours = z.union([z.literal("closed"), z.string().regex(/^\d{2}:\d{2}-\d{2}:\d{2}$/)]);
const Range = { from: z.number().nonnegative(), to: z.number().nonnegative() };

/** How a service is priced, written the way an owner would say it. */
const Price = z.union([
  z.object({ fixed: z.number().nonnegative() }).strict(),
  z.object({ rate: z.number().nonnegative(), per: z.string() }).strict(),
  z.object({ each: z.object(Range).strict(), countedBy: Id, max: z.number().int().positive() }).strict(),
  z
    .object({
      ...Range,
      plus: z.object({ each: z.string(), measuredBy: Id, over: z.number().nonnegative(), ...Range }).strict().optional(),
    })
    .strict(),
]);

export const Handbook = z
  .object({
    about: z
      .object({
        id: Id,
        name: z.string(),
        fictional: z.boolean().default(false),
        disclosure: z.string().default(""),
        timezone: z.string(),
        currency: z.string().length(3),
        /** e.g. "Prices include GST." */
        prices: z.string(),
        /** How the agent refers to the person it checks with: "the boss", "the office". */
        whoWeCheckWith: z.string().default("the boss"),
      })
      .strict(),
    hours: z.object({ ...Object.fromEntries(Day.options.map((d) => [d, Hours])), publicHolidays: z.literal("closed").optional() } as Record<string, z.ZodTypeAny>).strict(),
    /** Dates the business is closed: the public holidays its hours say it closes for, and its own shutdowns. No visits are offered on them. */
    closedOn: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), why: z.string() }).strict()).default([]),
    visits: z
      .object({
        /** Customers get an arrival window this long, e.g. 7 to 9am. */
        arrivalWindowMinutes: z.number().int().positive(),
        windowStarts: z.partialRecord(Day, z.array(Time)),
        minNoticeHours: z.number().int().min(0),
        bookAheadDays: z.number().int().positive(),
        /** Changes or cancellations are free with at least this much notice. */
        freeChangeNoticeHours: z.number().int().min(0).default(24),
        /** How long a customer has to say yes to a proposed time before it lapses. */
        confirmWithinMinutes: z.number().int().positive().default(30),
      })
      .strict(),
    /** Postcode: suburbs. */
    area: z.record(z.string().regex(/^\d{4}$/), z.array(z.string())),
    /** Charges on top of a job's price. A service names the one that applies to its visit. */
    fees: z.array(Fee).default([]),
    services: z.array(
      z
        .object({
          id: Id,
          name: z.string(),
          /** The industry pack's job type: decides what to ask before pricing and booking. */
          type: Id,
          price: Price,
          /** "free quote", "included in the price", or the id of the fee that applies (e.g. "visit-fee"). */
          visit: z.string(),
          notes: z.array(z.string()).default([]),
        })
        .strict(),
    ),
    roundPricesTo: z.number().int().positive().default(10),
    deposit: z.object({ over: z.number().nonnegative(), percent: z.number().positive().max(100) }).strict().optional(),
    /** Topic: what the business says about it. */
    policies: z.record(z.string(), z.string()).default({}),
    followUps: z
      .object({
        quoteAfterDays: z.number().int().positive().default(5),
        maxQuoteFollowUps: z.number().int().positive().default(1),
        invoiceDueDays: z.number().int().positive().default(14),
        checkInAfterMonths: z.number().int().positive().default(12),
        askTimeoutMinutes: z.number().int().positive().default(15),
      })
      .strict()
      .prefault({}),
    links: z.object({ payment: z.string().optional(), review: z.string().optional() }).strict().default({}),
    ownerDefaults: z.record(z.string(), z.enum(["do", "ask", "never"])).default({}),
    messages: z.record(z.string(), z.string()),
  })
  .strict();
export type Handbook = z.infer<typeof Handbook>;

const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
const src = (record: string) => ({ system: "business-handbook", record, synthetic: true });

export type BusinessData = {
  business: Business;
  services: ServiceItem[];
  rules: PricingRules;
  area: ServiceArea;
  policies: Policy[];
  templates: Templates;
  fees: Fee[];
};

/**
 * Checks a handbook for mistakes that would otherwise reach a customer, and turns it into the engine's types.
 * Throws one error listing every problem, in plain words, so a bad setup fails at load, never mid-conversation.
 */
export function readHandbook(raw: unknown, pack?: DomainPack): BusinessData {
  const parsed = Handbook.safeParse(raw);
  if (!parsed.success) throw new Error(`The business file has problems:\n${parsed.error.issues.map((i) => `- ${i.path.join(".")}: ${i.message}`).join("\n")}`);
  const h = parsed.data;
  const problems: string[] = [];
  const feeIds = new Set(h.fees.map((f) => f.id));
  const visitOf = (v: string): ServiceItem["visit"] | undefined => (v === "free quote" ? "free_quote" : v === "included in the price" ? "priced" : feeIds.has(v) ? v : undefined);
  for (const s of h.services) {
    if (!visitOf(s.visit)) problems.push(`Service "${s.name}" has visit "${s.visit}": use "free quote", "included in the price", or one of the fees (${[...feeIds].join(", ") || "none listed"}).`);
    if (s.visit === "included in the price" && !("fixed" in s.price)) problems.push(`Service "${s.name}" says the visit is the price, so it needs a fixed price.`);
    if (pack && !pack.categories.some((c) => c.id === s.type)) problems.push(`Service "${s.name}" has type "${s.type}", which the ${pack.id} pack doesn't know (${pack.categories.map((c) => c.id).join(", ")}).`);
    const p = s.price;
    if (pack && "each" in p && !pack.categories.flatMap((c) => c.fields).some((f) => f.id === p.countedBy)) problems.push(`Service "${s.name}" is counted by "${p.countedBy}", which isn't a job detail in the pack.`);
  }
  if (!Object.keys(h.area).length) problems.push("No service area: list at least one postcode.");
  for (const [day, starts] of Object.entries(h.visits.windowStarts))
    if (h.hours[day] === "closed" && starts.length) problems.push(`Visits start on ${day}, but the business is closed that day.`);
  if (problems.length) throw new Error(`The business file has problems:\n${problems.map((p) => `- ${p}`).join("\n")}`);

  const hours = DAYS.flatMap((d, i) => (h.hours[d] && h.hours[d] !== "closed" ? [{ weekday: i, open: String(h.hours[d]).slice(0, 5), close: String(h.hours[d]).slice(6, 11) }] : []));
  const business = Business.parse({
    id: h.about.id,
    name: h.about.name,
    fictional: h.about.fictional,
    disclosure: h.about.disclosure,
    timezone: h.about.timezone,
    currency: h.about.currency,
    taxNote: h.about.prices,
    hours,
    visitWindows: {
      lengthMinutes: h.visits.arrivalWindowMinutes,
      starts: Object.fromEntries(Object.entries(h.visits.windowStarts).map(([d, s]) => [String(DAYS.indexOf(d as (typeof DAYS)[number])), s])),
      minLeadHours: h.visits.minNoticeHours,
      horizonDays: h.visits.bookAheadDays,
    },
    followUp: { afterDays: h.followUps.quoteAfterDays, maxMessages: h.followUps.maxQuoteFollowUps },
    proposalTtlMinutes: h.visits.confirmWithinMinutes,
    staffReference: h.about.whoWeCheckWith,
    askTimeoutMinutes: h.followUps.askTimeoutMinutes,
    autonomy: h.ownerDefaults,
    changeNoticeHours: h.visits.freeChangeNoticeHours,
    closedDates: h.closedOn,
    ...(h.deposit ? { deposit: { overAmount: h.deposit.over, percent: h.deposit.percent } } : {}),
    ...(h.links.payment ? { paymentUrl: h.links.payment } : {}),
    ...(h.links.review ? { reviewUrl: h.links.review } : {}),
    invoiceTermsDays: h.followUps.invoiceDueDays,
    reactivateAfterMonths: h.followUps.checkInAfterMonths,
    source: src("about"),
  });
  const services = h.services.map((s) =>
    ServiceItem.parse({
      id: s.id,
      name: s.name,
      categoryId: s.type,
      pricing:
        "fixed" in s.price ? { kind: "fixed", amount: s.price.fixed }
        : "rate" in s.price ? { kind: "rate", amount: s.price.rate, per: s.price.per }
        : "each" in s.price ? { kind: "per_unit", low: s.price.each.from, high: s.price.each.to, quantityField: s.price.countedBy, maxQuantity: s.price.max }
        : { kind: "range", low: s.price.from, high: s.price.to, ...(s.price.plus ? { extra: { field: s.price.plus.measuredBy, included: s.price.plus.over, low: s.price.plus.from, high: s.price.plus.to, unit: s.price.plus.each } } : {}) },
      visit: visitOf(s.visit),
      notes: s.notes,
      source: src(`services/${s.id}`),
    }),
  );
  return {
    business,
    services,
    rules: { roundTo: h.roundPricesTo },
    area: ServiceArea.parse({ areas: Object.entries(h.area).map(([postcode, suburbs]) => ({ postcode, suburbs })), source: src("area") }),
    policies: Object.entries(h.policies).map(([topic, text]) => Policy.parse({ id: topic.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, ""), topic, text, source: src(`policies/${topic}`) })),
    templates: Templates.parse({ ...h.messages, source: src("messages") }),
    fees: h.fees,
  };
}
