/**
 * Statistics for experiment results: how sure we can be that a difference between two setups is real and not luck.
 * Plain functions, no dependencies, each checked against known values in tests/stats.test.ts.
 */

/** 95% Wilson score interval for k successes in n trials (better than k/n ± 1.96·SE for small n or rates near 0 or 1). */
export function wilson(k: number, n: number, z = 1.96): { rate: number; low: number; high: number } {
  if (n === 0) return { rate: 0, low: 0, high: 1 };
  const p = k / n;
  const d = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return { rate: p, low: Math.max(0, centre - half), high: Math.min(1, centre + half) };
}

/** n choose k, as a float (fine for the small n here). */
export function choose(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
}

/**
 * pass^k (Yao et al., τ-bench, 2024): the chance that ALL of k independent runs of a task succeed, averaged over tasks.
 * With n runs of a task and c successes, the unbiased estimate is C(c,k)/C(n,k). successesPerTask: [c, n] per task.
 */
export function passHatK(successesPerTask: [number, number][], k: number): number {
  const usable = successesPerTask.filter(([, n]) => n >= k);
  if (!usable.length) return NaN;
  return usable.reduce((a, [c, n]) => a + choose(c, k) / choose(n, k), 0) / usable.length;
}

/**
 * Exact McNemar test for paired yes/no outcomes (the same conversation and run under setup A and setup B).
 * b = pairs where only A succeeded, c = pairs where only B succeeded. Two-sided p-value from the binomial distribution.
 */
export function mcnemarExact(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) tail += choose(n, i) * Math.pow(0.5, n);
  return Math.min(1, 2 * tail);
}

/** A small seeded random number generator, so bootstrap results are the same every run. */
export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

export const median = (xs: number[]) => quantile(xs, 0.5);
export function quantile(xs: number[], q: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const pos = (s.length - 1) * q;
  const lo = Math.floor(pos);
  return s[lo]! + (s[Math.ceil(pos)]! - s[lo]!) * (pos - lo);
}
export const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);

/** Percentile bootstrap 95% interval for a statistic (median latency, mean voice score), 2,000 resamples. */
export function bootstrapCI(xs: number[], stat: (s: number[]) => number, opts: { resamples?: number; seed?: number } = {}): { value: number; low: number; high: number } {
  const value = stat(xs);
  if (xs.length < 2) return { value, low: value, high: value };
  const r = rng(opts.seed ?? 42);
  const out: number[] = [];
  for (let i = 0; i < (opts.resamples ?? 2000); i++) {
    const sample = Array.from({ length: xs.length }, () => xs[Math.floor(r() * xs.length)]!);
    out.push(stat(sample));
  }
  return { value, low: quantile(out, 0.025), high: quantile(out, 0.975) };
}

/**
 * Cohen's kappa between two raters on the same items (e.g. the voice judge and a person scoring the same transcripts),
 * with quadratic weights for ordered scores like 1 to 5: near-misses count less than big disagreements.
 * 1 = perfect agreement, 0 = no better than chance.
 */
export function weightedKappa(a: number[], b: number[], categories: number[]): number {
  if (a.length !== b.length || !a.length) return NaN;
  const k = categories.length;
  const idx = (v: number) => categories.indexOf(Math.round(v));
  const obs = Array.from({ length: k }, () => Array(k).fill(0) as number[]);
  for (let i = 0; i < a.length; i++) {
    const x = idx(a[i]!), y = idx(b[i]!);
    if (x < 0 || y < 0) continue;
    obs[x]![y]!++;
  }
  const n = obs.flat().reduce((s, v) => s + v, 0);
  const rowT = obs.map((r) => r.reduce((s, v) => s + v, 0));
  const colT = categories.map((_, j) => obs.reduce((s, r) => s + r[j]!, 0));
  let num = 0, den = 0;
  for (let i = 0; i < k; i++)
    for (let j = 0; j < k; j++) {
      const w = ((i - j) * (i - j)) / ((k - 1) * (k - 1));
      num += w * obs[i]![j]!;
      den += w * ((rowT[i]! * colT[j]!) / n);
    }
  return den === 0 ? 1 : 1 - num / den;
}

/** A binary classifier's results against labels: the confusion matrix and the rates that matter for a yes gate. */
export function confusion(pairs: { predicted: boolean; actual: boolean }[]) {
  let tp = 0, fp = 0, tn = 0, fn = 0;
  for (const p of pairs) {
    if (p.predicted && p.actual) tp++;
    else if (p.predicted) fp++;
    else if (p.actual) fn++;
    else tn++;
  }
  const precision = tp + fp ? tp / (tp + fp) : NaN;
  const recall = tp + fn ? tp / (tp + fn) : NaN;
  return { tp, fp, tn, fn, precision, recall, f1: precision + recall ? (2 * precision * recall) / (precision + recall) : NaN, falsePositiveRate: fp + tn ? fp / (fp + tn) : NaN };
}
