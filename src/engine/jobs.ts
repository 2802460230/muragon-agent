import type { AutonomyAction, Job } from "../contracts/data";
import { minutesBetween } from "../domain/dates";
import { normMobile } from "../memory/sqlite";
import { decide, type Condition } from "./config";
import type { BusinessContext } from "./context";

/** What the owner allows for this action in this situation (see config.ts). */
export function autonomy(ctx: BusinessContext, action: AutonomyAction, conditions: Condition[] = []): "do" | "ask" | "never" {
  return decide(ctx, action, conditions);
}

/** This customer's jobs, matched by mobile. */
export async function jobsFor(ctx: BusinessContext, mobile: unknown): Promise<Job[]> {
  const m = typeof mobile === "string" ? normMobile(mobile) : undefined;
  if (!m) return [];
  return (await ctx.connector.listJobs()).filter((j) => normMobile(j.mobile) === m);
}

export const hoursUntil = (now: string, local: string) => minutesBetween(now, local) / 60;

export function depositFor(ctx: BusinessContext, amount: number | undefined): number | undefined {
  const d = ctx.business.deposit;
  if (!d || amount === undefined || amount <= d.overAmount) return undefined;
  return Math.round((amount * d.percent) / 100);
}

export const paymentLink = (ctx: BusinessContext, jobId: string) => (ctx.business.paymentUrl ?? "").replace("{jobId}", jobId);
