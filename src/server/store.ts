import type { Redis } from "ioredis";
import type { Session } from "../engine/session";
import { withLock } from "./redis-lock";

/** One live conversation plus the bookkeeping the server keeps about it. */
export type Live = {
  session: Session;
  created: number;
  lastActive: number;
  messages: number;
};

export type LiveMeta = { id: string; channel: "web" | "sms"; created: number; lastActive: number; messages: number; takenOver?: boolean };

/** Builds an empty Session for a stored conversation; the store then restores its snapshot into it. */
export type SessionFactory = (meta: LiveMeta) => Promise<Session>;

/**
 * Where live conversations are kept between messages.
 * - MemoryStore: inside this one server process (the original single-server behaviour).
 * - RedisStore: in Redis, so every server replica sees every conversation and any replica can answer any message.
 */
export interface SessionStore {
  readonly kind: "memory" | "redis";
  create(l: Live): Promise<void>;
  /** The conversation as it is now, or undefined if it has expired. */
  get(id: string): Promise<Live | undefined>;
  /** touch=false: background work (summaries, timeouts) that shouldn't count as the customer being active. */
  save(l: Live, touch?: boolean): Promise<void>;
  list(): Promise<Live[]>;
  /** Just the small bookkeeping record of every conversation, without rebuilding them (cheap; for the timer). */
  metas(): Promise<LiveMeta[]>;
  size(): Promise<number>;
  delete(id: string): Promise<void>;
  /** Runs fn with this conversation to itself: a customer message and a staff answer never overlap, on any server. */
  lock<T>(id: string, fn: () => Promise<T>): Promise<T>;
  /** Small shared values (the owner's settings chat, pending owner changes). */
  getJSON<T>(key: string): Promise<T | undefined>;
  setJSON(key: string, value: unknown): Promise<void>;
  delJSON(key: string): Promise<void>;
  /** Runs fn on at most one server at a time; others skip it (for the background timer). Memory: always runs. */
  leader(key: string, ttlMs: number, fn: () => Promise<void>): Promise<void>;
}

export const metaOf = (l: Live): LiveMeta => ({ id: l.session.state.id, channel: l.session.state.channel, created: l.created, lastActive: l.lastActive, messages: l.messages, takenOver: Boolean(l.session.state.takenOver) });

export class MemoryStore implements SessionStore {
  readonly kind = "memory";
  private live = new Map<string, Live>();
  private queues = new Map<string, Promise<unknown>>();
  private kv = new Map<string, string>();
  async create(l: Live) {
    this.live.set(l.session.state.id, l);
  }
  async get(id: string) {
    return this.live.get(id);
  }
  async save(l: Live, touch = true) {
    if (touch) l.lastActive = Date.now();
  }
  async list() {
    return [...this.live.values()];
  }
  async metas() {
    return [...this.live.values()].map(metaOf);
  }
  async size() {
    return this.live.size;
  }
  async delete(id: string) {
    this.live.delete(id);
    this.queues.delete(id);
  }
  lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.queues.set(id, run.catch(() => undefined));
    return run;
  }
  async getJSON<T>(key: string) {
    const v = this.kv.get(key);
    return v === undefined ? undefined : (JSON.parse(v) as T);
  }
  async setJSON(key: string, value: unknown) {
    this.kv.set(key, JSON.stringify(value));
  }
  async delJSON(key: string) {
    this.kv.delete(key);
  }
  async leader(_key: string, _ttl: number, fn: () => Promise<void>) {
    await fn();
  }
}

/**
 * Conversations in Redis.
 *   conv:<id>   hash { meta, snap }   expires after 2 hours of silence
 *   convs       sorted set of ids by last activity
 *   lock:conv:<id>   the per-conversation lock (see redis-lock.ts)
 * Within one process, a local queue orders work first so a server doesn't race itself for the Redis lock.
 */
export class RedisStore implements SessionStore {
  readonly kind = "redis";
  private local = new MemoryStore();
  constructor(
    private redis: Redis,
    private build: SessionFactory,
    private o: { idleMs?: number; prefix?: string; lockTtlMs?: number } = {},
  ) {}
  private k = (s: string) => `${this.o.prefix ?? ""}${s}`;
  private get idle() {
    return this.o.idleMs ?? 2 * 3600_000;
  }

  async create(l: Live) {
    await this.save(l, false);
  }
  async get(id: string) {
    const [meta, snap] = await this.redis.hmget(this.k(`conv:${id}`), "meta", "snap");
    if (!meta || !snap) return undefined;
    const m = JSON.parse(meta) as LiveMeta;
    const session = (await this.build(m)).restore(snap);
    return { session, created: m.created, lastActive: m.lastActive, messages: m.messages };
  }
  async save(l: Live, touch = true) {
    if (touch) l.lastActive = Date.now();
    const id = l.session.state.id;
    const key = this.k(`conv:${id}`);
    await this.redis
      .multi()
      .hset(key, "meta", JSON.stringify(metaOf(l)), "snap", l.session.snapshot())
      .pexpire(key, this.idle)
      .zadd(this.k("convs"), l.lastActive, id)
      .exec();
  }
  async ids() {
    await this.redis.zremrangebyscore(this.k("convs"), 0, Date.now() - this.idle);
    return this.redis.zrevrange(this.k("convs"), 0, -1);
  }
  async list() {
    const out: Live[] = [];
    for (const id of await this.ids()) {
      const l = await this.get(id);
      if (l) out.push(l);
    }
    return out;
  }
  async metas() {
    const ids = await this.ids();
    if (!ids.length) return [];
    const p = this.redis.pipeline();
    for (const id of ids) p.hget(this.k(`conv:${id}`), "meta");
    const rows = (await p.exec()) ?? [];
    return rows.map(([, v]) => (typeof v === "string" ? (JSON.parse(v) as LiveMeta) : undefined)).filter((m): m is LiveMeta => Boolean(m));
  }
  async size() {
    await this.redis.zremrangebyscore(this.k("convs"), 0, Date.now() - this.idle);
    return this.redis.zcard(this.k("convs"));
  }
  async delete(id: string) {
    await this.redis.multi().del(this.k(`conv:${id}`)).zrem(this.k("convs"), id).exec();
  }
  lock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    // Short lease kept alive by a heartbeat: a model turn can take tens of seconds, but if this server crashes the
    // conversation is free again within lockTtlMs. Waiting is long (a staff answer may queue behind a slow turn).
    return this.local.lock(id, () => withLock(this.redis, this.k(`lock:conv:${id}`), fn, { ttlMs: this.o.lockTtlMs ?? 10_000, waitMs: 90_000, renew: true }));
  }
  async getJSON<T>(key: string) {
    const v = await this.redis.get(this.k(`kv:${key}`));
    return v === null ? undefined : (JSON.parse(v) as T);
  }
  async setJSON(key: string, value: unknown) {
    await this.redis.set(this.k(`kv:${key}`), JSON.stringify(value), "PX", 7 * 86_400_000);
  }
  async delJSON(key: string) {
    await this.redis.del(this.k(`kv:${key}`));
  }
  async leader(key: string, ttlMs: number, fn: () => Promise<void>) {
    // Lease-based: whoever sets the key runs this tick; it expires on its own, so a crashed server hands over next tick.
    const ok = await this.redis.set(this.k(`leader:${key}`), process.pid.toString(), "PX", ttlMs, "NX");
    if (ok === "OK") await fn();
  }
}
