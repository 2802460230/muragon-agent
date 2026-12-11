import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/**
 * Protection for a public deployment: a password on the staff and owner side, per-visitor rate limits on the
 * customer side, and a daily spend cap across every conversation. All in memory; a restart resets the counters,
 * which is fine at this scale (the spend cap errs towards resetting, so keep the provider's own credit limit on too).
 */

/** Paths only staff or the owner may use. Customer-side paths stay public. */
export const isPrivatePath = (path: string) => /^\/(staff|owner)(\/|$)/.test(path) || /^\/api\/(staff|owner)(\/|$)/.test(path);

/** HTTP Basic auth: any username, the given password. Compared in constant time. */
export function passwordOk(req: IncomingMessage, password: string): boolean {
  const h = req.headers.authorization ?? "";
  if (!h.startsWith("Basic ")) return false;
  const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
  const given = Buffer.from(decoded.slice(decoded.indexOf(":") + 1));
  const want = Buffer.from(password);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** The visitor's address. Behind a proxy (Railway, Fly, Render) the real one is the first X-Forwarded-For entry. */
export function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return (trustProxy && first) || req.socket.remoteAddress || "unknown";
}

/** Fixed-window counters: at most `limit` hits per key per window. */
export class RateLimiter {
  private hits = new Map<string, { start: number; count: number }>();
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly now: () => number = Date.now,
  ) {}
  /** Counts a hit; false if the key is over its limit for this window. */
  take(key: string): boolean {
    const t = this.now();
    const h = this.hits.get(key);
    if (!h || t - h.start >= this.windowMs) {
      if (this.hits.size > 50_000) this.prune(t);
      this.hits.set(key, { start: t, count: 1 });
      return true;
    }
    h.count++;
    return h.count <= this.limit;
  }
  private prune(t: number) {
    for (const [k, h] of this.hits) if (t - h.start >= this.windowMs) this.hits.delete(k);
  }
}

/** Model spend across the whole deployment for the current UTC day. */
export class DailyBudget {
  private day = "";
  private spent = 0;
  constructor(
    readonly limitUsd: number,
    private readonly now: () => number = Date.now,
  ) {}
  private roll() {
    const d = new Date(this.now()).toISOString().slice(0, 10);
    if (d !== this.day) {
      this.day = d;
      this.spent = 0;
    }
  }
  add(usd: number) {
    this.roll();
    if (usd > 0) this.spent += usd;
  }
  get spentToday() {
    this.roll();
    return this.spent;
  }
  get exhausted() {
    return this.spentToday >= this.limitUsd;
  }
}
