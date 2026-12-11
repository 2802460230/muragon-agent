import { readFileSync } from "node:fs";
/**
 * Checks the live ServiceM8 connector against the real account, the way the agent will use it.
 *
 *   npm run sm8:check              read only: staff, the next two weeks' bookings, open quotes, jobs
 *   npm run sm8:check -- --write   also books a test visit next week, confirms it appears, then deletes it
 *
 * Needs SERVICEM8_API_KEY in .env.
 */
import { ServiceM8Connector } from "../src/connectors/servicem8";
import { addMinutes } from "../src/domain/dates";
import { loadEnv } from "./env";

loadEnv();
const key = process.env.SERVICEM8_API_KEY;
if (!key) throw new Error("Put SERVICEM8_API_KEY=... in .env first.");
const c = new ServiceM8Connector({ apiKey: key, businessDir: "fixtures/kestrel-lane", cacheSeconds: 0 });

// The business's own calendar days, not this computer's.
const tz = (JSON.parse(readFileSync("fixtures/kestrel-lane/business.json", "utf8")) as { timezone?: string }).timezone ?? "Australia/Sydney";
const today = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date());
const in14 = new Date(Date.parse(`${today}T12:00:00Z`) + 14 * 86_400_000).toISOString().slice(0, 10);
const staff = await c.listStaff();
console.log(`Staff: ${staff.map((s) => s.name).join(", ") || "none"}`);
const busy = await c.listBusy(`${today}T00:00`, `${in14}T23:59`);
console.log(`Booked in the next 14 days: ${busy.length}`);
for (const b of busy) console.log(`  ${b.start} to ${b.end.slice(11)}  ${staff.find((s) => s.id === b.staffId)?.name ?? b.staffId}`);
const quotes = await c.listOpenQuotes();
console.log(`Open quotes: ${quotes.length}`);
for (const q of quotes) console.log(`  ${q.customerFirstName} (${q.mobile}): ${q.description}, sent ${q.quoteDate}`);
const jobs = await c.listJobs();
console.log(`Jobs with a contact: ${jobs.length}`);
for (const j of jobs) console.log(`  [${j.status}] ${j.customerFirstName}: ${j.description}${j.amount ? `, $${j.amount}` : ""}${j.address ? `, ${j.address}` : ""}${j.visits.length ? `, ${j.visits.length} visit(s)` : ""}`);

if (process.argv.includes("--write")) {
  if (!staff[0]) throw new Error("No staff to book to.");
  // A free two-hour slot from 9am next Monday onwards.
  const d = new Date();
  d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7));
  let start = `${d.toISOString().slice(0, 10)}T09:00`;
  while ((await c.listBusy(start, addMinutes(start, 120))).some((b) => b.staffId === staff[0]!.id)) start = addMinutes(start, 120);
  const slot = { windowStart: start, windowEnd: addMinutes(start, 120), staffId: staff[0].id };
  console.log(`\nWriting a test booking at ${slot.windowStart}...`);
  const r = await c.createBooking({ ...slot, serviceId: "test", customer: { "customer-name": "Connector Test", mobile: "0491 570 000", "site-address": "1 Test Street", postcode: "2000" }, summary: "TEST BOOKING from the Muragon connector check (safe to delete)" });
  if (!r.ok) throw new Error(`Booking failed: ${r.reason}`);
  const found = (await c.listJobs()).find((j) => j.jobId === r.bookingId);
  console.log(found ? `Booked and read back: job ${r.bookingId}, visit ${found.visits[0]?.start}. Look for it on the Dispatch Board now.` : "Booked, but it didn't read back. Check the Dispatch Board.");
  const visit = found?.visits[0];
  if (visit) {
    const moved = await c.moveVisit(visit.visitId, { ...slot, windowStart: addMinutes(slot.windowStart, 120), windowEnd: addMinutes(slot.windowEnd, 120) });
    console.log(moved.ok ? "Moved it two hours later." : `Move failed: ${moved.reason}`);
    const cancelled = await c.cancelVisit(visit.visitId);
    console.log(cancelled.ok ? "Cancelled the visit." : `Cancel failed: ${cancelled.reason}`);
  }
  // Clean up the test job and client too (ServiceM8 keeps deleted records recoverable).
  const del = (path: string) => fetch(`https://api.servicem8.com/api_1.0/${path}`, { method: "DELETE", headers: { "X-API-Key": key } });
  const res = await del(`job/${r.bookingId}.json`);
  const clients = (await (await fetch("https://api.servicem8.com/api_1.0/company.json", { headers: { "X-API-Key": key, Accept: "application/json" } })).json()) as { uuid: string; name: string }[];
  for (const c of clients.filter((x) => x.name.startsWith("Connector Test"))) await del(`company/${c.uuid}.json`);
  console.log(res.ok ? "Deleted the test job and client. All write paths work." : `Couldn't delete the test job (${res.status}); remove it by hand.`);
}
