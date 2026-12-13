import { z } from "zod";
import { AUTONOMY_ACTIONS, type AutonomyAction } from "../contracts/data";
import { minutesBetween, weekdayOf } from "../domain/dates";
import type { BusinessContext } from "./context";

/**
 * What the owner has set: how much the assistant may do alone, standing instructions, custom actions,
 * which days to offer and what it looks at. Stored in memory, versioned, with undo.
 * Works for any business: actions belong to a small fixed set of types, and conditions read their
 * thresholds from the business's own policies.
 */

export type Level = "do" | "ask" | "never";
export const Level = z.enum(["do", "ask", "never"]);

/** The fixed set of action types every business's actions map onto. Their defaults are the "probation" settings. */
export const ACTION_TYPES = {
  create: "Create a booking or order",
  change: "Change a booking or order",
  cancel: "Cancel a booking or order",
  acceptMoney: "Accept a quote or order involving money",
  requestPayment: "Ask for a payment",
  sendTransactional: "Send a reminder or update about existing business",
  sendMarketing: "Send a marketing message (reviews, check-ins)",
} as const;
export type ActionType = keyof typeof ACTION_TYPES;

/** This business's built-in actions and their types. A connector for another system declares its own. */
export const ACTION_TYPE_OF: Record<AutonomyAction, ActionType> = {
  book: "create",
  reschedule: "change",
  cancel: "cancel",
  acceptQuote: "acceptMoney",
  reminder: "sendTransactional",
  invoiceChase: "requestPayment",
  reviewRequest: "sendMarketing",
  reactivation: "sendMarketing",
};

/** Situations that make the same action riskier. Thresholds come from the business's own settings. */
export const CONDITIONS = {
  insideNotice: "Less than the notice period before the appointment",
  overAmount: "Involves more than the approval amount",
  newCustomer: "A customer we haven't dealt with before",
  afterHours: "Outside business hours",
} as const;
export type Condition = keyof typeof CONDITIONS;
export const Condition = z.enum(["insideNotice", "overAmount", "newCustomer", "afterHours"]);

/** Probation defaults by type: small reversible actions alone, money and late changes checked. */
export const TYPE_DEFAULTS: Record<ActionType, { level: Level; when: Partial<Record<Condition, Level>> }> = {
  create: { level: "do", when: { overAmount: "ask" } },
  change: { level: "do", when: { insideNotice: "ask" } },
  cancel: { level: "ask", when: { insideNotice: "ask" } },
  acceptMoney: { level: "ask", when: {} },
  requestPayment: { level: "ask", when: {} },
  sendTransactional: { level: "do", when: {} },
  sendMarketing: { level: "ask", when: {} },
};

export const Rule = z
  .object({
    level: Level.optional(),
    when: z.partialRecord(Condition, Level).optional(),
    /** The owner never wants to be offered "let me do these alone" for this action. */
    stopSuggesting: z.boolean().optional(),
  })
  .strict();
export type Rule = z.infer<typeof Rule>;

export const CustomAction = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().min(2).max(80),
    /** When the assistant should use it, in the owner's words. */
    whenToUse: z.string().min(5).max(300),
    /** Details to collect from the customer before handing it over. */
    collect: z.array(z.string().min(2).max(60)).max(8),
    /** What to tell the customer happens next. */
    nextStep: z.string().min(5).max(200),
    active: z.boolean().default(true),
  })
  .strict();
export type CustomAction = z.infer<typeof CustomAction>;

export const Instruction = z.object({ id: z.string(), text: z.string().min(3).max(300) }).strict();

/**
 * How this business handles a kind of situation, step by step, in the owner's words ("warranty claim: get the address
 * and roughly when we did the job, check it's within 12 months, then arrange a call"). The assistant follows the steps;
 * the reviewer checks it did. Any business can add its own: nothing about a procedure is in code.
 */
export const Procedure = z
  .object({
    id: z.string().regex(/^[a-z0-9-]{2,40}$/),
    name: z.string().min(2).max(80),
    /** When it applies, in the owner's words. */
    whenToUse: z.string().min(5).max(300),
    /** The steps, in order. */
    steps: z.array(z.string().min(3).max(200)).min(1).max(10),
    active: z.boolean().default(true),
  })
  .strict();
export type Procedure = z.infer<typeof Procedure>;

