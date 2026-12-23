import { beforeEach, describe, expect, it, vi } from "vitest";

// The database and storage are replaced: this checks the delete action's role
// gate and confirmation, using the real requireCampaignManager over a fake
// campaign where "dm" is the DM, "player" a player and "admin" a site admin.
// The SQL behind deleteSession is not exercised here.
const store = vi.hoisted(() => ({
  deleted: [] as string[],
  refusal: null as null | { message: string; status: 404 | 409 },
  rolledBack: false,
  confirmed: [] as string[],
}));

vi.mock("$lib/server/billing", () => ({ billing: { sponsorshipsEnabled: true } }));
vi.mock("@rainbot/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@rainbot/db")>();
  return {
    SessionDeletionError: actual.SessionDeletionError,
    canManageCampaign: actual.canManageCampaign,
    getCampaignMeta: vi.fn(async () => ({ guildId: null, name: "The Drowned Coast", dmId: "dm" })),
    getCampaignAccess: vi.fn(async (_campaignId: string, userId: string) => {
      const isAdmin = userId === "admin";
      const isMember = userId === "dm" || userId === "player";
      return { isAdmin, isMember, canAccess: isAdmin || isMember };
    }),
  };
});
vi.mock("$lib/server/session-deletion", () => ({
  deleteSessionAndObjects: vi.fn(
    async (_campaignId: string, sessionId: string, _userId: string, confirmed: string[]) => {
      store.confirmed = confirmed;
      if (store.refusal) {
        const { SessionDeletionError } = await import("@rainbot/db");
        throw new SessionDeletionError(store.refusal.message, store.refusal.status);
      }
      store.deleted.push(sessionId);
      return { rolledBack: store.rolledBack };
    },
  ),
}));
vi.mock("$lib/server/world", () => ({ toWorldLinkPages: vi.fn() }));
vi.mock("@rainbot/worker", () => ({}));
vi.mock("@rainbot/storage", () => ({}));

const { actions } = await import("./+page.server.ts");

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";
const SESSION = "session-2";

async function remove(
  userId: string | null,
  confirm: string | null = "delete",
  edits: string[] = [],
) {
  const body = new FormData();
  if (confirm !== null) body.set("confirm", confirm);
  for (const edit of edits) body.append("edit", edit);
  try {
    const result = await actions.delete({
      params: { id: CAMPAIGN, sessionId: SESSION },
      locals: { user: userId ? { id: userId } : null },
      request: new Request("http://localhost/?/delete", { method: "POST", body }),
    } as unknown as Parameters<typeof actions.delete>[0]);
    // fail() returns an ActionFailure carrying the status.
    return { status: (result as { status?: number } | undefined)?.status ?? 200, result };
  } catch (err) {
    // error() and redirect() are thrown with their status.
    const thrown = err as { status: number; location?: string };
    return { status: thrown.status, location: thrown.location };
  }
}

beforeEach(() => {
  store.deleted.length = 0;
  store.refusal = null;
  store.rolledBack = false;
});

describe("deleting a session", () => {
  it("lets the campaign's DM delete, then returns to the campaign", async () => {
    const response = await remove("dm");
    expect(response).toMatchObject({ status: 303, location: `/campaigns/${CAMPAIGN}?deleted=1` });
    expect(store.deleted).toEqual([SESSION]);
  });

  it("passes on the Ask Libby changes the dialog listed", async () => {
    await remove("dm", "delete", ["edit-1", "edit-2"]);
    expect(store.confirmed).toEqual(["edit-1", "edit-2"]);
    await remove("dm");
    expect(store.confirmed).toEqual([]);
  });

  it("tells the campaign page when the world was rolled back", async () => {
    store.rolledBack = true;
    expect(await remove("dm")).toMatchObject({ location: `/campaigns/${CAMPAIGN}?deleted=world` });
  });

  it("lets a site admin who is not in the campaign delete", async () => {
    expect((await remove("admin")).status).toBe(303);
    expect(store.deleted).toEqual([SESSION]);
  });

  it("refuses players and signed-out visitors", async () => {
    expect((await remove("player")).status).toBe(403);
    expect((await remove("stranger")).status).toBe(403);
    expect((await remove(null)).status).toBe(401);
    expect(store.deleted).toEqual([]);
  });

  it("deletes nothing without the dialog's confirmation", async () => {
    expect((await remove("dm", null)).status).toBe(400);
    expect((await remove("dm", "yes")).status).toBe(400);
    expect(store.deleted).toEqual([]);
  });

  it("shows Libby's reason when the session can't go", async () => {
    store.refusal = {
      message: "Libby has already written this session into the world.",
      status: 409,
    };
    const response = await remove("dm");
    expect(response.status).toBe(409);
    expect(response.result).toMatchObject({ data: { message: store.refusal.message } });
  });

  it("is not found when the session is gone or in another campaign", async () => {
    store.refusal = { message: "missing", status: 404 };
    expect((await remove("dm")).status).toBe(404);
  });
});
