import { z } from "zod";

/**
 * Standard data types. Every connector maps a business's own systems into these.
 * Every fact carries provenance so a reply can be traced back to the record it came from.
 */

export const Id = z.string().regex(/^[a-z0-9-]+$/);
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const LocalDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/); // business local time

export const Provenance = z
  .object({
    system: z.string(), // e.g. "servicem8", "business-docs"
    record: z.string(), // record id or document name
    synthetic: z.boolean(), // true for demo data written by us
  })
  .strict();

/**
 * Guardrails that can be switched off during development to measure the agent with and without them
 * (Darrus, 9 Dec). All on by default. Every one must be back on before a real customer is contacted:
 * several are law (Spam Act, Australian Consumer Law), not just policy.
 * Not switchable, ever: the agent never claims to be human when sincerely asked, never writes fake reviews,
 * never clones a voice without consent. Also always on because they are about accuracy: the confirmation gate,
 * the fact-checker, the emergency script, no DIY instructions.
 */
export const GUARDRAILS = {
  aiIntro: "The first message says it's an AI assistant (Australian Consumer Law: not misleading)",
  honestSales: "Honest selling rules in the prompt: no pressure, no unbacked claims, no promised refunds",
  optOutLine: "Marketing messages must include how to opt out (Spam Act 2003)",
  identityCheck: "Existing bookings can only be changed from the mobile on file",
} as const;
export type Guardrail = keyof typeof GUARDRAILS;
export type Guardrails = Record<Guardrail, boolean>;
export const ALL_GUARDRAILS_ON: Guardrails = { aiIntro: true, honestSales: true, optOutLine: true, identityCheck: true };

/** "off" (all off), "on", or a list like "aiIntro=off,honestSales=off". Unknown names are an error. */
export function parseGuardrails(spec: string | undefined): Guardrails {
  const g = { ...ALL_GUARDRAILS_ON };
  const s = (spec ?? "").trim();
  if (!s || s === "on") return g;
  if (s === "off") return { aiIntro: false, honestSales: false, optOutLine: false, identityCheck: false };
  for (const part of s.split(",")) {
    const [k, v] = part.split("=").map((x) => x.trim());
    if (!k || !(k in GUARDRAILS) || (v !== "on" && v !== "off")) throw new Error(`GUARDRAILS: can't read "${part}". Use names ${Object.keys(GUARDRAILS).join(", ")} with =on or =off.`);
    g[k as Guardrail] = v === "on";
  }
  return g;
}

/** What the assistant may do on its own ("do"), only with a person's OK ("ask"), or not at all ("never"). */
export const AutonomyLevel = z.enum(["do", "ask", "never"]);
export const AUTONOMY_ACTIONS = {
  book: "Book a new visit",
  reschedule: "Move a booked visit",
  cancel: "Cancel a booked visit",
  acceptQuote: "Accept a quote and schedule the job",
  reminder: "Send appointment reminders",
  reviewRequest: "Ask for a review after a job",
  reactivation: "Check in with past customers",
  invoiceChase: "Remind about overdue invoices",
} as const;
export type AutonomyAction = keyof typeof AUTONOMY_ACTIONS;
export const Autonomy = z
  .object({
    book: AutonomyLevel.default("do"),
    reschedule: AutonomyLevel.default("do"),
    cancel: AutonomyLevel.default("ask"),
    acceptQuote: AutonomyLevel.default("ask"),
    reminder: AutonomyLevel.default("do"),
    reviewRequest: AutonomyLevel.default("do"),
    reactivation: AutonomyLevel.default("ask"),
    invoiceChase: AutonomyLevel.default("ask"),
  })
  .strict();
export type Autonomy = z.infer<typeof Autonomy>;

export const Business = z
  .object({
    id: Id,
    name: z.string(),
    fictional: z.boolean(),
    disclosure: z.string(),
    timezone: z.string(),
    currency: z.string().length(3),
    taxNote: z.string(),
    hours: z.array(z.object({ weekday: z.number().int().min(0).max(6), open: z.string(), close: z.string() }).strict()),
    visitWindows: z.object({
      lengthMinutes: z.number().int().positive(),
      starts: z.record(z.string(), z.array(z.string())), // weekday -> local start times
      minLeadHours: z.number().int().min(0),
      horizonDays: z.number().int().positive(),
    }),
    followUp: z.object({ afterDays: z.number().int().positive(), maxMessages: z.number().int().positive() }).strict(),
    proposalTtlMinutes: z.number().int().positive(),
    /** How the assistant refers to the person it checks with, e.g. "the boss" or "the office". */
    staffReference: z.string().default("the boss"),
    /** Minutes to wait for a staff answer before telling the customer someone will follow up. */
    askTimeoutMinutes: z.number().int().positive().default(15),
    autonomy: Autonomy.prefault({}),
    /** Free changes or cancellations need at least this much notice. */
    changeNoticeHours: z.number().int().min(0).default(24),
    /** Days with no visits (public holidays, shutdowns), as local dates. */
    closedDates: z.array(z.object({ date: z.string(), why: z.string() }).strict()).default([]),
    /** Jobs over this amount need a deposit of this percent before work starts. */
    deposit: z.object({ overAmount: z.number().nonnegative(), percent: z.number().positive().max(100) }).strict().optional(),
    /** Link for payments; {jobId} is filled in. */
    paymentUrl: z.string().optional(),
    /** Where customers leave a review. */
    reviewUrl: z.string().optional(),
    invoiceTermsDays: z.number().int().positive().default(14),
    /** Past customers with no job for this long get a check-in. */
    reactivateAfterMonths: z.number().int().positive().default(12),
    source: Provenance,
  })
  .strict();

