import type { Redis } from "ioredis";
import type { BookingRequest, Connector, StaffNotice, VisitSlot, WriteResult } from "../contracts/connector";
import { FixtureServiceM8Connector, type FixtureState } from "./fixture-servicem8";
import { withLock } from "../server/redis-lock";

/**
 * The demo business's schedule, shared by every server replica through Redis.
 *
 * The business's handbook (prices, policies, area) never changes while running, so each replica reads it from its
 * own copy of the files. The schedule does change: every booking, move, cancellation and opt-out is written to one
 * Redis key, so a slot booked through replica 1 is taken for a customer talking to replica 3.
 *
 *   sched:acts / sched:jobs / sched:contacts   hashes, one field per visit / job / contact (seeded from the fixture files)
 *   sched:optouts   set of mobiles that said STOP
 *   sched:ids       counter; each write reserves a block so two replicas never create the same job id
 *   sched:notices   list of staff alerts (emergencies, callbacks, handoffs)
 *   lock:staff:<id> the distributed booking lock for one staff member's diary (see write())
 *
 * A write is read → check the slot is free → write. Without a lock, two replicas doing that at the same moment both
 * see the slot as free and both book it. The lock makes check-and-write one step across all replicas.
 */
export type RedisScheduleOptions = {
  prefix?: string;
  /** Simulated delay of the business system's API between the check and the write (ms). Real APIs take ~50–300 ms. */
  writeDelayMs?: number;
  /** Distributed booking lock (default on). Off only to demonstrate the double-booking race. */
  lock?: boolean;
};

type Rows = Record<string, string>;

export class RedisScheduleConnector implements Connector {
  readonly id = "redis-schedule";
  private handbook: FixtureServiceM8Connector;

  constructor(
    private redis: Redis,
    private dir: string,
    private o: RedisScheduleOptions = {},
  ) {
    this.handbook = new FixtureServiceM8Connector(dir);
  }

  private k = (s: string) => `${this.o.prefix ?? ""}${s}`;

  /**
   * Puts the fixture schedule into Redis unless another replica already has. Only the replica that wins
   * SET NX on sched:seeded writes the rows, so three replicas starting together seed once.
   */
  async seed() {
    if ((await this.redis.set(this.k("sched:seeded"), "1", "NX")) !== "OK") return;
    const st = new FixtureServiceM8Connector(this.dir).exportState();
    const m = this.redis.multi();
    for (const a of st.acts) m.hset(this.k("sched:acts"), a.uuid, JSON.stringify(a));
    for (const j of st.jobs) m.hset(this.k("sched:jobs"), j.uuid, JSON.stringify(j));
    for (const c of st.contacts) m.hset(this.k("sched:contacts"), c.job_uuid, JSON.stringify(c));
    if (st.optOuts.length) m.sadd(this.k("sched:optouts"), ...st.optOuts);
    await m.exec();
  }

  private async rows(): Promise<{ acts: Rows; jobs: Rows; contacts: Rows; optOuts: string[] }> {
    const [acts, jobs, contacts, optOuts] = await Promise.all([
      this.redis.hgetall(this.k("sched:acts")),
      this.redis.hgetall(this.k("sched:jobs")),
      this.redis.hgetall(this.k("sched:contacts")),
      this.redis.smembers(this.k("sched:optouts")),
    ]);
    return { acts, jobs, contacts, optOuts };
  }

  /** A throwaway connector holding the schedule exactly as it is in Redis right now. */
  private async current(counterBase = 0): Promise<{ c: FixtureServiceM8Connector; before: Awaited<ReturnType<RedisScheduleConnector["rows"]>> }> {
    if (!(await this.redis.exists(this.k("sched:seeded")))) await this.seed();
    const before = await this.rows();
    const parse = (r: Rows) => Object.values(r).map((v) => JSON.parse(v));
    const c = new FixtureServiceM8Connector(this.dir);
    const st: FixtureState = { acts: parse(before.acts), jobs: parse(before.jobs), contacts: parse(before.contacts), optOuts: before.optOuts };
    st.acts.sort((a, b) => a.uuid.localeCompare(b.uuid));
    c.importState(st, counterBase);
    return { c, before };
  }

