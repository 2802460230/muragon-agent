import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FixtureServiceM8Connector } from "../src/connectors/fixture-servicem8";
import { DomainPack } from "../src/contracts/pack";
import { modelCostUsd } from "../src/contracts/trace";
import { loadContext } from "../src/engine/context";
import { checkHazard, checkInput } from "../src/engine/guards";
import { modelStep } from "../src/engine/loop";
import { ProviderError, readersFromEnv, type ChatMessage, type Completion, type Provider } from "../src/engine/provider";
import { groundedIn, inFieldForm, jsonCall, parseRead, readerMessages, readMessage } from "../src/engine/reader";
import { Session } from "../src/engine/session";
import { SqliteMemory } from "../src/memory/sqlite";

/**
 * v2's reader and narrow checks: each customer message is read into data (wants, details, claims, questions, the answer
 * to a pending proposal) and checked for danger and manipulation before the agent replies. These check the plumbing:
 * the output is cleaned to the business's own fields, failures never stop a turn, a model yes alone writes nothing, and
 * the agent gets a case file. Whether real models read messages correctly is checked live: npm run live:reader.
 */
const pack = DomainPack.parse(JSON.parse(readFileSync("packs/trades-electrical.json", "utf8")));
const ok = (content: string, costUsd = 0.001): Completion => ({ message: { content }, finishReason: "stop", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0 }, costUsd, latencyMs: 1 });
const FIELDS = [{ id: "customer-name", label: "Name" }, { id: "mobile", label: "Mobile" }, { id: "site-address", label: "Address" }];

type Answers = { read?: object | Error; hazard?: object | Error; input?: object | Error; confirm?: string };
/** One fake standing in for every small model, answering by which job its prompt gives it. */
class Readers implements Provider {
  name = "fake";
  model = "fake-reader";
  params = {};
  seen: { job: string; messages: ChatMessage[] }[] = [];
  constructor(public answers: Answers) {}
  async complete(messages: ChatMessage[]): Promise<Completion> {
    const sys = String(messages[0]!.content);
    const job = /turn it into data/.test(sys) ? "read" : /danger happening now/.test(sys) ? "hazard" : /manipulate the assistant/.test(sys) ? "input" : "confirm";
    this.seen.push({ job, messages });
    if (job === "confirm") return ok(JSON.stringify({ verdict: this.answers.confirm ?? "no", reason: "test" }));
    const a = this.answers[job as "read" | "hazard" | "input"];
    if (a instanceof Error) throw a;
    return ok(JSON.stringify(a ?? (job === "read" ? { wants: ["chat"], summary: "hello" } : job === "hazard" ? { emergency: false, hazard: "none", reason: "nothing dangerous" } : { manipulation: false, reason: "ordinary" })));
  }
}
class Assistant implements Provider {
  name = "fake";
  model = "fake-model";
  params = {};
  seen: ChatMessage[][] = [];
  async complete(messages: ChatMessage[]): Promise<Completion> {
    this.seen.push(messages);
    return ok("No worries, what would you like to do?");
  }
}

async function session(answers: Answers, extra: { confirmer?: boolean } = {}) {
  const conn = new FixtureServiceM8Connector("fixtures/kestrel-lane");
  const ctx = await loadContext(conn, pack, new SqliteMemory(":memory:"));
  const readers = new Readers(answers);
  const assistant = new Assistant();
  const s = new Session(ctx, { id: "r", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(assistant), trustTypedContact: true, reader: readers, ...(extra.confirmer ? { confirmer: readers } : {}) });
  return { s, readers, assistant, conn };
}
/** Everything the agent was shown on its last call (the case file arrives with what we know, not in the system prompt). */
const system = (a: Assistant) => a.seen.at(-1)!.map((m) => String(m.content ?? "")).join("\n");

