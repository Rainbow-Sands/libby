import { describe, expect, test } from "vitest";
import { sessionDeletionRefusal, type SessionDeletionFacts } from "./session-deletion.ts";

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";

function facts(overrides: Partial<SessionDeletionFacts> = {}): SessionDeletionFacts {
  return {
    campaignId: CAMPAIGN,
    status: "failed",
    activeRunId: null,
    waitsForBilling: false,
    worldWaitsForBilling: false,
    transcribed: false,
    hasRecap: false,
    worldUpdate: null,
    revisions: 0,
    pagesCreated: 0,
    pagesRevised: 0,
    charactersRevised: 0,
    moments: 0,
    recapLinks: 0,
    builtOnBy: null,
    worldJobPending: false,
    editsAfter: [],
    otherEditsCiting: 0,
    ...overrides,
  };
}

const inWorld = {
  status: "done" as const,
  worldUpdate: { status: "done" as const, pagesBefore: [] },
};

describe("sessionDeletionRefusal", () => {
  test("a failed session, or the newest one in the world, can be deleted", () => {
    expect(sessionDeletionRefusal(facts(), CAMPAIGN)).toBeNull();
    expect(sessionDeletionRefusal(facts({ ...inWorld, revisions: 3 }), CAMPAIGN)).toBeNull();
  });

  test("a missing session, or one from another campaign, is not found", () => {
    expect(sessionDeletionRefusal(undefined, CAMPAIGN)?.status).toBe(404);
    expect(sessionDeletionRefusal(facts({ campaignId: "other" }), CAMPAIGN)?.status).toBe(404);
  });

  test("a session still recording or processing is refused", () => {
    for (const status of ["recording", "closing"] as const) {
      expect(sessionDeletionRefusal(facts({ status }), CAMPAIGN)?.message).toMatch(/\/stop/);
    }
    for (const status of ["transcribing", "summarizing"] as const) {
      expect(sessionDeletionRefusal(facts({ status }), CAMPAIGN)?.status).toBe(409);
    }
    expect(
      sessionDeletionRefusal(facts({ status: "done", activeRunId: "run-1" }), CAMPAIGN)?.status,
    ).toBe(409);
  });

  test("a session waiting for billing can be deleted, but not while it records", () => {
    const waits = { activeRunId: "run-1", waitsForBilling: true };
    for (const status of ["detecting", "transcribing", "summarizing", "done"] as const) {
      expect(sessionDeletionRefusal(facts({ ...waits, status }), CAMPAIGN)).toBeNull();
    }
    expect(
      sessionDeletionRefusal(facts({ ...waits, status: "recording" }), CAMPAIGN)?.message,
    ).toMatch(/\/stop/);
  });

  test("a world update waiting for billing is not waited for, unless a job is at work", () => {
    const pending = {
      status: "done" as const,
      worldUpdate: { status: "pending" as const, pagesBefore: null },
      worldWaitsForBilling: true,
    };
    expect(sessionDeletionRefusal(facts(pending), CAMPAIGN)).toBeNull();
    expect(
      sessionDeletionRefusal(facts({ ...pending, worldJobPending: true }), CAMPAIGN)?.message,
    ).toMatch(/still writing this session/);
  });

  test("a world update still being written, or queued for a finished session, is waited for", () => {
    const pending = facts({
      status: "done",
      worldUpdate: { status: "pending", pagesBefore: null },
    });
    expect(sessionDeletionRefusal(pending, CAMPAIGN)?.message).toMatch(
      /still writing this session/,
    );
    const queued = facts({ status: "done", worldJobPending: true });
    expect(sessionDeletionRefusal(queued, CAMPAIGN)?.message).toMatch(/right now/);
    // A failed session is never written into the world, so a queued job is no reason to wait.
    expect(sessionDeletionRefusal(facts({ worldJobPending: true }), CAMPAIGN)).toBeNull();
  });

  test("an older session that a later one built on says which to delete first", () => {
    const refusal = sessionDeletionRefusal(
      facts({ ...inWorld, revisions: 2, builtOnBy: { number: 4, title: "The Hag of Gull Rock" } }),
      CAMPAIGN,
    );
    expect(refusal?.status).toBe(409);
    expect(refusal?.message).toContain("Session 4 · The Hag of Gull Rock");
    expect(refusal?.message).toMatch(/Delete the newer sessions first/);
  });

  test("a session that never reached the world can go even when later ones did", () => {
    expect(
      sessionDeletionRefusal(facts({ builtOnBy: { number: 3, title: null } }), CAMPAIGN),
    ).toBeNull();
  });

  test("an older Ask Libby change that names the session is refused", () => {
    expect(sessionDeletionRefusal(facts({ otherEditsCiting: 1 }), CAMPAIGN)?.status).toBe(409);
  });
});
