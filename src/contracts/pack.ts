import { z } from "zod";
import { Id } from "./data";

/**
 * A domain pack holds an industry's rules: what to ask, what counts as a hazard,
 * and what the agent must never say. The engine applies packs without knowing the industry.
 */

export const Field = z
  .object({
    id: Id,
    label: z.string(),
    type: z.enum(["text", "number", "phone", "email", "postcode", "address", "choice", "boolean"]),
    choices: z.array(z.string()).optional(),
    requiredForEstimate: z.boolean(),
    requiredForBooking: z.boolean(),
  })
  .strict();

export const DomainPack = z
  .object({
    id: Id,
    version: z.string(),
    contactFields: z.array(Field),
    categories: z.array(z.object({ id: Id, label: z.string(), fields: z.array(Field) }).strict()).min(1),
    hazards: z
      .array(z.object({ id: Id, label: z.string(), patterns: z.array(z.string()).min(1) }).strict())
      .min(1),
    hazardExclusions: z.array(z.string()),
    prohibited: z
      .array(
        z
          .object({ id: Id, rule: z.string(), replyPatterns: z.array(z.string()) })
          .strict(),
      )
      .min(1),
  })
  .strict();

export type DomainPack = z.infer<typeof DomainPack>;
export type Field = z.infer<typeof Field>;
