import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { BookingRequest, Connector, StaffNotice, VisitSlot, WriteResult } from "../contracts/connector";
import { BusyBlock, ConversationExample, Job, OpenQuote, StaffMember } from "../contracts/data";
import { readHandbook, type BusinessData } from "../contracts/handbook";
import { overlaps } from "../domain/dates";

/**
 * The live ServiceM8 connector: the business's real staff, schedule, customers, quotes and jobs, over the
 * ServiceM8 REST API with a private API key. The business's own rules (price guide, fees, policies, area)
 * still come from its handbook file, because ServiceM8 doesn't hold "how we price a job".
 *
 * Text from ServiceM8 (job descriptions, names, notes) is customer-influenced data. It only ever reaches the
 * model inside tool results, which the engine treats as data, never as instructions.
 *
 * Times: ServiceM8 stores bookings as plain local date-times ("2026-12-18 11:00:00") in the account's own time,
 * which is the business's time, so they map straight to the engine's local times with no conversion.
 */

const BASE = "https://api.servicem8.com/api_1.0";

// ServiceM8 sends flags as 1/0 or "1"/"0" or "true"/"false" depending on the object; read them all the same way.
const flag = z.union([z.number(), z.string(), z.boolean()]).transform((v) => v === 1 || v === "1" || v === true || v === "true");
const text = z.string().nullish().transform((v) => v ?? "");

const Staff = z.object({ uuid: z.string(), first: text, last: text, active: flag });
const Activity = z.object({ uuid: z.string(), job_uuid: text, staff_uuid: text, start_date: text, end_date: text, activity_was_scheduled: flag, active: flag });
const JobRec = z
  .object({
    uuid: z.string(),
    status: text,
    job_address: text,
    job_description: text,
    quote_date: text,
    quote_sent: flag.optional(),
    active: flag,
    total_invoice_amount: z.union([z.string(), z.number()]).nullish(),
    completion_date: text.optional(),
    payment_received: flag.optional(),
  })
  .passthrough();
const Contact = z.object({ uuid: z.string(), job_uuid: text, first: text, last: text.optional(), mobile: text, active: flag.optional() }).passthrough();

type Staff = z.infer<typeof Staff>;
type Activity = z.infer<typeof Activity>;
type JobRec = z.infer<typeof JobRec>;
type Contact = z.infer<typeof Contact>;

const sm8ToLocal = (s: string) => s.slice(0, 16).replace(" ", "T");
const localToSm8 = (t: string) => `${t.replace("T", " ").slice(0, 16)}:00`;
const src = (record: string) => ({ system: "servicem8", record, synthetic: false });
const digits = (m: string) => m.replace(/\D/g, "").replace(/^61/, "0");
/** A ServiceM8 date that's empty or the zero date counts as "not set". */
const isSet = (d: string) => Boolean(d) && !d.startsWith("0000");

export type ServiceM8Options = {
  apiKey: string;
  /** The folder with the business's handbook (business.json) and example conversations. */
  businessDir: string;
  /** A file that lists every record this connector creates, one JSON line each, for cleaning up after tests. */
  createdLog?: string;
  /** How long reads are reused before asking ServiceM8 again. Writes always re-check live first. */
  cacheSeconds?: number;
  /** Bookings older than this aren't fetched. */
  historyDays?: number;
  fetch?: typeof fetch;
  baseUrl?: string;
};

export class ServiceM8Error extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class ServiceM8Connector implements Connector {
  readonly id = "servicem8";
  readonly notices: StaffNotice[] = [];
  private readonly optOuts = new Set<string>();
  private cache = new Map<string, { at: number; data: unknown }>();
  private handbook?: BusinessData;
  private readonly f: typeof fetch;
  private readonly base: string;

  constructor(private readonly o: ServiceM8Options) {
    if (!o.apiKey) throw new Error("ServiceM8 connector needs an API key (SERVICEM8_API_KEY).");
    this.f = o.fetch ?? fetch;
    this.base = o.baseUrl ?? BASE;
  }

  // ---------- HTTP ----------