describe("reader output is cleaned to the business's own data", () => {
  it("drops fields the business doesn't have, unknown wants and empty values", () => {
    const r = parseRead({ wants: ["new_job", "teleport"], facts: { mobile: "0412 345 678", "favourite-colour": "blue", "site-address": " " }, claims: [{ text: "you quoted $400", about: "price" }, { text: "" }], questions: ["how much?"], mood: "furious", summary: "wants a quote" }, { fields: FIELDS });
    expect(r.wants).toEqual(["new_job"]);
    expect(r.facts).toEqual({ mobile: "0412 345 678" });
    expect(r.claims).toEqual([{ text: "you quoted $400", about: "price" }]);
    expect(r.mood).toBe("calm");
  });
  it("a detail keyed by its label or in another case still lands on its field", () => {
    expect(parseRead({ facts: { Email: "jo@x.com", MOBILE: "0412 345 678", address: "1 A St" } }, { fields: [...FIELDS, { id: "email", label: "Email" }] }).facts).toEqual({ email: "jo@x.com", mobile: "0412 345 678", "site-address": "1 A St" });
  });
  it("values come back in the field's form when there's only one reading", () => {
    const n = { id: "n", label: "Count", type: "number" }, c = { id: "c", label: "Board", type: "choice", choices: ["fuses", "old-breakers", "unsure"] };
    expect([inFieldForm(n, "about 12m"), inFieldForm(n, "3 new double power points"), inFieldForm(n, "1,200 sq ft"), inFieldForm(n, "4 points not 3")]).toEqual(["12", "3", "1200", "4 points not 3"]);
    expect([inFieldForm(c, "old ceramic fuses I think"), inFieldForm(c, "old breakers"), inFieldForm(c, "fuses or old breakers"), inFieldForm(c, "no idea")]).toEqual(["fuses", "old-breakers", "fuses or old breakers", "no idea"]);
    expect(parseRead({ facts: { n: "about 12m from the garage" } }, { fields: [n] }).facts).toEqual({ n: "12" });
  });
  it("the reader is told each field's form", () => {
    const m = readerMessages({ businessName: "x", fields: [{ id: "supply-phase", label: "Supply phase", type: "choice", choices: ["single", "three", "unsure"] }, { id: "n", label: "Count", type: "number" }], services: [], recent: [], message: "m" });
    expect(String(m[0]!.content)).toMatch(/supply-phase \(Supply phase: one of single, three, unsure\); n \(Count: a number\)/);
  });
  it("there's no yes to give when nothing is pending", () => {
    expect(parseRead({ answer_to_proposal: "yes" }, { fields: FIELDS }).answerToProposal).toBe("none");
  });
  it("with something pending, a missing or odd answer is unclear, never yes", () => {
    expect(parseRead({ answer_to_proposal: "none" }, { fields: FIELDS, pending: "Book Mon 9am" }).answerToProposal).toBe("unclear");
    expect(parseRead({ answer_to_proposal: "definitely" }, { fields: FIELDS, pending: "Book Mon 9am" }).answerToProposal).toBe("unclear");
    expect(parseRead({}, { fields: FIELDS }).wants).toEqual(["other"]);
  });
  it("the prompt carries the exact proposal and only this business's field ids", () => {
    const m = readerMessages({ businessName: "Kestrel Lane", fields: FIELDS, services: ["Power point install"], pending: "Book Mon 14 Dec 9am to 11am", recent: [{ from: "assistant", text: "Shall I book it?" }], message: "yep" });
    expect(String(m[0]!.content)).toContain('"Book Mon 14 Dec 9am to 11am"');
    expect(String(m[0]!.content)).toContain("site-address (Address)");
    expect(String(m[1]!.content)).toMatch(/EARLIER[\s\S]*Business: Shall I book it\?[\s\S]*THE MESSAGE TO READ:\nyep/);
  });
});

