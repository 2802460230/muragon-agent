import { describe, expect, it } from "vitest";
import { readOnly, ServiceM8Connector } from "../src/connectors/servicem8";

/** A small in-memory stand-in for the ServiceM8 REST API, recording every call. */
function fakeServiceM8() {
  const db: Record<string, Record<string, unknown>[]> = {
    staff: [{ uuid: "st-1", first: "Darrus", last: "L", active: 1 }, { uuid: "st-old", first: "Gone", last: "", active: 0 }],
    jobactivity: [
      { uuid: "a-1", job_uuid: "j-2", staff_uuid: "st-1", start_date: "2026-12-15 07:00:00", end_date: "2026-12-15 09:00:00", activity_was_scheduled: "true", active: "1" },
      { uuid: "a-rec", job_uuid: "j-2", staff_uuid: "st-1", start_date: "2026-12-15 13:00:00", end_date: "2026-12-15 14:00:00", activity_was_scheduled: "false", active: 1 },
    ],
    job: [
      { uuid: "j-1", status: "Quote", job_address: "4 Example St, Leichhardt NSW 2040", job_description: "Install 2 outdoor sensor lights", quote_date: "2026-12-07 14:10:00", active: 1, total_invoice_amount: "640.00" },
      { uuid: "j-2", status: "Work Order", job_address: "3 Example Close, Ashfield NSW 2131", job_description: "Two extra power points", quote_date: "0000-00-00 00:00:00", active: 1, total_invoice_amount: "0.00" },
    ],
    jobcontact: [
      { uuid: "c-1", job_uuid: "j-1", first: "Chris", last: "X", mobile: "0491 570 737", active: 1 },
      { uuid: "c-2", job_uuid: "j-2", first: "Alex", last: "Y", mobile: "0491 572 549", active: 1 },
    ],
    company: [],
  };
  const calls: string[] = [];
  let n = 0;
  const f = (async (url: string | URL, init?: RequestInit) => {
    const u = new URL(String(url));
    const method = init?.method ?? "GET";
    const m = u.pathname.match(/\/api_1\.0\/(\w+)(?:\/([\w-]+))?\.json$/)!;
    const [object, uuid] = [m[1]!, m[2]];
    calls.push(`${method} ${object}${uuid ? `/${uuid}` : ""}`);
    if ((init?.headers as Record<string, string>)["X-API-Key"] !== "key") return new Response("no", { status: 401 });
    const rows = (db[object] ??= []);
    if (method === "GET") return new Response(JSON.stringify(rows));
    if (method === "DELETE") {
      Object.assign(rows.find((r) => r.uuid === uuid)!, { active: 0 });
      return new Response("{}");
    }
    const body = JSON.parse(String(init!.body)) as Record<string, unknown>;
    if (!uuid && object === "company" && rows.some((r) => r.name === body.name)) return new Response('{"errorCode":400,"message":"Name must be unique"}', { status: 400 });
    if (uuid) {
      Object.assign(rows.find((r) => r.uuid === uuid)!, body);
      return new Response("{}");
    }
    const id = `${object}-new-${++n}`;
    rows.push({ uuid: id, active: 1, ...body });
    return new Response("{}", { headers: { "x-record-uuid": id } });
  }) as typeof fetch;
  return { db, calls, f };
}

const make = (f: typeof fetch, apiKey = "key") => new ServiceM8Connector({ apiKey, businessDir: "fixtures/kestrel-lane", fetch: f, cacheSeconds: 30 });

