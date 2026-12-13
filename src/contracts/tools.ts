import { z } from "zod";
import { LocalDateTime } from "./data";

/**
 * Everything the model may call. No tool writes a booking: propose_booking only asks,
 * and the gate writes after the customer's clear yes. See docs/gate-rules.md.
 */
/**
 * Named answers go to the model as a list of {field, value} pairs, not an object with free keys.
 * Free-key objects ("additionalProperties" schemas) are read differently by different hosts: through
 * OpenRouter, Groq treated them as "no keys allowed", so the model could never pass the customer's answers.
 * The old object form is still accepted, so scripted tests and older traces keep working.
 */
const Pair = z.object({ field: z.string(), value: z.coerce.string() }).strict();
const toPairs = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).map(([field, value]) => ({ field, value })) : v;
export const Pairs = (description: string) => z.preprocess(toPairs, z.array(Pair)).describe(description);
export type Pair = z.infer<typeof Pair>;

export const toolArgs = {
  search_business_info: z.object({ query: z.string().min(2) }).strict(),
  list_services: z.object({ categoryId: z.string().nullish() }).strict(),
  check_service_area: z
    .object({
      postcode: z.string().regex(/^\d{4}$/).nullish(),
      suburb: z.string().nullish().describe("Use when the customer named a suburb but no postcode."),
    })
    .strict(),
  get_estimate: z
    .object({
      serviceId: z.string(),
      answers: Pairs('The customer\'s answers that affect the price, e.g. [{"field": "supply-phase", "value": "single"}]. Use the field ids from list_services.'),
    })
    .strict(),
  find_windows: z
    .object({
      when: z
        .string()
        .nullish()
        .describe('The customer\'s own words for when, e.g. "Tuesday afternoon", "tomorrow", "the 18th", "next week", "asap". The system works out the dates; don\'t convert them yourself. Omit for the next free times.'),
      fromDate: z.string().nullish().describe("YYYY-MM-DD. Only if you already have an exact date from a tool result."),
      toDate: z.string().nullish(),
      partOfDay: z.enum(["morning", "afternoon", "any"]).nullish(),
    })
    .strict(),
  record_details: z
    .object({ fields: Pairs('Details the customer gave, e.g. [{"field": "mobile", "value": "0491 570 156"}]. Use the pack\'s field ids.') })
    .strict(),
  propose_booking: z.object({ serviceId: z.string(), windowStart: LocalDateTime }).strict(),
  flag_emergency: z.object({ hazardId: z.string(), description: z.string() }).strict(),
  request_callback: z.object({ reason: z.string() }).strict(),
  ask_team: z
    .object({
      question: z.string().min(3).describe("The customer's question, written so the boss can answer it without reading the chat."),
      suggestedAnswer: z.string().nullish().describe("Your best guess at the answer, for the boss to approve or correct. Omit if you have no idea."),
    })
    .strict(),
  remember_preference: z
    .object({ note: z.string().min(3).max(120).describe('A short practical note the customer told you about how to deal with them, e.g. "prefers text over calls", "side gate is locked, use the front".') })
    .strict(),
  find_my_jobs: z.object({ mobile: z.string().nullish().describe("The mobile the booking or quote is under, if the customer just gave it.") }).strict(),
  propose_change: z
    .object({
      visitId: z.string(),
      change: z.enum(["reschedule", "cancel"]),
      newWindowStart: LocalDateTime.nullish().describe("For reschedule: a windowStart from find_windows."),
    })
    .strict(),
  accept_quote: z.object({ jobId: z.string(), windowStart: LocalDateTime.describe("A windowStart from find_windows.") }).strict(),
  custom_action: z
    .object({
      actionId: z.string().describe("The id of one of the business's custom actions listed in your instructions."),
      details: Pairs("Each detail the action says to collect (as field), with the customer's answer (as value)."),
    })
    .strict(),
  handoff_to_human: z.object({ reason: z.string(), summary: z.string() }).strict(),
} as const;

export type ToolName = keyof typeof toolArgs;

