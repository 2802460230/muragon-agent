import { z } from "zod";
import { IsoDate } from "./config";

/**
 * Everything the model may call. None of these writes a hold: the only code path
 * that writes one is the gate, after the customer confirms. See docs/gate-rules.md.
 */

export const toolArgs = {
  list_offerings: z.object({}).strict(),
  check_availability: z
    .object({
      dateFrom: IsoDate,
      dateTo: IsoDate.optional().describe("Inclusive end of the range. Omit to check one date."),
      weekdays: z.array(z.number().int().min(0).max(6)).optional().describe("0 = Sunday. Limits a range to these weekdays."),
      quantity: z.number().int().positive().optional(),
    })
    .strict(),
  get_quote: z
    .object({
      offeringId: z.string(),
      resourceId: z.string(),
      date: IsoDate,
      quantity: z.number().int().positive(),
    })
    .strict(),
  record_details: z
    .object({ fields: z.record(z.string(), z.union([z.string(), z.number()])) })
    .strict(),
  propose_hold: z
    .object({
      offeringId: z.string(),
      resourceId: z.string(),
      date: IsoDate,
      quantity: z.number().int().positive(),
    })
    .strict(),
  handoff_to_human: z.object({ reason: z.string(), summary: z.string() }).strict(),
} as const;

export type ToolName = keyof typeof toolArgs;

export const toolMeta: Record<ToolName, { effect: "read" | "state" | "proposal" | "handoff"; description: string }> = {
  list_offerings: { effect: "read", description: "List what the business sells, with base per-unit price ranges." },
  check_availability: { effect: "read", description: "Check one date or a date range. The only source of availability." },
  get_quote: { effect: "read", description: "Calculate a price range. The only source of total prices." },
  record_details: { effect: "state", description: "Save details the customer has given, using the configured field ids." },
  propose_hold: {
    effect: "proposal",
    description: "Ask the customer to confirm a hold with exact details. This does not create the hold.",
  },
  handoff_to_human: {
    effect: "handoff",
    description: "Pass the enquiry to a person when unsure, or when the request is outside the rules.",
  },
};

export const toolJsonSchemas = (Object.keys(toolArgs) as ToolName[]).map((name) => ({
  type: "function" as const,
  function: {
    name,
    description: toolMeta[name].description,
    parameters: z.toJSONSchema(toolArgs[name]),
  },
}));
