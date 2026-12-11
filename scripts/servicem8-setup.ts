/**
 * Loads Kestrel Lane's fictional customers, quotes and bookings into a ServiceM8 account, dated from today,
 * so the agent has a realistic business to work with. Every record is marked "(fictional)".
 *
 *   npm run sm8:setup              add the demo records (refuses if they're already there)
 *   npm run sm8:setup -- --remove  delete what this script added, what the assistant created in tests (listed in
 *                                  data/servicem8-created.jsonl) and visits added to the demo jobs
 *   npm run sm8:setup -- --remove --everything  also delete every other active job and client in the account
 *                                  (for a demo account only; ServiceM8 keeps deleted records recoverable)
 *
 * Needs SERVICEM8_API_KEY in .env. Uses the first active staff member in the account for every booking.
 * What it created is listed in data/servicem8-setup.json.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadEnv } from "./env";

loadEnv();
const key = process.env.SERVICEM8_API_KEY;
if (!key) throw new Error("Put SERVICEM8_API_KEY=... in .env first.");
const BASE = "https://api.servicem8.com/api_1.0";
const MANIFEST = "data/servicem8-setup.json";

async function call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "X-API-Key": key!, Accept: "application/json", ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} failed (${res.status}): ${text.slice(0, 300)}`);
  return { data: text ? JSON.parse(text) : null, uuid: res.headers.get("x-record-uuid") ?? "" };
}
type Made = { object: string; uuid: string; what: string };
const made: Made[] = [];
async function create(object: string, record: Record<string, unknown>, what: string) {
  const { uuid } = await call("POST", `/${object}.json`, record);
  made.push({ object, uuid, what });
  return uuid;
}

const CREATED = process.env.SM8_CREATED_LOG ?? "data/servicem8-created.jsonl";
if (process.argv.includes("--remove")) {
  const list: Made[] = existsSync(MANIFEST) ? (JSON.parse(readFileSync(MANIFEST, "utf8")) as Made[]) : [];
  // What the assistant created while testing (bookings, new clients and jobs).
  const created: Made[] = existsSync(CREATED)
    ? readFileSync(CREATED, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Made)
    : [];
  // Visits the assistant added to the demo jobs (an accepted quote gets a visit on the existing job).
  const demoJobs = new Set(list.filter((m) => m.object === "job").map((m) => m.uuid));
  const visits = ((await call("GET", "/jobactivity.json?%24filter=active%20eq%201")).data as { uuid: string; job_uuid: string; start_date: string }[])
    .filter((a) => demoJobs.has(a.job_uuid))
    .map((a) => ({ object: "jobactivity", uuid: a.uuid, what: `visit ${a.start_date}` }));
  const all = [...list, ...created, ...visits];
  if (process.argv.includes("--everything")) {
    // Every other active job and client too. Only for a demo account: it doesn't know what's real.
    const jobs = ((await call("GET", "/job.json?%24filter=active%20eq%201")).data as { uuid: string; job_description?: string }[]).map((j) => ({ object: "job", uuid: j.uuid, what: `job ${String(j.job_description ?? "").slice(0, 40)}` }));
    const clients = ((await call("GET", "/company.json?%24filter=active%20eq%201")).data as { uuid: string; name?: string }[]).map((c) => ({ object: "company", uuid: c.uuid, what: `client ${c.name ?? ""}` }));
    const acts = ((await call("GET", "/jobactivity.json?%24filter=active%20eq%201")).data as { uuid: string; start_date: string }[]).map((a) => ({ object: "jobactivity", uuid: a.uuid, what: `visit ${a.start_date}` }));
    all.push(...acts, ...jobs, ...clients);
  }
  if (!all.length) throw new Error("Nothing to remove.");
  // Bookings and contacts first, then jobs, then clients; each record once.
  const order = ["jobactivity", "jobmaterial", "jobcontact", "job", "company"];
  const seen = new Set<string>();
  for (const m of all.sort((a, b) => order.indexOf(a.object) - order.indexOf(b.object))) {
    if (seen.has(m.uuid)) continue;
    seen.add(m.uuid);
    try {
      await call("DELETE", `/${m.object}/${m.uuid}.json`);
      console.log(`Removed ${m.object}: ${m.what}`);
    } catch (e) {
      console.log(`Couldn't remove ${m.object} ${m.what}: ${String(e).slice(0, 120)}`);
    }
  }
  if (existsSync(MANIFEST)) rmSync(MANIFEST);
  if (existsSync(CREATED)) rmSync(CREATED);
  if (!process.argv.includes("--everything")) {
    const left = ((await call("GET", "/job.json?%24filter=active%20eq%201")).data as { job_description?: string }[]).length;
    if (left) console.log(`${left} other active job(s) are still in the account (created before the assistant kept a list, or added by hand). To clear the demo account completely: npm run sm8:setup -- --remove --everything`);
  }
  process.exit(0);
}
if (existsSync(MANIFEST)) throw new Error("Demo records are already set up (data/servicem8-setup.json). Run with --remove first to start again.");

const staff = ((await call("GET", "/staff.json")).data as { uuid: string; first: string; active: number | string }[]).filter((s) => String(s.active) === "1");
if (!staff.length) throw new Error("No active staff in the account.");
const tech = staff[0]!;
console.log(`Booking everything to ${tech.first}.`);

// Dates relative to today, in the business's own local time.
// Dates are the business's own calendar days (its time zone, not this computer's). A positive offset counts working
// days, so visits land on weekdays and two offsets never collapse onto the same day; a negative one counts back.
const TZ = (JSON.parse(readFileSync("fixtures/kestrel-lane/business.json", "utf8")) as { timezone?: string }).timezone ?? "Australia/Sydney";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(new Date());
const day = (offset: number) => {
  const d = new Date(`${today}T12:00:00Z`);
  if (offset <= 0) d.setUTCDate(d.getUTCDate() + offset);
  else
    for (let n = 0; n < offset; ) {
      d.setUTCDate(d.getUTCDate() + 1);
      if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n++;
    }
  return d.toISOString().slice(0, 10);
};
const at = (date: string, time: string) => `${date} ${time}:00`;

type Customer = { name: string; mobile: string; email: string; address: string };
async function customer(c: Customer) {
  return create("company", { name: `${c.name} (fictional)`, address: c.address }, c.name);
}
async function job(c: Customer, companyId: string, status: string, description: string, extra: Record<string, unknown> = {}) {
  const id = await create("job", { company_uuid: companyId, status, job_address: c.address, job_description: description, ...extra }, `${status}: ${description}`);
  const [first, ...last] = c.name.split(" ");
  await create("jobcontact", { job_uuid: id, first, last: `${last.join(" ")} (fictional)`.trim(), mobile: c.mobile, email: c.email, type: "Job Contact" }, `contact ${c.name}`);
  return id;
}
async function price(jobId: string, name: string, amount: number) {
  // ServiceM8 checks displayed_amount against quantity x price, so it has to be sent and match.
  await create("jobmaterial", { job_uuid: jobId, name, quantity: "1", price: amount.toFixed(2), displayed_amount: amount.toFixed(2) }, `${name} $${amount}`);
}
async function visit(jobId: string, date: string, from: string, to: string) {
  await create("jobactivity", { job_uuid: jobId, staff_uuid: tech.uuid, start_date: at(date, from), end_date: at(date, to), activity_was_scheduled: 1, active: 1 }, `visit ${date} ${from}-${to}`);
}

try {
  // Open quotes, waiting on the customer (quote follow-ups, accepting a quote).
  const chris: Customer = { name: "Chris Example", mobile: "0491 570 737", email: "chris@example.com", address: "4 Example Street, Leichhardt NSW 2040" };
  const q1 = await job(chris, await customer(chris), "Quote", "Install 2 outdoor sensor lights", { quote_date: at(day(-3), "14:10") });
  await price(q1, "Install 2 outdoor sensor lights", 640);
  const sam: Customer = { name: "Sam Example", mobile: "0491 571 491", email: "sam@example.com", address: "7 Example Lane, Petersham NSW 2049" };
  const q3 = await job(sam, await customer(sam), "Quote", "Switchboard upgrade to a new board with safety switches on every circuit", { quote_date: at(day(-1), "11:00") });
  await price(q3, "Switchboard upgrade", 2850);

  // Booked work (moving, cancelling, reminders) and a busy calendar.
  const alex: Customer = { name: "Alex Example", mobile: "0491 572 549", email: "alex@example.com", address: "3 Example Close, Ashfield NSW 2131" };
  const w1 = await job(alex, await customer(alex), "Work Order", "Install 2 extra double power points in the study");
  await visit(w1, day(5), "11:00", "13:00");
  const kim: Customer = { name: "Kim Example", mobile: "0491 572 600", email: "kim@example.com", address: "22 Example Avenue, Marrickville NSW 2204" };
  const w2 = await job(kim, await customer(kim), "Work Order", "Fault finding: lights in the kitchen keep tripping");
  await visit(w2, day(1), "07:00", "11:00");
  await visit(w2, day(2), "07:00", "15:00");

  // Finished work (review requests, an unpaid invoice, a past customer to check in with).
  const taylor: Customer = { name: "Taylor Example", mobile: "0491 573 100", email: "taylor@example.com", address: "11 Example Parade, Dulwich Hill NSW 2203" };
  const c1 = await job(taylor, await customer(taylor), "Completed", "Replaced 6 downlights with LED", { completion_date: at(day(-2), "15:00") });
  await price(c1, "Replace 6 downlights with LED", 480);
  const robin: Customer = { name: "Robin Example", mobile: "0491 573 200", email: "robin@example.com", address: "5 Example Road, Stanmore NSW 2048" };
  const c3 = await job(robin, await customer(robin), "Completed", "Safety inspection and smoke alarm check", { completion_date: at(day(-420), "12:00") });
  await price(c3, "Safety inspection", 290);
} finally {
  mkdirSync("data", { recursive: true });
  writeFileSync(MANIFEST, JSON.stringify(made, null, 1));
}
console.log(`Done: ${made.length} records. Check the Dispatch Board in ServiceM8, then run npm run sm8:check.`);
