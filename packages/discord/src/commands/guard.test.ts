import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getCampaignMeta: vi.fn() }));
vi.mock("@rainbot/db", () => db);

const { requireDmOfCampaign } = await import("./guard.ts");

type GuardInteraction = Parameters<typeof requireDmOfCampaign>[0];

function fakeInteraction() {
  return { guildId: "guild-1", user: { id: "player-1" }, reply: vi.fn(async () => {}) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("requireDmOfCampaign", () => {
  it("privately rejects a campaign from another server", async () => {
    db.getCampaignMeta.mockResolvedValue({ guildId: "guild-2", dmId: "player-1" });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(interaction as unknown as GuardInteraction, "c-1");

    expect(meta).toBeNull();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "That campaign does not exist in this server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("privately rejects a caller who isn't the DM", async () => {
    db.getCampaignMeta.mockResolvedValue({ guildId: "guild-1", dmId: "dm-1" });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(interaction as unknown as GuardInteraction, "c-1");

    expect(meta).toBeNull();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Only the campaign's DM can manage players.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("returns the campaign for its DM without replying", async () => {
    db.getCampaignMeta.mockResolvedValue({ guildId: "guild-1", dmId: "player-1" });
    const interaction = fakeInteraction();

    const meta = await requireDmOfCampaign(interaction as unknown as GuardInteraction, "c-1");

    expect(meta).toEqual({ guildId: "guild-1", dmId: "player-1" });
    expect(interaction.reply).not.toHaveBeenCalled();
  });
});
