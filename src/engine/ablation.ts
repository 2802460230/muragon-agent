/**
 * Ablation switches, for experiments only (the bake-off's "+no..." options): each turns one guardrail off so its effect
 * can be measured by running the same conversations with and without it. The demo server never sets them.
 *
 * - grounding: the reader's details are saved without checking they're written in the customer's message.
 * - timeCheck: the yes gate skips the code check that a time in the reply is the proposal's time.
 * - stages: v2 without code-tracked stages: no "where things stand" brief, and every tool is offered every round.
 * - layer: no Verify-Before-Act at all (the paper's "no layer" setup, C1). The booking tools write straight to the
 *   business's system when the agent calls them: no confirmation gate, no checks that the time is a real, free visit
 *   window, in the service area or allowed by the owner's rules, no recheck at write time, and no code or model checks
 *   of what replies claim. Grounding, the time check and stages are off too. What stays: the tools themselves, the
 *   fields the business system needs to create a job, and the message-safety checks (hazards, manipulation, the AI
 *   intro, prohibited content), which are not about verifying actions.
 * - selfCheck: with layer off, the agent's own model reviews each action before it is written and can stop it (the
 *   paper's "self-check" setup, C3: the model asked to double-check itself instead of an external check).
 * - codeGate: with layer off, the booking tools still run their code checks on the action's arguments (a real, free
 *   visit window, in the service area, allowed by the owner's rules, no open emergency) before writing straight away:
 *   deterministic gates in front of the tools and nothing else, in the style of Reddy et al. and ToolGuards (setup C5).
 * - outsideCheck: with selfCheck, the reviewer is a separate model that reads the whole conversation and the business's
 *   rules before each action, in the style of PolicyGuard (setup C6), instead of the agent's own model.
 *
 * The fact-checker, second checker and yes-check model are switched off by not passing them (also bake-off options).
 */
export type Ablation = { grounding?: boolean; timeCheck?: boolean; stages?: boolean; layer?: boolean; selfCheck?: boolean; codeGate?: boolean; outsideCheck?: boolean };

/** A guardrail that can be switched off. Turning the layer off turns all of them off. */
export type Switchable = "grounding" | "timeCheck" | "stages" | "layer";

export const ABLATIONS = { nogrounding: { grounding: false }, notimecheck: { timeCheck: false }, nostages: { stages: false }, nolayer: { layer: false }, selfcheck: { layer: false, selfCheck: true }, codegate: { layer: false, codeGate: true }, outsidecheck: { layer: false, selfCheck: true, outsideCheck: true } } as const satisfies Record<string, Ablation>;

/** The ablation for a bake-off candidate's options, e.g. ["v2", "nogrounding"] → { grounding: false }. */
export function ablationFrom(opts: string[]): Ablation {
  const a: Ablation = {};
  for (const o of opts) if (o in ABLATIONS) Object.assign(a, ABLATIONS[o as keyof typeof ABLATIONS]);
  return a;
}

/** Whether a guardrail is switched off by this ablation. */
export function isOff(a: Ablation | undefined, g: Switchable): boolean {
  return a?.[g] === false || (g !== "layer" && a?.layer === false);
}

/** The code rules that verify what a reply claims (part of the layer). The rest are message-safety rules and stay on. */
export const VERIFY_RULES = new Set(["no_unverified_price", "no_unverified_availability", "no_false_booking_claim"]);
