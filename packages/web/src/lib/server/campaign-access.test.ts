import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getCampaignMeta: vi.fn(), getCampaignAccess: vi.fn() }));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  // The real rule, the same one the Discord bot's DM commands check.
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { requireCampaignManager } = await import("./campaign-access");

const CAMPAIGN = "11111111-1111-4111-8111-111111111111";

function accessFor(isAdmin: boolean, isMember: boolean) {
  return { isAdmin, isMember, canAccess: isAdmin || isMember };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getCampaignMeta.mockResolvedValue({ guildId: "guild-1", name: "Strahd", dmId: "dm-1" });
});

describe("requireCampaignManager", () => {
  it("lets the campaign's DM in", async () => {
    db.getCampaignAccess.mockResolvedValue(accessFor(false, true));
    await expect(requireCampaignManager(CAMPAIGN, "dm-1")).resolves.toBeUndefined();
  });

  it("lets a site admin who isn't in the campaign in", async () => {
    db.getCampaignAccess.mockResolvedValue(accessFor(true, false));
    await expect(requireCampaignManager(CAMPAIGN, "admin-1")).resolves.toBeUndefined();
  });

  it("refuses a player with Libby's reason", async () => {
    db.getCampaignAccess.mockResolvedValue(accessFor(false, true));
    await expect(requireCampaignManager(CAMPAIGN, "player-1")).rejects.toMatchObject({
      status: 403,
      body: { message: "Libby only lets the campaign's DM manage it." },
    });
  });

  it("answers 404 for a campaign that doesn't exist", async () => {
    db.getCampaignMeta.mockResolvedValue(null);
    db.getCampaignAccess.mockResolvedValue(accessFor(true, false));
    await expect(requireCampaignManager(CAMPAIGN, "admin-1")).rejects.toMatchObject({
      status: 404,
    });
  });
});
