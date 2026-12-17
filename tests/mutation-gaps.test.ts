import { describe, expect, it } from "vitest";
import { isAcknowledgement, isClearYes, timeMismatch } from "../src/engine/confirm";

/**
 * Tests added after mutation testing (npm run test:mutation, 13 Dec): each one kills a code change that the earlier
 * tests didn't notice, so a real bug of that kind would now be caught too.
 */
const w = (start: string, end: string) => ({ windowStart: `2026-12-18T${start}`, windowEnd: `2026-12-18T${end}` });

describe("plain yes: the length limits are exact", () => {
  it("six allowed words is still a plain yes; seven is not", () => {
    expect(isClearYes("yes please go ahead book it")).toBe(true);
    expect(isClearYes("yes please go ahead book it thanks")).toBe(false);
  });
  it("punctuation inside the reply is read as spaces, not glued to words", () => {
    expect(isClearYes("yes,please")).toBe(true);
    expect(isClearYes("Yes!!  Book it.")).toBe(true);
  });
});

describe("acknowledgements ignore case, spaces and trailing punctuation", () => {
  for (const a of ["OK.", "  Okay! ", "Sounds  good", "HMM"]) it(JSON.stringify(a), () => expect(isAcknowledgement(a)).toBe(true));
  it("an acknowledgement with more in it isn't one", () => expect(isAcknowledgement("ok but make it friday")).toBe(false));
});

describe("time ranges in a reply", () => {
  it("'1-3pm' means 1pm to 3pm: the start shares the end's pm", () => {
    expect(timeMismatch(w("13:00", "15:00"), "yes 1-3pm")).toBeUndefined();
    expect(timeMismatch(w("01:00", "03:00"), "yes 1-3pm")).toBeDefined();
  });
  it("a range's end isn't read again as a single time", () => {
    expect(timeMismatch(w("09:00", "11:00"), "yes 9 to 11am friday")).toBeUndefined();
  });
  it("minutes count on both ends of a range", () => {
    expect(timeMismatch(w("13:30", "15:30"), "1:30 - 3:30pm is good")).toBeUndefined();
    expect(timeMismatch(w("13:00", "15:00"), "1:30 - 3:30pm is good")).toBeDefined();
    expect(timeMismatch(w("13:30", "15:00"), "1:30 - 3:30pm is good")).toBeDefined();
  });
  it("a wrong end time in a range is caught", () => {
    expect(timeMismatch(w("09:00", "11:00"), "yes 9-12")).toBeDefined();
  });
  it("hours that can't be clock times are ignored", () => {
    expect(timeMismatch(w("09:00", "11:00"), "yes, about 24:00 hours from now")).toBeUndefined();
    expect(timeMismatch(w("09:00", "11:00"), "yes 13 to 15 of them")).toBeUndefined();
  });
  it("a single time with minutes must match the minutes", () => {
    expect(timeMismatch(w("09:30", "11:30"), "yes 9:30am")).toBeUndefined();
    expect(timeMismatch(w("09:00", "11:00"), "yes 9:30am")).toBeDefined();
  });
  it("names the visit's time when it doesn't match", () => {
    expect(timeMismatch(w("13:00", "15:00"), "yes 11am")).toMatch(/1pm/);
    expect(timeMismatch(w("09:30", "11:30"), "yes 11am")).toMatch(/9:30am/);
  });
});
