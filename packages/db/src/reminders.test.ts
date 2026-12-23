import { beforeEach, describe, expect, it, vi } from "vitest";

// A transaction stand-in: the FOR UPDATE select returns `stored`, and any write
// is recorded so the tests can check that a refused skip changes nothing.
const fake = vi.hoisted(() => {
  const state = { stored: undefined as Record<string, unknown> | undefined, writes: 0 };
  const selectChain = {
    from: () => selectChain,
    where: () => selectChain,
    orderBy: () => selectChain,
    limit: async () => [],
    for: async () => (state.stored ? [state.stored] : []),
  };
  const writeChain = {
    set: () => writeChain,
    where: async () => [],
  };
  const tx = {
    select: () => selectChain,
    update: () => {
      state.writes++;
      return writeChain;
    },
  };
  const db = { transaction: async (fn: (t: typeof tx) => unknown) => fn(tx) };
  return { state, db };
});
vi.mock("./client.ts", () => ({ db: fake.db }));

const { RECAP_DUTY_WINDOW_MS, isRecapAssignmentCurrent, skipCampaignRecapper } =
  await import("./reminders.ts");

const SESSION = new Date("2026-12-12T23:00:00Z");
const HOUR = 60 * 60 * 1000;
const at = (offsetMs: number) => new Date(SESSION.getTime() + offsetMs);

describe("isRecapAssignmentCurrent", () => {
  const assignment = { recapUserId: "priya", recapSessionAt: SESSION };

  it("is current from the reminder until the window after the start closes", () => {
    expect(RECAP_DUTY_WINDOW_MS).toBe(4 * HOUR);
    expect(isRecapAssignmentCurrent(assignment, at(-HOUR))).toBe(true);
    expect(isRecapAssignmentCurrent(assignment, at(0))).toBe(true);
    expect(isRecapAssignmentCurrent(assignment, at(RECAP_DUTY_WINDOW_MS - 1))).toBe(true);
  });

  it("is stale once the session is over", () => {
    expect(isRecapAssignmentCurrent(assignment, at(RECAP_DUTY_WINDOW_MS))).toBe(false);
    expect(isRecapAssignmentCurrent(assignment, at(6 * 24 * HOUR))).toBe(false);
  });

  it("is not current without a recapper or a session", () => {
    expect(isRecapAssignmentCurrent({ recapUserId: null, recapSessionAt: SESSION }, at(0))).toBe(
      false,
    );
    expect(isRecapAssignmentCurrent({ recapUserId: "priya", recapSessionAt: null }, at(0))).toBe(
      false,
    );
  });
});

describe("skipCampaignRecapper", () => {
  beforeEach(() => {
    fake.state.writes = 0;
    fake.state.stored = {
      recapUserId: "priya",
      recapSessionAt: SESSION,
      recapPreviousAt: null,
      recapSkippedUserIds: [],
    };
  });

  it("refuses to skip a recapper whose session is over, without touching the rotation", async () => {
    const result = await skipCampaignRecapper("campaign-1", at(3 * 24 * HOUR));

    expect(result).toEqual({ status: "session-over", recapSessionAt: SESSION });
    expect(fake.state.writes).toBe(0);
  });

  it("skips the recapper while the session is current", async () => {
    const result = await skipCampaignRecapper("campaign-1", at(-30 * 60 * 1000));

    expect(result).toEqual({ status: "skipped", skippedUserId: "priya", recapUserId: null });
    expect(fake.state.writes).toBeGreaterThan(0);
  });

  it("skips nobody else when the one it means is skipped already", async () => {
    const priya = { recapUserId: "priya", recapSessionAt: SESSION };
    // Also when nobody was left to take over.
    for (const recapUserId of ["omar", null]) {
      fake.state.stored = { ...fake.state.stored, recapUserId, recapSkippedUserIds: ["priya"] };
      expect(await skipCampaignRecapper("campaign-1", at(0), priya)).toEqual({
        status: "skipped",
        skippedUserId: "priya",
        recapUserId,
      });
    }
    expect(fake.state.writes).toBe(0);
  });

  it("skips whoever is on duty when the one it means was for another session", async () => {
    const earlier = { recapUserId: "omar", recapSessionAt: at(-7 * 24 * HOUR) };
    const result = await skipCampaignRecapper("campaign-1", at(0), earlier);
    expect(result).toMatchObject({ status: "skipped", skippedUserId: "priya" });
  });

  it("reports no recapper before anyone is assigned", async () => {
    fake.state.stored = undefined;

    expect(await skipCampaignRecapper("campaign-1", at(0))).toEqual({ status: "no-recapper" });
    expect(fake.state.writes).toBe(0);
  });
});