describe("live ServiceM8 connector (against a stand-in API)", () => {
  it("reads staff, bookings, jobs and quotes in the engine's terms, whatever form ServiceM8's flags take", async () => {
    const { f } = fakeServiceM8();
    const c = make(f);
    expect((await c.listStaff()).map((s) => s.name)).toEqual(["Darrus"]);
    const busy = await c.listBusy("2026-12-15T00:00", "2026-12-16T00:00");
    expect(busy).toHaveLength(1); // the recorded-time entry isn't a booking
    expect(busy[0]).toMatchObject({ staffId: "st-1", start: "2026-12-15T07:00", end: "2026-12-15T09:00" });
    const jobs = await c.listJobs();
    expect(jobs.find((j) => j.jobId === "j-1")).toMatchObject({ status: "quote", amount: 640, customerFirstName: "Chris", address: "4 Example St, Leichhardt NSW 2040", quoteDate: "2026-12-07" });
    expect(jobs.find((j) => j.jobId === "j-2")).toMatchObject({ status: "scheduled", visits: [{ visitId: "a-1" }] });
    expect(jobs.find((j) => j.jobId === "j-2")).not.toHaveProperty("amount");
    expect((await c.listOpenQuotes()).map((q) => q.jobId)).toEqual(["j-1"]);
    // The business's own rules still come from its handbook.
    expect((await c.listFees()).length).toBeGreaterThan(0);
  });

  it("reuses reads for a short while, but checks the live schedule right before every write", async () => {
    const { f, calls, db } = fakeServiceM8();
    const c = make(f);
    await c.listBusy("2026-12-15T00:00", "2026-12-16T00:00");
    await c.listBusy("2026-12-15T00:00", "2026-12-16T00:00");
    expect(calls.filter((x) => x === "GET jobactivity")).toHaveLength(1);
    // Someone books 11am in ServiceM8 itself after the agent last looked.
    db.jobactivity!.push({ uuid: "a-x", job_uuid: "j-2", staff_uuid: "st-1", start_date: "2026-12-15 11:00:00", end_date: "2026-12-15 13:00:00", activity_was_scheduled: 1, active: 1 });
    const r = await c.createBooking({ serviceId: "s", windowStart: "2026-12-15T11:00", windowEnd: "2026-12-15T13:00", staffId: "st-1", customer: {}, summary: "x" });
    expect(r).toEqual({ ok: false, reason: "window_taken" });
  });

  it("books a new customer as client, job, contact and scheduled visit", async () => {
    const { f, calls, db } = fakeServiceM8();
    const c = make(f);
    const r = await c.createBooking({ serviceId: "led-downlight", windowStart: "2026-12-18T11:00", windowEnd: "2026-12-18T13:00", staffId: "st-1", customer: { "customer-name": "Ana Silva", mobile: "0491 570 110", "site-address": "9 Example Street", postcode: "2131" }, summary: "Replace 8 downlights with LED" });
    expect(r.ok).toBe(true);
    expect(calls.filter((x) => x.startsWith("POST"))).toEqual(["POST company", "POST job", "POST jobcontact", "POST jobactivity"]);
    const job = db.job!.find((j) => j.uuid === (r as { bookingId: string }).bookingId)!;
    expect(job).toMatchObject({ status: "Work Order", job_address: "9 Example Street, 2131", job_description: "Replace 8 downlights with LED" });
    expect(db.jobcontact!.at(-1)).toMatchObject({ first: "Ana", last: "Silva", mobile: "0491 570 110" });
    expect(db.jobactivity!.at(-1)).toMatchObject({ staff_uuid: "st-1", start_date: "2026-12-18 11:00:00", end_date: "2026-12-18 13:00:00", activity_was_scheduled: 1 });
    // The new booking shows up straight away (the cache is dropped after a write).
    expect((await c.listJobs()).some((j) => j.jobId === job.uuid)).toBe(true);
  });

  it("moves, cancels and accepts quotes, refusing when the record isn't there", async () => {
    const { f, db } = fakeServiceM8();
    const c = make(f);
    expect(await c.moveVisit("a-1", { windowStart: "2026-12-18T13:00", windowEnd: "2026-12-18T15:00", staffId: "st-1" })).toEqual({ ok: true, bookingId: "j-2" });
    expect(db.jobactivity!.find((a) => a.uuid === "a-1")).toMatchObject({ start_date: "2026-12-18 13:00:00" });
    expect(await c.cancelVisit("a-1")).toEqual({ ok: true, bookingId: "j-2" });
    expect(db.jobactivity!.find((a) => a.uuid === "a-1")!.active).toBe(0);
    expect(await c.cancelVisit("nope")).toEqual({ ok: false, reason: "visit_not_found" });
    expect(await c.acceptQuote("j-1", { windowStart: "2026-12-15T11:00", windowEnd: "2026-12-15T13:00", staffId: "st-1" })).toEqual({ ok: true, bookingId: "j-1" });
    expect(db.job!.find((j) => j.uuid === "j-1")!.status).toBe("Work Order");
    expect(await c.acceptQuote("j-1", { windowStart: "2026-12-16T11:00", windowEnd: "2026-12-16T13:00", staffId: "st-1" })).toEqual({ ok: false, reason: "quote_not_open" });
  });

  it("a ServiceM8 error is a failed write the gate can report, not a crash", async () => {
    const { f } = fakeServiceM8();
    const r = await make(f, "wrong-key").createBooking({ serviceId: "s", windowStart: "2026-12-18T11:00", windowEnd: "2026-12-18T13:00", staffId: "st-1", customer: {}, summary: "x" });
    expect(r.ok).toBe(false);
    expect((r as { reason: string }).reason).toMatch(/servicem8_error.*401/);
  });

  it("read-only mode (previews, replays) never writes to the real account", async () => {
    const { f, calls } = fakeServiceM8();
    const c = readOnly(make(f));
    expect(await c.createBooking({ serviceId: "s", windowStart: "2026-12-18T11:00", windowEnd: "2026-12-18T13:00", staffId: "st-1", customer: {}, summary: "x" })).toEqual({ ok: true, bookingId: "preview-only" });
    expect(await c.cancelVisit("a-1")).toMatchObject({ ok: true });
    expect(calls.filter((x) => !x.startsWith("GET"))).toEqual([]);
    expect((await c.listStaff()).length).toBe(1);
  });
  it("customers are told apart by mobile: the same mobile reuses their client, a namesake gets their own", async () => {
    const { f, db } = fakeServiceM8();
    db.job![1]!.company_uuid = "co-alex";
    db.company!.push({ uuid: "co-alex", name: "Alex Y", active: 1 }, { uuid: "co-ana", name: "Ana Silva", active: 1 });
    const c = make(f);
    const slot = (h: string) => ({ serviceId: "s", windowStart: `2026-12-18T${h}`, windowEnd: `2026-12-18T${h}`.replace(/T(\d\d)/, (_, x) => `T${String(Number(x) + 2).padStart(2, "0")}`), staffId: "st-1", summary: "x" });
    // Alex books again under a different name: same mobile, same client.
    const a = await c.createBooking({ ...slot("07:00"), customer: { "customer-name": "Alexander Y", mobile: "+61 491 572 549" } });
    expect(db.job!.find((j) => j.uuid === (a as { bookingId: string }).bookingId)).toMatchObject({ company_uuid: "co-alex" });
    // A different Ana Silva (new mobile) is not merged with the existing one.
    const b = await c.createBooking({ ...slot("11:00"), customer: { "customer-name": "Ana Silva", mobile: "0491 570 999" } });
    expect(b).toMatchObject({ ok: true });
    const anaJob = db.job!.find((j) => j.uuid === (b as { bookingId: string }).bookingId)!;
    expect(anaJob.company_uuid).not.toBe("co-ana");
    expect(db.company!.find((x) => x.uuid === anaJob.company_uuid)!.name).toBe("Ana Silva (0491 570 999)");
  });
});
