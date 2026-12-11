import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Completion, Provider } from "../src/engine/provider";
import { SqliteMemory } from "../src/memory/sqlite";
import { createApp } from "../src/server/app";
import { DailyBudget, isPrivatePath, RateLimiter } from "../src/server/guard";

const provider: Provider = {
  name: "fake",
  model: "fake",
  params: {},
  async complete(): Promise<Completion> {
    return { message: { content: "Is your supply single or three phase?" }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, costUsd: 0.01, latencyMs: 1 };
  },
};
const app = createApp({
  provider,
  memory: new SqliteMemory(":memory:"),
  businessDir: "fixtures/kestrel-lane",
  packPath: "packs/trades-electrical.json",
  clock: "2026-12-14T09:00:00+11:00",
  pagePath: "web/index.html",
  staffPagePath: "web/staff.html",
  staffPassword: "correct horse battery",
  trustProxy: true,
  limits: { messagesPerMinute: 3, conversationsPerHour: 5, dailyBudgetUsd: 0.035 },
});
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => app.close());
const post = (p: string, b: unknown, ip: string) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json", "X-Forwarded-For": ip }, body: JSON.stringify(b) });
const basic = (pw: string) => ({ Authorization: `Basic ${Buffer.from(`boss:${pw}`).toString("base64")}` });

describe("public deployment guard", () => {
  it("staff and owner pages and APIs need the password; the customer page doesn't", async () => {
    for (const p of ["/staff", "/owner", "/api/staff/requests", "/api/owner/config"]) {
      expect((await fetch(base + p)).status).toBe(401);
      expect((await fetch(base + p, { headers: basic("wrong password!!") })).status).toBe(401);
      expect((await fetch(base + p, { headers: basic("correct horse battery") })).status).toBe(200);
    }
    expect((await fetch(base + "/api/staff/answer", { method: "POST", body: "{}" })).status).toBe(401);
    expect((await fetch(base + "/")).status).toBe(200);
    expect((await fetch(base + "/health")).status).toBe(200);
    expect(isPrivatePath("/staffing")).toBe(false);
  });
  it("limits messages per visitor, not per conversation", async () => {
    const { sessionId } = await (await post("/api/start", {}, "1.1.1.1")).json();
    for (let i = 0; i < 3; i++) expect((await post("/api/message", { sessionId, text: "hi" }, "1.1.1.1")).status).toBe(200);
    expect((await post("/api/message", { sessionId, text: "hi" }, "1.1.1.1")).status).toBe(429);
    // Someone else is unaffected (until the shared daily budget runs out).
    const other = await (await post("/api/start", {}, "2.2.2.2")).json();
    expect((await post("/api/message", { sessionId: other.sessionId, text: "hi" }, "2.2.2.2")).status).toBe(200);
  });
  it("stops new conversations and messages once the day's spend cap is reached", async () => {
    // Earlier messages spent $0.04 (four messages, each fake model call costs $0.01).
    expect((await post("/api/start", {}, "3.3.3.3")).status).toBe(503);
  });
  it("counters reset with their window", () => {
    let t = 0;
    const r = new RateLimiter(2, 1000, () => t);
    expect([r.take("a"), r.take("a"), r.take("a")]).toEqual([true, true, false]);
    t = 1000;
    expect(r.take("a")).toBe(true);
    let now = Date.parse("2026-12-10T23:00:00Z");
    const b = new DailyBudget(1, () => now);
    b.add(1.2);
    expect(b.exhausted).toBe(true);
    now = Date.parse("2026-12-11T00:00:01Z");
    expect(b.exhausted).toBe(false);
  });
});