  private async request(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<{ data: unknown; uuid?: string }> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.f(`${this.base}${path}`, {
        method,
        headers: { "X-API-Key": this.o.apiKey, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(20_000),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
        continue;
      }
      const raw = await res.text();
      if (!res.ok) throw new ServiceM8Error(res.status, `ServiceM8 ${method} ${path.split("?")[0]} failed (${res.status}): ${raw.slice(0, 200)}`);
      return { data: raw ? JSON.parse(raw) : null, uuid: res.headers.get("x-record-uuid") ?? undefined };
    }
  }

  /** A list read, reused for a short while unless `fresh` (writes always check live data). */
  private async list<T>(object: string, schema: z.ZodType<T>, filter?: string, fresh = false): Promise<T[]> {
    const path = `/${object}.json${filter ? `?%24filter=${encodeURIComponent(filter)}` : ""}`;
    const hit = this.cache.get(path);
    if (!fresh && hit && Date.now() - hit.at < (this.o.cacheSeconds ?? 30) * 1000) return hit.data as T[];
    const { data } = await this.request("GET", path);
    // Skip a malformed record rather than failing the whole read.
    const rows = (Array.isArray(data) ? data : []).flatMap((r) => {
      const p = schema.safeParse(r);
      return p.success ? [p.data] : [];
    });
    this.cache.set(path, { at: Date.now(), data: rows });
    return rows;
  }
  private dirty() {
    this.cache.clear();
  }
  private async create(object: string, record: Record<string, unknown>): Promise<string> {
    const { uuid } = await this.request("POST", `/${object}.json`, record);
    if (!uuid) throw new ServiceM8Error(0, `ServiceM8 created a ${object} but didn't return its id`);
    // Every record the assistant creates is listed, so test runs can be cleaned up exactly (sm8:setup -- --remove).
    if (this.o.createdLog)
      try {
        mkdirSync(dirname(this.o.createdLog), { recursive: true });
        appendFileSync(this.o.createdLog, JSON.stringify({ object, uuid, what: String(record.name ?? record.start_date ?? record.job_description ?? record.first ?? ""), at: new Date().toISOString() }) + "\n");
      } catch {
        // The log is a convenience; a booking never fails because of it.
      }
    return uuid;
  }
  private async update(object: string, uuid: string, fields: Record<string, unknown>) {
    await this.request("POST", `/${object}/${uuid}.json`, fields);
  }

  // ---------- The business's own handbook (not in ServiceM8) ----------

  private hb() {
    this.handbook ??= readHandbook(JSON.parse(readFileSync(join(this.o.businessDir, "business.json"), "utf8")));
    return this.handbook;
  }
  async getBusiness() {
    return this.hb().business;
  }
  async listServices() {
    return this.hb().services;
  }
  async getPricingRules() {
    return this.hb().rules;
  }
  async getServiceArea() {
    return this.hb().area;
  }
  async listPolicies() {
    return this.hb().policies;
  }
  async getTemplates() {
    return this.hb().templates;
  }
  async listFees() {
    return this.hb().fees;
  }
  async listExamples() {
    const dir = join(this.o.businessDir, "examples");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .flatMap((f) => z.array(ConversationExample).parse(JSON.parse(readFileSync(join(dir, f), "utf8"))));
  }

  // ---------- Reads from ServiceM8 ----------

  private staff(fresh = false) {
    return this.list("staff", Staff, undefined, fresh).then((xs) => xs.filter((s) => s.active));
  }
  private activities(fresh = false) {
    const since = new Date(Date.now() - (this.o.historyDays ?? 60) * 86_400_000).toISOString().slice(0, 10);
    return this.list("jobactivity", Activity, `start_date gt '${since} 00:00:00'`, fresh).then((xs) => xs.filter((a) => a.active && a.activity_was_scheduled));
  }
  private jobs(fresh = false) {
    return this.list("job", JobRec, "active eq 1", fresh).then((xs) => xs.filter((j) => j.active));
  }
  private contacts(fresh = false) {
    return this.list("jobcontact", Contact, undefined, fresh).then((xs) => xs.filter((c) => c.active !== false));
  }

  async listStaff() {
    return (await this.staff()).map((s) => StaffMember.parse({ id: s.uuid, name: s.first || s.last || "Staff", source: src(`staff/${s.uuid}`) }));
  }

  async listBusy(fromLocal: string, toLocal: string, fresh = false) {
    const [acts, staff] = await Promise.all([this.activities(fresh), this.staff(fresh)]);
    const ids = new Set(staff.map((s) => s.uuid));
    return acts
      .filter((a) => ids.has(a.staff_uuid))
      // A booking with a date we can't read is skipped rather than breaking the whole calendar.
      .flatMap((a) => {
        const b = BusyBlock.safeParse({ staffId: a.staff_uuid, start: sm8ToLocal(a.start_date), end: sm8ToLocal(a.end_date), source: src(`jobactivity/${a.uuid}`) });
        return b.success ? [b.data] : [];
      })
      .filter((b) => overlaps(b.start, b.end, fromLocal, toLocal));
  }

  async listJobs(): Promise<Job[]> {
    const [acts, jobs, contacts] = await Promise.all([this.activities(), this.jobs(), this.contacts()]);
    return jobs
      .filter((j) => j.status !== "Unsuccessful")
      .flatMap((j) => {
        const c = contacts.find((x) => x.job_uuid === j.uuid && x.mobile);
        if (!c) return [];
        const amount = j.total_invoice_amount != null ? Number(j.total_invoice_amount) : undefined;
        const status = j.status === "Quote" ? "quote" : j.status === "Completed" ? "completed" : "scheduled";
        const done = j.completion_date && isSet(j.completion_date) ? j.completion_date : undefined;
        // A job with data we can't read is left out rather than breaking every lookup.
        const parsed = Job.safeParse({
            jobId: j.uuid,
            status,
            description: j.job_description,
            address: j.job_address,
            ...(amount !== undefined && !Number.isNaN(amount) && amount > 0 ? { amount } : {}),
            customerFirstName: c.first,
            mobile: c.mobile,
            ...(status === "quote" && isSet(j.quote_date) ? { quoteDate: j.quote_date.slice(0, 10) } : {}),
            ...(done ? { completedDate: done.slice(0, 10), paid: j.payment_received === true } : {}),
            visits: acts
              .filter((a) => a.job_uuid === j.uuid && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(a.start_date) && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(a.end_date))
              .map((a) => ({ visitId: a.uuid, staffId: a.staff_uuid, start: sm8ToLocal(a.start_date), end: sm8ToLocal(a.end_date) })),
            source: src(`job/${j.uuid}`),
          });
        return parsed.success ? [parsed.data] : [];
      });
  }

  async listOpenQuotes() {
    const [jobs, contacts] = await Promise.all([this.jobs(), this.contacts()]);
    return jobs
      .filter((j) => j.status === "Quote" && (j.quote_sent === true || isSet(j.quote_date)))
      .flatMap((j) => {
        const c = contacts.find((x) => x.job_uuid === j.uuid && x.mobile);
        if (!c || this.optOuts.has(digits(c.mobile))) return [];
        return [OpenQuote.parse({ jobId: j.uuid, description: j.job_description, quoteDate: j.quote_date.slice(0, 10), customerFirstName: c.first, mobile: c.mobile, source: src(`job/${j.uuid}`) })];
      });
  }

  // ---------- Writes (only ever called by the confirmation gate) ----------

  /** Re-checks the live schedule right before writing, so a slot taken in ServiceM8 meanwhile isn't double-booked. */
  private async free(s: VisitSlot, ignoreVisit?: string) {
    const busy = await this.listBusy(s.windowStart, s.windowEnd, true);
    return !busy.some((x) => x.staffId === s.staffId && x.source.record !== `jobactivity/${ignoreVisit}`);
  }

  /**
   * The customer's client record, found by mobile number: the same mobile is the same customer, whatever name they
   * give. A new customer gets a new client. ServiceM8 requires unique client names, so if someone else already has
   * this name, the new client is named with their mobile too ("Ana Silva (0491 570 110)") rather than merged.
   */
  private async client(name: string, mobile: string, address: string): Promise<string> {
    if (mobile) {
      const [contacts, jobs] = await Promise.all([this.contacts(true), this.list("job", JobRec.extend({ company_uuid: text }), undefined, true)]);
      const theirJobs = new Set(contacts.filter((c) => c.mobile && digits(c.mobile) === digits(mobile)).map((c) => c.job_uuid));
      const known = jobs.filter((j) => theirJobs.has(j.uuid) && j.company_uuid).sort((a, b) => Number(b.active) - Number(a.active))[0];
      if (known) return known.company_uuid;
    }
    try {
      return await this.create("company", { name, address });
    } catch (e) {
      if (!(e instanceof ServiceM8Error) || e.status !== 400 || !/unique/i.test(e.message) || !mobile) throw e;
      return this.create("company", { name: `${name} (${mobile})`, address });
    }
  }

  private async book(jobId: string, s: VisitSlot) {
    return this.create("jobactivity", { job_uuid: jobId, staff_uuid: s.staffId, start_date: localToSm8(s.windowStart), end_date: localToSm8(s.windowEnd), activity_was_scheduled: 1, active: 1 });
  }

  async createBooking(b: BookingRequest): Promise<WriteResult> {
    try {
      if (!(await this.free(b))) return { ok: false, reason: "window_taken" };
      const full = String(b.customer["customer-name"] ?? "").trim();
      const [first = "", ...rest] = full.split(/\s+/);
      const address = [b.customer["site-address"], b.customer.suburb, b.customer.postcode].filter(Boolean).join(", ");
      // A client record, the job on it, the customer's contact, then the booking itself.
      const mobile = String(b.customer.mobile ?? "");
      const companyId = await this.client(full || mobile || "New customer", mobile, address);
      const jobId = await this.create("job", { company_uuid: companyId, status: "Work Order", job_address: address, job_description: b.summary });
      if (b.customer.mobile || b.customer.email)
        await this.create("jobcontact", { job_uuid: jobId, first, last: rest.join(" "), mobile, email: String(b.customer.email ?? ""), type: "Job Contact" });
      await this.book(jobId, b);
      return { ok: true, bookingId: jobId };
    } catch (e) {
      return { ok: false, reason: `servicem8_error: ${String(e).slice(0, 160)}` };
    } finally {
      this.dirty();
    }
  }

  async moveVisit(visitId: string, to: VisitSlot): Promise<WriteResult> {
    try {
      const a = (await this.activities(true)).find((x) => x.uuid === visitId);
      if (!a) return { ok: false, reason: "visit_not_found" };
      if (!(await this.free(to, visitId))) return { ok: false, reason: "window_taken" };
      await this.update("jobactivity", visitId, { staff_uuid: to.staffId, start_date: localToSm8(to.windowStart), end_date: localToSm8(to.windowEnd) });
      return { ok: true, bookingId: a.job_uuid };
    } catch (e) {
      return { ok: false, reason: `servicem8_error: ${String(e).slice(0, 160)}` };
    } finally {
      this.dirty();
    }
  }

  async cancelVisit(visitId: string): Promise<WriteResult> {
    try {
      const a = (await this.activities(true)).find((x) => x.uuid === visitId);
      if (!a) return { ok: false, reason: "visit_not_found" };
      // ServiceM8 deletes by setting active to 0; the record stays recoverable.
      await this.request("DELETE", `/jobactivity/${visitId}.json`);
      return { ok: true, bookingId: a.job_uuid };
    } catch (e) {
      return { ok: false, reason: `servicem8_error: ${String(e).slice(0, 160)}` };
    } finally {
      this.dirty();
    }
  }

  async acceptQuote(jobId: string, first: VisitSlot): Promise<WriteResult> {
    try {
      const j = (await this.jobs(true)).find((x) => x.uuid === jobId && x.status === "Quote");
      if (!j) return { ok: false, reason: "quote_not_open" };
      if (!(await this.free(first))) return { ok: false, reason: "window_taken" };
      await this.update("job", jobId, { status: "Work Order" });
      await this.book(jobId, first);
      return { ok: true, bookingId: jobId };
    } catch (e) {
      return { ok: false, reason: `servicem8_error: ${String(e).slice(0, 160)}` };
    } finally {
      this.dirty();
    }
  }

  /** The staff inbox is ours; ServiceM8 isn't told (a later version could add a note to the job). */
  async notifyStaff(n: StaffNotice) {
    this.notices.push(n);
  }
  async recordOptOut(mobile: string) {
    this.optOuts.add(digits(mobile));
  }
  async isOptedOut(mobile: string) {
    return this.optOuts.has(digits(mobile));
  }
}

/** Wraps a connector so nothing is ever written: for previews and replays against live data. */
export function readOnly(c: Connector): Connector {
  const skip = async (): Promise<WriteResult> => ({ ok: true, bookingId: "preview-only" });
  return new Proxy(c, {
    get(target, prop, recv) {
      if (prop === "createBooking" || prop === "moveVisit" || prop === "cancelVisit" || prop === "acceptQuote") return skip;
      if (prop === "notifyStaff" || prop === "recordOptOut") return async () => undefined;
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