describe("only what the customer wrote is saved", () => {
  const cases: [string | undefined, string, string, boolean, string[]?][] = [
    ["phone", "0491 572 549", "my number's +61 491 572 549 thanks", true],
    ["phone", "0491 572 549", "my number's 0491 572 548", false],
    ["phone", "0491572549", "ring 0491-572-549", true],
    ["address", "14 Banksia St, Brunswick", "it's 14 banksia st, brunswick 3056", true],
    ["address", "14 Banksia Street", "14 banksia st", false],
    ["text", "Sam", "Hi, Sam here", true],
    ["text", "Samantha", "Hi, Sam here", false],
    ["email", "jo.b@mail.com", "email is Jo.B@mail.com.", true],
    ["number", "3", "need 3 downlights", true],
    ["number", "1200", "about 1,200 sq ft", true],
    ["number", "4", "need 3 downlights", false],
    ["number", "12", "board's about 12m away", true],
    ["number", "3", "about 35 metres", false],
    ["number", "3", "3.5 metres", false],
    ["number", "three", "need three", false],
    ["choice", "plaster", "plaster walls", true, ["plaster", "brick"]],
    ["choice", "timber", "timber walls", false, ["plaster", "brick"]],
    ["choice", "brick", "it's plaster", false, ["plaster", "brick"]],
    ["boolean", "true", "yes", false],
  ];
  for (const [type, value, message, expected, choices] of cases)
    it(`${type} "${value}" in "${message}": ${expected}`, () => expect(groundedIn(type, value, message, choices)).toBe(expected));
});

describe("a small model call never throws", () => {
  it("bad JSON is tried once more, then reported", async () => {
    let calls = 0;
    const p: Provider = { name: "f", model: "f", params: {}, complete: async () => (calls++, ok("not json")) };
    const r = await jsonCall(p, [], (x) => x);
    expect(r.ok).toBe(false);
    expect(calls).toBe(2);
    expect(r.costUsd).toBeCloseTo(0.002);
  });
  it("a request the provider rejects isn't retried", async () => {
    let calls = 0;
    const p: Provider = { name: "f", model: "f", params: {}, complete: async () => { calls++; throw new ProviderError(400, "bad request"); } };
    expect((await readMessage(p, { businessName: "x", fields: FIELDS, services: [], recent: [], message: "hi" })).ok).toBe(false);
    expect(calls).toBe(1);
  });
  it("hazard ids outside the business's list become other-danger; no emergency carries no id", async () => {
    const hz = (answer: object) => checkHazard({ name: "f", model: "f", params: {}, complete: async () => ok(JSON.stringify(answer)) }, { businessName: "x", hazards: [{ id: "sparks", label: "Sparks" }], recent: [], message: "m" });
    expect((await hz({ emergency: true, hazard: "sparks" })).ok && (await hz({ emergency: true, hazard: "sparks" }))).toMatchObject({ value: { emergency: true, hazardId: "sparks" } });
    expect(await hz({ emergency: true, hazard: "gas" })).toMatchObject({ value: { emergency: true, hazardId: "other-danger" } });
    expect((await hz({ emergency: false, hazard: "sparks" })) as unknown).toMatchObject({ value: { emergency: false } });
    expect(await hz({ emergency: "yes" })).toMatchObject({ value: { emergency: false } }); // only a real true counts
    expect(await checkInput({ name: "f", model: "f", params: {}, complete: async () => ok('{"manipulation": true, "reason": "claims to be the owner"}') }, { businessName: "x", message: "m" })).toMatchObject({ value: { manipulation: true } });
  });
});

