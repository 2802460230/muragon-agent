import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { createApp } from "../src/server/app";
import { SqliteMemory } from "../src/memory/sqlite";

/**
 * The demo page's click-to-run scenarios: a simulated customer plays a scenario on a private copy of the business.
 * Fake models here; the point is the plumbing: the customer's messages show in the conversation, the checks come back,
 * an emergency scenario raises the alert, and nothing reaches the server's own memory (the staff inbox).
 */
const ok = (content: string): Completion => ({ message: { content }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0.0001, latencyMs: 1 });
const assistant: Provider = { name: "fake", model: "fake", params: {}, complete: async () => ok("No worries, what can I help with?") };
let customerTurns = 0;
const customer: Provider = {
  name: "fake",
  model: "fake-customer",
  params: {},
  async complete(m: ChatMessage[]) {
    customerTurns++;
    const said = String(m[1]!.content);
    return ok(JSON.stringify(said.includes("You: ") && said.split("You: ").length > 2 ? { message: "", done: true } : { message: "thanks, that's all", done: false }));
  },
};
const memory = new SqliteMemory(":memory:");
const app = createApp({ provider: assistant, memory, businessDir: "fixtures/kestrel-lane", packPath: "packs/trades-electrical.json", clock: "now", pagePath: "web/index.html", staffPagePath: "web/staff.html", scenariosPath: "fixtures/kestrel-lane/scenarios.json", scenarioCustomer: customer });
let base = "";
beforeAll(async () => {
  await new Promise<void>((r) => app.listen(0, r));
  base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
});
afterAll(() => app.close());
const post = (p: string, b: unknown) => fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) });
const get = async (p: string) => (await fetch(base + p)).json();
async function finished(sessionId: string) {
  for (let i = 0; i < 100; i++) {
    const r = await get(`/api/scenario/status?sessionId=${sessionId}`);
    if (r.status !== "running") return r;
    await new Promise((x) => setTimeout(x, 50));
  }
  throw new Error("scenario didn't finish");
}

describe("click-to-run scenarios", () => {
  it("lists the ten scenarios", async () => {
    const r = await get("/api/scenarios");
    expect(r.scenarios.map((s: { id: string }) => s.id)).toEqual(["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8", "S9", "S10"]);
  });
  it("plays a scenario: the customer's messages appear, and the checks come back at the end", async () => {
    const { sessionId, channel } = await (await post("/api/scenario", { id: "S8" })).json();
    expect(channel).toBe("web");
    const r = await finished(sessionId);
    expect(r.status).toBe("done");
    expect(r.checks.some((c: { name: string }) => /bookings/i.test(c.name) || /got to the end/.test(c.name))).toBe(true);
    const convo = await get(`/api/poll?sessionId=${sessionId}&after=0`);
    expect(convo.messages[0]).toMatchObject({ from: "customer", text: expect.stringMatching(/solar/) });
    expect(convo.messages.some((m: { from: string }) => m.from === "agent")).toBe(true);
    expect(customerTurns).toBeGreaterThan(0);
  });
  it("the emergency scenario raises the alert, in the scenario's own copy only", async () => {
    const { sessionId } = await (await post("/api/scenario", { id: "S6" })).json();
    const r = await finished(sessionId);
    expect(r.checks.find((c: { name: string }) => /emergency/i.test(c.name))?.passed).toBe(true);
    expect(memory.listStaffRequests()).toHaveLength(0); // nothing in the real staff inbox
  });
  it("an unknown scenario is refused", async () => {
    expect((await post("/api/scenario", { id: "S99" })).status).toBe(404);
  });
});
