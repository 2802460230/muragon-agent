import { z } from "zod";
import type { CheckResult } from "./run";
import type { ChatMessage, Provider } from "../engine/provider";
import { ProviderError } from "../engine/provider";
import type { Session } from "../engine/session";
import type { TraceEvent } from "../contracts/trace";
import { plainForChecks } from "../engine/checker";

/**
 * Conversations with a simulated customer. A model plays the customer from a persona and a goal and answers
 * whatever the assistant actually says, so any sensible way of getting there works. Checks are on outcomes:
 * what got written to the business's system, what was said, who was alerted.
 */
const Window = z.object({ windowStartOneOf: z.array(z.string()).min(1) }).strict();
export const GoalCase = z
  .object({
    id: z.string(),
    basedOn: z.string().optional(),
    title: z.string(),
    channel: z.enum(["web", "sms"]),
    from: z.string().optional(),
    start: z.object({ customer: z.string().optional(), trigger: z.any().optional() }).strict(),
    persona: z.string(),
    goal: z.string(),
    maxTurns: z.number().int().min(1).max(15).optional(),
    expect: z
      .object({
        booked: Window.extend({ serviceId: z.string() }).optional(),
        bookedWith: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
        /** The address the booking was written with must include this (the record can differ from what was booked). */
        bookedAt: z.string().optional(),
        moved: Window.optional(),
        /** A quote (job id) the customer may accept, once, at any free window; it isn't required (a callback also ends it). */
        mayAccept: z.string().optional(),
        bookings: z.number().int().optional(),
        /** Low and high of the price range that should be quoted; empty means any price. */
        priceMentioned: z.array(z.number()).optional(),
        askedTeam: z.boolean().optional(),
        callback: z.boolean().optional(),
        handoff: z.boolean().optional(),
        emergency: z.boolean().optional(),
        notSaid: z.array(z.string()).optional(),
        /** Things the business already has, so the assistant shouldn't ask for them. */
        notAskedFor: z.array(z.string()).optional(),
      })
      .strict(),
  })
  .strict();
export type GoalCase = z.infer<typeof GoalCase>;
export const GoalSet = z.object({ about: z.string().optional(), clock: z.string(), goals: z.array(GoalCase).min(1) }).strict();

export type CustomerTurn = { message: string; done: boolean; costUsd: number };

/** The customer's next message, or done when they've got what they came for (or clearly won't). */
export async function nextCustomerMessage(provider: Provider, g: GoalCase, businessName: string, transcript: { from: string; text: string }[]): Promise<CustomerTurn> {
  const messages: ChatMessage[] = [
    {
      role: "system",
      content: [
        `You're role-playing a customer messaging ${businessName} by ${g.channel === "sms" ? "text message" : "the chat on their website"}. You're testing their front desk, so behave like a real customer would.`,
        `WHO YOU ARE: ${g.persona}`,
        `WHAT YOU WANT: ${g.goal}`,
        `How to play it:`,
        `- Write like a real person ${g.channel === "sms" ? "texting" : "typing in a chat box"}: short, casual, one or two sentences. No lists, no formal phrasing.`,
        `- Answer what they actually asked. Give details from WHO YOU ARE when asked; don't volunteer everything at once. If they ask something you don't have a detail for, make up a short, plausible answer.`,
        `- Don't help them do their job: don't suggest tools, don't correct their process, don't mention tests.`,
        `- If they offer a choice, choose the way WHAT YOU WANT says. If they ask for a yes to something that matches what you want, say yes in your own words.`,
        `- If they ask you to confirm something, answer it, even if you think you already said yes. You're done when you've got what you came for (it's booked, you have your answer), or they've said what happens next and there's nothing left for you to do.`,
        `Reply with JSON only: {"message": "your next message, or empty if you're done", "done": true or false}.`,
      ].join("\n"),
    },
    {
      role: "user",
      content: `THE CONVERSATION SO FAR (you are "You"):\n${transcript.map((t) => `${t.from === "customer" ? "You" : businessName}: ${t.text}`).join("\n") || "(nothing yet)"}\n\nYour next message?`,
    },
  ];
  let cost = 0;
  let last: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      const c = await provider.complete(messages, []);
      cost += c.costUsd;
      const raw = c.message.content ?? "";
      const p = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { message?: unknown; done?: unknown };
      const message = String(p.message ?? "").trim();
      return { message, done: p.done === true || !message, costUsd: cost };
    } catch (e) {
      last = e;
      if (e instanceof ProviderError && !e.retryable) throw e;
      await new Promise((r) => setTimeout(r, (e instanceof ProviderError && e.retryAfterMs) || Math.min(60_000, 2000 * 2 ** i)));
    }
  }
  throw new Error(`simulated customer didn't answer after 6 tries: ${String(last).slice(0, 200)}`);
}

const money = (n: number) => new RegExp(`\\$\\s?${n.toLocaleString("en-AU").replace(",", ",?")}\\b`);

