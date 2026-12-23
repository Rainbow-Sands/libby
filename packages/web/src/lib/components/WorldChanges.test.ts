import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import WorldChanges from "./WorldChanges.svelte";

function text(status: "skipped" | null, tooLate: boolean): string {
  const { body } = render(WorldChanges, {
    props: {
      changes: { status, report: null, pages: [], tooLate },
      campaignId: "c1",
      sessionId: "s1",
    },
  });
  return body.replace(/<[^>]*>/g, "").trim();
}

describe("World changes of a session the world doesn't have", () => {
  it("says it had no notes, or that it got them too late", () => {
    expect(text("skipped", false)).toBe(
      "This session had no notes for Libby to update the world from.",
    );
    expect(text("skipped", true)).toBe(
      "Libby had no notes for this session when a later one was added to the world, so she can't add it any more. This session's recap and transcript are safe.",
    );
  });

  it("says it isn't in the world yet, or that it was finished too late", () => {
    expect(text(null, false)).toBe("The world has not been updated from this session yet.");
    expect(text(null, true)).toBe(
      "A later session was added to the world before Libby finished this one, so she can't add it any more. This session's recap and transcript are safe.",
    );
  });
});
