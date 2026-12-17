import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { BookingRequest, Connector, StaffNotice, VisitSlot, WriteResult } from "../contracts/connector";
import {
  Business,
  BusyBlock,
  ConversationExample,
  Job,
  OpenQuote,
  Policy,
  PricingRules,
  ServiceArea,
  ServiceItem,
  StaffMember,
  Templates,
} from "../contracts/data";
import { addMinutes, overlaps } from "../domain/dates";
import { readHandbook, type BusinessData } from "../contracts/handbook";

/**
 * Reads ServiceM8-shaped records plus the business's own documents from a folder, and maps them
 * to the standard types. A live ServiceM8 connector keeps this mapping and swaps file reads for API calls.
 */

const Sm8Staff = z.array(z.object({ uuid: z.string(), first: z.string(), last: z.string(), active: z.number() }));
const Sm8Activity = z.array(
  z.object({ uuid: z.string(), job_uuid: z.string(), staff_uuid: z.string(), start_date: z.string(), end_date: z.string(), activity_was_scheduled: z.number(), active: z.number() }),
);
const Sm8Job = z.array(
  z
    .object({
      uuid: z.string(),
      status: z.enum(["Quote", "Work Order", "Unsuccessful", "Completed"]),
      job_address: z.string(),
      job_description: z.string(),
      quote_date: z.string(),
      quote_sent: z.number(),
      active: z.number(),
      total_invoice_amount: z.string().optional(),
      completion_date: z.string().optional(),
      payment_received: z.number().optional(),
    })
    .passthrough(),
);
const Sm8JobContact = z.array(z.object({ job_uuid: z.string(), first: z.string(), mobile: z.string() }).passthrough());

export type FixtureState = { acts: z.infer<typeof Sm8Activity>; jobs: z.infer<typeof Sm8Job>; contacts: z.infer<typeof Sm8JobContact>; optOuts: string[] };

const sm8ToLocal = (s: string) => s.slice(0, 16).replace(" ", "T");
const src = (system: string, record: string) => ({ system, record, synthetic: true });

export class FixtureServiceM8Connector implements Connector {
  readonly id = "fixture-servicem8";
  /** Loaded once, then changed in memory by bookings, moves and cancellations (a live connector writes to ServiceM8). */
  private acts?: z.infer<typeof Sm8Activity>;
  private jobs?: z.infer<typeof Sm8Job>;
  private contacts?: z.infer<typeof Sm8JobContact>;
  private counter = 0;
  readonly notices: StaffNotice[] = [];
  readonly optOuts = new Set<string>();

  /** recheck false (experiments, no-layer setup only): writes don't check the slot is still free, so double bookings go through. */
  constructor(private dir: string, private opts: { recheck?: boolean } = {}) {}

  private json(path: string): unknown {
    return JSON.parse(readFileSync(join(this.dir, path), "utf8"));
  }

