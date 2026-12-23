import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import WorldChanges from "./WorldChanges.svelte";

function text(tooLate: boolean): string {
  const { body } = render(WorldChanges, {
    props: {
      changes: { status: "skipped", report: null, pages: [], tooLate },
      campaignId: "c1",
      sessionId: "s1",
    },
  });
  return body.replace(/<[^>]*>/g, "").trim();
}

describe("World changes of a session the world skipped", () => {
  it("says it had no notes", () => {
    expect(text(false)).toBe("This session had no notes for Libby to update the world from.");
  });

  it("says it is too late once it has notes and a later session is in the world", () => {
    expect(text(true)).toBe(
      "Libby had no notes for this session when a later one was added to the world, so she can't add it any more. This session's recap and transcript are safe.",
    );
  });
});
