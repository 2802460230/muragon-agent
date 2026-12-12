import { describe, expect, it } from "vitest";
import { Redis } from "ioredis";
import type { BookingRequest, Connector, WriteResult } from "../src/contracts/connector";
import { lockedConnector } from "../src/connectors/locked";
import { withLock } from "../src/server/redis-lock";

/**
 * Distributed parts. These need a Redis server, so they run only when REDIS_URL is set:
 *   REDIS_URL=redis://localhost:6379 npx vitest run tests/distributed.test.ts
 * (docker compose up redis  gives you one.) Without it they are skipped and the rest of the suite stays offline.
 */
const url = process.env.REDIS_URL;
const d = url ? describe : describe.skip;

/** Stands in for the live ServiceM8 account: no locks of its own, and a delay between the check and the write. */
function fakeServiceM8(diary: Set<string>, delayMs = 50): Connector {
  return {
    async createBooking(b: BookingRequest): Promise<WriteResult> {
      const key = `${b.staffId}@${b.windowStart}`;
      if (diary.has(key)) return { ok: false, reason: "window_taken" };
      await new Promise((r) => setTimeout(r, delayMs)); // the 3-4 API calls a real booking takes
      diary.add(key);
      return { ok: true, bookingId: `job-${Math.random().toString(36).slice(2, 8)}` };
    },
  } as unknown as Connector;
}

const booking: BookingRequest = { serviceId: "s1", windowStart: "2026-12-18T13:00", windowEnd: "2026-12-18T15:00", staffId: "staff-mia", customer: {}, summary: "test" };

d("distributed booking lock (Redis)", () => {
  it("without the lock, simultaneous replicas double-book one slot", async () => {
    const diary = new Set<string>();
    const results = await Promise.all(Array.from({ length: 5 }, () => fakeServiceM8(diary).createBooking(booking)));
    expect(results.filter((r) => r.ok).length).toBeGreaterThan(1);
  });

  it("with the lock, exactly one of 5 replicas books the slot", async () => {
    const diary = new Set<string>();
    const prefix = `test-${Date.now()}:`;
    // One Redis connection per "replica", as in the real deployment.
    const clients = Array.from({ length: 5 }, () => new Redis(url!));
    try {
      const results = await Promise.all(clients.map((c) => lockedConnector(fakeServiceM8(diary), c, { prefix }).createBooking(booking)));
      expect(results.filter((r) => r.ok).length).toBe(1);
      expect(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "window_taken")).toBe(true);
    } finally {
      clients.forEach((c) => c.disconnect());
    }
  });

  it("a crashed holder's lock expires, so others are not blocked forever", async () => {
    const redis = new Redis(url!);
    const key = `test-${Date.now()}:lock:staff:x`;
    try {
      await redis.set(key, "dead-server", "PX", 300); // a replica took the lock and then died
      const t = Date.now();
      await withLock(redis, key, async () => undefined, { ttlMs: 1000, waitMs: 3000 });
      expect(Date.now() - t).toBeGreaterThanOrEqual(250);
    } finally {
      redis.disconnect();
    }
  });
});