const Money = z.number().nonnegative();

/**
 * A charge on top of a job's price, as the business describes it. Never part of a price range: a range is the job,
 * fees are extra. `say` is the business's own wording for telling a customer about it.
 */
export const Fee = z
  .object({
    id: Id,
    name: z.string(),
    amount: Money,
    /** For rates: "hour", "metre". Absent for a one-off fee. */
    per: z.string().optional(),
    say: z.string(),
  })
  .strict();
export type Fee = z.infer<typeof Fee>;

export const ServiceItem = z
  .object({
    id: Id,
    name: z.string(),
    categoryId: Id, // must exist in the domain pack
    pricing: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("fixed"), amount: Money }).strict(),
      z.object({ kind: z.literal("rate"), amount: Money, per: z.string() }).strict(),
      z
        .object({
          kind: z.literal("per_unit"),
          low: Money,
          high: Money,
          quantityField: Id,
          maxQuantity: z.number().int().positive(),
        })
        .strict(),
      z
        .object({
          kind: z.literal("range"),
          low: Money,
          high: Money,
          extra: z
            .object({ field: Id, included: z.number().nonnegative(), low: Money, high: Money, unit: z.string() })
            .strict()
            .optional(),
        })
        .strict(),
    ]),
    /** What the first visit costs: a free quote visit, included in this (fixed) price, or the id of a fee that applies. */
    visit: z.union([z.literal("free_quote"), z.literal("priced"), Id]),
    notes: z.array(z.string()),
    source: Provenance,
  })
  .strict();

export const PricingRules = z.object({ roundTo: z.number().int().positive() }).strict();

export const ServiceArea = z
  .object({
    areas: z.array(z.object({ postcode: z.string().regex(/^\d{4}$/), suburbs: z.array(z.string()) }).strict()),
    source: Provenance,
  })
  .strict();

export const Policy = z.object({ id: Id, topic: z.string(), text: z.string(), source: Provenance }).strict();

export const Templates = z
  .object({
    missedCall: z.string(),
    newLead: z.string(),
    followUp: z.string(),
    optOutConfirmed: z.string(),
    callbackConfirmed: z.string(),
    proposal: z.string(),
    visitFeeFree: z.string(),
    visitFeePriced: z.string(),
    bookingConfirmed: z.string(),
    bookingLost: z.string(),
    emergency: z.string(),
    handoff: z.string(),
    handoffRepeat: z.string(),
    proposeReschedule: z.string(),
    proposeCancel: z.string(),
    proposeQuote: z.string(),
    depositLine: z.string(),
    rescheduled: z.string(),
    cancelled: z.string(),
    quoteAccepted: z.string(),
    depositLink: z.string(),
    approvalPending: z.string(),
    reminder: z.string(),
    reviewRequest: z.string(),
    reactivation: z.string(),
    invoiceChase: z.string(),
    source: Provenance,
  })
  .strict();

export const StaffMember = z.object({ id: z.string(), name: z.string(), source: Provenance }).strict();

export const BusyBlock = z
  .object({ staffId: z.string(), start: LocalDateTime, end: LocalDateTime, source: Provenance })
  .strict();

export const OpenQuote = z
  .object({
    jobId: z.string(),
    description: z.string(),
    quoteDate: IsoDate,
    customerFirstName: z.string(),
    mobile: z.string(),
    source: Provenance,
  })
  .strict();

export const Visit = z.object({ visitId: z.string(), staffId: z.string(), start: LocalDateTime, end: LocalDateTime }).strict();

/** A customer's job in the business's system: a quote, booked work, or finished work. */
export const Job = z
  .object({
    jobId: z.string(),
    status: z.enum(["quote", "scheduled", "completed"]),
    description: z.string(),
    address: z.string(),
    amount: z.number().nonnegative().optional(),
    customerFirstName: z.string(),
    mobile: z.string(),
    quoteDate: IsoDate.optional(),
    completedDate: IsoDate.optional(),
    paid: z.boolean().optional(),
    visits: z.array(Visit),
    source: Provenance,
  })
  .strict();

/** Past conversations: style and question examples only, never a source of facts. */
export const ConversationExample = z
  .object({
    id: z.string(),
    channel: z.enum(["sms", "email", "web", "phone_transcript"]),
    redacted: z.boolean(),
    messages: z.array(z.object({ from: z.enum(["customer", "business"]), text: z.string() }).strict()).min(2),
    source: Provenance,
  })
  .strict();

export type Business = z.infer<typeof Business>;
export type ServiceItem = z.infer<typeof ServiceItem>;
export type PricingRules = z.infer<typeof PricingRules>;
export type ServiceArea = z.infer<typeof ServiceArea>;
export type Policy = z.infer<typeof Policy>;
export type Templates = z.infer<typeof Templates>;
export type StaffMember = z.infer<typeof StaffMember>;
export type BusyBlock = z.infer<typeof BusyBlock>;
export type OpenQuote = z.infer<typeof OpenQuote>;
export type Job = z.infer<typeof Job>;
export type Visit = z.infer<typeof Visit>;
export type ConversationExample = z.infer<typeof ConversationExample>;