  /**
   * Read → check → write, for one change.
   * Only rows that actually changed are written (one hash field per visit, job, contact), so two writes that touch
   * different records never overwrite each other.
   * `lockKeys` are the things this change must have to itself (a staff member's diary, a visit, a quote). They're
   * taken in sorted order: two writes that need the same two locks always ask in the same order, so they can't
   * each hold one and wait forever for the other (no deadlock).
   */
  protected async write(lockKeys: string[], fn: (c: FixtureServiceM8Connector) => Promise<WriteResult | void>): Promise<WriteResult | void> {
    const body = async () => {
      const base = (await this.redis.incrby(this.k("sched:ids"), 100)) - 100;
      const { c, before } = await this.current(base);
      const r = await fn(c);
      if (this.o.writeDelayMs) await new Promise((res) => setTimeout(res, this.o.writeDelayMs));
      if (r && !r.ok) return r;
      const after = c.exportState();
      const m = this.redis.multi();
      const diff = (key: string, old: Rows, rows: { id: string; v: unknown }[]) => {
        for (const { id, v } of rows) {
          const json = JSON.stringify(v);
          if (old[id] !== json) m.hset(this.k(key), id, json);
        }
      };
      diff("sched:acts", before.acts, after.acts.map((v) => ({ id: v.uuid, v })));
      diff("sched:jobs", before.jobs, after.jobs.map((v) => ({ id: v.uuid, v })));
      diff("sched:contacts", before.contacts, after.contacts.map((v) => ({ id: v.job_uuid, v })));
      const newOptOuts = after.optOuts.filter((x) => !before.optOuts.includes(x));
      if (newOptOuts.length) m.sadd(this.k("sched:optouts"), ...newOptOuts);
      await m.exec();
      return r;
    };
    if (this.o.lock === false) return body();
    const keys = [...new Set(lockKeys)].sort().map((x) => this.k(`lock:${x}`));
    const nest = (i: number): Promise<WriteResult | void> => (i === keys.length ? body() : withLock(this.redis, keys[i]!, () => nest(i + 1), { ttlMs: 10_000, waitMs: 15_000 }));
    return nest(0);
  }

  // Handbook: this replica's own copy.
  getBusiness() {
    return this.handbook.getBusiness();
  }
  listServices() {
    return this.handbook.listServices();
  }
  getPricingRules() {
    return this.handbook.getPricingRules();
  }
  getServiceArea() {
    return this.handbook.getServiceArea();
  }
  listPolicies() {
    return this.handbook.listPolicies();
  }
  getTemplates() {
    return this.handbook.getTemplates();
  }
  listFees() {
    return this.handbook.listFees();
  }
  listStaff() {
    return this.handbook.listStaff();
  }
  listExamples() {
    return this.handbook.listExamples();
  }

  // Schedule: always read live from Redis.
  async listBusy(fromLocal: string, toLocal: string) {
    return (await this.current()).c.listBusy(fromLocal, toLocal);
  }
  async listJobs() {
    return (await this.current()).c.listJobs();
  }
  async listOpenQuotes() {
    return (await this.current()).c.listOpenQuotes();
  }
  async isOptedOut(mobile: string) {
    return (await this.current()).c.isOptedOut(mobile);
  }

  // Writes. Each locks the diary of the staff member whose time it takes, plus the record it changes.
  async createBooking(b: BookingRequest) {
    return (await this.write([`staff:${b.staffId}`], (c) => c.createBooking(b))) as WriteResult;
  }
  async moveVisit(visitId: string, to: VisitSlot) {
    return (await this.write([`staff:${to.staffId}`, `visit:${visitId}`], (c) => c.moveVisit(visitId, to))) as WriteResult;
  }
  async cancelVisit(visitId: string) {
    return (await this.write([`visit:${visitId}`], (c) => c.cancelVisit(visitId))) as WriteResult;
  }
  async acceptQuote(jobId: string, first: VisitSlot) {
    return (await this.write([`staff:${first.staffId}`, `quote:${jobId}`], (c) => c.acceptQuote(jobId, first))) as WriteResult;
  }
  async recordOptOut(mobile: string) {
    await this.redis.sadd(this.k("sched:optouts"), mobile);
  }
  async notifyStaff(n: StaffNotice) {
    await this.redis.rpush(this.k("sched:notices"), JSON.stringify(n));
  }

  /** Test helper: how many visits each staff member has in a window (to count double bookings). */
  async visitsIn(staffId: string, fromLocal: string, toLocal: string) {
    return (await this.listBusy(fromLocal, toLocal)).filter((b) => b.staffId === staffId).length;
  }
}
