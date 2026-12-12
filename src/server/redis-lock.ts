import { randomUUID } from "node:crypto";
import type { Redis } from "ioredis";

/**
 * A lock that every server sees, kept in Redis (the single-instance Redlock pattern).
 *
 * Acquire: SET key token NX PX ttl — succeeds for exactly one server, because Redis runs commands one at a time.
 * Release: a Lua script deletes the key only if it still holds our token, so a server whose lease ran out can never
 * release a lock that someone else now holds.
 * The lease (ttl) means a server that crashes while holding the lock cannot block everyone forever: the key expires.
 */
const RELEASE = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;
/** Extends the lease, again only if we still hold it. */
const RENEW = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end`;

export class LockTimeout extends Error {
  constructor(readonly key: string) {
    super(`Timed out waiting for lock ${key}`);
  }
}

export type LockOptions = {
  /** How long the lock lasts if the holder dies without releasing it. */
  ttlMs?: number;
  /** How long to keep trying before giving up. */
  waitMs?: number;
  /**
   * Keep the lease alive while fn runs (a heartbeat every ttl/3). Lets the lease be short, so a server that crashes
   * mid-work frees the lock within one ttl, while a long but healthy piece of work (a slow AI reply) keeps it.
   */
  renew?: boolean;
};

/** Tries once. Returns the token if this server now holds the lock. */
export async function tryLock(redis: Redis, key: string, ttlMs: number): Promise<string | undefined> {
  const token = randomUUID();
  return (await redis.set(key, token, "PX", ttlMs, "NX")) === "OK" ? token : undefined;
}

export async function unlock(redis: Redis, key: string, token: string): Promise<boolean> {
  return (await redis.eval(RELEASE, 1, key, token)) === 1;
}

/** Runs fn while holding the lock; waits (with jittered backoff) until it can take it. */
export async function withLock<T>(redis: Redis, key: string, fn: () => Promise<T>, o: LockOptions = {}): Promise<T> {
  const ttl = o.ttlMs ?? 30_000;
  const deadline = Date.now() + (o.waitMs ?? 10_000);
  let delay = 5;
  let token: string | undefined;
  while (!(token = await tryLock(redis, key, ttl))) {
    if (Date.now() > deadline) throw new LockTimeout(key);
    await new Promise((r) => setTimeout(r, delay + Math.random() * delay));
    delay = Math.min(delay * 2, 200);
  }
  const t = token;
  const beat = o.renew ? setInterval(() => void redis.eval(RENEW, 1, key, t, String(ttl)).catch(() => undefined), Math.max(50, ttl / 3)) : undefined;
  try {
    return await fn();
  } finally {
    if (beat) clearInterval(beat);
    await unlock(redis, key, t).catch(() => undefined);
  }
}
