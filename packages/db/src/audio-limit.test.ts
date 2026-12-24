import { describe, expect, it } from "vitest";
import { audioKept, audioLimitWarning, daysLeft, parseAudioKeepDays } from "./audio-limit.ts";

describe("AUDIO_KEEP_DAYS", () => {
  it.each([undefined, "", "  "])("is no limit when it is %j", (value) => {
    expect(parseAudioKeepDays(value)).toEqual({ days: null, problem: null });
  });

  it("is a whole number of days", () => {
    expect(parseAudioKeepDays("30")).toEqual({ days: 30, problem: null });
    expect(parseAudioKeepDays(" 8 ")).toEqual({ days: 8, problem: null });
  });

  it.each(["30 days", "0", "-3", "1.5", "1e3", "99999999"])(
    "acts as if %j weren't set",
    (value) => {
      expect(parseAudioKeepDays(value)).toEqual({
        days: null,
        problem: { kind: "invalid", value },
      });
    },
  );

  it("uses a limit too short for a reminder, and warns", () => {
    const { days, problem } = parseAudioKeepDays("7");
    expect(days).toBe(7);
    expect(audioLimitWarning(problem!).title).toBe("Audio is kept for only 7 days");
    const one = audioLimitWarning(parseAudioKeepDays("1").problem!);
    expect(one.title).toBe("Audio is kept for only 1 day");
    expect(one.text).toContain("wait longer than 1 day may lose");
  });
});

describe("the last day all of the audio is there", () => {
  it.each([
    ["2026-12-18T00:30:00Z", "2027-01-15"],
    ["2026-12-18T11:59:00Z", "2027-01-15"],
    ["2026-12-18T12:00:00Z", "2027-01-16"],
    ["2026-12-18T23:59:00Z", "2027-01-16"],
  ])("of audio saved at %s is %s, over everywhere before it goes", (saved, until) => {
    const from = new Date(saved);
    const goes = from.getTime() + 30 * 86_400_000;
    expect(audioKept(from, 30, from)).toEqual({ days: 30, until, passed: false });
    // The day ends last at UTC-12.
    const end = Date.parse(`${until}T23:59:59.999-12:00`);
    expect(end).toBeLessThan(goes);
    expect(goes - end).toBeLessThanOrEqual(86_400_000);
    expect(audioKept(from, 30, new Date(end))!.passed).toBe(false);
    expect(audioKept(from, 30, new Date(end + 1))!.passed).toBe(true);
    expect(daysLeft(from, 30, new Date(end + 1))).toBe(0);
  });

  it("is nothing without a limit, or without audio Libby still needs", () => {
    expect(audioKept(new Date(), null)).toBeNull();
    expect(audioKept(null, 30)).toBeNull();
  });
});
