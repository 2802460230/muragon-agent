import { createHash } from "node:crypto";
import { toolArgs, type Pair, type ToolName } from "../contracts/tools";
import { addDays, addMinutes, dayLabel, resolveDays, windowLabel } from "../domain/dates";
import { computeEstimate, estimateFields } from "../domain/estimate";
import { render } from "../domain/templates";
import { freeWindows, visitWindows } from "../domain/windows";
import { bookingFields, feeAmount, knownFieldIds, money, visitFee, visitFeeLine, type BusinessContext } from "./context";
import { addressMust, amountMust, dateMust, windowMust, type Brief, type Required } from "./brief";
import { conditionsFor, config, offeredDay } from "./config";
import { autonomy, depositFor, jobsFor } from "./jobs";
import { hoursText } from "./prompt";
import type { ConversationState, FieldValue, Proposal } from "./state";

/** Why the confirmation exists, so the model words it like a person would rather than as a form readback. */
const FINAL_CHECK = "This is the last check before anything is written: if they've already said this suits, it's just making sure the details are right, so say it that way rather than asking as if for the first time. Say it the way a person at the business would, in plain words, not as a form.";

export type ToolOutcome = {
  ok: boolean;
  result: unknown;
  sources: string[];
  /** When set, the engine sends this exact text as the reply and ends the turn. */
  /** text is the business's fixed wording; with a brief, the model writes the message and text is only the fallback. */
  endTurn?: { text: string; brief?: Brief; notice?: "emergency" | "callback" | "handoff"; summary?: string; /** This message asks the customer to confirm a proposal. */ proposal?: boolean };
  /** Alert staff without ending the turn (a new danger sign during an emergency that's already open). */
  alert?: { notice: "emergency"; summary: string };
};

export type ToolEnv = {
  ctx: BusinessContext;
  state: ConversationState;
  now: () => string; // business local time "YYYY-MM-DDTHH:MM"
  newId: (prefix: string) => string;
  /** Demo only: treat a mobile typed into the chat as proof of who the customer is. */
  trustTypedContact?: boolean;
  /** Experiments only (no layer): skip the checks on the action itself (real, free window, service area, owner rules). */
  unchecked?: boolean;
};

/** No layer: the slot the agent asked for, taken as given (the first staff member, the business's usual visit length). */
async function uncheckedSlot(ctx: BusinessContext, now: string, start: string, minutes?: number) {
  const staff = await ctx.connector.listStaff();
  const any = visitWindows(ctx.business, staff, [], now)[0];
  const len = minutes ?? (any ? (Date.parse(`${any.end}Z`) - Date.parse(`${any.start}Z`)) / 60_000 : 120);
  return { start, end: addMinutes(start, len), freeStaff: staff.map((s) => s.id).slice(0, 1) };
}

const NOT_VERIFIED = fail("contact_not_verified", {
  note: "For security, existing bookings and quotes can only be changed from the mobile number on file. Offer request_callback so the office can help.",
});

/** The customer's own jobs, only when we know it's really them. */
async function ownJobs({ ctx, state, trustTypedContact }: ToolEnv) {
  if (!state.fields.mobile) return fail("unknown_customer", { note: "Ask for the mobile number the booking or quote is under, then pass it as mobile." });
  if (ctx.guardrails.identityCheck && !state.contactVerified && !trustTypedContact) return NOT_VERIFIED;
  return jobsFor(ctx, state.fields.mobile);
}

/** A free staff member for this exact slot, preferring the one already assigned. */
async function staffFor(ctx: BusinessContext, start: string, end: string, prefer?: string, ignoreVisit?: string) {
  const busy = (await ctx.connector.listBusy(start, end)).filter((b) => !ignoreVisit || b.source.record !== `jobactivity/${ignoreVisit}`);
  const staff = (await ctx.connector.listStaff()).map((s) => s.id);
  const order = prefer ? [prefer, ...staff.filter((s) => s !== prefer)] : staff;
  return order.find((id) => !busy.some((b) => b.staffId === id));
}

/** Checks a requested start is one of the business's visit windows, inside the booking horizon. */
async function validStart(ctx: BusinessContext, now: string, windowStart: string) {
  const busy = await ctx.connector.listBusy(`${windowStart.slice(0, 10)}T00:00`, `${addDays(windowStart.slice(0, 10), 1)}T00:00`);
  return visitWindows(ctx.business, await ctx.connector.listStaff(), busy, now).find((x) => x.start === windowStart && offeredDay(ctx, x.start));
}

const STOP = new Set(["the", "and", "you", "your", "for", "are", "what", "how", "much", "does", "with", "can", "any", "our", "about", "have", "need", "there", "this", "that", "will", "from", "into", "when", "who", "which", "much", "per"]);
/** Lowercase keywords with simple plural handling, so "discount" matches "discounts" and "sunday" matches "Sundays". */
const stem = (w: string) => w.replace(/ies$/, "y").replace(/(?<=[^s])s$/, "");
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length >= 3 && !STOP.has(w)).map(stem) ?? [];