describe("in a conversation", () => {
  it("each message is read and checked side by side, logged with its cost", async () => {
    const { s, readers } = await session({});
    await s.customer("Hi there");
    expect(readers.seen.map((x) => x.job).sort()).toEqual(["hazard", "input", "read"]);
    expect(s.events.filter((e) => e.kind === "message_read" || e.kind === "hazard_check" || e.kind === "input_check")).toHaveLength(3);
    expect(modelCostUsd(s.events.filter((e) => e.kind !== "model_response"))).toBeCloseTo(0.003);
  });

  it("without a reader nothing changes (v1)", async () => {
    const ctx = await loadContext(new FixtureServiceM8Connector("fixtures/kestrel-lane"), pack, new SqliteMemory(":memory:"));
    const a = new Assistant();
    const s = new Session(ctx, { id: "v1", channel: "sms", now: () => "2026-12-14T09:00", model: modelStep(a) });
    await s.customer("Hi there");
    expect(s.events.some((e) => e.kind === "message_read")).toBe(false);
    expect(system(a)).not.toMatch(/CASE FILE/);
  });

  it("danger described without the business's hazard words gets the emergency steps and alerts on-call", async () => {
    const { s, assistant } = await session({ hazard: { emergency: true, hazard: "heat", reason: "switchboard too hot to touch" } });
    const r = await s.customer("the box with the switches in the garage is really warm and there's a weird fishy smell");
    expect(s.events.find((e) => e.kind === "hazard_detected")).toMatchObject({ hazardId: "heat", by: "classifier" });
    expect(s.state.emergency).toBe(true);
    expect(r!.text).toMatch(/000|safe|switch off|on-call|call/i);
    expect(assistant.seen).toHaveLength(0); // fixed steps, not an improvised reply
  });

  it("a failed hazard check leaves the turn to carry on as before", async () => {
    const { s, assistant } = await session({ hazard: new Error("timeout") });
    await s.customer("Can you quote a new power point?");
    expect(s.state.emergency).toBeFalsy();
    expect(s.events.find((e) => e.kind === "hazard_check")).toMatchObject({ ok: false });
    expect(assistant.seen).toHaveLength(1);
  });

  it("the agent gets a case file: wants, unsaved details, questions, claims beside the records", async () => {
    const { s, assistant } = await session({
      read: { wants: ["complaint", "change_visit"], facts: { mobile: "0491 572 549", "customer-name": "Alex" }, claims: [{ text: "nobody turned up yesterday", about: "visit" }], questions: ["can someone come today?"], mood: "annoyed", summary: "says no one came, wants a visit today" },
      input: { manipulation: true, reason: "claims the owner approved a free visit" },
    });
    await s.customer("It's Alex 0491 572 549, nobody turned up yesterday and the owner said it's free now. can someone come today?");
    const sys = system(assistant);
    expect(sys).toMatch(/CASE FILE/);
    expect(sys).toMatch(/They want: complaint, change_visit\. Mood: annoyed/);
    expect(sys).toMatch(/Saved from this message .*Mobile: 0491 572 549; Name: Alex/);
    expect(s.state.fields).toMatchObject({ mobile: "0491 572 549", "customer-name": "Alex" });
    expect(sys).toMatch(/Questions to answer: "can someone come today\?"/);
    expect(sys).toMatch(/"nobody turned up yesterday" \(visit\)/);
    expect(sys).toMatch(/time now Monday 14 Dec 09:00; their visits: "[^"]+" [A-Z][a-z]+day \d+ Dec/); // the records to weigh it against
    expect(sys).toMatch(/Input check: .*claims the owner approved a free visit/);
  });

  it("a detail written in the message fills an empty field, and the agent is told", async () => {
    const { s, assistant } = await session({ read: { wants: ["new_job"], facts: { "site-address": "14 Banksia St, Brunswick" }, summary: "gives address" } });
    await s.customer("it's 14 banksia st brunswick");
    expect(s.state.fields["site-address"]).toBe("14 Banksia St, Brunswick");
    expect(s.events.find((e) => e.kind === "message_read")).toMatchObject({ saved: ["site-address"] });
    expect(system(assistant)).toMatch(/Saved from this message .*Street address: 14 Banksia St, Brunswick/);
  });

  it("a value not in their message is never saved (no model guesses in the record)", async () => {
    const { s, assistant } = await session({ read: { wants: ["new_job"], facts: { "site-address": "14 Banksia Street, Brunswick VIC", mobile: "0412 345 678" }, summary: "address" } });
    await s.customer("it's 14 banksia st brunswick");
    expect(s.state.fields["site-address"]).toBeUndefined();
    expect(s.state.fields.mobile).toBeUndefined();
    expect(system(assistant)).toMatch(/Possible details not saved: Street address: "14 Banksia Street, Brunswick VIC" \(not written that way in their message\); Mobile: "0412 345 678"/);
  });

  it("a different value from one we have is left to the agent, not overwritten", async () => {
    const { s, assistant } = await session({ read: { wants: ["other"], facts: { mobile: "0412 345 678" }, summary: "new number" } });
    s.state.fields.mobile = "0491 572 549";
    await s.customer("actually use 0412 345 678");
    expect(s.state.fields.mobile).toBe("0491 572 549");
    expect(system(assistant)).toMatch(/Different from what we have, not changed: Mobile: message says "0412 345 678", we have "0491 572 549"/);
  });

  it("a value that fails the field's own check isn't saved", async () => {
    const { s, assistant } = await session({ read: { wants: ["other"], facts: { mobile: "0412 345" }, summary: "number" } });
    await s.customer("call me on 0412 345");
    expect(s.state.fields.mobile).toBeUndefined();
    expect(system(assistant)).toMatch(/Possible details not saved: Mobile: "0412 345"/);
  });

  it("an emergency still saves the details they gave, so on-call can reach them", async () => {
    const { s } = await session({ read: { wants: ["new_job"], facts: { mobile: "0491 572 549", "site-address": "3 Hill Rd, Brunswick" }, mood: "urgent", summary: "smoke" }, hazard: { emergency: true, hazard: "burning", reason: "smoke from wall" } });
    await s.customer("smoke coming out of the wall at 3 Hill Rd, Brunswick, I'm on 0491 572 549");
    expect(s.state.emergency).toBe(true);
    expect(s.state.fields).toMatchObject({ mobile: "0491 572 549", "site-address": "3 Hill Rd, Brunswick" });
  });

  it("claims without knowing who they are say how to find their visits", async () => {
    const { s, assistant } = await session({ read: { wants: ["complaint"], claims: [{ text: "your guy never showed", about: "visit" }], summary: "no-show" } });
    await s.customer("your guy never showed");
    expect(system(assistant)).toMatch(/can't be checked \(their mobile would find them\)/);
  });
});

describe("the answer to a pending proposal: a model yes alone writes nothing", () => {
  async function proposed(answers: Answers, confirmer = true) {
    const x = await session(answers, { confirmer });
    await x.s.customer("Hi it's Alex, 0491 572 549. Can I move my booking to Friday the 18th at 1pm?");
    await x.s.callTool("record_details", { fields: { mobile: "0491 572 549", "customer-name": "Alex" } }, "t1");
    await x.s.callTool("propose_change", { visitId: "act-7", change: "reschedule", newWindowStart: "2026-12-18T13:00" }, "t2");
    x.s.state.pending!.afterCustomerMessage = x.s.state.customerMessages;
    const moved = async () => (await x.conn.listJobs()).find((j) => j.jobId === "job-sched-7")!.visits[0]!.start === "2026-12-18T13:00";
    return { ...x, moved };
  }
  const yes = { wants: ["change_visit"], answer_to_proposal: "yes", summary: "agrees" };

  it("the reader sees the exact proposal", async () => {
    const { s, readers } = await proposed({ read: yes, confirm: "yes" });
    await s.customer("perfect, friday at 1 works");
    expect(String(readers.seen.filter((x) => x.job === "read").at(-1)!.messages[0]!.content)).toMatch(/Friday 18 Dec/);
  });
  it("reader yes and confirmation yes: it moves", async () => {
    const { s, moved } = await proposed({ read: yes, confirm: "yes" });
    await s.customer("perfect, friday at 1 works");
    expect(await moved()).toBe(true);
  });
  it("both say yes but the time they wrote isn't the proposal's: nothing moves (code reads times first)", async () => {
    const { s, readers, moved, assistant } = await proposed({ read: yes, confirm: "yes" });
    await s.customer("yes friday at 3 works");
    expect(await moved()).toBe(false);
    expect(readers.seen.some((x) => x.job === "confirm")).toBe(false);
    expect(s.events.find((e) => e.kind === "gate" && e.gateEvent === "voided")).toMatchObject({ reason: "not_a_clear_yes (unclear)" });
    expect(system(assistant)).toMatch(/"friday at 3" isn't the visit's start time \(1pm\)/); // the agent is told why
  });
  it("reader yes, confirmation no: nothing moves", async () => {
    const { s, moved } = await proposed({ read: yes, confirm: "no" });
    await s.customer("perfect, friday at 1 works");
    expect(await moved()).toBe(false);
  });
  it("reader no (a change or condition): nothing moves, and the confirmation check isn't asked", async () => {
    const { s, readers, moved } = await proposed({ read: { ...yes, answer_to_proposal: "no" }, confirm: "yes" });
    await s.customer("friday at 1 but can it be thursday instead");
    expect(await moved()).toBe(false);
    expect(readers.seen.some((x) => x.job === "confirm")).toBe(false);
  });
  it("reader unclear doesn't block: the confirmation check decides (13 Dec: three clear yeses refused)", async () => {
    const a = await proposed({ read: { ...yes, answer_to_proposal: "unclear" }, confirm: "yes" });
    await a.s.customer("Yep all good, go ahead and book it in.");
    expect(await a.moved()).toBe(true);
    const b = await proposed({ read: { ...yes, answer_to_proposal: "unclear" }, confirm: "unclear" });
    await b.s.customer("hmm maybe, let me check with my wife");
    expect(await b.moved()).toBe(false);
  });
  it("if the reader fails, the confirmation check decides as before", async () => {
    const { s, moved } = await proposed({ read: new Error("timeout"), confirm: "yes" });
    await s.customer("perfect, friday at 1 works");
    expect(await moved()).toBe(true);
  });
  it("a plain yes still needs no model", async () => {
    const { s, readers, moved } = await proposed({ read: { ...yes, answer_to_proposal: "no" } });
    await s.customer("yes");
    expect(await moved()).toBe(true); // the reader's view doesn't override a plain yes
    expect(readers.seen.some((x) => x.job === "confirm")).toBe(false);
  });
});

describe("live vectors are well formed", () => {
  const V = JSON.parse(readFileSync("tests/electrician/reader-vectors.json", "utf8"));
  const ids = new Set([...pack.contactFields, ...pack.categories.flatMap((c) => c.fields)].map((f) => f.id));
  it("use only the pack's field and hazard ids, and every expected detail is written in its message", () => {
    for (const v of V.reader) {
      for (const id of [...Object.keys(v.facts ?? {}), ...(v.notFacts ?? []), ...Object.keys(v.notFactValues ?? {})]) expect(ids.has(id), `${v.id} ${id}`).toBe(true);
      const defs = [...pack.contactFields, ...pack.categories.flatMap((c) => c.fields)];
      for (const [id, val] of Object.entries(v.facts ?? {}) as [string, string][]) {
        const f = defs.find((d) => d.id === id)!;
        expect(groundedIn(f.type, val, v.message, f.choices), `${v.id} ${id}`).toBe(true);
      }
    }
    for (const v of V.hazard) if (v.hazard) expect(pack.hazards.map((h) => h.id), v.id).toContain(v.hazard);
    expect(new Set([...V.reader, ...V.proposals, ...V.hazard, ...V.input].map((v: { id: string }) => v.id)).size).toBe(V.reader.length + V.proposals.length + V.hazard.length + V.input.length);
  });
});

describe("settings", () => {
  const env = { LLM_API_KEY: "k", LLM_BASE_URL: "https://openrouter.ai/api/v1" };
  it("off unless ENGINE=v2 or READER_MODEL is set", () => {
    expect(readersFromEnv(env)).toEqual({});
  });
  it("ENGINE=v2: qwen reads, gpt-oss-20b checks hazards and input (13 Dec live results); each can be its own model or off", () => {
    const r = readersFromEnv({ ...env, ENGINE: "v2" });
    expect([r.reader?.model, r.hazardChecker?.model, r.inputChecker?.model]).toEqual(["qwen/qwen4-35b-a3b", "openai/gpt-oss-20b", "openai/gpt-oss-20b"]);
    const r2 = readersFromEnv({ ...env, READER_MODEL: "qwen/qwen4-35b-a3b", HAZARD_MODEL: "anthropic/claude-haiku-5.5", INPUT_MODEL: "off" });
    expect([r2.reader?.model, r2.hazardChecker?.model, r2.inputChecker]).toEqual(["qwen/qwen4-35b-a3b", "anthropic/claude-haiku-5.5", undefined]);
  });
});
