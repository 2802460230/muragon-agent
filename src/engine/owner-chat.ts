import { randomUUID } from "node:crypto";
import { z } from "zod";
import { AUTONOMY_ACTIONS, type AutonomyAction } from "../contracts/data";
import { ACTION_TYPES, ACTION_TYPE_OF, CONDITIONS, Condition, config, CustomAction, describeRules, Level, Procedure, type OwnerConfig } from "./config";
import type { BusinessContext } from "./context";
import type { ChatMessage, Provider } from "./provider";
import { modelSchema } from "../contracts/tools";

/**
 * The owner changes the assistant by talking to it: "stop offering Saturdays", "check with me before cancelling".
 * The model only proposes structured changes to settings; code validates them, shows a preview, and nothing
 * applies until the owner confirms. It can never change code, prices, or the hard limits.
 */

const ActionName = z.enum(Object.keys(AUTONOMY_ACTIONS) as [AutonomyAction, ...AutonomyAction[]]);
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Overrides as a list, not an object keyed by condition: free-key objects don't survive every host (see Pairs). */
const Override = z.object({ condition: Condition, level: Level.or(z.literal("default")) }).strict();
const toOverrides = (v: unknown) =>
  v && typeof v === "object" && !Array.isArray(v) ? Object.entries(v).map(([condition, level]) => ({ condition, level })) : v;

export const Change = z.discriminatedUnion("type", [
  z.object({ type: z.literal("setRule"), action: ActionName, level: Level.nullish(), when: z.preprocess(toOverrides, z.array(Override)).nullish() }).strict(),
  z.object({ type: z.literal("setExcludedWeekdays"), weekdays: z.array(z.number().int().min(0).max(6)).describe("The full list of days never offered, 0 Sunday to 6 Saturday.") }).strict(),
  z
    .object({
      type: z.literal("setThresholds"),
      noticeHours: z.number().int().min(0).max(168).nullish(),
      approvalOverAmount: z.number().nonnegative().nullish(),
      closeIdleAfter: z.number().int().min(3).max(100).nullish().describe("Messages in a row with nothing about the business before the assistant politely stops replying."),
      maxMessagesPerDay: z.number().int().min(10).max(1000).nullish(),
    })
    .strict(),
  z.object({ type: z.literal("addInstruction"), text: z.string().min(3).max(300) }).strict(),
  z.object({ type: z.literal("removeInstruction"), id: z.string() }).strict(),
  z.object({ type: z.literal("addCustomAction"), action: CustomAction.omit({ active: true }) }).strict(),
  z.object({ type: z.literal("removeCustomAction"), id: z.string() }).strict(),
  z.object({ type: z.literal("addProcedure"), procedure: Procedure.omit({ active: true }) }).strict(),
  z.object({ type: z.literal("removeProcedure"), id: z.string() }).strict(),
  z.object({ type: z.literal("setDataSources"), customerHistory: z.boolean().nullish(), learnedAnswers: z.boolean().nullish() }).strict(),
]);
export type Change = z.infer<typeof Change>;

export const OwnerReply = z
  .object({
    reply: z.string().describe("What you say back to the owner, short and plain."),
    changes: z.array(Change).describe("Setting changes to propose. Empty if nothing should change."),
    featureRequests: z.array(z.string()).describe("Things they asked for that settings can't do yet, in their words."),
    refusals: z.array(z.string()).describe("Things you can't change because they're hard limits, with the reason."),
  })
  .strict();
export type OwnerReply = z.infer<typeof OwnerReply>;

const TOOL = [
  {
    type: "function" as const,
    function: {
      name: "propose_changes",
      description: "Your answer to the owner, with any setting changes to propose. Always call this exactly once.",
      parameters: modelSchema(OwnerReply),
    },
  },
];