/** Values a model invents when it has nothing real to save: "[Name]", "<mobile>", "unknown", "N/A", "TBC". */
const PLACEHOLDER = /^\s*$|^\s*[[<{(].*[\]>})]\s*$|^\s*(unknown|n\/?a|none|null|undefined|tbc|tbd|not (given|provided)|customer'?s? \w+|your \w+|-+|\?+)\s*$/i;
/** Answers already offered from saved knowledge, per conversation, so a second ask goes to the team. */
const offeredAnswers = new WeakMap<object, Set<string>>();
const ASK_STOP = new Set(["a", "an", "the", "is", "are", "can", "we", "us", "our", "you", "your", "they", "there", "for", "to", "of", "and", "or", "if", "do", "does", "any", "this", "that", "it", "in", "on", "with", "customer", "customers", "asked", "asks", "wants", "want", "would", "like", "what", "how"]);
const askWords = (q: string) => new Set((q.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !ASK_STOP.has(w)).map((w) => w.replace(/ies$/, "y").replace(/(?<=[^s])s$/, "")));
/** Two questions are about the same thing if most of the shorter one's meaningful words are in the other. */
export function similarQuestion(a: string, b: string): boolean {
  const x = askWords(a), y = askWords(b);
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared >= 2 && shared / Math.min(x.size, y.size) >= 0.5;
}

/** Why a value isn't valid for its field type, or undefined if it's fine. */
export function invalidFor(type: string | undefined, v: string): string | undefined {
  const t = v.trim();
  if (type === "phone" && !looksLikePhone(t)) return "not a real phone number (wrong number of digits)";
  if (type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(t)) return "not a real email address";
  // A street address needs a number and a street name ("12 Smith St", "Lot 5 Hill Rd"), not just a suburb or a word.
  // (A trailing postcode doesn't count as the street number.)
  const street = t.replace(/[,\s]*\b\d{4,5}\s*$/, "");
  if (type === "address" && !(/\d/.test(street) && /[a-z]{3,}/i.test(street) && street.split(/\s+/).length >= 2))
    return "not a full street address (needs the number and street name)";
  if (type === "postcode" && !(/^[a-z0-9 -]{3,10}$/i.test(t) && /\d/.test(t))) return "not a postcode";
  return undefined;
}

/** A local number starts with 0 and has 9 or 10 digits; an international one has 10 to 12 after the country code. */
export function looksLikePhone(v: string): boolean {
  const d = v.replace(/[^\d+]/g, "");
  if (/^\+?\d+$/.test(d) === false) return false;
  const digits = d.replace("+", "");
  if (d.startsWith("+")) return digits.length >= 10 && digits.length <= 12;
  if (digits.startsWith("0")) return digits.length === 9 || digits.length === 10;
  return digits.length >= 10 && digits.length <= 12;
}
export const isPlaceholder = (v: FieldValue) => typeof v === "string" && PLACEHOLDER.test(v);

function keepReal(fields: Record<string, FieldValue>, known: Set<string>, into: Record<string, FieldValue>) {
  const placeholders: string[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (!known.has(k)) continue;
    if (isPlaceholder(v)) placeholders.push(k);
    else into[k] = v;
  }
  return placeholders;
}

/** A street address that names a suburb we serve gives us the postcode, so the customer isn't asked for it. */
export function derivePostcode(ctx: BusinessContext, state: ConversationState) {
  if (state.fields.postcode || typeof state.fields["site-address"] !== "string") return;
  const addr = ` ${state.fields["site-address"].toLowerCase().replace(/[^a-z0-9 ]/g, " ")} `;
  const hits = ctx.area.areas.filter((a) => a.suburbs.some((s) => addr.includes(` ${s.toLowerCase()} `)));
  if (hits.length === 1) state.fields.postcode = hits[0]!.postcode;
}

const fieldLabel = (ctx: BusinessContext, id: string) => [...ctx.pack.contactFields, ...ctx.pack.categories.flatMap((c) => c.fields)].find((f) => f.id === id)?.label ?? id;

/** The model's {field, value} pairs as field values, typed by the pack: "14" becomes 14 for a number field. */
export function fromPairs(ctx: BusinessContext, pairs: Pair[]): Record<string, FieldValue> {
  const types = new Map([...ctx.pack.contactFields, ...ctx.pack.categories.flatMap((c) => c.fields)].map((f) => [f.id, f.type]));
  const out: Record<string, FieldValue> = {};
  for (const { field, value } of pairs) {
    const v = value.trim();
    const t = types.get(field);
    if (t === "number" && v !== "" && Number.isFinite(Number(v.replace(/,/g, "")))) out[field] = Number(v.replace(/,/g, ""));
    else if (t === "boolean" && /^(true|yes|y)$/i.test(v)) out[field] = true;
    else if (t === "boolean" && /^(false|no|n)$/i.test(v)) out[field] = false;
    else out[field] = v;
  }
  return out;
}

/** Once we have a mobile or email, find or create the customer's record so we can remember them. */
export function linkCustomer(ctx: BusinessContext, state: ConversationState) {
  if (!ctx.memory) return;
  const mobile = typeof state.fields.mobile === "string" ? state.fields.mobile : undefined;
  const email = typeof state.fields.email === "string" ? state.fields.email : undefined;
  if (!mobile && !email) return;
  const name = typeof state.fields["customer-name"] === "string" ? state.fields["customer-name"] : undefined;
  const address = typeof state.fields["site-address"] === "string" ? state.fields["site-address"] : undefined;
  const existed = ctx.memory.findCustomer({ mobile, email });
  const c = ctx.memory.upsertCustomer({ mobile, email, name, ...(address ? { addresses: [address] } : {}) });
  if (state.customerId !== c.id) state.customerReturning = Boolean(existed);
  state.customerId = c.id;
}

export const hashDetails = (d: unknown) => createHash("sha256").update(JSON.stringify(d)).digest("hex").slice(0, 16);

function fail(reason: string, extra: Record<string, unknown> = {}): ToolOutcome {
  return { ok: false, result: { error: reason, ...extra }, sources: [] };
}

type Handler<N extends ToolName> = (args: import("zod").infer<(typeof toolArgs)[N]>, env: ToolEnv) => Promise<ToolOutcome>;

const handlers: { [N in ToolName]: Handler<N> } = {
  async search_business_info({ query }, { ctx, state }) {
    const q = new Set(words(query));
    // The business's written policies plus its structured facts (hours, fees, deposit, area), all searchable.
    const fact = (id: string, topic: string, text: string) => ({ id, topic, text, source: { system: "business-handbook", record: id, synthetic: ctx.business.fictional } });
    const policies = [
      ...ctx.policies,
      fact("hours", "Business hours", `Our hours: ${hoursText(ctx.business, true)}.`),
      ...ctx.fees.map((f) => fact(`fees/${f.id}`, f.name, f.say)),
      ...(ctx.business.deposit ? [fact("deposit", "Deposits", `Jobs over ${money(ctx.business.deposit.overAmount)} need a ${ctx.business.deposit.percent}% deposit before work starts.`)] : []),
      fact("area", "Service area", `We cover ${ctx.area.areas.map((a) => `${a.suburbs.join(", ")} ${a.postcode}`).join("; ")}.`),
    ];
    const learned = config(ctx).dataSources.learnedAnswers ? (ctx.memory?.searchKnowledge(query, { customerId: state.customerId, limit: 3 }) ?? []) : [];
    for (const k of learned) {
      ctx.memory?.markUsed(k.id);
      state.facts.texts.push(k.answer);
    }
    const scored = policies
      .map((p) => ({ p, score: words(`${p.topic} ${p.text}`).filter((w) => q.has(w)).length }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    const learnedOut = learned.map((k) => ({
      topic: k.topic,
      question: k.question,
      answer: k.answer,
      learnedFrom: `${k.source.by}, ${k.createdAt.slice(0, 10)}`,
      ...(k.scope === "customer" ? { onlyForThisCustomer: true } : {}),
    }));
    if (!scored.length && !learned.length)
      return { ok: true, result: { matches: [], note: "Nothing in the business's information covers this. Don't guess: use ask_team." }, sources: [] };
    for (const { p } of scored) state.facts.texts.push(p.text);
    return {
      ok: true,
      result: { matches: scored.map(({ p }) => ({ topic: p.topic, text: p.text })), ...(learnedOut.length ? { learnedFromTheTeam: learnedOut } : {}) },
      sources: [...scored.map(({ p }) => `${p.source.system}/${p.source.record}#${p.id}`), ...learned.map((k) => `memory/knowledge/${k.id}`)],
    };
  },

  async list_services({ categoryId }, { ctx }) {
    const known = ctx.services.some((s) => s.categoryId === categoryId);
    const items = ctx.services.filter((s) => !categoryId || !known || s.categoryId === categoryId);
    return {
      ok: true,
      result: items.map((s) => ({
        serviceId: s.id,
        name: s.name,
        category: s.categoryId,
        askBeforePricing: estimateFields(ctx.pack, s).map((f) => ({ field: f, question: ctx.pack.categories.flatMap((c) => c.fields).find((x) => x.id === f)?.label ?? f })),
        notes: s.notes,
      })),
      sources: items.map((s) => `${s.source.system}/${s.source.record}`),
    };
  },

  async check_service_area({ postcode, suburb }, { ctx, state }) {
    const norm = (x: string) => x.toLowerCase().replace(/[^a-z]/g, "");
    const a = postcode
      ? ctx.area.areas.find((x) => x.postcode === postcode)
      : suburb
        ? ctx.area.areas.find((x) => x.suburbs.some((s) => norm(s) === norm(suburb)))
        : undefined;
    if (!postcode && !suburb) return fail("missing_place", { note: "Pass the postcode or the suburb the customer gave." });
    if (a) state.fields.postcode = a.postcode;
    return {
      ok: true,
      result: a
        ? { inArea: true, postcode: a.postcode, suburbs: a.suburbs }
        : { inArea: false, ...(postcode ? { postcode } : { suburb, note: "That suburb isn't in our list. It may be outside the area, or named differently: ask for the postcode if unsure." }), ...(postcode ? { note: "Outside the service area. Do not offer times or book." } : {}) },
      sources: [`${ctx.area.source.system}/${ctx.area.source.record}`],
    };
  },

  async get_estimate({ serviceId, answers }, { ctx, state }) {
    const known = knownFieldIds(ctx);
    keepReal(fromPairs(ctx, answers), known, state.fields); // keep what the customer said, even if more is needed
    const r = computeEstimate(ctx.services, ctx.rules, ctx.pack, serviceId, state.fields);
    if (!r.ok) return fail(r.reason, r.fields ? { askFor: r.fields } : {});
    const item = ctx.services.find((s) => s.id === serviceId)!;
    state.fields["service-id"] = serviceId;
    const basedOn = Object.fromEntries(estimateFields(ctx.pack, item).filter((f) => state.fields[f] !== undefined).map((f) => [fieldLabel(ctx, f), state.fields[f]!]));
    state.lastEstimate = { serviceId, basedOn, low: r.low, high: r.high };
    state.facts.amounts.add(r.low).add(r.high);
    const fee = visitFee(ctx, item);
    if (fee) state.facts.amounts.add(fee.amount);
    state.facts.texts.push(visitFeeLine(ctx, item), ...item.notes);
    return {
      ok: true,
      result: {
        service: item.name,
        // What the price was worked out for, so the result reads on its own ("4 items: $640 to $840").
        basedOn,
        priceLow: money(r.low),
        priceHigh: money(r.high),
        ...(r.per ? { per: r.per } : {}),
        isRange: r.low !== r.high,
        visit: visitFeeLine(ctx, item),
        // Stated so it can't be misread: a fee may "include the first 30 minutes", but it's never part of the range.
        fees: fee ? [`${fee.name}: ${feeAmount(fee)}, charged on top of this price range (not included in it)`] : "no fees apply to this job",
        notes: r.notes,
        tax: ctx.business.taxNote,
      },
      sources: [`${item.source.system}/${item.source.record}`],
    };
  },

  async find_windows({ when, fromDate, toDate, partOfDay }, { ctx, state, now }) {
    const n = now();
    const today = n.slice(0, 10);
    const horizon = ctx.business.visitWindows.horizonDays;
    const asked = when ? resolveDays(when, today, horizon) : undefined;
    if (when && !asked && !fromDate) return fail("unclear_day", { note: `Couldn't tell which day "${when}" means. Ask the customer, or call again without "when" for the next free times.` });
    const from = asked?.from ?? fromDate ?? today;
    const to = asked?.to ?? toDate ?? (fromDate ? fromDate : addDays(today, horizon));
    const part = asked?.partOfDay ?? partOfDay;
    const all = visitWindows(ctx.business, await ctx.connector.listStaff(), await ctx.connector.listBusy(`${today}T00:00`, `${addDays(today, horizon + 1)}T00:00`), n).filter((w) => offeredDay(ctx, w.start));
    const inPart = (w: { start: string }) => !part || part === "any" || (part === "morning" ? w.start.slice(11) < "12:00" : w.start.slice(11) >= "12:00");
    const inRange = all.filter((w) => w.start.slice(0, 10) >= from && w.start.slice(0, 10) <= to);
    const allFree = freeWindows(inRange.filter(inPart));
    const free = allFree.slice(0, 6);
    // Only the earliest six are listed. Without the other days, a short list reads as "that's everything": on 13 Dec the
    // agent told customers Friday and Saturday were full when both were free (they just weren't among the first six).
    const closed = (ctx.business.closedDates ?? []).filter((d) => d.date >= from && d.date <= to && d.date > today);
    const laterDays = [...new Set(allFree.slice(free.length).map((w) => w.start.slice(0, 10)))].filter((d) => !free.some((w) => w.start.startsWith(d)));
    // If what they asked for is full, say so and give the nearest free times after it, so the model can offer them.
    const next = free.length ? [] : freeWindows(all.filter((w) => w.start.slice(0, 10) > to || (w.start.slice(0, 10) >= from && !inPart(w)))).slice(0, 4);
    const fullDates = [...new Set(inRange.map((w) => w.start.slice(0, 10)))].filter((d) => inRange.filter((w) => w.start.startsWith(d)).every((w) => !w.freeStaff.length));
    for (const w of [...free, ...next]) state.facts.windows.add(w.start);
    const label = (w: { start: string; end: string }) => ({ windowStart: w.start, label: windowLabel(w.start, w.end) });
    return {
      ok: true,
      result: {
        searched: `${asked?.meaning ?? (from === to ? dayLabel(from) : `${dayLabel(from)} to ${dayLabel(to)}`)}${part && part !== "any" ? `, ${part}` : ""}`,
        free: free.map(label),
        ...(fullDates.length ? { fullyBooked: fullDates.map(dayLabel) } : {}),
        ...(closed.length ? { closed: closed.map((d) => `${dayLabel(d.date)} (${d.why})`) } : {}),
        ...(laterDays.length
          ? { alsoFreeOn: laterDays.map(dayLabel), note: `These are the earliest ${free.length} of ${allFree.length} free times. The days in alsoFreeOn have free times too; a day is only full if it's in fullyBooked. To offer a particular day, call again with when (their words).` }
          : {}),
        ...(free.length ? {} : { nextFree: next.map(label), note: next.length ? "Nothing free for what they asked. Tell them and offer the nearest of these." : "Nothing free in the booking horizon. Offer request_callback." }),
      },
      sources: ["schedule/live"],
    };
  },

  async record_details({ fields: pairs }, { ctx, state }) {
    const known = knownFieldIds(ctx);
    const fields = fromPairs(ctx, pairs);
    const unknown = Object.keys(fields).filter((k) => !known.has(k));
    // Every detail has to look like what it is before it's saved: a booking with a wrong number or a vague address
    // can't be reached. Checked by the field's type, so it works for any business's fields.
    const typeOf = (id: string) => [...ctx.pack.contactFields, ...ctx.pack.categories.flatMap((c) => c.fields)].find((f) => f.id === id)?.type;
    const invalid = Object.keys(fields)
      .filter((k) => !isPlaceholder(fields[k]!))
      .flatMap((k) => {
        const problem = invalidFor(typeOf(k), String(fields[k]));
        return problem ? [{ field: k, problem }] : [];
      });
    for (const { field } of invalid) delete fields[field];
    const badPhones = invalid.map((x) => x.field);
    const placeholders = keepReal(fields, known, state.fields);
    derivePostcode(ctx, state);
    linkCustomer(ctx, state);
    const saved = Object.keys(fields).filter((k) => known.has(k) && !placeholders.includes(k));
    return {
      ok: unknown.length === 0 && placeholders.length === 0 && badPhones.length === 0,
      result: {
        saved,
        ...(invalid.length ? { notValid: invalid, validNote: "These weren't saved because they don't look right. Ask them to check, explaining what's needed." } : {}),
        ...(unknown.length ? { unknownFields: unknown, validFieldIds: [...known] } : {}),
        ...(placeholders.length ? { notSaved: placeholders, note: "Only save details the customer has actually given. Ask for these instead." } : {}),
      },
      sources: [],
    };
  },

  async propose_booking({ serviceId, windowStart }, { ctx, state, now, newId, unchecked }) {
    if (state.emergency && !unchecked) return fail("emergency_open", { note: "A hazard was reported. Staff are handling it; do not book." });
    if (autonomy(ctx, "book") === "never" && !unchecked) return fail("not_allowed", { note: "The owner handles bookings personally. Offer request_callback." });
    const item = ctx.services.find((s) => s.id === serviceId);
    if (!item) return fail("unknown_service");
    // Someone going ahead with a quote needs accept_quote, not a new booking. Say so once; a second try means new work.
    if (!state.openQuoteNoted && typeof state.fields.mobile === "string") {
      const quotes = (await ctx.connector.listOpenQuotes()).filter((q) => q.mobile.replace(/\D/g, "") === String(state.fields.mobile).replace(/\D/g, ""));
      if (quotes.length) {
        state.openQuoteNoted = true;
        return fail("has_open_quote", { openQuotes: quotes.map((q) => ({ jobId: q.jobId, job: q.description })), note: "If they're going ahead with one of these quotes, use find_my_jobs then accept_quote (the quote already has the address). If this really is new work, call propose_booking again." });
      }
    }
    derivePostcode(ctx, state);
    const missing = bookingFields(ctx, item).filter((f) => state.fields[f] === undefined || state.fields[f] === "");
    if (missing.length) return fail("missing_fields", { askFor: missing, note: "Nothing is set up yet. Get these (or save them with record_details if they've already told you), then call propose_booking again. Don't ask them to confirm until it succeeds." });
    const postcode = String(state.fields.postcode);
    if (!ctx.area.areas.some((a) => a.postcode === postcode) && !unchecked) return fail("outside_service_area");
    const n = now();
    const busy = await ctx.connector.listBusy(`${windowStart.slice(0, 10)}T00:00`, `${addDays(windowStart.slice(0, 10), 1)}T00:00`);
    const w = unchecked ? await uncheckedSlot(ctx, n, windowStart) : visitWindows(ctx.business, await ctx.connector.listStaff(), busy, n).find((x) => x.start === windowStart && offeredDay(ctx, x.start));
    if (!w) return fail("not_a_bookable_window", { note: "Use find_windows and pick a windowStart from its results." });
    const conditions = conditionsFor(ctx, { now: n, returningCustomer: Boolean(state.customerReturning) });
    if (autonomy(ctx, "book", conditions) === "never" && !unchecked) return fail("not_allowed", { note: "The owner handles these bookings personally. Offer request_callback." });
    if (!w.freeStaff.length) return fail("window_taken", { note: "Use find_windows to offer other times." });

    const address = String(state.fields["site-address"]).includes(postcode) ? String(state.fields["site-address"]) : `${state.fields["site-address"]} ${postcode}`;
    const label = windowLabel(w.start, w.end);
    const details = { serviceId, windowStart: w.start, windowEnd: w.end, staffId: w.freeStaff[0]!, customer: { ...state.fields } };
    const est = state.lastEstimate?.serviceId === serviceId ? state.lastEstimate : undefined;
    const jobDetail = est ? Object.entries(est.basedOn).map(([k, v]) => `${k.toLowerCase()}: ${v}`).join(", ") : "";
    const priceLine = est ? (est.low === est.high ? money(est.low) : `${money(est.low)} to ${money(est.high)}`) : "";
    const service = `${item.name}${jobDetail || priceLine ? ` (${[jobDetail, priceLine && `estimate ${priceLine}`].filter(Boolean).join(", ")})` : ""}`;
    const text = render(ctx.templates.proposal, { service, address, window: label, visitFeeLine: visitFeeLine(ctx, item) });
    const p: Proposal = { id: newId("proposal"), kind: "book", conditions, hash: hashDetails(details), serviceId, windowStart: w.start, windowEnd: w.end, staffId: details.staffId, text, address, label, customer: details.customer, createdAt: n, afterCustomerMessage: state.customerMessages };
    state.pending = p;
    state.facts.windows.add(w.start);
    const brief: Brief = {
      purpose: `Ask the customer for their yes to book: ${item.name} at ${address}, ${label}${priceLine ? `, estimated ${priceLine}` : ""}. ${visitFeeLine(ctx, item)} They need to be able to see what they're agreeing to: the job, the time, the address${est ? " and the price" : ""}. ${FINAL_CHECK} Don't say it's booked.`,
      must: [...windowMust(w.start, n), addressMust(address), ...feeMust(visitFeeLine(ctx, item)), ...(est ? [amountMust(est.low, "the price range")] : [])],
      fallback: text,
    };
    return { ok: true, result: { proposalId: p.id, sentToCustomer: "a confirmation question with these details" }, sources: ["schedule/live", `${item.source.system}/${item.source.record}`], endTurn: { text, brief, proposal: true } };
  },

  async flag_emergency({ hazardId, description }, { ctx, state }) {
    if (!state.emergency) {
      state.hazards.push(hazardId);
      return { ok: true, result: { escalated: true, hazardId }, sources: [], endTurn: { text: render(ctx.templates.emergency, { business: ctx.business.name }), notice: "emergency", summary: description } };
    }
    // Already an emergency: the safety steps went out and the on-call person was alerted. Only a new kind of danger alerts again.
    const known = ctx.pack.hazards.some((h) => h.id === hazardId);
    if (!known || state.hazards.includes(hazardId)) {
      return { ok: true, result: { alreadyAlerted: true, note: "The on-call person already knows and will call. Answer the customer yourself: keep them safe, don't repeat the full safety message." }, sources: [] };
    }
    state.hazards.push(hazardId);
    return {
      ok: true,
      result: { alertedAgain: true, hazardId, note: "The on-call person has been alerted about this new danger. Tell the customer, and give the safety step that matters for it." },
      sources: [],
      alert: { notice: "emergency", summary: `New hazard (${hazardId}): ${description}` },
    };
  },

  async request_callback({ reason }, { ctx, state }) {
    if (!state.fields.mobile) return fail("no_number", { note: "We can't call them without a number. Ask for their mobile, save it with record_details, then call request_callback again." });
    const text = render(ctx.templates.callbackConfirmed, { business: ctx.business.name });
    return { ok: true, result: { requested: true }, sources: [], endTurn: { text, brief: callbackBrief(ctx, text, reason), notice: "callback", summary: reason } };
  },

  async ask_team({ question, suggestedAnswer }, { ctx, state }) {
    if (!ctx.memory) return fail("no_team_inbox", { note: "Use handoff_to_human instead." });
    const open = state.openAsks.map((id) => ctx.memory!.getStaffRequest(id)).find((r) => r?.status === "open" && r.question === question);
    if (open) return { ok: true, result: { alreadyAsked: true, note: "Already waiting on this one. Don't ask again." }, sources: [] };
    // The team may have answered this before (for everyone, or for this customer). Use that instead of asking again.
    // Offered once per question: if it doesn't fit and the assistant asks again, the question goes to the team.
    const offered = offeredAnswers.get(state) ?? new Set<string>();
    offeredAnswers.set(state, offered);
    if (config(ctx).dataSources.learnedAnswers && !offered.has(question)) {
      const known = ctx.memory.searchKnowledge(question, { customerId: state.customerId, limit: 5 }).filter((k) => similarQuestion(question, k.question));
      if (known.length) {
        offered.add(question);
        for (const k of known) {
          ctx.memory.markUsed(k.id);
          state.facts.texts.push(k.answer);
          state.facts.evidence.push(`answer from ${ctx.business.staffReference} (saved earlier): "${k.question}" -> ${k.answer}`);
        }
        return {
          ok: true,
          result: {
            alreadyAnswered: known.map((k) => ({ question: k.question, answer: k.answer, from: `${k.source.by}, ${k.createdAt.slice(0, 10)}`, ...(k.scope === "customer" ? { onlyForThisCustomer: true } : {}) })),
            note: `${ctx.business.staffReference} has answered this before. If it answers what the customer asked, use it now and don't say you're checking. If it clearly doesn't fit, call ask_team again with the same question.`,
          },
          sources: known.map((k) => `memory/knowledge/${k.id}`),
        };
      }
    }
    const r = ctx.memory.createStaffRequest({
      conversationId: state.id,
      ...(state.customerId ? { customerId: state.customerId } : {}),
      question,
      context: Object.entries(state.fields).map(([k, v]) => `${k}: ${v}`).join("; "),
      ...(suggestedAnswer ? { suggestedAnswer } : {}),
    });
    state.openAsks.push(r.id);
    return {
      ok: true,
      result: {
        asked: true,
        requestId: r.id,
        note: `Tell the customer, in your own words, that you'll check with ${ctx.business.staffReference} and come back to them shortly. Don't guess the answer meanwhile. Carry on with anything else you can help with.${!state.fields.mobile && !state.fields.email && state.channel !== "sms" ? " We have no way to reach them if they leave: in the same message, ask for their mobile or email so you can get back to them." : ""}`,
      },
      sources: [],
    };
  },

  async remember_preference({ note }, { ctx, state }) {
    if (!ctx.memory) return fail("no_memory");
    if (!state.customerId) return fail("unknown_customer", { note: "Get their mobile or email first (record_details)." });
    const c = ctx.memory.getCustomer(state.customerId)!;
    ctx.memory.upsertCustomer({ mobile: c.mobile, email: c.email, preferences: [note] });
    return { ok: true, result: { remembered: note }, sources: [] };
  },

  async find_my_jobs({ mobile }, env) {
    const { ctx, state, now } = env;
    if (mobile) {
      keepReal({ mobile }, knownFieldIds(ctx), state.fields);
      linkCustomer(ctx, state);
    }
    const jobs = await ownJobs(env);
    if (!Array.isArray(jobs)) return jobs;
    const n = now();
    const notice = config(ctx).noticeHours ?? ctx.business.changeNoticeHours;
    const visits = jobs
      .filter((j) => j.status === "scheduled")
      .flatMap((j) => j.visits.filter((v) => v.start > n).map((v) => ({ j, v })))
      .map(({ j, v }) => {
        state.facts.windows.add(v.start);
        if (!state.knownVisits.includes(v.start)) state.knownVisits.push(v.start);
        (state.visitDetails ??= {})[v.start] = { end: v.end, job: j.description };
        state.facts.texts.push(j.description);
        return {
          visitId: v.visitId,
          job: j.description,
          address: j.address,
          when: windowLabel(v.start, v.end),
          ...(conditionsFor(ctx, { now: n, appointmentStart: v.start }).includes("insideNotice")
            ? { insideNoticePeriod: true, ...(autonomy(ctx, "reschedule", ["insideNotice"]) !== "do" || autonomy(ctx, "cancel", ["insideNotice"]) !== "do" ? { note: `Less than ${notice} hours away: a change needs ${ctx.business.staffReference}'s OK.` } : {}) }
            : {}),
        };
      });
    const quotes = jobs
      .filter((j) => j.status === "quote")
      .map((j) => {
        if (j.amount !== undefined) state.facts.amounts.add(j.amount);
        const dep = depositFor(ctx, j.amount);
        if (dep !== undefined) state.facts.amounts.add(dep);
        state.facts.texts.push(j.description);
        return { jobId: j.jobId, job: j.description, address: j.address, ...(j.amount !== undefined ? { price: money(j.amount) } : {}), ...(dep !== undefined ? { depositBeforeStart: money(dep) } : {}), sent: j.quoteDate };
      });
    const unpaid = jobs
      .filter((j) => j.status === "completed" && j.paid === false && j.amount !== undefined)
      .map((j) => {
        state.facts.amounts.add(j.amount!);
        return { jobId: j.jobId, job: j.description, amount: money(j.amount!), completed: j.completedDate };
      });
    if (!visits.length && !quotes.length && !unpaid.length) return { ok: true, result: { found: false, note: "Nothing under this mobile. Check the number with the customer." }, sources: ["jobs/live"] };
    // The whole job card: name and address are already on file, so nobody asks for them again.
    const nameOnFile = jobs.find((j) => j.customerFirstName)?.customerFirstName;
    return { ok: true, result: { ...(nameOnFile ? { nameOnFile } : {}), upcomingVisits: visits, openQuotes: quotes, unpaidInvoices: unpaid, tax: ctx.business.taxNote, note: "These jobs already have the customer's name and address; don't ask for them again. A quote's price is the total that was quoted: say it as it is, without adding what it includes or excludes (such as a fee) unless it's written here." }, sources: jobs.map((j) => `${j.source.system}/${j.source.record}`) };
  },

  async propose_change({ visitId, change, newWindowStart }, env) {
    const { ctx, state, now, newId, unchecked } = env;
    if (autonomy(ctx, change) === "never" && !unchecked) return fail("not_allowed", { note: `The owner handles ${change === "cancel" ? "cancellations" : "changes"} personally. Offer request_callback.` });
    const jobs = await ownJobs(env);
    if (!Array.isArray(jobs)) return jobs;
    const n = now();
    const found = jobs.flatMap((j) => j.visits.map((v) => ({ j, v }))).find((x) => x.v.visitId === visitId && x.v.start > n);
    if (!found) return fail("visit_not_found", { note: "Use find_my_jobs and pick a visitId from its results." });
    const { j, v } = found;
    const conditions = conditionsFor(ctx, { now: n, appointmentStart: v.start, returningCustomer: true });
    const level = unchecked ? "do" : autonomy(ctx, change, conditions);
    if (level === "never") return fail("not_allowed", { note: `The owner doesn't allow this ${conditions.includes("insideNotice") ? "this close to the visit" : "here"}. Offer request_callback.` });
    const from = windowLabel(v.start, v.end);
    const base = { id: newId("proposal"), serviceId: "", address: j.address, customer: { ...state.fields }, createdAt: n, afterCustomerMessage: state.customerMessages, visitId, jobId: j.jobId, conditions };
    let p: Proposal;
    if (change === "cancel") {
      const text = render(ctx.templates.proposeCancel, { job: j.description, window: from });
      p = { ...base, kind: "cancel", hash: hashDetails({ visitId, change }), windowStart: v.start, windowEnd: v.end, staffId: v.staffId, text, label: from };
    } else {
      if (!newWindowStart) return fail("missing_new_time", { note: "Use find_windows, then pass newWindowStart." });
      const w = unchecked ? true : await validStart(ctx, n, newWindowStart);
      if (!w) return fail("not_a_bookable_window", { note: "Use find_windows and pick a windowStart from its results." });
      const end = addMinutes(newWindowStart, (Date.parse(`${v.end}Z`) - Date.parse(`${v.start}Z`)) / 60_000);
      const staffId = unchecked ? v.staffId : await staffFor(ctx, newWindowStart, end, v.staffId, visitId);
      if (!staffId) return fail("window_taken", { note: "Use find_windows to offer other times." });
      const label = windowLabel(newWindowStart, end);
      const text = render(ctx.templates.proposeReschedule, { job: j.description, fromWindow: from, window: label });
      p = { ...base, kind: "reschedule", hash: hashDetails({ visitId, newWindowStart, end, staffId }), windowStart: newWindowStart, windowEnd: end, staffId, text, label };
      state.facts.windows.add(newWindowStart);
    }
    state.pending = p;
    const needsOk = level === "ask";
    const brief: Brief =
      change === "cancel"
        ? { purpose: `Ask the customer for their yes to cancel their visit for "${j.description}" on ${from}.${needsOk ? ` Mention ${ctx.business.staffReference} will need to OK it.` : ""} ${FINAL_CHECK} Don't say it's cancelled.`, must: [dateMust(v.start, n)], fallback: p.text }
        : { purpose: `Ask the customer for their yes to move their visit for "${j.description}" from ${from} to ${p.label}.${needsOk ? ` Mention ${ctx.business.staffReference} will need to OK it.` : ""} ${FINAL_CHECK} Don't say it's moved.`, must: windowMust(p.windowStart, n), fallback: p.text };
    return {
      ok: true,
      result: { proposalId: p.id, sentToCustomer: "a confirmation question with these details", ...(needsOk ? { needsOkFrom: ctx.business.staffReference } : {}) },
      sources: [`${j.source.system}/${j.source.record}`],
      endTurn: { text: p.text, brief, proposal: true },
    };
  },

  async accept_quote({ jobId, windowStart }, env) {
    const { ctx, state, now, newId, unchecked } = env;
    if (autonomy(ctx, "acceptQuote") === "never" && !unchecked) return fail("not_allowed", { note: "The owner confirms quotes personally. Offer request_callback." });
    const jobs = await ownJobs(env);
    if (!Array.isArray(jobs)) return jobs;
    const j = jobs.find((x) => x.jobId === jobId && x.status === "quote");
    if (!j) return fail("quote_not_found", { note: "Use find_my_jobs and pick a jobId from its open quotes." });
    const n = now();
    const w = unchecked ? await uncheckedSlot(ctx, n, windowStart) : await validStart(ctx, n, windowStart);
    if (!w) return fail("not_a_bookable_window", { note: "Use find_windows and pick a windowStart from its results." });
    if (!w.freeStaff.length) return fail("window_taken", { note: "Use find_windows to offer other times." });
    const conditions = conditionsFor(ctx, { now: n, amount: j.amount, returningCustomer: true });
    if (autonomy(ctx, "acceptQuote", conditions) === "never" && !unchecked) return fail("not_allowed", { note: "The owner confirms these quotes personally. Offer request_callback." });
    const deposit = depositFor(ctx, j.amount);
    const d = ctx.business.deposit;
    const depositLine = deposit !== undefined && d ? render(ctx.templates.depositLine, { threshold: money(d.overAmount), percent: String(d.percent), deposit: money(deposit) }) : "";
    const label = windowLabel(w.start, w.end);
    const text = render(ctx.templates.proposeQuote, { job: j.description, amount: j.amount !== undefined ? money(j.amount) : "as quoted", address: j.address, window: label, depositLine });
    const p: Proposal = {
      id: newId("proposal"), kind: "quote", jobId, hash: hashDetails({ jobId, start: w.start, staff: w.freeStaff[0] }), serviceId: "", windowStart: w.start, windowEnd: w.end,
      staffId: w.freeStaff[0]!, text, address: j.address, label, customer: { ...state.fields }, createdAt: n, afterCustomerMessage: state.customerMessages, conditions,
      ...(deposit !== undefined ? { deposit } : {}),
    };
    state.pending = p;
    state.facts.windows.add(w.start);
    if (j.amount !== undefined) state.facts.amounts.add(j.amount);
    if (deposit !== undefined) state.facts.amounts.add(deposit);
    const brief: Brief = {
      purpose: `Before anything is accepted, ask the customer to confirm going ahead with the quote for "${j.description}"${j.amount !== undefined ? ` (${money(j.amount)})` : ""} at ${j.address}, starting ${label}.${deposit !== undefined && d ? ` Explain that as it's over ${money(d.overAmount)}, a ${d.percent}% deposit of ${money(deposit)} is needed before work starts, and you'll send the payment link once they confirm.` : ""} ${FINAL_CHECK} Don't say it's accepted or booked.`,
      must: [...windowMust(w.start, n), addressMust(j.address), ...(j.amount !== undefined ? [amountMust(j.amount, "the quote price")] : []), ...(deposit !== undefined ? [amountMust(deposit, "the deposit")] : [])],
      fallback: text,
    };
    return { ok: true, result: { proposalId: p.id, sentToCustomer: "a confirmation question with these details" }, sources: [`${j.source.system}/${j.source.record}`], endTurn: { text, brief, proposal: true } };
  },

  async custom_action({ actionId, details: pairs }, { ctx, state }) {
    const details = Object.fromEntries(pairs.map((p) => [p.field, p.value]));
    const a = config(ctx).customActions.find((x) => x.id === actionId && x.active);
    if (!a) return fail("unknown_action", { note: "Only use the custom actions listed in your instructions." });
    const clean = Object.fromEntries(Object.entries(details).filter(([, v]) => v.trim() && !isPlaceholder(v)));
    const missing = a.collect.filter((c) => !Object.keys(clean).some((k) => k.toLowerCase() === c.toLowerCase()));
    if (missing.length) return fail("missing_details", { askFor: missing });
    if (!ctx.memory) return fail("no_memory");
    const who = String(state.fields["customer-name"] ?? state.fields.mobile ?? "a customer");
    const req = ctx.memory.createStaffRequest({
      kind: "task",
      conversationId: state.id,
      ...(state.customerId ? { customerId: state.customerId } : {}),
      question: `${a.name} for ${who}`,
      context: [...Object.entries(clean).map(([k, v]) => `${k}: ${v}`), ...Object.entries(state.fields).map(([k, v]) => `${k}: ${v}`)].join("; "),
      action: { type: "task", actionId, details: clean },
    });
    const text = `Thanks, I've passed that on. ${a.nextStep}`;
    return {
      ok: true,
      result: { requestId: req.id, handedTo: ctx.business.staffReference },
      sources: [`owner/custom-action/${a.id}`],
      endTurn: { text, brief: { purpose: `You've handed their request ("${a.name}") to the team with everything they gave you. Thank them and tell them what happens next: ${a.nextStep}`, must: [], fallback: text } },
    };
  },

  async handoff_to_human({ reason, summary }, { ctx, state }) {
    // Once the team has the conversation, don't alert them again or repeat the same line.
    if (state.handoff)
      return { ok: true, result: { alreadyHandedOff: true }, sources: [], endTurn: { text: ctx.templates.handoffRepeat, brief: { purpose: "They've already been passed to the office. Reassure them briefly that someone will be in touch; don't repeat what you said before.", must: [{ label: "that someone will be in touch", any: [/\b(someone|office|team|get back|be in touch|follow up|call)\b/i] }], fallback: ctx.templates.handoffRepeat } } };
    return { ok: true, result: { handedOff: true }, sources: [], endTurn: { text: ctx.templates.handoff, brief: handoffBrief(ctx), notice: "handoff", summary: `${reason}: ${summary}` } };
  },
};

/** Validates arguments, then runs the tool. Invalid calls go back to the model as errors, never thrown. */
export async function runTool(name: string, rawArgs: unknown, env: ToolEnv): Promise<ToolOutcome & { valid: boolean }> {
  if (!(name in toolArgs)) return { ...fail("unknown_tool", { name }), valid: false };
  const parsed = toolArgs[name as ToolName].safeParse(dropNulls(rawArgs));
  if (!parsed.success) return { ...fail("invalid_arguments", { issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }), valid: false };
  const h = handlers[name as ToolName] as Handler<ToolName>;
  return { ...(await h(parsed.data as never, env)), valid: true };
}

/** Models often send null for an optional field they mean to leave out. Treat null as "not given". */
function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, dropNulls(x)]));
  return v;
}

/** Amounts and "free" in a visit-fee line, as required details. */
function feeMust(line: string): Required[] {
  const amounts = [...line.matchAll(/\$([\d,]+)/g)].map((m) => amountMust(Number(m[1]!.replace(/,/g, "")), "the visit fee"));
  return /\bfree\b/i.test(line) ? [{ label: "that the visit is free", any: [/\bfree\b/i] }, ...amounts] : amounts;
}

export const handoffBrief = (ctx: BusinessContext): Brief => ({
  purpose: `Tell the customer someone from the office will get back to them on this. Keep it short and warm.`,
  must: [{ label: "that someone will get back to them", any: [/\b(someone|office|team|get back|be in touch|follow up|call)\b/i] }],
  fallback: ctx.templates.handoff,
});

export const callbackBrief = (ctx: BusinessContext, text: string, reason?: string): Brief => ({
  purpose: `Tell the customer you've asked ${ctx.business.staffReference} to call them back as soon as they can.${reason ? ` (Why: ${reason}.)` : ""} If they're upset or the business let them down, start by saying sorry it happened, in your own words, without explaining or defending. Keep it short.`,
  must: [{ label: "that they'll get a call back", any: [/\b(call|ring)\b/i] }],
  fallback: text,
});
