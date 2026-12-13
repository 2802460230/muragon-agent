import type { ToolName } from "../contracts/tools";
import { config } from "./config";
import { bookingFields, money, type BusinessContext } from "./context";
import type { TurnRead } from "./reader";
import type { ConversationState } from "./state";

/**
 * Where the conversation stands, worked out by code from what has actually happened (v2).
 *
 * A conversation can have several threads at once (a new job, a visit they already have, a complaint, questions). Code
 * keeps each open thread, works out from the record which step it's at and what the next step is, and shows that to the
 * agent every turn. That's the part research found agents lose over a long conversation (they drift, forget an open
 * item, or skip a step), so it's held in code. The agent still decides what to say and do: the briefs say what a step is
 * for and what good looks like, never a script. Only tools that can't be right yet are held back, and only those
 * (propose a booking before any times were found; book anything during an emergency; rebook a complaint ourselves).
 */
export type ThreadId = "emergency" | "confirm" | "complaint" | "existing" | "new_job" | "team" | "questions";
export type Thread = { id: ThreadId; focus: boolean; step: string; next: string };
export type StageView = { threads: Thread[]; brief: string[]; tools: Set<ToolName> };

/** Threads the conversation has opened, by the customer message that opened them. Kept in state between turns. */
export type OpenThreads = Partial<Record<"complaint" | "existing" | "new_job", number>>;

const ALWAYS: ToolName[] = ["search_business_info", "record_details", "remember_preference", "ask_team", "request_callback", "handoff_to_human", "flag_emergency", "custom_action"];

/** After the reader has read a message: open any thread it's about. Threads close by what happens, not by what's said. */
export function openThreads(state: ConversationState, read: TurnRead | undefined): void {
  const t = (state.threads ??= {});
  const at = state.customerMessages;
  const w = new Set(read?.wants ?? []);
  if (w.has("complaint")) t.complaint ??= at;
  if (w.has("change_visit") || w.has("cancel_visit") || w.has("accept_quote")) t.existing ??= at;
  if (w.has("new_job") || w.has("price")) t.new_job ??= at;
  // A time with no visit to change means a new booking.
  if (w.has("book_time") && !t.existing && !t.complaint) t.new_job ??= at;
}

