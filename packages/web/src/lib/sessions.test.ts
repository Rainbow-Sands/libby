import { AI_WAIT_REASONS } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import { hasRecordedSession, sessionWaitNotice } from "./sessions.ts";

describe("sessionWaitNotice", () => {
  it("says what Libby is waiting for and that Libby carries on by itself", () => {
    expect(sessionWaitNotice("transcription_no_model", "transcribing")).toBe(
      "Libby can't transcribe this session yet: no transcription model is set up. Libby will pick it back up as soon as one is.",
    );
    for (const reason of AI_WAIT_REASONS) {
      const notice = sessionWaitNotice(reason, "transcribing");
      expect(notice).toMatch(/^Libby can't .* Libby will .*pick (it|this) back up as soon as/);
      expect(notice).not.toMatch(/retry|try again/i);
      expect(notice).not.toMatch(/admin|contact/i);
    }
  });

  it("says Libby keeps trying a service it can't reach", () => {
    expect(sessionWaitNotice("transcription_unreachable", "transcribing")).toBe(
      "Libby can't reach the transcription service right now. Libby will keep trying and pick this back up as soon as it answers.",
    );
    expect(sessionWaitNotice("recaps_unreachable", "summarizing")).toContain("writes recaps");
    expect(sessionWaitNotice("recaps_unreachable", "done")).toContain("adds sessions to the world");
  });

  it("speaks of the world for a finished session", () => {
    expect(sessionWaitNotice("recaps_no_model", "done")).toContain("add this session to the world");
    expect(sessionWaitNotice("recaps_no_model", "summarizing")).toContain("recap");
  });
});

describe("hasRecordedSession", () => {
  it("doesn't count a campaign whose only sessions failed", () => {
    expect(hasRecordedSession([])).toBe(false);
    expect(hasRecordedSession([{ status: "failed" }])).toBe(false);
    expect(hasRecordedSession([{ status: "failed" }, { status: "failed" }])).toBe(false);
  });

  it("counts a finished session, or one still in progress", () => {
    for (const status of ["recording", "closing", "transcribing", "summarizing", "done"] as const) {
      expect(hasRecordedSession([{ status: "failed" }, { status }])).toBe(true);
    }
  });
});