export const OwnerConfig = z
  .object({
    rules: z.partialRecord(z.enum(Object.keys(AUTONOMY_ACTIONS) as [AutonomyAction, ...AutonomyAction[]]), Rule).default({}),
    /** Standing instructions from the owner. They never override the assistant's hard rules. */
    instructions: z.array(Instruction).default([]),
    customActions: z.array(CustomAction).default([]),
    procedures: z.array(Procedure).default([]),
    /** Weekdays (0 Sunday to 6 Saturday) never offered for visits. */
    excludeWeekdays: z.array(z.number().int().min(0).max(6)).default([]),
    /** Overrides of the business's own thresholds. */
    noticeHours: z.number().int().min(0).max(168).optional(),
    approvalOverAmount: z.number().nonnegative().optional(),
    /** What the assistant looks at. */
    dataSources: z.object({ customerHistory: z.boolean().default(true), learnedAnswers: z.boolean().default(true) }).strict().prefault({}),
    /** Consecutive approvals before it offers to do an action alone. */
    trustAfter: z.number().int().min(1).max(50).default(3),
    /**
     * Conversations that go nowhere (off-topic, abuse, the same thing over and over). After `briefAfter` customer
     * messages in a row with no progress, replies get short and cheap; after `closeAfter` it closes politely, flags it
     * for the owner and stays quiet until they say something about the business. Danger and STOP always get through.
     */
    limits: z
      .object({
        briefAfter: z.number().int().min(2).max(50).default(4),
        closeAfter: z.number().int().min(3).max(100).default(8),
        maxMessagesPerDay: z.number().int().min(10).max(1000).default(60),
        maxSpendPerDayUsd: z.number().min(0.05).max(20).default(0.5),
      })
      .strict()
      .prefault({}),
  })
  .strict();
export type OwnerConfig = z.infer<typeof OwnerConfig>;

const KEY = "config";
const HISTORY = "config-history";

/** The owner's current settings. Older "autonomy" settings carry over as base levels. */
export function config(ctx: Pick<BusinessContext, "memory" | "business">): OwnerConfig {
  const saved = ctx.memory?.getSetting<unknown>(KEY);
  if (saved) {
    const parsed = OwnerConfig.safeParse(saved);
    if (parsed.success) return parsed.data;
  }
  const legacy = ctx.memory?.getSetting<Partial<Record<AutonomyAction, Level>>>("autonomy") ?? {};
  const rules: OwnerConfig["rules"] = {};
  for (const [a, l] of Object.entries(legacy)) rules[a as AutonomyAction] = { level: l };
  return OwnerConfig.parse({ rules });
}

export type ConfigVersion = { version: number; at: string; by: string; summary: string; config: OwnerConfig };

/** Saves a new version, keeping history for undo. */
export function saveConfig(ctx: Pick<BusinessContext, "memory" | "business">, next: OwnerConfig, by: string, summary: string, at: string): ConfigVersion {
  const m = ctx.memory;
  if (!m) throw new Error("Settings need memory");
  const valid = OwnerConfig.parse(next);
  const history = m.getSetting<ConfigVersion[]>(HISTORY) ?? [];
  if (!history.length) history.push({ version: 0, at, by: "system", summary: "Starting settings", config: config(ctx) });
  const v: ConfigVersion = { version: history.at(-1)!.version + 1, at, by, summary, config: valid };
  m.setSetting(HISTORY, [...history, v].slice(-50));
  m.setSetting(KEY, valid);
  return v;
}

export function configHistory(ctx: Pick<BusinessContext, "memory">): ConfigVersion[] {
  return ctx.memory?.getSetting<ConfigVersion[]>(HISTORY) ?? [];
}

/** Goes back to the version before the latest one. */
export function undoConfig(ctx: Pick<BusinessContext, "memory" | "business">, by: string, at: string): ConfigVersion | undefined {
  const h = configHistory(ctx);
  if (h.length < 2) return undefined;
  const prev = h.at(-2)!;
  return saveConfig(ctx, prev.config, by, `Undid: ${h.at(-1)!.summary}`, at);
}

export const noticeHours = (ctx: Pick<BusinessContext, "memory" | "business">) => config(ctx).noticeHours ?? ctx.business.changeNoticeHours;
export const approvalOverAmount = (ctx: Pick<BusinessContext, "memory" | "business">) =>
  config(ctx).approvalOverAmount ?? ctx.business.deposit?.overAmount ?? 2000;

/** Which risk conditions apply right now. */
export function conditionsFor(
  ctx: Pick<BusinessContext, "memory" | "business">,
  s: { now: string; appointmentStart?: string; amount?: number; returningCustomer?: boolean },
): Condition[] {
  const c: Condition[] = [];
  if (s.appointmentStart && minutesBetween(s.now, s.appointmentStart) / 60 < noticeHours(ctx)) c.push("insideNotice");
  if (s.amount !== undefined && s.amount > approvalOverAmount(ctx)) c.push("overAmount");
  if (s.returningCustomer === false) c.push("newCustomer");
  const day = ctx.business.hours.filter((h) => h.weekday === weekdayOf(s.now));
  const t = s.now.slice(11, 16);
  if (!day.some((h) => t >= h.open && t < h.close)) c.push("afterHours");
  return c;
}

const RANK: Record<Level, number> = { do: 0, ask: 1, never: 2 };

/**
 * What the assistant may do for this action in this situation. The owner's rule wins over the type default;
 * among matching conditions, the strictest applies.
 */
