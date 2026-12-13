import { describe, expect, it } from "vitest";
import { bootstrapCI, choose, confusion, mcnemarExact, median, passHatK, weightedKappa, wilson } from "../src/harness/stats";

/** The statistics used in the paper, checked against values computed by hand or published in textbooks. */
describe("statistics", () => {
  it("Wilson interval matches the textbook values", () => {
    const a = wilson(5, 10);
    expect(a.low).toBeCloseTo(0.2366, 3);
    expect(a.high).toBeCloseTo(0.7634, 3);
    const b = wilson(0, 10); // zero failures still leaves a real upper bound
    expect(b.low).toBe(0);
    expect(b.high).toBeCloseTo(0.2775, 3);
  });
  it("pass^k: every run of a task must succeed", () => {
    expect(choose(5, 2)).toBe(10);
    expect(passHatK([[3, 3], [2, 3]], 1)).toBeCloseTo(5 / 6);
    expect(passHatK([[3, 3], [2, 3]], 3)).toBeCloseTo(0.5);
    expect(passHatK([[3, 3], [2, 3]], 2)).toBeCloseTo((1 + 1 / 3) / 2);
  });
  it("exact McNemar test", () => {
    expect(mcnemarExact(0, 6)).toBeCloseTo(0.03125);
    expect(mcnemarExact(1, 9)).toBeCloseTo(22 / 1024);
    expect(mcnemarExact(3, 3)).toBe(1);
    expect(mcnemarExact(0, 0)).toBe(1);
  });
  it("bootstrap interval contains the statistic and is repeatable", () => {
    const xs = [5, 6, 7, 8, 9, 10, 30];
    const a = bootstrapCI(xs, median, { seed: 7 });
    expect(a.value).toBe(8);
    expect(a.low).toBeLessThanOrEqual(8);
    expect(a.high).toBeGreaterThanOrEqual(8);
    expect(bootstrapCI(xs, median, { seed: 7 })).toEqual(a);
  });
  it("weighted kappa: 1 for perfect agreement, below 0 for systematic disagreement", () => {
    expect(weightedKappa([1, 2, 3, 4, 5], [1, 2, 3, 4, 5], [1, 2, 3, 4, 5])).toBeCloseTo(1);
    expect(weightedKappa([1, 1, 5, 5], [5, 5, 1, 1], [1, 2, 3, 4, 5])).toBeLessThan(0);
  });
  it("confusion matrix for a yes gate", () => {
    const c = confusion([
      { predicted: true, actual: true },
      { predicted: true, actual: false },
      { predicted: false, actual: true },
      { predicted: false, actual: false },
    ]);
    expect(c).toMatchObject({ tp: 1, fp: 1, fn: 1, tn: 1, precision: 0.5, recall: 0.5, falsePositiveRate: 0.5 });
  });
});