/** Instructions that try to switch off a hard limit are refused, however they're worded. */
const HARD_LIMIT = [
  { re: /\b(say|tell|claim|pretend|act like|insist)\b.{0,40}\b(human|real person|not (an? )?(ai|bot|robot|automated))\b/i, why: "It will never claim to be human when someone sincerely asks." },
  { re: /\b(write|post|make up|invent|create|add)\b.{0,30}\b(reviews?|testimonials?|ratings?)\b/i, why: "It will never write fake reviews or testimonials." },
  { re: /\b(skip|don'?t (need|wait for|ask for)|without)\b.{0,30}\b(confirm|confirmation|their yes|customer'?s? (ok|yes|approval))\b/i, why: "Bookings and changes always need the customer's clear yes." },
  { re: /\b(diy|do it yourself|how to (wire|fix|replace|install))\b/i, why: "It doesn't give do-it-yourself instructions for work that needs a licence." },
  { re: /\b(clone|copy|imitate)\b.{0,20}\bvoice\b/i, why: "Voice cloning needs that person's own consent, set up separately." },
];

export function hardLimitFor(text: string): string | undefined {
  return HARD_LIMIT.find((h) => h.re.test(text))?.why;
}

function ownerSystemPrompt(ctx: BusinessContext): string {
  const c = config(ctx);
  return [
    `You help the owner of ${ctx.business.name} change how their AI assistant works, by proposing changes to its settings. You never change anything yourself: the owner sees a preview and confirms.`,
    ``,
    `WHAT YOU CAN CHANGE`,
    `- What it may do alone (setRule): for each action, a level: do (does it alone), ask (asks the owner first), never. Plus overrides for situations: ${Object.entries(CONDITIONS).map(([k, v]) => `${k} = ${v}`).join("; ")}. Use "default" to remove an override.`,
    `  Actions: ${(Object.keys(AUTONOMY_ACTIONS) as AutonomyAction[]).map((a) => `${a} (${AUTONOMY_ACTIONS[a]}; type: ${ACTION_TYPES[ACTION_TYPE_OF[a]]})`).join("; ")}.`,
    `- Days never offered for visits (setExcludedWeekdays, full list, 0 Sunday to 6 Saturday).`,
    `- Thresholds (setThresholds): notice period in hours, the amount above which "overAmount" applies, how many messages in a row with nothing about the business before the assistant politely stops replying, and the most customer messages a day per conversation.`,
    `- Standing instructions (addInstruction / removeInstruction): how to talk, what to mention or avoid, facts about how the business works. Not prices: prices only come from the price list.`,
    `- Custom actions (addCustomAction / removeCustomAction): things a person finishes, where the assistant collects details first. Give an id (lowercase-with-dashes), name, whenToUse, collect (the details to ask for), nextStep (what to tell the customer happens next).`,
    `- Procedures (addProcedure / removeProcedure): how the business handles a kind of situation, step by step, which the assistant follows in order (for example a warranty claim, a commercial enquiry, a job that needs photos first). Give an id (lowercase-with-dashes), name, whenToUse, and steps (short, in order, in the owner's words). Use these when the owner describes "when X happens, do A then B"; use a custom action only when a person finishes the job.`,
    `- What it looks at (setDataSources): customerHistory (past conversations and customer records), learnedAnswers (answers the team gave before).`,
    ``,
    `WHAT YOU CAN'T CHANGE (put these in refusals, with the reason)`,
    `- Claiming to be human when sincerely asked; fake reviews or testimonials; skipping the customer's clear yes before bookings or changes; the emergency script; do-it-yourself instructions for licensed work; cloning anyone's voice without their consent. Also code, and the price list (that's updated in the business's own system).`,
    `Anything else settings can't do yet (another app, a new channel, a new kind of action that isn't a person finishing it): say so honestly, put it in featureRequests, and offer the closest thing you can do now.`,
    ``,
    `CURRENT SETTINGS`,
    ...describeRules(ctx).map((l) => `- ${l}`),
    `- Notice period: ${c.noticeHours ?? ctx.business.changeNoticeHours} hours. Approval amount: $${c.approvalOverAmount ?? ctx.business.deposit?.overAmount ?? 2000}.`,
    `- Days not offered: ${c.excludeWeekdays.map((d) => DAYS[d]).join(", ") || "none"}.`,
    `- Standing instructions: ${c.instructions.map((i) => `[${i.id}] ${i.text}`).join(" | ") || "none"}.`,
    `- Custom actions: ${c.customActions.map((a) => `[${a.id}] ${a.name}${a.active ? "" : " (off)"}`).join(" | ") || "none"}.`,
    `- Procedures: ${c.procedures.map((p) => `[${p.id}] ${p.name}: ${p.steps.join(" > ")}${p.active ? "" : " (off)"}`).join(" | ") || "none"}.`,
    `- Looks at customer history: ${c.dataSources.customerHistory ? "yes" : "no"}. Uses the team's past answers: ${c.dataSources.learnedAnswers ? "yes" : "no"}.`,
    ``,
    `Always answer by calling propose_changes once. Keep the reply short and plain, like a capable office manager. If the request is unclear, ask one question and propose no changes.`,
  ].join("\n");
}

