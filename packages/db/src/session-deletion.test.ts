import { describe, expect, test } from "vitest";
import { sessionDeletionRefusal, type SessionDeletionState } from "./session-deletion.ts";

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";

function state(overrides: Partial<SessionDeletionState> = {}): SessionDeletionState {
  return {
    campaignId: CAMPAIGN,
    status: "failed",
    activeRunId: null,
    worldRevisions: 0,
    worldPagesCreated: 0,
    worldMoments: 0,
    worldRecapLinks: 0,
    undoableEdits: 0,
    ...overrides,
  };
}

describe("sessionDeletionRefusal", () => {
  test("a failed or finished session that never reached the world can be deleted", () => {
    expect(sessionDeletionRefusal(state(), CAMPAIGN)).toBeNull();
    expect(sessionDeletionRefusal(state({ status: "done" }), CAMPAIGN)).toBeNull();
  });

  test("a missing session, or one from another campaign, is not found", () => {
    expect(sessionDeletionRefusal(undefined, CAMPAIGN)?.status).toBe(404);
    expect(sessionDeletionRefusal(state({ campaignId: "other" }), CAMPAIGN)?.status).toBe(404);
  });

  test("a session still recording or processing is refused", () => {
    for (const status of ["recording", "closing"] as const) {
      expect(sessionDeletionRefusal(state({ status }), CAMPAIGN)?.message).toMatch(/\/stop/);
    }
    for (const status of ["transcribing", "summarizing"] as const) {
      expect(sessionDeletionRefusal(state({ status }), CAMPAIGN)?.status).toBe(409);
    }
    // A regeneration in flight on a finished session.
    expect(
      sessionDeletionRefusal(state({ status: "done", activeRunId: "run-1" }), CAMPAIGN)?.status,
    ).toBe(409);
  });

  test("a session the world cites is refused, whatever cites it", () => {
    for (const key of [
      "worldRevisions",
      "worldPagesCreated",
      "worldMoments",
      "worldRecapLinks",
      "undoableEdits",
    ] as const) {
      const refusal = sessionDeletionRefusal(state({ status: "done", [key]: 1 }), CAMPAIGN);
      expect(refusal?.status, key).toBe(409);
      expect(refusal?.message, key).toMatch(/world pages/);
    }
  });
});
