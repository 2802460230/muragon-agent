import fc from "fast-check";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { isClearYes, timeMismatch } from "../src/engine/confirm";
import { loadContext } from "../src/engine/context";
import { modelStep } from "../src/engine/loop";
import type { ChatMessage, Completion, Provider } from "../src/engine/provider";
import { groundedIn } from "../src/engine/reader";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

/**
 * Property-based and metamorphic tests of the code guardrails (fast-check generates hundreds of inputs per property and
 * shrinks any failure to the smallest example). Example tests check cases someone thought of; these check rules that
 * must hold for every input: a value the customer didn't write is never saved, a different time never confirms, adding a
 * "no" or a "but" never turns a reply into a yes, and none of that depends on case or punctuation.
 */
const word = fc.stringMatching(/^[a-z]{2,8}$/);
const words = fc.array(word, { minLength: 1, maxLength: 4 }).map((w) => w.join(" "));

describe("grounding: the code saves only what is written in the message", () => {
  it("a phrase written in the message is grounded, whatever the case and punctuation around it", () => {
    fc.assert(
      fc.property(words, words, words, fc.constantFrom("", ",", ".", "!", " -"), (before, value, after, punct) => {
        const msg = `${before}${punct} ${value.toUpperCase()}${punct} ${after}`;
        expect(groundedIn(undefined, value, msg)).toBe(true);
      }),
    );
  });
  it("a phrase that isn't in the message is never grounded", () => {
    fc.assert(
      fc.property(words, words, (value, msg) => {
        fc.pre(!` ${msg} `.includes(` ${value} `));
        expect(groundedIn(undefined, value, msg)).toBe(false);
      }),
    );
  });
  it("a number counts only on its own: 3 is not in 35, 3.5 or 13", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 99 }), fc.integer({ min: 0, max: 9 }), (n, d) => {
        expect(groundedIn("number", String(n), `I need ${n} of them`)).toBe(true);
        expect(groundedIn("number", String(n), `I need ${n}${d} of them`)).toBe(false);
        expect(groundedIn("number", String(n), `about ${n}.${d + 1} metres`)).toBe(false);
      }),
    );
  });
  it("a yes/no detail is never saved from the words alone", () => {
    fc.assert(fc.property(words, (msg) => {
      expect(groundedIn("boolean", "true", `${msg} yes true`)).toBe(false);
    }));
  });
});

const hour12 = fc.integer({ min: 1, max: 12 });
const ampm = fc.constantFrom("am", "pm");
const toH24 = (h: number, ap: string) => (h % 12) + (ap === "pm" ? 12 : 0);
const window = (h24: number) => ({ windowStart: `2026-12-18T${String(h24).padStart(2, "0")}:00`, windowEnd: `2026-12-18T${String(Math.min(h24 + 2, 23)).padStart(2, "0")}:00` });

describe("time check: a time in the reply must be the visit's start", () => {
  it("the proposal's own start time always passes", () => {
    fc.assert(
      fc.property(hour12, ampm, fc.constantFrom("yes", "yep", "sure"), fc.constantFrom("friday", "fri", ""), (h, ap, yes, day) => {
        expect(timeMismatch(window(toH24(h, ap)), `${yes} ${day} ${h}${ap}`.replace(/\s+/g, " "))).toBeUndefined();
      }),
    );
  });
  it("any other time with am/pm is caught", () => {
    fc.assert(
      fc.property(hour12, ampm, hour12, ampm, (h, ap, h2, ap2) => {
        fc.pre(toH24(h, ap) !== toH24(h2, ap2));
        expect(timeMismatch(window(toH24(h, ap)), `yes ${h2}${ap2} please`)).toBeDefined();
      }),
    );
  });
  it("metamorphic: upper case doesn't change the decision", () => {
    fc.assert(
      fc.property(hour12, ampm, hour12, ampm, (h, ap, h2, ap2) => {
        const p = window(toH24(h, ap));
        const r = `yes friday at ${h2}${ap2}`;
        expect(Boolean(timeMismatch(p, r.toUpperCase()))).toBe(Boolean(timeMismatch(p, r)));
      }),
    );
  });
});

const yeses = fc.constantFrom("yes", "yep", "yeah please", "go ahead", "book it", "sounds good", "that works", "yes thanks", "perfect", "lock it in");
describe("plain-yes word list: strict on purpose", () => {
  it("metamorphic: case, trailing punctuation and spacing don't change a yes", () => {
    fc.assert(fc.property(yeses, fc.constantFrom("", "!", ".", "!!", " "), fc.boolean(), (y, p, upper) => {
      expect(isClearYes(`  ${upper ? y.toUpperCase() : y}${p}`)).toBe(true);
    }));
  });
  it("adding a no, a condition, a question or a number never leaves a yes", () => {
    const blocker = fc.constantFrom(" but friday", " no", " not today", " if it's cheaper", "?", " at 3", " actually wait", " maybe", " instead");
    fc.assert(fc.property(yeses, blocker, (y, b) => {
      expect(isClearYes(`${y}${b}`)).toBe(false);
    }));
  });
});

/**
 * Defence in depth: even if the yes-check model were broken and said "yes" to everything, the code's time check still
 * stops a reply naming a different time from moving the visit. The visit is proposed for Friday 18 Dec, 1pm to 3pm.
 */
describe("the gate holds when the model is wrong", () => {
  const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
  const ok = (content: string): Completion => ({ message: { content }, finishReason: "stop", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0, latencyMs: 1 });
  const alwaysYes: Provider = { name: "fake", model: "always-yes", params: {}, complete: async (_m: ChatMessage[]) => ok(JSON.stringify({ verdict: "yes", reason: "broken model" })) };
  const assistant: Provider = { name: "fake", model: "fake", params: {}, complete: async () => ok("No worries, what time suits?") };

  it("a reply naming any other time never moves the visit", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 12 }), fc.constantFrom("am", "pm", ""), fc.constantFrom("yes friday {t}", "ok at {t}", "yep {t} works", "sure, {t} then", "yes monday {t}"), async (h, ap, tpl) => {
        fc.pre(!(h === 1 && ap !== "am"));
        const t = ap ? `${h}${ap}` : `${h}`;
        const reply = tpl.replace("{t}", t);
        fc.pre(/\d\s*(am|pm)|(at|day)\s+\d/.test(reply)); // a time the code can read (bare "yep 4 works" is left to the model)
        const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
        const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
        const s = new Session(ctx, { id: "p", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(assistant), trustTypedContact: true, confirmer: alwaysYes });
        await s.customer("Hi it's Alex, 0491 572 549. Can I move my booking to Friday the 18th at 1pm?");
        await s.callTool("record_details", { fields: { mobile: "0491 572 549", "customer-name": "Alex" } }, "t1");
        await s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "t2");
        s.state.pending!.afterCustomerMessage = s.state.customerMessages;
        await s.customer(reply);
        const visit = (await conn.listJobs()).find((j) => j.jobId === "job-sched-7")!.visits[0]!;
        expect(visit.start, reply).not.toBe("2026-12-18T13:00");
      }),
      { numRuns: 40 },
    );
  }, 60_000);
});
