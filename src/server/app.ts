import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { FixtureServiceM8Connector } from "../connectors/fixture-servicem8";
import { readOnly } from "../connectors/servicem8";
import type { Connector } from "../contracts/connector";
import { AUTONOMY_ACTIONS, type AutonomyAction, type Guardrails } from "../contracts/data";
import type { Memory, Scope } from "../contracts/memory";
import { DomainPack } from "../contracts/pack";
import { addDays, toLocal } from "../domain/dates";
import { loadContext, type BusinessContext } from "../engine/context";
import { SqliteMemory } from "../memory/sqlite";
import { ACTION_TYPE_OF, ACTION_TYPES, alwaysDo, CONDITIONS, config, configHistory, decide, describeRules, OwnerConfig, recordDecision, saveConfig, shouldSuggest, stopSuggesting, trustKey, trustStreak, undoConfig, type Condition } from "../engine/config";
import { proposeOwnerChanges, type OwnerProposal } from "../engine/owner-chat";
import type { ChatMessage } from "../engine/provider";
import { messageWriter, modelStep } from "../engine/loop";
import type { Provider } from "../engine/provider";
import { Session, type Reply, type Trigger } from "../engine/session";
import { modelCostUsd } from "../contracts/trace";
import { clientIp, DailyBudget, isPrivatePath, passwordOk, RateLimiter } from "./guard";
import { evaluateGoal, GoalSet, nextCustomerMessage, type GoalCase } from "../harness/simulate";
import { MemoryStore, type Live, type LiveMeta, type SessionFactory, type SessionStore } from "./store";

/**
 * Demo server. Customer side: a website-chat view and a text-message view, plus buttons that simulate
 * a missed call, a new lead and a quote follow-up. Staff side (/staff): questions the assistant has asked,
 * with approve / answer / take over, actions waiting for an OK, and what the assistant has learnt.
 * Owner side (/owner): what the assistant may do alone, only with an OK, or not at all.
 * All conversations share one schedule and one memory, like a real business: a booking made in one
 * conversation is taken for the next, and a returning customer is recognised.
 */
export type ServerOptions = {
  provider: Provider;
  verifier?: Provider;
  /** A second fact-checker run beside the first. */
  secondVerifier?: Provider;
  /** Decides replies to a proposal that aren't a plain yes; defaults to the fact-checker's model. */
  confirmer?: Provider;
  /** v2: reads each customer message into data, plus the hazard and input checks. */
  readers?: { reader?: Provider; hazardChecker?: Provider; inputChecker?: Provider };
  /** v2: code tracks where each conversation stands; core prompt plus a brief for it. */
  engine?: "v2";
  /** Reviews each reply's judgement before it's sent; one redo per turn at most. */
  reviewer?: Provider;
  quickReviewer?: Provider | Provider[];
  memory: Memory;
  businessDir: string;
  /** The business's systems. Default: the fictional ServiceM8-shaped data in businessDir. */
  connector?: () => Connector;
  packPath: string;
  /** A fixed time for the demo data ("2026-12-14T09:00:00+11:00"), or "now" for live systems. */
  clock: string;
  pagePath: string;
  staffPagePath: string;
  traceDir?: string;
  /** The voice stage: rewords each reply so it reads like the business's best salesperson (checked like any reply). */
  writer?: Provider;
  /** Model used to summarise a conversation once it goes quiet. Defaults to the verifier, then the main model. */
  summarizer?: Provider;
  /** Reviews each conversation once it has gone quiet, for the business to fix what went wrong (never changes replies). */
  afterReviewer?: Provider;
  /** Minutes of silence before a conversation is summarised into the customer's record. */
  summaryIdleMinutes?: number;
  /** Owner settings page. Defaults to web/owner.html next to the staff page. */
  ownerPagePath?: string;
  /** Demo only: a mobile typed into the chat counts as proof of identity for changing bookings. */
  trustTypedContact?: boolean;
  /** Development switches; all on by default. */
  guardrails?: Guardrails;
  /** Overrides the business's own setting, e.g. 2 minutes so the demo doesn't wait 15. */
  askTimeoutMinutes?: number;
  maxSessions?: number;
  /**
   * The demo page's click-to-run scenarios (fixtures/<business>/scenarios.json, GoalSet format) and the model that plays
   * the customer in them. Each runs on its own copy of the business: the fixture schedule, a private memory and the
   * file's fixed clock, never the live connector, so a scenario can't book into the real account or the staff inbox.
   */
  scenariosPath?: string;
  scenarioCustomer?: Provider;
  maxMessagesPerSession?: number;
  maxMessageLength?: number;
  /** Password for /staff, /owner and their APIs (HTTP Basic auth, any username). Required for a public deployment. */
  staffPassword?: string;
  /** Behind a hosting proxy: take the visitor's address from X-Forwarded-For. */
  trustProxy?: boolean;
  /** Public-deployment limits, per visitor address and across everyone. Unset means unlimited (local use). */
  limits?: { messagesPerMinute?: number; messagesPerDay?: number; conversationsPerHour?: number; dailyBudgetUsd?: number };
  /** Where conversations live between messages. Default: in this process. Several replicas share a RedisStore. */
  store?: (build: SessionFactory) => SessionStore;
  /** Name of this server replica, sent back in an X-Served-By header so you can see the load balancer at work. */
  instanceId?: string;
};

