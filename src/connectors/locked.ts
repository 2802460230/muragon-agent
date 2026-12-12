import type { Redis } from "ioredis";
import type { BookingRequest, Connector, VisitSlot, WriteResult } from "../contracts/connector";
import { withLock } from "../server/redis-lock";

/**
 * Wraps any connector (the live ServiceM8 one in particular) so that its writes are coordinated across every server
 * replica with a distributed lock in Redis.
 *
 * Why it's needed: ServiceM8's createBooking is "check the slot is free" followed by 3-4 separate API calls. ServiceM8
 * has no transactions or locks, so two replicas booking the same staff member at the same moment would both see the
 * slot free and both write it. Holding lock:staff:<id> around check-and-write makes it one step across all replicas.
 *
 * Reads go straight through (each replica may cache them for a few seconds; that only affects what is offered, never
 * what is written, because every write rechecks the live schedule while holding the lock).
 */
export function lockedConnector(inner: Connector, redis: Redis, o: { prefix?: string; ttlMs?: number; waitMs?: number } = {}): Connector {
  const lock = <T>(keys: string[], fn: () => Promise<T>): Promise<T> => {
    // Sorted order: two writes that need the same locks always take them in the same order, so they can't deadlock.
    const ks = [...new Set(keys)].sort().map((k) => `${o.prefix ?? ""}lock:${k}`);
    const nest = (i: number): Promise<T> => (i === ks.length ? fn() : withLock(redis, ks[i]!, () => nest(i + 1), { ttlMs: o.ttlMs ?? 30_000, waitMs: o.waitMs ?? 20_000, renew: true }));
    return nest(0);
  };
  const writes: Partial<Connector> = {
    createBooking: (b: BookingRequest) => lock([`staff:${b.staffId}`], () => inner.createBooking(b)),
    moveVisit: (visitId: string, to: VisitSlot): Promise<WriteResult> => lock([`staff:${to.staffId}`, `visit:${visitId}`], () => inner.moveVisit(visitId, to)),
    cancelVisit: (visitId: string): Promise<WriteResult> => lock([`visit:${visitId}`], () => inner.cancelVisit(visitId)),
    acceptQuote: (jobId: string, first: VisitSlot): Promise<WriteResult> => lock([`staff:${first.staffId}`, `quote:${jobId}`], () => inner.acceptQuote(jobId, first)),
  };
  return new Proxy(inner, {
    get(target, prop, recv) {
      if (typeof prop === "string" && prop in writes) return writes[prop as keyof Connector];
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
