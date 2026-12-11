import { dirname, join } from "node:path";
import { mkdirSync } from "node:fs";
import { parseGuardrails } from "../src/contracts/data";
/**
 * Starts the demo page: npm run demo, then open http://localhost:3000
 * Clock is fixed at the test date so the fictional schedule always looks the same.
 *
 * Public deployment (PUBLIC=1, or automatically on Railway): needs STAFF_PASSWORD, refuses to start with any
 * guardrail off, and turns on per-visitor rate limits and a daily spend cap (DAILY_BUDGET_USD, default 3).
 * Put MEMORY_DB and TRACE_DIR on a persistent volume (e.g. /data/kestrel-lane.db and /data/traces).
 */
import { judgeFromEnv, providerFromEnv, quickReviewersFromEnv, verifierFromEnv, writerFromEnv } from "../src/engine/provider";
import { createApp } from "../src/server/app";
import { ServiceM8Connector } from "../src/connectors/servicem8";
import { SqliteMemory } from "../src/memory/sqlite";
import { loadEnv } from "./env";

loadEnv();
const env = process.env;
const isPublic = env.PUBLIC === "1" || Boolean(env.RAILWAY_ENVIRONMENT);
const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && Number.isFinite(Number(v)) ? Number(v) : d);

const guardrails = parseGuardrails(env.GUARDRAILS);
if (isPublic) {
  const off = Object.entries(guardrails).filter(([, on]) => !on).map(([k]) => k);
  if (off.length) throw new Error(`Refusing to start in public mode with guardrails off: ${off.join(", ")}. Remove GUARDRAILS or set it to on.`);
  if (!env.STAFF_PASSWORD || env.STAFF_PASSWORD.length < 12) throw new Error("Public mode needs STAFF_PASSWORD (12+ characters) to protect /staff and /owner.");
}

// CONNECTOR=servicem8 uses the business's real ServiceM8 account (SERVICEM8_API_KEY) on the real clock.
const live = env.CONNECTOR === "servicem8";
if (live && !env.SERVICEM8_API_KEY) throw new Error("CONNECTOR=servicem8 needs SERVICEM8_API_KEY.");
const port = num(env.PORT, 3000);
const dbPath = env.MEMORY_DB ?? "data/kestrel-lane.db";
mkdirSync(dirname(dbPath), { recursive: true });
const memory = new SqliteMemory(dbPath);
const app = createApp({
  memory,
  provider: providerFromEnv(),
  verifier: verifierFromEnv(),
  ...(judgeFromEnv("REVIEWER") ? { reviewer: judgeFromEnv("REVIEWER")! } : {}),
  ...(quickReviewersFromEnv().length ? { quickReviewer: quickReviewersFromEnv() } : {}),
  ...(writerFromEnv() ? { writer: writerFromEnv()! } : {}),
  businessDir: "fixtures/kestrel-lane",
  ...(live ? { connector: () => new ServiceM8Connector({ apiKey: env.SERVICEM8_API_KEY!, businessDir: "fixtures/kestrel-lane", createdLog: env.SM8_CREATED_LOG ?? join(dirname(dbPath), "servicem8-created.jsonl") }) } : {}),
  packPath: "packs/trades-electrical.json",
  clock: env.DEMO_CLOCK ?? (live ? "now" : "2026-12-14T09:00:00+11:00"),
  pagePath: "web/index.html",
  staffPagePath: "web/staff.html",
  summaryIdleMinutes: env.SUMMARY_IDLE_MINUTES ? Number(env.SUMMARY_IDLE_MINUTES) : undefined,
  guardrails,
  trustTypedContact: true, // demo: a typed mobile is trusted; production verifies by SMS
  askTimeoutMinutes: env.ASK_TIMEOUT_MINUTES ? Number(env.ASK_TIMEOUT_MINUTES) : undefined,
  traceDir: env.TRACE_DIR ?? "runs/demo",
  ...(env.STAFF_PASSWORD ? { staffPassword: env.STAFF_PASSWORD } : {}),
  trustProxy: isPublic,
  ...(isPublic
    ? {
        maxSessions: num(env.MAX_SESSIONS, 100),
        limits: {
          messagesPerMinute: num(env.MESSAGES_PER_MINUTE, 10),
          messagesPerDay: num(env.MESSAGES_PER_DAY, 150),
          conversationsPerHour: num(env.CONVERSATIONS_PER_HOUR, 15),
          dailyBudgetUsd: num(env.DAILY_BUDGET_USD, 3),
        },
      }
    : {}),
});
app.listen(port, () =>
  console.log(
    isPublic
      ? `Public demo listening on port ${port} (staff and owner pages are password-protected; daily spend cap $${num(env.DAILY_BUDGET_USD, 3)})`
      : `Demo running: http://localhost:${port}  Staff inbox: http://localhost:${port}/staff  Owner settings: http://localhost:${port}/owner  (Ctrl+C to stop)`,
  ),
);
