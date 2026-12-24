import { describe, expect, it } from "vitest";
import type { AudioKept } from "@rainbot/db";
import { audioKeptNote, audioKeptSummary, keepsFor, keptUntil } from "./audio-kept.ts";
import { sessionWaitNotice, sessionWaitSummary } from "./sessions.ts";

const AHEAD: AudioKept = { days: 30, until: "2027-01-14", passed: false };
const PASSED: AudioKept = { ...AHEAD, passed: true };
// Still recording: there is no date yet.
const RECORDING: AudioKept = { days: 30, until: null, passed: false };

describe("how long audio is kept", () => {
  it("is the same day for every reader", () => {
    expect(keptUntil("2027-01-14")).toBe("January 14");
    expect(keptUntil("2027-01-14", "short")).toBe("Jan 14");
  });

  it("counts one day as a day", () => {
    expect(keepsFor(1)).toBe("1 day");
    expect(keepsFor(30)).toBe("30 days");
  });

  it("promises nothing once the date has passed, or before there is one", () => {
    expect(audioKeptNote(AHEAD)).toBe("She has all of its audio until January 14.");
    expect(audioKeptNote(PASSED)).toBe(
      "She keeps audio for 30 days, so some of this session's may be gone.",
    );
    expect(audioKeptNote(RECORDING)).toBeNull();
    expect(audioKeptSummary(PASSED)).toBe("Audio may be gone");
  });
});

describe("a session that waits, with a limit on audio", () => {
  it.each([
    [
      "waits for a subscription",
      "billing",
      "transcribing",
      AHEAD,
      "Libby will write the recap once a subscription is active for this campaign. She has all of its audio until January 14. After that some may be gone, and she can't write up what's missing.",
    ],
    [
      "has waited too long",
      "billing",
      "transcribing",
      PASSED,
      "Libby will write the recap once a subscription is active for this campaign. She keeps audio for 30 days, so some of this session's may be gone.",
    ],
    [
      "is in line",
      "billing_queued",
      "transcribing",
      AHEAD,
      "Libby is catching up on this campaign, oldest session first, and this one is in line. She has all of its audio until January 14.",
    ],
    [
      "still records",
      "billing",
      "recording",
      RECORDING,
      "Libby is recording as usual and will keep the audio for 30 days. If a subscription is active for this campaign by then, she'll write the transcript and recap.",
    ],
  ] as const)("says until when, when it %s", (_case, reason, status, kept, notice) => {
    expect(sessionWaitNotice(reason, status, kept)).toBe(notice);
  });

  it("adds the date to any other wait, and nothing without a limit", () => {
    const plain = sessionWaitNotice("storage_unreachable", "transcribing");
    expect(sessionWaitNotice("storage_unreachable", "transcribing", null)).toBe(plain);
    expect(sessionWaitNotice("storage_unreachable", "transcribing", AHEAD)).toBe(
      `${plain} She has all of its audio until January 14.`,
    );
  });

  it("says it in the campaign's list only of a session waiting for billing", () => {
    expect(sessionWaitSummary("billing", "transcribing", AHEAD)).toMatch(
      /\. Audio kept until Jan 14$/,
    );
    expect(sessionWaitSummary("billing", "recording", RECORDING)).toBe(
      "The recap needs an active subscription within 30 days",
    );
    expect(sessionWaitSummary("storage_unreachable", "transcribing", AHEAD)).toBe(
      sessionWaitSummary("storage_unreachable", "transcribing"),
    );
  });
});