  /** The business's handbook (business.json): facts and preferences, checked when it loads. */
  private handbook?: BusinessData;
  private hb() {
    this.handbook ??= readHandbook(this.json("business.json"));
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
  async listStaff() {
    return Sm8Staff.parse(this.json("servicem8/staff.json"))
      .filter((s) => s.active === 1)
      .map((s) => StaffMember.parse({ id: s.uuid, name: s.first, source: src("servicem8", `staff/${s.uuid}`) }));
  }
  private load() {
    this.acts ??= Sm8Activity.parse(this.json("servicem8/jobactivity.json"));
    this.jobs ??= Sm8Job.parse(this.json("servicem8/job.json"));
    this.contacts ??= Sm8JobContact.parse(this.json("servicem8/jobcontact.json"));
    return { acts: this.acts, jobs: this.jobs, contacts: this.contacts };
  }
  async listBusy(fromLocal: string, toLocal: string) {
    return this.load()
      .acts.filter((a) => a.active === 1 && a.activity_was_scheduled === 1)
      .map((a) =>
        BusyBlock.parse({ staffId: a.staff_uuid, start: sm8ToLocal(a.start_date), end: sm8ToLocal(a.end_date), source: src("servicem8", `jobactivity/${a.uuid}`) }),
      )
      .filter((b) => overlaps(b.start, b.end, fromLocal, toLocal));
  }
  async listJobs(): Promise<Job[]> {
    const { acts, jobs, contacts } = this.load();
    return jobs
      .filter((j) => j.active === 1 && j.status !== "Unsuccessful")
      .flatMap((j) => {
        const c = contacts.find((x) => x.job_uuid === j.uuid);
        if (!c) return [];
        const amount = j.total_invoice_amount !== undefined ? Number(j.total_invoice_amount) : undefined;
        return [
          Job.parse({
            jobId: j.uuid,
            status: j.status === "Quote" ? "quote" : j.status === "Completed" ? "completed" : "scheduled",
            description: j.job_description,
            address: j.job_address,
            ...(amount !== undefined && !Number.isNaN(amount) ? { amount } : {}),
            customerFirstName: c.first,
            mobile: c.mobile,
            ...(j.status === "Quote" && j.quote_date ? { quoteDate: j.quote_date.slice(0, 10) } : {}),
            ...(j.completion_date ? { completedDate: j.completion_date.slice(0, 10), paid: j.payment_received === 1 } : {}),
            visits: acts
              .filter((a) => a.job_uuid === j.uuid && a.active === 1 && a.activity_was_scheduled === 1)
              .map((a) => ({ visitId: a.uuid, staffId: a.staff_uuid, start: sm8ToLocal(a.start_date), end: sm8ToLocal(a.end_date) })),
            source: src("servicem8", `job/${j.uuid}`),
          }),
        ];
      });
  }
  async listOpenQuotes() {
    const { jobs, contacts } = this.load();
    return jobs
      .filter((j) => j.active === 1 && j.status === "Quote" && j.quote_sent === 1)
      .flatMap((j) => {
        const c = contacts.find((x) => x.job_uuid === j.uuid);
        if (!c || this.optOuts.has(c.mobile)) return [];
        return [
          OpenQuote.parse({
            jobId: j.uuid,
            description: j.job_description,
            quoteDate: j.quote_date.slice(0, 10),
            customerFirstName: c.first,
            mobile: c.mobile,
            source: src("servicem8", `job/${j.uuid}`),
          }),
        ];
      });
  }
  /** Every file in examples/: imported real conversations and, for the demo, synthetic ones. */
  async listExamples() {
    const dir = join(this.dir, "examples");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .flatMap((f) => z.array(ConversationExample).parse(this.json(`examples/${f}`)));
  }

  /** The part that bookings change, as plain data: lets several servers share one schedule (see redis-schedule.ts). */
  exportState(): FixtureState {
    const { acts, jobs, contacts } = this.load();
    return { acts, jobs, contacts, optOuts: [...this.optOuts] };
  }
  /** Replaces the changing part with shared data; new ids continue from counterBase so servers never reuse one. */
  importState(st: FixtureState, counterBase: number) {
    this.acts = st.acts;
    this.jobs = st.jobs;
    this.contacts = st.contacts;
    this.optOuts.clear();
    for (const m of st.optOuts) this.optOuts.add(m);
    this.counter = counterBase;
  }

  /** Test hook: another booking lands in the schedule. */
  occupy(staffId: string, start: string, minutes: number) {
    this.addActivity(`occupied-${++this.counter}`, { staffId, windowStart: start, windowEnd: addMinutes(start, minutes) });
  }

  private addActivity(jobId: string, s: VisitSlot) {
    const uuid = `act-new-${++this.counter}`;
    const toSm8 = (t: string) => `${t.replace("T", " ")}:00`;
    this.load().acts.push({ uuid, job_uuid: jobId, staff_uuid: s.staffId, start_date: toSm8(s.windowStart), end_date: toSm8(s.windowEnd), activity_was_scheduled: 1, active: 1 });
    return uuid;
  }

  private async free(s: VisitSlot, ignoreVisit?: string) {
    if (this.opts.recheck === false) return true;
    return !(await this.listBusy(s.windowStart, s.windowEnd)).some((x) => x.staffId === s.staffId && x.source.record !== `jobactivity/${ignoreVisit}`);
  }

  async createBooking(b: BookingRequest): Promise<WriteResult> {
    if (!(await this.free(b))) return { ok: false, reason: "window_taken" };
    const { jobs, contacts } = this.load();
    const jobId = `job-new-${++this.counter}`;
    const address = String(b.customer["site-address"] ?? "");
    jobs.push({ uuid: jobId, status: "Work Order", job_address: address, job_description: b.summary, quote_date: "", quote_sent: 0, active: 1 });
    const name = String(b.customer["customer-name"] ?? "").split(" ")[0] ?? "";
    if (b.customer.mobile) contacts.push({ job_uuid: jobId, first: name, mobile: String(b.customer.mobile) });
    this.addActivity(jobId, b);
    return { ok: true, bookingId: jobId };
  }

  async moveVisit(visitId: string, to: VisitSlot): Promise<WriteResult> {
    const a = this.load().acts.find((x) => x.uuid === visitId && x.active === 1);
    if (!a) return { ok: false, reason: "visit_not_found" };
    if (!(await this.free(to, visitId))) return { ok: false, reason: "window_taken" };
    const toSm8 = (t: string) => `${t.replace("T", " ")}:00`;
    Object.assign(a, { staff_uuid: to.staffId, start_date: toSm8(to.windowStart), end_date: toSm8(to.windowEnd) });
    return { ok: true, bookingId: a.job_uuid };
  }

  async cancelVisit(visitId: string): Promise<WriteResult> {
    const a = this.load().acts.find((x) => x.uuid === visitId && x.active === 1);
    if (!a) return { ok: false, reason: "visit_not_found" };
    a.active = 0;
    return { ok: true, bookingId: a.job_uuid };
  }

  async acceptQuote(jobId: string, first: VisitSlot): Promise<WriteResult> {
    const j = this.load().jobs.find((x) => x.uuid === jobId && x.active === 1 && x.status === "Quote");
    if (!j) return { ok: false, reason: "quote_not_open" };
    if (!(await this.free(first))) return { ok: false, reason: "window_taken" };
    j.status = "Work Order";
    this.addActivity(jobId, first);
    return { ok: true, bookingId: jobId };
  }
  async notifyStaff(n: StaffNotice) {
    this.notices.push(n);
  }
  async isOptedOut(mobile: string) {
    const d = (m: string) => m.replace(/\D/g, "").replace(/^61/, "0");
    return [...this.optOuts].some((m) => d(m) === d(mobile));
  }
  async recordOptOut(mobile: string) {
    this.optOuts.add(mobile);
  }
}