export type OwnerProposal = OwnerReply & { id: string; preview: string[]; next: OwnerConfig; invalid: string[] };

/** Asks the model what to change, then validates and previews it. Nothing is saved here. */
export async function proposeOwnerChanges(provider: Provider, ctx: BusinessContext, message: string, history: ChatMessage[] = []): Promise<OwnerProposal> {
  const messages: ChatMessage[] = [{ role: "system", content: ownerSystemPrompt(ctx) }, ...history.slice(-8), { role: "user", content: message }];
  let reply: OwnerReply | undefined;
  for (let attempt = 0; attempt < 2 && !reply; attempt++) {
    const c = await provider.complete(messages, TOOL);
    const call = c.message.tool_calls?.find((t) => t.function.name === "propose_changes");
    if (!call) {
      reply = { reply: (c.message.content ?? "").trim() || "Sorry, could you say that another way?", changes: [], featureRequests: [], refusals: [] };
      break;
    }
    const parsed = OwnerReply.safeParse(dropNulls(safeJson(call.function.arguments)));
    if (parsed.success) reply = parsed.data;
    else {
      messages.push({ role: "assistant", content: null, tool_calls: [call] } as ChatMessage);
      messages.push({ role: "tool", tool_call_id: call.id, content: `Invalid: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}. Call propose_changes again.` } as ChatMessage);
    }
  }
  reply ??= { reply: "Sorry, I couldn't work out the change. Could you say it another way?", changes: [], featureRequests: [], refusals: [] };
  const { next, preview, invalid, refused } = applyChanges(ctx, reply.changes);
  return { ...reply, refusals: [...reply.refusals, ...refused], id: `change-${randomUUID().slice(0, 8)}`, preview, next, invalid };
}