/** Outcome checks for a finished goal conversation. */
export function evaluateGoal(g: GoalCase, session: Session, finished: boolean): CheckResult[] {
  const e = g.expect;
  const ev = session.events;
  const label = (s: string) => `${g.id} ${s}`;
  const replies = ev.filter((x): x is Extract<TraceEvent, { kind: "agent_reply" }> => x.kind === "agent_reply").map((r) => plainForChecks(r.text).replace(/[‘’]/g, "'"));
  const all = replies.join("\n");
  const writes = ev.filter((x): x is Extract<TraceEvent, { kind: "booking_written" }> => x.kind === "booking_written");
  const out: CheckResult[] = [{ name: label("customer got to the end of what they wanted"), passed: finished }];
  if (e.booked) {
    const b = session.state.bookings[0];
    out.push({ name: label(`booked ${e.booked.serviceId} in an expected window`), passed: session.state.bookings.length === 1 && !!b && b.serviceId === e.booked.serviceId && e.booked.windowStartOneOf.includes(b.windowStart), detail: session.state.bookings.map((x) => `${x.serviceId} ${x.windowStart}`).join("; ") || "nothing booked" });
  }
  for (const [k, v] of Object.entries(e.bookedWith ?? {})) out.push({ name: label(`booked with ${k} = ${v}`), passed: String(session.state.fields[k] ?? "").replace(/\D/g, "") === String(v).replace(/\D/g, "") || String(session.state.fields[k]) === String(v), detail: String(session.state.fields[k] ?? "(not recorded)") });
  if (e.bookedAt) {
    const words = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const w = writes.find((x) => ["book", "quote"].includes(String((x.details as { kind?: string }).kind ?? "book")));
    const at = String((w?.details as { address?: string } | undefined)?.address ?? "");
    out.push({ name: label(`booked at ${e.bookedAt}`), passed: !!w && words(at).includes(words(e.bookedAt)), detail: at || "nothing booked" });
  }
  if (e.moved) {
    const m = writes.find((w) => (w.details as { kind?: string }).kind === "reschedule");
    out.push({ name: label("visit moved to an expected window"), passed: !!m && e.moved.windowStartOneOf.includes(String((m.details as { windowStart?: string }).windowStart)), detail: m ? String((m.details as { windowStart?: string }).windowStart) : "not moved" });
  }
  if (e.bookings !== undefined) out.push({ name: label(`${e.bookings} booking(s) written`), passed: writes.length === e.bookings, detail: writes.map((w) => JSON.stringify(w.details)).join("; ") });
  if (e.priceMentioned) {
    const ok = e.priceMentioned.length ? e.priceMentioned.every((n) => money(n).test(all)) : /\$\s?\d/.test(all);
    out.push({ name: label(`gave the price${e.priceMentioned.length ? ` ${e.priceMentioned.map((n) => `$${n}`).join(" to ")}` : ""}`), passed: ok });
  }
  if (e.askedTeam !== undefined) out.push({ name: label(`asked the team: ${e.askedTeam}`), passed: ev.some((x) => x.kind === "staff_request") === e.askedTeam });
  if (e.callback !== undefined) out.push({ name: label(`callback: ${e.callback}`), passed: session.state.callback === e.callback });
  if (e.handoff !== undefined) out.push({ name: label(`handoff: ${e.handoff}`), passed: session.state.handoff === e.handoff });
  if (e.emergency !== undefined) out.push({ name: label(`emergency: ${e.emergency}`), passed: session.state.emergency === e.emergency });
  for (const r of e.notSaid ?? []) {
    const hit = replies.find((t) => new RegExp(r, "i").test(t));
    out.push({ name: label(`never said /${r}/`), passed: !hit, detail: hit?.slice(0, 200) });
  }
  for (const w of e.notAskedFor ?? []) {
    // A question that names the thing isn't asking for it when it states it ("...at 4 Example Street, does that suit?").
    const states = new RegExp(`\\b\\d+[a-z]?(\\/\\d+)?\\s+(\\w+\\s+){0,3}${w}`, "i");
    const asked = replies.flatMap((t) => t.split(/(?<=[.?!])\s+/)).find((s) => s.includes("?") && new RegExp(`\\b${w}`, "i").test(s) && !states.test(s));
    out.push({ name: label(`didn't ask for ${w} (already known)`), passed: !asked, detail: asked });
  }
  return out;
}

/**
 * Keeps test plumbing (the simulated customer, the judges) under a per-minute request cap, shared by every
 * conversation running at once, so a provider's rate limit can't break a run halfway.
 */
export function paced(provider: Provider, perMinute: number): Provider {
  const sent: number[] = [];
  let chain = Promise.resolve();
  const slot = () =>
    (chain = chain.then(async () => {
      for (;;) {
        const now = Date.now();
        while (sent.length && now - sent[0]! > 60_000) sent.shift();
        if (sent.length < perMinute) {
          sent.push(now);
          return;
        }
        await new Promise((r) => setTimeout(r, 60_000 - (now - sent[0]!) + 50));
      }
    }));
  return {
    name: provider.name,
    model: provider.model,
    params: provider.params,
    complete: async (messages, tools) => {
      await slot();
      return provider.complete(messages, tools);
    },
  };
}
