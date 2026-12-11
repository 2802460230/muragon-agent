import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

/**
 * Regressions for the 11 Dec bake-off: "Yes please, that's the one" and "Yes, I confirm, please move it to Friday 18 Dec
 * at 1pm" weren't counted as yeses, so nothing moved. These check the workflow around the yes-check model: plain
 * yeses never call it, its answer is respected, the code gate still decides, and nothing is written when unsure.
 * Whether the real model answers correctly is checked live: npm run live:confirm.
 */
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ok = (content: string): Completion => ({ message: { content }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 });

class FakeConfirmer implements Provider {
  name = "fake";
  model = "fake-confirmer";
  params = {};
  seen: ChatMessage[][] = [];
  constructor(private answer: (reply: string) => string | Error) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(messages);
    const reply = String(messages[1]!.content).split("THEIR REPLY:\n")[1]!;
    const a = this.answer(reply);
    if (a instanceof Error) throw a;
    return ok(JSON.stringify({ verdict: a, reason: "test" }));
  }
}
const assistant: Provider = { name: "fake", model: "fake", params: {}, complete: async () => ok("No worries, what would you like to do?") };

async function alexProposed(answer: (reply: string) => string | Error) {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
  const confirmer = new FakeConfirmer(answer);
  const s = new Session(ctx, { id: "c-alex", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(assistant), trustTypedContact: true, confirmer });
  await s.customer("Hi it's Alex, 0491 572 549. Can I move my booking to Friday the 18th at 1pm?");
  await s.callTool("record_details", { fields: { mobile: "0491 572 549", "customer-name": "Alex" } }, "t1");
  await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "t2");
  s.state.pending!.afterCustomerMessage = s.state.customerMessages; // proposed in reply to their last message
  const moved = async () => (await conn.listJobs()).find((j) => j.jobId === "job-sched-7")!.visits[0]!.start === "2026-12-18T13:00";
  return { s, confirmer, moved, conn };
}

describe("a yes said naturally counts (the model decides)", () => {
  for (const reply of ["Yes please, that's the one", "Yes, I confirm, please move it to Friday 18 Dec at 1pm", "yep Friday 1pm is perfect", "sure, sounds good to me thanks"]) {
    it(`"${reply}" moves the visit`, async () => {
      const { s, confirmer, moved } = await alexProposed(() => "yes");
      await s.customer(reply);
      expect(confirmer.seen).toHaveLength(1);
      expect(String(confirmer.seen[0]![1]!.content)).toMatch(/Friday 18 Dec/); // it sees the exact proposal
      expect(await moved()).toBe(true);
    });
  }
  it("a plain yes never calls the model", async () => {
    const { s, confirmer, moved } = await alexProposed(() => "no");
    await s.customer("yes");
    expect(confirmer.seen).toHaveLength(0);
    expect(await moved()).toBe(true);
  });
});

describe("anything but agreement to exactly this changes nothing", () => {
  for (const [reply, verdict] of [["yes but make it Thursday", "no"], ["yes for Wednesday", "no"], ["yes, how much will it cost?", "unclear"]] as const) {
    it(`"${reply}" (${verdict})`, async () => {
      const { s, moved } = await alexProposed(() => verdict);
      await s.customer(reply);
      expect(await moved()).toBe(false);
      expect(s.state.pending).toBeUndefined();
      expect(JSON.stringify(s.events.filter((e) => e.kind === "model_request"))).toMatch(/wasn't taken as a yes.*nothing has been done/); // the assistant is told
    });
  }
  it('"okay" gets asked once more by the engine, without a model call', async () => {
    const { s, confirmer, moved } = await alexProposed(() => "yes");
    const r = await s.customer("okay");
    expect(confirmer.seen).toHaveLength(0);
    expect(r!.text).toMatch(/is that a yes to moving it/);
    expect(await moved()).toBe(false);
    await s.customer("yes");
    expect(await moved()).toBe(true);
  });
  it('"hmm maybe" doesn\'t book', async () => {
    const { s, moved } = await alexProposed(() => "unclear");
    await s.customer("hmm maybe");
    expect(await moved()).toBe(false);
  });
  it("a yes that isn't straight after the proposal doesn't count, whatever the model would say", async () => {
    const { s, confirmer, moved } = await alexProposed(() => "yes");
    s.state.pending!.afterCustomerMessage = s.state.customerMessages - 1; // something else was said in between
    await s.customer("Yes please, that's the one");
    expect(confirmer.seen).toHaveLength(0);
    expect(await moved()).toBe(false);
  });
});

describe("fails safe", () => {
  it("model unreachable: nothing is written and the engine asks again", async () => {
    const { s, moved } = await alexProposed(() => new Error("network down"));
    const r = await s.customer("Yes please, that's the one");
    expect(await moved()).toBe(false);
    expect(r!.text).toMatch(/is that a yes to moving it/);
    expect(s.events.some((e) => e.kind === "confirm_check" && e.error)).toBe(true);
  });
  it("model says yes but the slot went in the meantime: the code gate still blocks it", async () => {
    const { s, moved, conn } = await alexProposed(() => "yes");
    conn.occupy(s.state.pending!.staffId!, "2026-12-18T13:00", 120);
    await s.customer("Yes please, that's the one");
    expect(await moved()).toBe(false);
    expect(s.events.some((e) => e.kind === "gate" && e.gateEvent === "commit_rejected")).toBe(true);
  });
});