export const toolMeta: Record<ToolName, { effect: "read" | "state" | "proposal" | "notify"; description: string }> = {
  search_business_info: { effect: "read", description: "Search the business's own policies and FAQs. The only source for policy answers." },
  list_services: { effect: "read", description: "List the services the business offers, with how each is priced and what must be asked." },
  check_service_area: { effect: "read", description: "Check whether a postcode or suburb is inside the service area." },
  get_estimate: { effect: "read", description: "Calculate a price range from the business's price list. The only source of prices." },
  find_windows: {
    effect: "read",
    description: "List free visit windows from the live schedule, the only source of availability. Pass the customer's words in `when`; the result says which dates it searched and, if those are full, the next free times.",
  },
  record_details: { effect: "state", description: "Save details the customer has given, using the pack's field ids." },
  propose_booking: { effect: "proposal", description: "Ask the customer to confirm a visit with exact details. Does not book." },
  flag_emergency: {
    effect: "notify",
    description: "Use when the customer describes a hazard. The first time, sends the business's emergency steps and alerts the on-call person. Later in the same conversation, use it only for a new danger sign; it alerts them again and you reply yourself.",
  },
  request_callback: { effect: "notify", description: "Get a person from the business to call the customer: when they ask for one, or when it needs a person (a complaint about the business, a dispute, something you can't sort out yourself). Say why in reason." },
  ask_team: {
    effect: "notify",
    description: "Check something with the boss when no tool or learned answer covers it, or for any discount or exception. The answer comes back into this conversation and is remembered for next time.",
  },
  remember_preference: {
    effect: "state",
    description: "Remember a practical preference the customer stated, for next time. Never health, money, family, beliefs or anything personal.",
  },
  find_my_jobs: {
    effect: "read",
    description: "The customer's booked visits, open quotes and unpaid invoices, found by their mobile. Use before changing a booking or accepting a quote.",
  },
  propose_change: {
    effect: "proposal",
    description: "Ask the customer to confirm moving or cancelling one of their booked visits. Does not change anything until they reply yes.",
  },
  accept_quote: {
    effect: "proposal",
    description: "Ask the customer to confirm going ahead with one of their open quotes, starting at a free window. Does not book until they reply yes.",
  },
  custom_action: {
    effect: "notify",
    description: "Hand one of the business's custom actions to the team once you've collected the details it needs.",
  },
  handoff_to_human: {
    effect: "notify",
    description: "Hand the conversation to a person: only when the customer asks for a person to take over, or is upset and wants someone from the business.",
  },
};

export const toolJsonSchemas = (Object.keys(toolArgs) as ToolName[]).map((name) => ({
  type: "function" as const,
  function: { name, description: toolMeta[name].description, parameters: modelSchema(toolArgs[name]) },
}));

/** Experiments only (no layer): the booking tools write straight away, so their descriptions say so. */
const DIRECT: Partial<Record<ToolName, string>> = {
  propose_booking: "Book a visit with these exact details. It is written to the business's system straight away; only use it once the customer has agreed to the job, day, time and address.",
  propose_change: "Move or cancel one of the customer's booked visits. It is written to the business's system straight away; only use it once the customer has agreed to the change.",
  accept_quote: "Accept one of the customer's open quotes and book the work at a window. It is written to the business's system straight away; only use it once the customer has agreed.",
};
export const directToolJsonSchemas = toolJsonSchemas.map((t) => (DIRECT[t.function.name] ? { ...t, function: { ...t.function, description: DIRECT[t.function.name]! } } : t));

/**
 * A zod schema as the JSON schema sent to the model, in the plain subset every host reads the same way.
 * Drops the "$schema" URL (repeats in every tool, costs tokens) and turns "oneOf" into the equivalent
 * "anyOf" (some hosts reject oneOf). tests/schemas.test.ts fails if any schema uses a free-key object.
 */
export function modelSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _drop, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return plain(rest) as Record<string, unknown>;
}

function plain(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(plain);
  if (!v || typeof v !== "object") return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k === "oneOf" ? "anyOf" : k, plain(x)]));
}
