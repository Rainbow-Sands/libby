import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCampaignMeta: vi.fn(),
  isAdmin: vi.fn(async (_userId: string) => false),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  // The real rule, so these tests check who it lets in.
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { requireDmOfCampaign } = await import("./guard.ts");

type GuardInteraction = Parameters<typeof requireDmOfCampaign>[0];

const CAMPAIGN = "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60";

function fakeInteraction() {
  return { guildId: "guild-1", user: { id: "player-1" }, reply: vi.fn(async () => {}) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("requireDmOfCampaign", () => {
  it("privately rejects a campaign from another server", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-2",
      name: "Curse of Strahd",
      dmId: "player-1",
    });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      CAMPAIGN,
      "add players",
    );

    expect(meta).toBeNull();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "That campaign does not exist in this server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("privately rejects a caller who isn't the DM", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "Curse of Strahd",
      dmId: "dm-1",
    });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      CAMPAIGN,
      "add players",
    );

    expect(meta).toBeNull();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Libby only lets the DM of **Curse of Strahd** add players.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("returns the campaign for its DM without replying", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "Curse of Strahd",
      dmId: "player-1",
    });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      CAMPAIGN,
      "add players",
    );

    expect(meta).toEqual({ guildId: "guild-1", name: "Curse of Strahd", dmId: "player-1" });
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("returns the campaign for a site admin who isn't its DM", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "Curse of Strahd",
      dmId: "dm-1",
    });
    db.isAdmin.mockResolvedValueOnce(true);
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      CAMPAIGN,
      "add players",
    );

    expect(db.isAdmin).toHaveBeenCalledWith("player-1");
    expect(meta).toEqual({ guildId: "guild-1", name: "Curse of Strahd", dmId: "dm-1" });
    expect(interaction.reply).not.toHaveBeenCalled();
  });

  it("privately points the no-campaign hint at /link-campaign", async () => {
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      "no-linked-campaign",
      "add players",
    );

    expect(meta).toBeNull();
    expect(db.getCampaignMeta).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Pick a campaign linked to this server. To link one, run `/link-campaign`.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("privately rejects typed text that isn't a campaign without querying it", async () => {
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(
      interaction as unknown as GuardInteraction,
      "Curse of Strahd",
      "add players",
    );

    expect(meta).toBeNull();
    expect(db.getCampaignMeta).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "That campaign does not exist in this server.",
      flags: MessageFlags.Ephemeral,
    });
  });
});
