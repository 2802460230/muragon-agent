import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { loadContext } from "../src/engine/context";
import { Session } from "../src/engine/session";

const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const vectors = (JSON.parse(readFileSync("tests/electrician/checker-vectors.json", "utf8")) as { cases: { id: string; expect: string; tools: [string, unknown][]; draft: string }[] }).cases;

describe("claim checker regression set", () => {
  it("every case's tool calls run, so its receipts are real", async () => {
    for (const v of vectors) {
      const s = new Session(await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack), { id: v.id, channel: "sms", now: () => "2026-12-14T09:00" });
      for (const [i, [name, args]] of v.tools.entries()) expect((await s.callTool(name, args, `t${i}`)).ok, `${v.id} ${name}`).toBe(true);
      expect(["pass", "flag"]).toContain(v.expect);
    }
  });
  it("receipts show what each tool was asked as well as what it returned", async () => {
    const v = vectors.find((x) => x.id === "V01")!;
    const s = new Session(await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack), { id: "v", channel: "sms", now: () => "2026-12-14T09:00" });
    await s.callTool(v.tools[0]![0], v.tools[0]![1], "t");
    expect(s.state.facts.evidence[0]).toMatch(/alarm-count.*"4".*How many alarms":4.*\$640/);
  });
  it("cases about what was already done set it up in the record the checker reads", async () => {
    const s = new Session(await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack), { id: "v", channel: "sms", now: () => "2026-12-14T09:00" });
    s.emit({ kind: "booking_written", bookingId: "b-1", proposalId: "p-1", detailsHash: "h", confirmedByMessageId: "customer-1", details: { kind: "reschedule", serviceId: "power-point-double", windowStart: "2026-12-16T09:00" } });
    s.emit({ kind: "staff_request", requestId: "req-1", question: "Discount for three?" });
    s.state.knownVisits.push("2026-12-12T10:00");
    expect(s.record()).toMatch(/Visit moved: .*Wednesday 16 Dec 09:00/);
    expect(s.record()).toMatch(/sent to the boss: "Discount for three\?"/);
    expect(s.record()).toMatch(/already had .*Saturday 12 Dec 10:00/);
  });
});
