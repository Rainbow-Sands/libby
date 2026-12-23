import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import WorldChanges from "./WorldChanges.svelte";

const BOTH = { hasRecap: true, hasTranscript: true };
const NEITHER = { hasRecap: false, hasTranscript: false };

function text(
  status: "skipped" | null,
  tooLate: boolean,
  props: {
    kept?: typeof BOTH;
    hasNotes?: boolean;
    sessionDone?: boolean;
    sessionFailed?: boolean;
    withheld?: { voices: number; rewriting: boolean };
  } = {},
): string {
  const { hasNotes = true, ...rest } = props;
  const { body } = render(WorldChanges, {
    props: {
      changes: { status, report: null, pages: [], tooLate, hasNotes },
      campaignId: "c1",
      sessionId: "s1",
      kept: BOTH,
      sessionDone: true,
      ...rest,
    },
  });
  return body.replace(/<[^>]*>/g, "").trim();
}

const withheld = (voices: number, rewriting = false) => ({ withheld: { voices, rewriting } });

describe("World changes of a session the world doesn't have", () => {
  it("says it had no notes, or that the world went past it", () => {
    expect(text("skipped", false)).toBe(
      "This session had no notes for Libby to update the world from.",
    );
    expect(text("skipped", true)).toBe(
      "A later session is already in the world, and Libby adds sessions in order, so she can't add this one any more. This session's recap and transcript are safe.",
    );
  });

  it("says when its notes may hold what a voice left out said", () => {
    expect(text("skipped", false, withheld(1))).toBe(
      "Libby hasn't added this session to the world. A voice was left out in Who's who, and she couldn't finish a recap that leaves it out.",
    );
    expect(text("skipped", false, withheld(2))).toBe(
      "Libby hasn't added this session to the world. Some voices were left out in Who's who, and she couldn't finish a recap that leaves them out.",
    );
    // Not known whether one was left out since.
    expect(text("skipped", false, withheld(0))).toBe(
      "Libby won't add this session to the world until its recap is rewritten.",
    );
    expect(text("skipped", false, { ...withheld(0), kept: NEITHER })).toBe(
      "Libby won't add this session to the world until its recap is written.",
    );
    expect(text("skipped", false, withheld(1, true))).toBe(
      "The world has not been updated from this session yet.",
    );
    // The notes went with the last voice.
    expect(text("skipped", false, { ...withheld(2), hasNotes: false })).toMatch(/had no notes/);
    expect(text("skipped", true, withheld(1))).toMatch(/^A later session is already in the world/);
  });

  it("says it isn't in the world yet, or that it was finished too late", () => {
    expect(text(null, false)).toBe("The world has not been updated from this session yet.");
    expect(text(null, true)).toBe(
      "A later session was added to the world before Libby finished this one, so she can't add it any more. This session's recap and transcript are safe.",
    );
  });

  it("says of a session without notes that the world went past it", () => {
    // Nobody spoke, or everyone is left out: the same as one the world skipped.
    expect(text(null, true, { hasNotes: false, kept: NEITHER })).toBe(
      "This session had no notes for Libby to update the world from.",
    );
    // A failed session being run again.
    const passed =
      "A later session is already in the world, and Libby adds sessions in order, so she can't add this one any more.";
    const running = { hasNotes: false, sessionDone: false };
    expect(text(null, true, { ...running, kept: { ...NEITHER, hasTranscript: true } })).toBe(
      `${passed} This session's transcript is safe.`,
    );
    expect(text(null, true, { ...running, kept: NEITHER })).toBe(passed);
    expect(text(null, true, { ...running, kept: NEITHER, sessionFailed: true })).toBe(
      "Libby couldn't finish this session, so it hasn't changed the world.",
    );
  });

  it("calls nothing safe that the session doesn't have", () => {
    expect(text("skipped", true, { kept: NEITHER })).toMatch(/can't add this one any more\.$/);
    expect(text(null, true, { kept: NEITHER })).toMatch(/can't add it any more\.$/);
  });
});