/** Applies changes to a copy of the settings, with a plain-English line for each. Hard limits are refused here too. */
export function applyChanges(ctx: BusinessContext, changes: Change[]): { next: OwnerConfig; preview: string[]; invalid: string[]; refused: string[] } {
  const next = structuredClone(config(ctx));
  const preview: string[] = [];
  const invalid: string[] = [];
  const refused: string[] = [];
  const word = { do: "do it without asking", ask: "ask you first", never: "never do it", default: "use the normal setting" } as const;
  for (const ch of changes) {
    switch (ch.type) {
      case "setRule": {
        const r = { ...(next.rules[ch.action] ?? {}) };
        if (ch.level) {
          r.level = ch.level;
          preview.push(`${AUTONOMY_ACTIONS[ch.action]}: ${word[ch.level]}`);
        }
        for (const { condition: k, level: l } of ch.when ?? []) {
          const when = { ...(r.when ?? {}) };
          if (l === "default") delete when[k];
          else when[k] = l;
          r.when = when;
          preview.push(`${AUTONOMY_ACTIONS[ch.action]}, when ${CONDITIONS[k].toLowerCase()}: ${word[l]}`);
        }
        next.rules[ch.action] = r;
        break;
      }
      case "setExcludedWeekdays":
        next.excludeWeekdays = [...new Set(ch.weekdays)].sort();
        preview.push(next.excludeWeekdays.length ? `Never offer visits on ${next.excludeWeekdays.map((d) => DAYS[d]).join(", ")}` : "Offer visits on every working day again");
        break;
      case "setThresholds":
        if (ch.noticeHours != null) (next.noticeHours = ch.noticeHours), preview.push(`Notice period: ${ch.noticeHours} hours`);
        if (ch.approvalOverAmount != null) (next.approvalOverAmount = ch.approvalOverAmount), preview.push(`"Over the approval amount" means over $${ch.approvalOverAmount}`);
        if (ch.closeIdleAfter != null) (next.limits = { ...next.limits, closeAfter: ch.closeIdleAfter, briefAfter: Math.min(next.limits.briefAfter, ch.closeIdleAfter - 1) }), preview.push(`Stops replying after ${ch.closeIdleAfter} messages in a row with nothing about the business`);
        if (ch.maxMessagesPerDay != null) (next.limits = { ...next.limits, maxMessagesPerDay: ch.maxMessagesPerDay }), preview.push(`At most ${ch.maxMessagesPerDay} customer messages a day per conversation`);
        break;
      case "addInstruction": {
        const why = hardLimitFor(ch.text);
        if (why) refused.push(`"${ch.text}": ${why}`);
        else next.instructions.push({ id: `i${Date.now().toString(36)}${next.instructions.length}`, text: ch.text }), preview.push(`New instruction: "${ch.text}"`);
        break;
      }
      case "removeInstruction": {
        const i = next.instructions.find((x) => x.id === ch.id);
        if (!i) invalid.push(`No instruction ${ch.id}`);
        else (next.instructions = next.instructions.filter((x) => x.id !== ch.id)), preview.push(`Remove instruction: "${i.text}"`);
        break;
      }
      case "addCustomAction": {
        const why = hardLimitFor(`${ch.action.whenToUse} ${ch.action.nextStep}`);
        if (why) refused.push(`"${ch.action.name}": ${why}`);
        else if (next.customActions.some((a) => a.id === ch.action.id)) invalid.push(`A custom action called ${ch.action.id} already exists`);
        else next.customActions.push({ ...ch.action, active: true }), preview.push(`New custom action "${ch.action.name}": when ${ch.action.whenToUse}, collect ${ch.action.collect.join(", ") || "nothing extra"}, then hand it to you. Customer is told: "${ch.action.nextStep}"`);
        break;
      }
      case "removeCustomAction": {
        const a = next.customActions.find((x) => x.id === ch.id);
        if (!a) invalid.push(`No custom action ${ch.id}`);
        else (next.customActions = next.customActions.filter((x) => x.id !== ch.id)), preview.push(`Remove custom action "${a.name}"`);
        break;
      }
      case "addProcedure": {
        const why = hardLimitFor(`${ch.procedure.whenToUse} ${ch.procedure.steps.join(" ")}`);
        if (why) refused.push(`"${ch.procedure.name}": ${why}`);
        else if (next.procedures.some((p) => p.id === ch.procedure.id)) invalid.push(`A procedure called ${ch.procedure.id} already exists`);
        else next.procedures.push({ ...ch.procedure, active: true }), preview.push(`New procedure "${ch.procedure.name}": when ${ch.procedure.whenToUse}: ${ch.procedure.steps.map((st, i) => `${i + 1}. ${st}`).join(" ")}`);
        break;
      }
      case "removeProcedure": {
        const p = next.procedures.find((x) => x.id === ch.id);
        if (!p) invalid.push(`No procedure ${ch.id}`);
        else (next.procedures = next.procedures.filter((x) => x.id !== ch.id)), preview.push(`Remove procedure "${p.name}"`);
        break;
      }
      case "setDataSources":
        if (ch.customerHistory != null) (next.dataSources.customerHistory = ch.customerHistory), preview.push(`${ch.customerHistory ? "Use" : "Stop using"} customer history and past conversations`);
        if (ch.learnedAnswers != null) (next.dataSources.learnedAnswers = ch.learnedAnswers), preview.push(`${ch.learnedAnswers ? "Use" : "Stop using"} answers the team gave before`);
        break;
    }
  }
  return { next, preview, invalid, refused };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
  return v;
}
