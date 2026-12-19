import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminUserSummary, RevokeAdminResult } from "@rainbot/db";
import { resetAccess, resetAccessQueries, ADMIN } from "../../test/campaign-access.ts";
import { formRequest, outcome, routeEvent } from "../../test/route.ts";

// Removing site admin on Admin › Members. The rules themselves (not your own,
// never the last admin, one revoke wins a race) live in revokeAdmin and are
// tested against Postgres in @rainbot/db; this checks what the page and its
// action make of them, and the ADMIN_DISCORD_IDS notice.

const LISTED = "100000000000000001";
const UNLISTED = "100000000000000002";

vi.mock("$lib/server/env", () => ({ ADMIN_DISCORD_IDS: new Set([LISTED]) }));
vi.mock("$lib/server/billing", () => ({ billing: null }));

vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  const { accessQueries } = await import("../../test/campaign-access.ts");
  return {
    ...actual,
    ...accessQueries,
    listUsersForAdmin: vi.fn(async () => []),
    listAdminRoleChanges: vi.fn(async () => []),
    listRecentDmGrants: vi.fn(async () => []),
    revokeAdmin: vi.fn(async (): Promise<RevokeAdminResult> => "revoked"),
  };
});

const db = await import("@rainbot/db");
const page = await import("./+page.server.ts");

function member(id: string, isAdmin: boolean): AdminUserSummary {
  return {
    id,
    username: id,
    isAdmin,
    subscriptionStatus: "none",
    subscriptionRenewsAt: null,
    subscriptionCancelsAtPeriodEnd: false,
    dmFreeAccessSince: null,
    dmCreditUntil: null,
    trialUsed: 0,
    lastSeenAt: null,
    createdAt: new Date(0),
    dmCount: 0,
    playerCount: 0,
  };
}

function revoke(userId: string) {
  return outcome(() =>
    page.actions.revokeAdmin(
      routeEvent(page.actions.revokeAdmin, {
        user: ADMIN,
        url: "http://localhost/admin",
        request: formRequest({ userId }),
      }) as never,
    ),
  );
}

beforeEach(() => {
  resetAccess();
  resetAccessQueries();
  vi.clearAllMocks();
});

describe("the Members page", () => {
  it("marks members still listed in ADMIN_DISCORD_IDS", async () => {
    vi.mocked(db.listUsersForAdmin).mockResolvedValueOnce([
      member(ADMIN, true),
      member(LISTED, false),
      member(UNLISTED, true),
    ]);
    const result = await outcome(() =>
      page.load(routeEvent(page.load, { user: ADMIN, url: "http://localhost/admin" }) as never),
    );
    expect(result).toMatchObject({
      kind: "ok",
      value: {
        viewerId: ADMIN,
        users: [
          { id: ADMIN, listedInEnv: false },
          { id: LISTED, listedInEnv: true },
          { id: UNLISTED, listedInEnv: false },
        ],
      },
    });
  });
});

describe("removing admin", () => {
  it("removes it on the admin's behalf", async () => {
    expect(await revoke(UNLISTED)).toMatchObject({
      kind: "ok",
      value: { revoked: UNLISTED, stillListed: false },
    });
    expect(db.revokeAdmin).toHaveBeenCalledWith(ADMIN, UNLISTED);
  });

  it("says the removal lasts only until sign-in while ADMIN_DISCORD_IDS lists them", async () => {
    expect(await revoke(LISTED)).toMatchObject({
      kind: "ok",
      value: { revoked: LISTED, stillListed: true },
    });
  });

  it.each([
    ["self", 409, "Libby won't remove your own admin access. Another admin can."],
    ["last_admin", 409, "Libby needs at least one admin, so this one stays."],
    ["actor_not_admin", 403, "You're no longer an admin, so Libby didn't change anything."],
    ["not_found", 404, "That member no longer exists."],
  ] as const)("passes on a %s refusal", async (refusal, status, message) => {
    vi.mocked(db.revokeAdmin).mockResolvedValueOnce(refusal);
    expect(await revoke(UNLISTED)).toMatchObject({
      kind: "fail",
      status,
      data: { userId: UNLISTED, revokeError: message },
    });
  });
});