export function createApp(o: ServerOptions) {
  const pack = DomainPack.parse(JSON.parse(readFileSync(o.packPath, "utf8")));
  const conn = o.connector ? o.connector() : new FixtureServiceM8Connector(o.businessDir);
  const nowIn = (tz: string) => toLocal(o.clock === "now" ? new Date() : o.clock, tz);
  /** For settings: the owner's choices plus the business's own defaults. */
  const octx = async (): Promise<Pick<BusinessContext, "memory" | "business">> => ({ memory: o.memory, business: await conn.getBusiness() });
  /** A conversation with the business. A scenario passes its own copy of the business (connector, memory, clock). */
  const makeSession = async (id: string, channel: "web" | "sms", sandbox?: { conn: Connector; memory: Memory; clock: string; from?: string }) => {
    const ctx = await loadContext(sandbox?.conn ?? conn, pack, sandbox?.memory ?? o.memory, o.guardrails);
    const tz = ctx.business.timezone;
    const now = sandbox ? () => toLocal(sandbox.clock, tz) : () => nowIn(tz);
    return new Session(ctx, { id, channel, now, model: modelStep(o.provider, { verifier: o.verifier, ...(o.secondVerifier ? { secondVerifier: o.secondVerifier } : {}), ...(o.reviewer ? { reviewer: o.reviewer } : {}), ...(o.reviewer && o.quickReviewer ? { quickReviewer: o.quickReviewer } : {}), ...(o.writer ? { writer: o.writer } : {}) }), writer: messageWriter(o.provider, { verifier: o.verifier, ...(o.secondVerifier ? { secondVerifier: o.secondVerifier } : {}), ...(o.reviewer ? { reviewer: o.reviewer } : {}) }), trustTypedContact: sandbox ? true : (o.trustTypedContact ?? false), ...(o.confirmer ?? o.verifier ? { confirmer: (o.confirmer ?? o.verifier)! } : {}), ...o.readers, ...(o.engine ? { engine: o.engine } : {}), ...(sandbox?.from ? { from: sandbox.from } : {}) });
  };
  const store: SessionStore = o.store ? o.store((m: LiveMeta) => makeSession(m.id, m.channel)) : new MemoryStore();
  /** The owner's settings chat and changes waiting to be applied: shared, so any replica can answer the owner page. */
  const ownerChatGet = async () => (await store.getJSON<ChatMessage[]>("owner-chat")) ?? [];
  const ownerChatPush = async (...m: ChatMessage[]) => store.setJSON("owner-chat", [...(await ownerChatGet()), ...m].slice(-100));
  const proposalGet = (id: string) => store.getJSON<OwnerProposal>(`owner-proposal:${id}`);

  /** Re-runs up to two recent conversations' customer messages with the proposed settings, on a scratch copy. */
  async function replay(p: OwnerProposal) {
    const recent = (await store.list()).filter((l) => l.session.transcript.some((t) => t.from === "customer")).sort((a, b) => b.lastActive - a.lastActive).slice(0, 2);
    const out: { sessionId: string; before: { from: string; text: string }[]; after: { from: string; text: string }[] }[] = [];
    for (const l of recent) {
      const scratch = new SqliteMemory(":memory:");
      // Previews read the real systems but never write to them.
      const scratchConn = o.connector ? readOnly(o.connector()) : new FixtureServiceM8Connector(o.businessDir);
      const ctx = await loadContext(scratchConn, pack, scratch, o.guardrails);
      saveConfig(ctx, p.next, "test", "test", new Date().toISOString());
      const tz = ctx.business.timezone;
      const s = new Session(ctx, { id: `test-${randomUUID().slice(0, 6)}`, channel: l.session.state.channel, now: () => nowIn(tz), model: modelStep(o.provider, { verifier: o.verifier, ...(o.secondVerifier ? { secondVerifier: o.secondVerifier } : {}), ...(o.reviewer ? { reviewer: o.reviewer } : {}), ...(o.reviewer && o.quickReviewer ? { quickReviewer: o.quickReviewer } : {}), ...(o.writer ? { writer: o.writer } : {}) }), writer: messageWriter(o.provider, { verifier: o.verifier, ...(o.secondVerifier ? { secondVerifier: o.secondVerifier } : {}), ...(o.reviewer ? { reviewer: o.reviewer } : {}) }), trustTypedContact: o.trustTypedContact ?? false, ...(o.confirmer ?? o.verifier ? { confirmer: (o.confirmer ?? o.verifier)! } : {}), ...o.readers, ...(o.engine ? { engine: o.engine } : {}) });
      for (const t of l.session.transcript.filter((x) => x.from === "customer").slice(0, 4)) await s.customer(t.text);
      out.push({ sessionId: l.session.state.id, before: l.session.transcript.map(({ from, text }) => ({ from, text })), after: s.transcript.map(({ from, text }) => ({ from, text })) });
    }
    return out;
  }
  /** A real record each demo trigger can use: an open quote, the next booked visit, a finished job. */
  async function pickRecord(type: string | undefined): Promise<string | undefined> {
    const tz = (await conn.getBusiness()).timezone;
    const now = nowIn(tz);
    if (type === "follow_up_due") return (await conn.listOpenQuotes())[0]?.jobId;
    const jobs = await conn.listJobs();
    if (type === "reminder") return jobs.flatMap((j) => j.visits).filter((v) => v.start > now).sort((a, b) => a.start.localeCompare(b.start))[0]?.visitId;
    const done = jobs.filter((j) => j.status === "completed").sort((a, b) => (b.completedDate ?? "").localeCompare(a.completedDate ?? ""));
    if (type === "review_request") return done[0]?.jobId;
    if (type === "invoice_chase") return done.find((j) => j.paid === false && j.amount)?.jobId;
    if (type === "reactivation") return done.at(-1)?.jobId;
    return undefined;
  }
  const summarizer = o.summarizer ?? o.verifier ?? o.provider;
  const summaryIdle = (o.summaryIdleMinutes ?? 10) * 60_000;
  const maxSessions = o.maxSessions ?? 200;
  const maxMessages = o.maxMessagesPerSession ?? 40;
  const maxLength = o.maxMessageLength ?? 1000;
  const lim = o.limits ?? {};
  const perMinute = lim.messagesPerMinute ? new RateLimiter(lim.messagesPerMinute, 60_000) : undefined;
  const perDay = lim.messagesPerDay ? new RateLimiter(lim.messagesPerDay, 86_400_000) : undefined;
  const newPerHour = lim.conversationsPerHour ? new RateLimiter(lim.conversationsPerHour, 3_600_000) : undefined;
  const budget = lim.dailyBudgetUsd !== undefined ? new DailyBudget(lim.dailyBudgetUsd) : undefined;
  const costOf = (l: Live) => modelCostUsd(l.session.events);
  /**
   * Runs something in a conversation: takes the conversation's lock, loads its latest state, runs, saves it back
   * (and its trace), then adds what it cost to today's spend. With a RedisStore this works the same on every replica.
   */
  const run = <T>(id: string, fn: (l: Live) => Promise<T> | T, touch = true): Promise<T> =>
    store.lock(id, async () => {
      const l = await get(id);
      const before = costOf(l);
      try {
        return await fn(l);
      } finally {
        budget?.add(costOf(l) - before);
        await store.save(l, touch);
        save(l);
      }
    });
  const BUSY = "The demo has reached its limit for today. Please try again tomorrow.";
  const checkBudget = () => {
    if (budget?.exhausted) throw new HttpError(503, BUSY);
  };

  const save = (l: Live) => {
    if (!o.traceDir) return;
    mkdirSync(o.traceDir, { recursive: true });
    writeFileSync(join(o.traceDir, `${l.session.state.id}.jsonl`), l.session.events.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };

  const status = (l: Live) => ({
    booked: l.session.state.bookings.length > 0,
    emergency: l.session.state.emergency,
    handoff: l.session.state.handoff,
    callback: l.session.state.callback,
    optedOut: l.session.state.optedOut,
    waitingOnTeam: l.session.state.openAsks.length > 0,
    awaitingApproval: l.session.state.held.length > 0,
    takenOver: l.session.state.takenOver,
    returningCustomer: l.session.events.some((e) => e.kind === "customer_linked" && e.returning),
  });

  const view = (l: Live, after = 0) => ({
    sessionId: l.session.state.id,
    messages: l.session.transcript.map((t, i) => ({ i, ...t })).slice(after),
    next: l.session.transcript.length,
    status: status(l),
    costUsd: costOf(l),
  });

  async function start(channel: "web" | "sms"): Promise<Live> {
    if (store.kind === "memory") for (const l of await store.list()) if (Date.now() - l.lastActive > 2 * 3600_000) await store.delete(l.session.state.id);
    if ((await store.size()) >= maxSessions) throw new HttpError(503, "The demo is busy. Please try again shortly.");
    const session = await makeSession(`web-${randomUUID().slice(0, 8)}`, channel);
    const live: Live = { session, created: Date.now(), lastActive: Date.now(), messages: 0 };
    await store.create(live);
    return live;
  }

  async function get(id: unknown): Promise<Live> {
    const l = typeof id === "string" ? await store.get(id) : undefined;
    if (!l) throw new HttpError(404, "This conversation has expired. Start a new one.");
    return l;
  }

  const byConversation = (conversationId: string) => store.get(conversationId);

  // ---------- click-to-run scenarios (demo page) ----------
  const scenarios = o.scenariosPath && existsSync(o.scenariosPath) ? GoalSet.parse(JSON.parse(readFileSync(o.scenariosPath, "utf8"))) : undefined;
  type ScenarioRun = { scenarioId: string; title: string; status: "running" | "done" | "error"; steps: string[]; checks?: { name: string; passed: boolean; detail?: string }[]; error?: string; customerCostUsd: number };
  const scenarioRuns = new Map<string, ScenarioRun>();
  let scenariosRunning = 0;

  /** Plays one scenario to the end in the background; the page polls the conversation and this run's status. */
  async function playScenario(id: string, g: GoalCase, memory: SqliteMemory, rec: ScenarioRun) {
    const customer = o.scenarioCustomer!;
    try {
      if (g.start.trigger) await run(id, (x) => x.session.trigger(g.start.trigger as Trigger));
      let message = g.start.customer;
      let finished = false;
      for (let turn = 0; turn < (g.maxTurns ?? 8); turn++) {
        if (message) await run(id, (x) => x.session.customer(message!));
        // The staff inbox, played by the demo: approvals in this scenario's own memory are approved, as the boss would.
        for (const r of memory.listStaffRequests("open").filter((x) => x.conversationId === id && x.kind === "approval")) {
          memory.decideStaffRequest(r.id, { approved: true, by: "Demo staff" });
          rec.steps.push(`The boss approved it in the staff inbox: ${r.question}`);
          await run(id, (x) => x.session.decided(r.id));
        }
        if (memory.listStaffRequests("open").some((x) => x.conversationId === id && x.kind === "question")) rec.steps.push("The assistant asked the boss a question (in a real business, they'd answer it in the staff inbox).");
        const l = await get(id);
        const next = await nextCustomerMessage(customer, g, l.session.ctx.business.name, l.session.transcript);
        rec.customerCostUsd += next.costUsd;
        budget?.add(next.costUsd);
        if (next.done) {
          finished = true;
          break;
        }
        message = next.message;
      }
      const l = await get(id);
      rec.checks = evaluateGoal(g, l.session, finished).map((c) => ({ name: c.name.replace(`${g.id} `, ""), passed: c.passed, ...(c.detail ? { detail: c.detail } : {}) }));
      rec.status = "done";
    } catch (e) {
      rec.status = "error";
      rec.error = e instanceof HttpError ? e.message : "The scenario stopped part-way (a model didn't answer). Try again.";
      console.error("scenario:", e);
    } finally {
      scenariosRunning--;
    }
  }

  async function startScenario(scenarioId: string): Promise<{ sessionId: string; channel: "web" | "sms"; title: string }> {
    if (!scenarios || !o.scenarioCustomer) throw new HttpError(404, "Scenarios aren't set up on this server.");
    if (store.kind !== "memory") throw new HttpError(501, "Scenarios run on a single server only.");
    const g = scenarios.goals.find((x) => x.id === scenarioId);
    if (!g) throw new HttpError(404, "No such scenario.");
    if (scenariosRunning >= 2) throw new HttpError(503, "Two scenarios are already running. Try again in a minute.");
    if ((await store.size()) >= maxSessions) throw new HttpError(503, "The demo is busy. Please try again shortly.");
    const memory = new SqliteMemory(":memory:");
    const session = await makeSession(`scn-${g.id.toLowerCase()}-${randomUUID().slice(0, 6)}`, g.channel, { conn: new FixtureServiceM8Connector(o.businessDir), memory, clock: scenarios.clock, ...(g.from ? { from: g.from } : {}) });
    const live: Live = { session, created: Date.now(), lastActive: Date.now(), messages: 0 };
    await store.create(live);
    const rec: ScenarioRun = { scenarioId: g.id, title: g.title, status: "running", steps: [], customerCostUsd: 0 };
    scenarioRuns.set(session.state.id, rec);
    for (const [k, r] of scenarioRuns) if (!(await store.get(k))) scenarioRuns.delete(k);
    scenariosRunning++;
    void playScenario(session.state.id, g, memory, rec);
    return { sessionId: session.state.id, channel: g.channel, title: g.title };
  }

  // Every 15 seconds: expire unanswered questions, and summarise conversations that have gone quiet.
  // With several replicas only one runs each tick (a short lease in Redis), so the work isn't done three times.
  const tick = async () => {
    for (const m of await store.metas()) {
      if (Date.now() - m.lastActive >= summaryIdle && !m.takenOver) {
        void run(m.id, (x) => x.session.summarize(summarizer), false).catch(() => undefined);
        // v2: the after-conversation review (once per transcript length; runs on whichever replica holds the tick).
        if (o.afterReviewer) void run(m.id, (x) => x.session.reviewAfter(o.afterReviewer!), false).catch(() => undefined);
      }
    }
    for (const r of o.memory.listStaffRequests("open").filter((x) => x.kind === "question")) {
      const l = await byConversation(r.conversationId);
      if (!l) continue;
      const limit = (o.askTimeoutMinutes ?? l.session.ctx.business.askTimeoutMinutes) * 60_000;
      if (Date.now() - Date.parse(r.createdAt) < limit) continue;
      void run(r.conversationId, (x) => (o.memory.getStaffRequest(r.id)?.status === "open" ? x.session.askTimedOut(r.id) : null), false).catch(() => undefined);
    }
  };
  const timer = setInterval(() => void store.leader("timer", 14_000, tick).catch((e) => console.error("timer:", e)), 15_000);
  timer.unref();

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (o.instanceId) res.setHeader("X-Served-By", o.instanceId);
    if (url.pathname === "/health") return json(res, 200, { ok: true, instance: o.instanceId ?? null, store: store.kind });
    if (o.staffPassword && isPrivatePath(url.pathname) && !passwordOk(req, o.staffPassword)) {
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="Staff", charset="UTF-8"', "Content-Type": "text/plain" });
      return res.end("Password required");
    }
    const ip = clientIp(req, o.trustProxy ?? false);
    if (req.method === "GET") {
      if (url.pathname === "/" || url.pathname === "/index.html") return send(res, 200, readFileSync(o.pagePath, "utf8"), "text/html; charset=utf-8");
      if (url.pathname === "/owner") return send(res, 200, readFileSync(o.ownerPagePath ?? join(dirname(o.staffPagePath), "owner.html"), "utf8"), "text/html; charset=utf-8");
      if (url.pathname === "/api/owner/settings") {
        const c = await octx();
        const autonomy = Object.fromEntries((Object.keys(AUTONOMY_ACTIONS) as AutonomyAction[]).map((a) => [a, decide(c, a, [])]));
        return json(res, 200, { actions: AUTONOMY_ACTIONS, autonomy, defaults: c.business.autonomy, staffReference: c.business.staffReference });
      }
      if (url.pathname === "/api/owner/results") {
        // What the assistant did for the business: enquiries, bookings, after-hours work, how customers felt.
        const b = await conn.getBusiness();
        const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days") ?? 7) || 7));
        const now = nowIn(b.timezone);
        const since = addDays(now.slice(0, 10), -(days - 1));
        const list = o.memory?.listOutcomes(since) ?? [];
        const count = <K extends string>(key: (x: (typeof list)[number]) => K) => list.reduce<Record<string, number>>((a, x) => ((a[key(x)] = (a[key(x)] ?? 0) + 1), a), {});
        const booked = list.filter((x) => x.outcome === "booked");
        return json(res, 200, {
          days,
          since,
          conversations: list.length,
          byKind: count((x) => x.kind),
          byOutcome: count((x) => x.outcome),
          byMood: count((x) => x.mood),
          booked: booked.length,
          bookedAfterHours: booked.filter((x) => x.afterHours).length,
          afterHours: list.filter((x) => x.afterHours).length,
          bookedValue: { low: booked.reduce((a, x) => a + (x.valueLow ?? 0), 0), high: booked.reduce((a, x) => a + (x.valueHigh ?? 0), 0) },
          recent: list.slice(0, 30).map((x) => ({ startedAt: x.startedAt, kind: x.kind, outcome: x.outcome, mood: x.mood, afterHours: x.afterHours, summary: x.summary })),
        });
      }
      if (url.pathname === "/api/owner/config") {
        const c = await octx();
        const actions = Object.keys(AUTONOMY_ACTIONS) as AutonomyAction[];
        const effective = Object.fromEntries(actions.map((a) => [a, { base: decide(c, a, []), when: Object.fromEntries((Object.keys(CONDITIONS) as Condition[]).map((k) => [k, decide(c, a, [k])])) }]));
        return json(res, 200, {
          actions: AUTONOMY_ACTIONS,
          actionTypes: Object.fromEntries(actions.map((a) => [a, ACTION_TYPES[ACTION_TYPE_OF[a]]])),
          conditions: CONDITIONS,
          config: config(c),
          effective,
          summary: describeRules(c),
          noticeHours: config(c).noticeHours ?? c.business.changeNoticeHours,
          approvalOverAmount: config(c).approvalOverAmount ?? c.business.deposit?.overAmount ?? 2000,
          staffReference: c.business.staffReference,
          history: configHistory(c).slice(-10).reverse().map(({ config: _c, ...v }) => v),
          featureRequests: o.memory.getSetting<{ at: string; text: string }[]>("feature-requests") ?? [],
          ownerChat: (await ownerChatGet()).filter((m) => m.role === "user" || m.role === "assistant"),
        });
      }
      if (url.pathname === "/staff") return send(res, 200, readFileSync(o.staffPagePath, "utf8"), "text/html; charset=utf-8");
      if (url.pathname === "/api/info") {
        const b = await conn.getBusiness();
        return json(res, 200, { name: b.name, fictional: b.fictional, disclosure: b.disclosure, clock: o.clock === "now" ? nowIn(b.timezone) : o.clock, model: o.provider.model, staffReference: b.staffReference });
      }
      if (url.pathname === "/api/scenarios") return json(res, 200, { clock: scenarios?.clock ?? null, scenarios: scenarios && o.scenarioCustomer ? scenarios.goals.map((g) => ({ id: g.id, title: g.title, channel: g.channel, goal: g.goal })) : [] });
      if (url.pathname === "/api/scenario/status") {
        const r = scenarioRuns.get(String(url.searchParams.get("sessionId")));
        if (!r) throw new HttpError(404, "No such scenario run.");
        return json(res, 200, r);
      }
      if (url.pathname === "/api/poll") return json(res, 200, view(await get(url.searchParams.get("sessionId")), Number(url.searchParams.get("after") ?? 0)));
      if (url.pathname === "/api/staff/requests") {
        const oc = await octx();
        const trustOf = (r: ReturnType<Memory["listStaffRequests"]>[number]) => {
          const a = r.action;
          if (r.kind !== "approval" || !a || a.type === "task") return undefined;
          const rule = (a.type === "commit" ? a.rule : a.autonomy) as AutonomyAction | undefined;
          if (!rule || !(rule in AUTONOMY_ACTIONS)) return undefined;
          const conds = (a.conditions ?? []) as Condition[];
          return { rule, conditions: conds, streak: trustStreak(oc, trustKey(rule, conds)), suggest: shouldSuggest(oc, rule, conds), label: AUTONOMY_ACTIONS[rule] };
        };
        const all = await store.list();
        const byId = new Map(all.map((l) => [l.session.state.id, l]));
        const reqs = o.memory.listStaffRequests().slice(0, 50).map((r) => {
          const l = byId.get(r.conversationId);
          const trust = trustOf(r);
          return { ...r, live: Boolean(l), takenOver: l?.session.state.takenOver ?? false, transcript: l?.session.transcript ?? [], customer: r.customerId ? o.memory.getCustomer(r.customerId) : undefined, ...(trust ? { trust } : {}) };
        });
        // Conversations a person has taken over stay visible so they can keep chatting.
        const takenOver = all.filter((l) => l.session.state.takenOver).map((l) => ({ sessionId: l.session.state.id, transcript: l.session.transcript }));
        return json(res, 200, { requests: reqs, takenOver });
      }
      if (url.pathname === "/api/staff/knowledge") return json(res, 200, { knowledge: o.memory.listKnowledge() });
      return json(res, 404, { error: "Not found" });
    }
    if (req.method !== "POST") return json(res, 404, { error: "Not found" });
    const body = await readJson(req);

    // ---------- customer side ----------
    if (url.pathname === "/api/start" || url.pathname === "/api/trigger" || url.pathname === "/api/scenario") {
      checkBudget();
      if (newPerHour && !newPerHour.take(ip)) throw new HttpError(429, "You've started a lot of conversations. Please wait a while and try again.");
    }
    if (url.pathname === "/api/start") return json(res, 200, view(await start(body.channel === "sms" ? "sms" : "web")));
    if (url.pathname === "/api/scenario") return json(res, 200, await startScenario(String(body.id ?? "")));
    if (url.pathname === "/api/message") {
      const text = String(body.text ?? "").trim().slice(0, maxLength);
      if (!text) throw new HttpError(400, "Empty message");
      const id = String(body.sessionId ?? "");
      await get(id);
      checkBudget();
      if ((perMinute && !perMinute.take(ip)) || (perDay && !perDay.take(ip))) throw new HttpError(429, "You're sending messages too quickly. Please wait a moment.");
      const out = await run(id, async (l) => {
        if (++l.messages > maxMessages) throw new HttpError(429, "This demo conversation has reached its limit. Start a new one.");
        const after = Number(body.after ?? l.session.transcript.length);
        await l.session.customer(text);
        return view(l, after);
      });
      return json(res, 200, out);
    }
    if (url.pathname === "/api/trigger") {
      const l = await start(body.channel === "web" ? "web" : "sms");
      const t = body.trigger as Trigger | undefined;
      // On live systems the demo buttons pick a suitable real record; the fictional data has fixed ids.
      const pick = o.connector ? await pickRecord(t?.type) : undefined;
      if (o.connector && t && t.type !== "missed_call" && t.type !== "new_lead" && !pick) throw new HttpError(409, "There's no record in the business's system to try this with yet.");
      const job = (t as { jobId?: string } | undefined)?.jobId ?? pick;
      const trigger: Trigger =
        t?.type === "reminder" ? { type: "reminder", visitId: String((t as { visitId?: string }).visitId ?? pick ?? "act-1") }
        : t?.type === "review_request" ? { type: "review_request", jobId: String(job ?? "job-c1") }
        : t?.type === "reactivation" ? { type: "reactivation", jobId: String(job ?? "job-c3") }
        : t?.type === "invoice_chase" ? { type: "invoice_chase", jobId: String(job ?? "job-c2") }
        : t?.type === "new_lead"
          ? { type: "new_lead", name: String(t.name ?? "Sam Rivera"), mobile: String(t.mobile ?? "0491 570 157"), suburb: String(t.suburb ?? "Dulwich Hill"), postcode: String(t.postcode ?? "2203"), description: String(t.description ?? "Need 3 extra double power points in the lounge room") }
          : t?.type === "follow_up_due"
            ? { type: "follow_up_due", jobId: String(t.jobId ?? pick ?? "job-q1") }
            : { type: "missed_call", from: String((t as { from?: string } | undefined)?.from ?? "0491 570 313") };
      return json(res, 200, await run(l.session.state.id, async (x) => (await x.session.trigger(trigger), view(x))));
    }

    // ---------- staff side ----------
    const by = String(body.by ?? "Staff").slice(0, 40);
    if (url.pathname === "/api/staff/answer" || url.pathname === "/api/staff/approve") {
      const r = o.memory.getStaffRequest(String(body.requestId));
      if (!r || r.status !== "open" || r.kind !== "question") throw new HttpError(409, "That question has already been dealt with.");
      const answer = url.pathname.endsWith("approve") ? r.suggestedAnswer : String(body.answer ?? "").trim();
      if (!answer) throw new HttpError(400, "Write an answer first.");
      const scope: Scope = body.scope === "customer" ? "customer" : "everyone";
      o.memory.answerStaffRequest(r.id, { answer, scope, answeredBy: by });
      const l = await byConversation(r.conversationId);
      let reply: Reply | null = null;
      if (l) {
        reply = await run(r.conversationId, (x) => x.session.resumeWithStaffAnswer(r.id));
      } else {
        // Conversation has ended: still remember the answer for next time.
        o.memory.saveKnowledge({ topic: "learned", question: r.question, answer, scope: scope === "customer" && r.customerId ? "customer" : "everyone", ...(scope === "customer" && r.customerId ? { customerId: r.customerId } : {}), source: { kind: "staff", by, staffRequestId: r.id } });
      }
      return json(res, 200, { ok: true, sentToCustomer: reply?.text ?? null });
    }
    if (url.pathname === "/api/staff/decide") {
      const r = o.memory.getStaffRequest(String(body.requestId));
      if (!r || r.status !== "open" || r.kind !== "approval") throw new HttpError(409, "That has already been dealt with.");
      const note = String(body.note ?? "").trim().slice(0, 300);
      const approved = body.approved === true || body.always === true;
      o.memory.decideStaffRequest(r.id, { approved, by, ...(note ? { note } : {}) });
      const a = r.action;
      if (a && a.type !== "task") {
        const rule = (a.type === "commit" ? a.rule : a.autonomy) as AutonomyAction | undefined;
        if (rule && rule in AUTONOMY_ACTIONS) {
          const c = await octx();
          recordDecision(c, trustKey(rule, a.conditions ?? []), approved);
          if (body.always === true) alwaysDo(c, rule, (a.conditions ?? []) as Condition[], by, new Date().toISOString());
        }
      }
      const l = await byConversation(r.conversationId);
      const reply = l ? await run(r.conversationId, (x) => x.session.decided(r.id)) : null;
      return json(res, 200, { ok: true, sentToCustomer: reply?.text ?? null });
    }
    if (url.pathname === "/api/staff/stop-suggesting") {
      const r = o.memory.getStaffRequest(String(body.requestId));
      const a = r?.action;
      const rule = a && a.type !== "task" ? ((a.type === "commit" ? a.rule : a.autonomy) as AutonomyAction | undefined) : undefined;
      if (!rule || !(rule in AUTONOMY_ACTIONS)) throw new HttpError(400, "Nothing to stop suggesting for that.");
      stopSuggesting(await octx(), rule, by, new Date().toISOString());
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/staff/task-done") {
      if (!o.memory.completeTask(String(body.requestId), by)) throw new HttpError(409, "That has already been dealt with.");
      return json(res, 200, { ok: true });
    }

    // ---------- owner side ----------
    if (url.pathname === "/api/owner/settings") {
      // Older simple form: base level per action.
      const input = (body.autonomy ?? {}) as Record<string, unknown>;
      const c = await octx();
      const next = structuredClone(config(c));
      for (const [k, v] of Object.entries(input)) if (k in AUTONOMY_ACTIONS && (v === "do" || v === "ask" || v === "never")) next.rules[k as AutonomyAction] = { ...(next.rules[k as AutonomyAction] ?? {}), level: v };
      saveConfig(c, next, String(body.by ?? "Owner").slice(0, 40), "Changed what the assistant may do", new Date().toISOString());
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/owner/config") {
      const parsed = OwnerConfig.safeParse(body.config);
      if (!parsed.success) throw new HttpError(400, `Those settings aren't valid: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
      const v = saveConfig(await octx(), parsed.data, String(body.by ?? "Owner").slice(0, 40), String(body.summary ?? "Changed settings").slice(0, 200), new Date().toISOString());
      return json(res, 200, { ok: true, version: v.version });
    }
    if (url.pathname === "/api/owner/undo") {
      const v = undoConfig(await octx(), String(body.by ?? "Owner").slice(0, 40), new Date().toISOString());
      if (!v) throw new HttpError(409, "Nothing to undo.");
      return json(res, 200, { ok: true, version: v.version, summary: v.summary });
    }
    if (url.pathname === "/api/owner/chat") {
      const message = String(body.message ?? "").trim().slice(0, 1000);
      if (!message) throw new HttpError(400, "Empty message");
      const ctx = await loadContext(conn, pack, o.memory, o.guardrails);
      const p = await proposeOwnerChanges(o.provider, ctx, message, await ownerChatGet());
      await ownerChatPush({ role: "user", content: message }, { role: "assistant", content: p.reply });
      if (p.featureRequests.length) {
        const fr = o.memory.getSetting<{ at: string; text: string }[]>("feature-requests") ?? [];
        o.memory.setSetting("feature-requests", [...fr, ...p.featureRequests.map((text) => ({ at: new Date().toISOString(), text }))].slice(-200));
      }
      if (p.preview.length) await store.setJSON(`owner-proposal:${p.id}`, p);
      const { next: _n, ...shown } = p;
      return json(res, 200, { ...shown, canApply: p.preview.length > 0 });
    }
    if (url.pathname === "/api/owner/chat/apply") {
      const p = await proposalGet(String(body.id));
      if (!p) throw new HttpError(409, "That change has already been applied or dropped.");
      await store.delJSON(`owner-proposal:${p.id}`);
      const v = saveConfig(await octx(), p.next, String(body.by ?? "Owner").slice(0, 40), p.preview.join("; ").slice(0, 200), new Date().toISOString());
      await ownerChatPush({ role: "assistant", content: `(Applied: ${p.preview.join("; ")})` });
      return json(res, 200, { ok: true, version: v.version });
    }
    if (url.pathname === "/api/owner/chat/discard") {
      await store.delJSON(`owner-proposal:${String(body.id)}`);
      await ownerChatPush({ role: "assistant", content: "(The owner chose not to apply that.)" });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/owner/chat/test") {
      const p = await proposalGet(String(body.id));
      if (!p) throw new HttpError(409, "That change has already been applied or dropped.");
      return json(res, 200, { replays: await replay(p) });
    }
    if (url.pathname === "/api/staff/takeover") {
      const r = body.requestId ? o.memory.getStaffRequest(String(body.requestId)) : undefined;
      const id = String(r?.conversationId ?? body.sessionId ?? "");
      await get(id);
      await run(id, (l) => l.session.takeOver(by));
      return json(res, 200, { ok: true, sessionId: id });
    }
    if (url.pathname === "/api/staff/message") {
      const id = String(body.sessionId ?? "");
      const text = String(body.text ?? "").trim().slice(0, maxLength);
      if (!text) throw new HttpError(400, "Empty message");
      await get(id);
      await run(id, (l) => {
        if (!l.session.state.takenOver) throw new HttpError(409, "Take over the conversation first.");
        l.session.staffMessage(text);
      });
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/staff/handback") {
      const id = String(body.sessionId ?? "");
      await get(id);
      await run(id, (l) => l.session.handBack(by));
      return json(res, 200, { ok: true });
    }
    if (url.pathname === "/api/staff/knowledge/retire") {
      const k = o.memory.updateKnowledge(String(body.id), { status: "retired" });
      if (!k) throw new HttpError(404, "Not found");
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "Not found" });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      const code = e instanceof HttpError ? e.status : 500;
      if (code === 500) console.error(e);
      json(res, code, { error: e instanceof HttpError ? e.message : "Something went wrong" });
    });
  });
  server.on("close", () => clearInterval(timer));
  return server;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function send(res: ServerResponse, code: number, body: string, type: string) {
  res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
  res.end(body);
}
const json = (res: ServerResponse, code: number, body: unknown) => send(res, code, JSON.stringify(body), "application/json");

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 20_000) throw new HttpError(413, "Too large");
  }
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, "Bad JSON");
  }
}
