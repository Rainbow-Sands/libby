import { AI_WAIT_REASONS } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import { sessionWaitNotice } from "./sessions.ts";

describe("sessionWaitNotice", () => {
  it("says what Libby is waiting for and that Libby carries on by itself", () => {
    expect(sessionWaitNotice("transcription_no_model", "transcribing")).toBe(
      "Libby can't transcribe this session yet: no transcription model is set up. Libby will pick it back up as soon as one is.",
    );
    for (const reason of AI_WAIT_REASONS) {
      const notice = sessionWaitNotice(reason, "transcribing");
      expect(notice).toMatch(/^Libby can't .* Libby will pick it back up as soon as/);
      expect(notice).not.toMatch(/admin|contact/i);
    }
  });

  it("speaks of the world for a finished session", () => {
    expect(sessionWaitNotice("recaps_no_model", "done")).toContain("add this session to the world");
    expect(sessionWaitNotice("recaps_no_model", "summarizing")).toContain("recap");
  });
});
