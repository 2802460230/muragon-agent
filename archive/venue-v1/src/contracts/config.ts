import { z } from "zod";

/** One file per business. The engine reads only this shape, so a new business is a new file. */

export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
const Weekday = z.number().int().min(0).max(6); // 0 = Sunday
const Month = z.number().int().min(1).max(12);
const Id = z.string().regex(/^[a-z0-9-]+$/);

const When = z
  .object({ weekdays: z.array(Weekday).optional(), months: z.array(Month).optional() })
  .strict();

export const Offering = z
  .object({
    id: Id,
    name: z.string(),
    description: z.string(),
    includes: z.array(z.string()),
    unitPrice: z.object({ low: z.number().positive(), high: z.number().positive() }).strict(),
    minQuantity: z.number().int().positive(),
    maxQuantity: z.number().int().positive(),
  })
  .strict();

export const Pricing = z
  .object({
    roundTo: z.number().int().positive(),
    modifiers: z.array(
      z.object({ id: Id, label: z.string(), when: When, multiplier: z.number().positive() }).strict(),
    ),
    minimumSpends: z.array(
      z
        .object({
          id: Id,
          label: z.string(),
          resourceIds: z.array(Id),
          when: When,
          amount: z.number().positive(),
        })
        .strict(),
    ),
  })
  .strict();

export const Resource = z.object({ id: Id, name: z.string(), capacity: z.number().int().positive() }).strict();

export const CalendarAvailability = z
  .object({
    kind: z.literal("calendar"),
    resources: z.array(Resource).min(1),
    openWeekdays: z.array(Weekday).min(1),
    closedDates: z.array(z.object({ date: IsoDate, reason: z.string() }).strict()),
    minLeadDays: z.number().int().min(0),
    bookableUntil: IsoDate,
    entries: z.array(
      z.object({ date: IsoDate, resourceId: Id, status: z.enum(["booked", "held"]) }).strict(),
    ),
  })
  .strict();

// A stock variant joins this union if the second config is built.
export const Availability = z.discriminatedUnion("kind", [CalendarAvailability]);

export const QualificationField = z
  .object({
    id: Id,
    label: z.string(),
    type: z.enum(["text", "number", "date", "email", "phone"]),
    requiredForProposal: z.boolean(),
  })
  .strict();

export const BusinessConfig = z
  .object({
    id: Id,
    version: z.string(),
    business: z
      .object({
        name: z.string(),
        fictional: z.boolean(),
        disclosure: z.string(),
        timezone: z.string(),
        locale: z.string(),
        currency: z.string().length(3),
        taxNote: z.string(),
      })
      .strict(),
    labels: z
      .object({
        quantityUnit: z.string(),
        quantityUnitPlural: z.string(),
        resource: z.string(),
        offering: z.string(),
        hold: z.string(),
      })
      .strict(),
    tone: z.object({ style: z.string(), avoid: z.array(z.string()) }).strict(),
    facts: z.array(z.object({ id: Id, topic: z.string(), answer: z.string() }).strict()),
    offerings: z.array(Offering).min(1),
    pricing: Pricing,
    availability: Availability,
    qualification: z
      .object({
        fields: z.array(QualificationField),
        requireOneOf: z.array(z.array(Id)),
      })
      .strict(),
    rules: z
      .object({
        discounts: z.object({ allowed: z.boolean(), response: z.string() }).strict(),
        handoffWhen: z.array(z.string()),
        handoffMessage: z.string(),
      })
      .strict(),
    holdPolicy: z.object({ holdDays: z.number().int().positive(), proposalTtlMinutes: z.number().int().positive() }).strict(),
  })
  .strict();

export type BusinessConfig = z.infer<typeof BusinessConfig>;