export function resolveStage(ctx: BusinessContext, state: ConversationState): StageView {
  const staff = ctx.business.staffReference;
  const read = state.lastTurn?.read;
  const w = new Set(read?.wants ?? []);
  const t = state.threads ?? {};
  const threads: Thread[] = [];
  const brief: string[] = [];
  const tools = new Set<ToolName>(ALWAYS);
  const p = state.pending;
  const bookedHere = state.bookings.length > 0;

  if (state.emergency) {
    threads.push({ id: "emergency", focus: true, step: `danger reported (${state.hazards.join(", ")}); safety steps sent; on-call alerted and will call them`, next: "keep them safe until the on-call person calls" });
    brief.push(
      `Emergency: never suggest it's safe now and don't repeat the whole safety message. Don't arrange a visit, ask for an address or book anything for it yourself; the on-call person sorts out when someone comes. If they describe a new danger, use flag_emergency.`,
    );
  }

  if (p) {
    threads.push({ id: "confirm", focus: true, step: `waiting for their yes on: ${p.text}`, next: "their reply wasn't a clear yes to exactly that, so nothing has been done yet" });
    brief.push(
      `Waiting for a yes: if they've changed or added something (another day, a different address, more items), put it through again with the change (find_windows if it's a new time, then propose again), so they're asked about exactly what they want. If they asked a question, answer it; the proposal still stands. Never say it's booked, moved or cancelled until the system says it's done.`,
    );
    tools.add("find_windows").add("get_estimate").add("find_my_jobs");
    if (p.kind === "book" || !p.kind) tools.add("propose_booking");
    else if (p.kind === "quote") tools.add("accept_quote");
    else tools.add("propose_change");
  }

  const complaintOpen = t.complaint != null && !state.callback && !state.handoff;
  if (complaintOpen) {
    threads.push({ id: "complaint", focus: true, step: "they're unhappy with something the business did or didn't do", next: `get ${staff} to call them about it (request_callback)${state.fields.mobile ? "" : "; we need their mobile first"}` });
    brief.push(
      `When the business has let them down (a no-show, poor work, a billing dispute, damage), that's for ${staff} to sort out, not you. Say sorry it happened, don't argue, explain or make excuses, and don't promise refunds or free work. Get ${staff} to call them in this same reply and tell them who will call. Don't investigate or rebook it yourself. If what they say doesn't match the records in the case file, don't argue: say once, gently, what the booking shows, and still arrange the call.`,
    );
    tools.add("find_my_jobs");
  } else if (t.complaint != null) {
    threads.push({ id: "complaint", focus: w.has("complaint"), step: state.handoff ? "passed to the office" : `a call from ${staff} has been arranged`, next: "nothing more to arrange; if they ask, say someone will call" });
  }

  if (t.existing != null && !complaintOpen) {
    const known = state.knownVisits.length > 0;
    const step = known ? `their bookings are in the record` : `we haven't looked up their bookings yet`;
    const next = !known
      ? `find their jobs (find_my_jobs${state.fields.mobile ? "" : ", with the mobile the booking is under"})`
      : `act on what they asked: to move it, find_windows then propose_change; to cancel, propose_change; to go ahead with a quote, accept_quote. If a change needs ${staff}'s OK, say so`;
    threads.push({ id: "existing", focus: w.has("change_visit") || w.has("cancel_visit") || w.has("accept_quote") || (w.has("book_time") && !t.new_job), step, next });
    brief.push(`Their existing booking or quote: start from it, don't start over, and don't check with ${staff} about something their record already answers.`);
    tools.add("find_my_jobs").add("find_windows").add("propose_change").add("accept_quote");
  }

  if (t.new_job != null && !state.emergency) {
    const est = state.lastEstimate;
    const item = est ? ctx.services.find((s) => s.id === est.serviceId) : undefined;
    const timesFound = Boolean(state.timesOffered);
    const missing = item ? bookingFields(ctx, item).filter((f) => state.fields[f] === undefined || state.fields[f] === "") : [];
    const labels = new Map([...ctx.pack.contactFields, ...ctx.pack.categories.flatMap((c) => c.fields)].map((f) => [f.id, f.label.toLowerCase()]));
    let step: string, next: string;
    if (bookedHere && !p) {
      step = "booked";
      next = "nothing more to do for it unless they ask for something else";
    } else if (p) {
      step = "confirmation sent";
      next = "see the yes above";
    } else if (!est) {
      step = "working out what they need";
      next = "price it (get_estimate) with what they've told you, matching their words to the options yourself, and only ask for what's truly missing";
      brief.push(`Pricing: put the price in the same reply you work it out: the range, the visit fee as the tool states it, and that the final price is confirmed on site. Never hold a price back to collect details first, and never give one exact figure for a range.`);
    } else if (!timesFound) {
      step = `priced: ${item?.name ?? est.serviceId}, ${est.low === est.high ? money(est.low) : `${money(est.low)} to ${money(est.high)}`}`;
      next = "offer times (find_windows); it needs to know where the job is";
    } else {
      const earlier = state.timesOfferedAt !== undefined && state.agentMessages > state.timesOfferedAt;
      step = earlier ? `priced (${item?.name ?? est.serviceId}); times offered in an earlier message, they haven't picked one` : `priced (${item?.name ?? est.serviceId}) and times offered`;
      next = missing.length
        ? `once they've picked a time: get ${missing.map((f) => labels.get(f) ?? f).join(", ")}, then propose_booking`
        : "once they've picked a time, propose_booking straight away (it sends the one confirmation they say yes to; never ask your own \"shall I book it?\")";
    }
    // Focus only when this message is about the job; with nothing else in focus it gets it at the end, once every thread
    // exists (13 Dec: decided here, it was "Now" beside their warranty question, so times were offered again each turn).
    threads.push({ id: "new_job", focus: w.has("new_job") || w.has("price") || w.has("book_time") || w.has("discount"), step, next });
    // How to offer times, while there are none out yet or they're talking about times.
    if (!p && !(bookedHere && !p) && est && (!timesFound || w.has("book_time"))) brief.push(`Times: pass their own words to find_windows ("Tuesday arvo", "the 18th", "asap"); never work out dates yourself, and offer only times it returns, using its labels. If what they asked for is full, say so and offer the nearest free times.`);
    tools.add("list_services").add("check_service_area").add("get_estimate").add("find_windows").add("find_my_jobs");
    // Only once times have been found: a booking proposal before that can't name a real time.
    if (timesFound && !complaintOpen) tools.add("propose_booking");
  }

  if (state.openAsks.length) {
    threads.push({ id: "team", focus: false, step: `asked ${staff} ${state.openAsks.length} question(s); waiting on the answer`, next: "don't guess the answer or say when it'll come" });
  }

  if (read?.questions.length) {
    threads.push({ id: "questions", focus: true, step: `they asked: ${read.questions.map((q) => `"${q}"`).join("; ")}`, next: "answer each one first, from THE COMPANY, the tools or their record; if nothing covers it, check with " + staff });
    tools.add("list_services").add("check_service_area").add("get_estimate").add("find_windows");
  }

  if (read && (read.mood === "annoyed" || read.mood === "angry") && !complaintOpen) {
    brief.push(`They sound ${read.mood}. If it's at you rather than about something the business did, don't take it personally or argue: acknowledge it in a few words, ask what they were after and offer to sort it, and mention someone can call them instead if they'd rather. Arrange a call only if they want one.`);
  }

  if (!threads.length) {
    brief.push(`Nothing's in progress yet: find out what they need, and answer what they asked.`);
    tools.add("list_services").add("check_service_area").add("get_estimate").add("find_windows").add("find_my_jobs");
  }

  if (!threads.some((x) => x.focus)) {
    const job = threads.find((x) => x.id === "new_job");
    if (job) job.focus = true;
  }

  if (state.emergency) for (const x of ["propose_booking", "propose_change", "accept_quote"] as ToolName[]) tools.delete(x);
  if (!config(ctx).customActions.some((a) => a.active)) tools.delete("custom_action");
  return { threads, brief, tools };
}

/** The "where things stand" block for the agent's view of this turn. */
export function stageText(view: StageView): string[] {
  if (!view.threads.length && !view.brief.length) return [];
  const focus = view.threads.filter((t) => t.focus);
  const rest = view.threads.filter((t) => !t.focus);
  return [
    `WHERE THINGS STAND (worked out by the system from what has actually happened)`,
    ...focus.map((t) => `- Now: ${t.step}. Next: ${t.next}.`),
    ...rest.map((t) => `- Also open: ${t.step}. Next: ${t.next}.`),
    ...(view.brief.length ? [`For this turn:`, ...view.brief.map((b) => `- ${b}`)] : []),
  ];
}
