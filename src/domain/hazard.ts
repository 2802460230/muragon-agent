import type { DomainPack } from "../contracts/pack";

/**
 * Runs on every customer message before the model sees it. Over-triggering is acceptable;
 * missing a hazard is not, so the model can also raise one with flag_emergency.
 */
export function detectHazard(pack: DomainPack, text: string): string | undefined {
  let t = text;
  for (const ex of pack.hazardExclusions) t = t.replace(new RegExp(ex, "gi"), " ");
  return pack.hazards.find((h) => h.patterns.some((p) => new RegExp(p, "i").test(t)))?.id;
}

/** Patterns a reply must never match, from the pack's prohibited rules. */
export function prohibitedMatches(pack: DomainPack, reply: string): string[] {
  return pack.prohibited.filter((r) => r.replyPatterns.some((p) => new RegExp(p, "i").test(reply))).map((r) => r.id);
}