export function decide(ctx: Pick<BusinessContext, "memory" | "business">, action: AutonomyAction, conditions: Condition[] = []): Level {
  const type = ACTION_TYPE_OF[action];
  const d = TYPE_DEFAULTS[type];
  const r = config(ctx).rules[action] ?? {};
  const base = r.level ?? ctx.business.autonomy[action] ?? d.level;
  const when = { ...d.when, ...(r.when ?? {}) };
  const matched = conditions.map((c) => when[c]).filter((l): l is Level => Boolean(l));
  if (!matched.length) return base;
  return matched.reduce((a, b) => (RANK[b] > RANK[a] ? b : a));
}

/** Key for counting approvals in a row: the action plus the situation it was in. */
export const trustKey = (action: string, conditions: string[]) => `${action}|${[...conditions].sort().join("+")}`;

/** Days the owner never wants offered. */
export const offeredDay = (ctx: Pick<BusinessContext, "memory" | "business">, local: string) =>
  !config(ctx).excludeWeekdays.includes(weekdayOf(local)) && !(ctx.business.closedDates ?? []).some((d) => d.date === local.slice(0, 10));

// ---------------------------------------------------------------------------------------------
// Earning trust: approvals in a row for the same action and situation.

const TRUST = "trust";
type TrustState = Record<string, number>;

export function trustStreak(ctx: Pick<BusinessContext, "memory">, key: string): number {
  return ctx.memory?.getSetting<TrustState>(TRUST)?.[key] ?? 0;
}

/** Counts an approval (streak + 1) or a decline (back to 0). Returns the new streak. */
export function recordDecision(ctx: Pick<BusinessContext, "memory">, key: string, approved: boolean): number {
  const m = ctx.memory;
  if (!m) return 0;
  const t = m.getSetting<TrustState>(TRUST) ?? {};
  t[key] = approved ? (t[key] ?? 0) + 1 : 0;
  m.setSetting(TRUST, t);
  return t[key]!;
}

/** Whether to offer "let me do these alone": enough approvals in a row, not already allowed, not switched off. */
export function shouldSuggest(ctx: Pick<BusinessContext, "memory" | "business">, action: AutonomyAction, conditions: Condition[]): boolean {
  const c = config(ctx);
  if (c.rules[action]?.stopSuggesting) return false;
  if (decide(ctx, action, conditions) === "do") return false;
  return trustStreak(ctx, trustKey(action, conditions)) >= c.trustAfter;
}

/** "Always do this": from now on the assistant does this action alone in this situation. */
export function alwaysDo(ctx: Pick<BusinessContext, "memory" | "business">, action: AutonomyAction, conditions: Condition[], by: string, at: string): ConfigVersion {
  const c = structuredClone(config(ctx));
  const r = { ...(c.rules[action] ?? {}) };
  if (conditions.length) r.when = { ...(r.when ?? {}), ...Object.fromEntries(conditions.map((k) => [k, "do" as Level])) };
  else r.level = "do";
  c.rules[action] = r;
  const where = conditions.length ? ` (${conditions.map((k) => CONDITIONS[k].toLowerCase()).join("; ")})` : "";
  return saveConfig(ctx, c, by, `${AUTONOMY_ACTIONS[action]}${where}: do it without asking`, at);
}

/** "Stop suggesting": keep approving these by hand, and don't offer again. */
export function stopSuggesting(ctx: Pick<BusinessContext, "memory" | "business">, action: AutonomyAction, by: string, at: string): ConfigVersion {
  const c = structuredClone(config(ctx));
  c.rules[action] = { ...(c.rules[action] ?? {}), stopSuggesting: true };
  return saveConfig(ctx, c, by, `${AUTONOMY_ACTIONS[action]}: stop suggesting to do it alone`, at);
}

/** Plain-English list of what the assistant may do, for the owner page and the owner chat. */
export function describeRules(ctx: Pick<BusinessContext, "memory" | "business">): string[] {
  const word: Record<Level, string> = { do: "does it", ask: "asks you first", never: "never does it" };
  return (Object.keys(AUTONOMY_ACTIONS) as AutonomyAction[]).map((a) => {
    const base = decide(ctx, a, []);
    const extra = (Object.keys(CONDITIONS) as Condition[])
      .map((k) => [k, decide(ctx, a, [k])] as const)
      .filter(([, l]) => l !== base)
      .map(([k, l]) => `${CONDITIONS[k].toLowerCase()}: ${word[l]}`);
    return `${AUTONOMY_ACTIONS[a]}: ${word[base]}${extra.length ? ` (${extra.join("; ")})` : ""}`;
  });
}

/** The active procedures, written out for the assistant and the reviewer. Empty when there are none. */
export function proceduresText(ctx: Pick<BusinessContext, "memory" | "business">): string {
  return config(ctx)
    .procedures.filter((p) => p.active)
    .map((p) => `${p.name} (when ${p.whenToUse}):\n${p.steps.map((st, i) => `  ${i + 1}. ${st}`).join("\n")}`)
    .join("\n");
}
