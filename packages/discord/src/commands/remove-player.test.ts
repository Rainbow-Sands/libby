import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getCampaignsForGuild: vi.fn(),
  getCampaignMeta: vi.fn(),
  isAdmin: vi.fn(async (_userId: string) => false),
  getCampaignCast: vi.fn(),
  removeCampaignMember: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  // The real rule, so these tests check who it lets in.
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));

const { removePlayer } = await import("./remove-player.ts");
const { NO_CAMPAIGN_VALUE } = await import("./autocomplete.ts");

type AutocompleteArg = Parameters<typeof removePlayer.autocomplete>[0];
type HandlerArg = Parameters<typeof removePlayer.handler>[0];

const CAMPAIGN = "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60";

function fakeAutocomplete(focused: { name: string; value: string }, campaign: string | null) {
  return {
    guildId: "guild-1",
    user: { id: "dm-1" },
    options: {
      getFocused: (full?: boolean) => (full ? focused : focused.value),
      getString: () => campaign,
    },
    respond: vi.fn(async () => {}),
  };
}

function fakeCommand(campaign: string, player: string) {
  const values: Record<string, string> = { campaign, player };
  return {
    guildId: "guild-1",
    user: { id: "dm-1" },
    options: { getString: (name: string) => values[name] },
    reply: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "Curse of Strahd",
    dmId: "dm-1",
  });
  db.getCampaignCast.mockResolvedValue([
    { userId: "111", username: "alice", characterName: "Ireena" },
    { userId: "222", username: "bob", characterName: "Ismark" },
  ]);
});

describe("/remove-player autocomplete", () => {
  it("suggests the picked campaign's players", async () => {
    const interaction = fakeAutocomplete({ name: "player", value: "bob" }, CAMPAIGN);

    await removePlayer.autocomplete(interaction as unknown as AutocompleteArg);

    expect(interaction.respond).toHaveBeenCalledWith([{ name: "Ismark (bob)", value: "222" }]);
  });

  it("suggests nobody to a caller who isn't the campaign's DM", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "Curse of Strahd",
      dmId: "someone-else",
    });
    const interaction = fakeAutocomplete({ name: "player", value: "" }, CAMPAIGN);

    await removePlayer.autocomplete(interaction as unknown as AutocompleteArg);

    expect(interaction.respond).toHaveBeenCalledWith([]);
  });

  it("suggests the players to a site admin who isn't the campaign's DM", async () => {
    db.getCampaignMeta.mockResolvedValue({
      guildId: "guild-1",
      name: "Curse of Strahd",
      dmId: "someone-else",
    });
    db.isAdmin.mockResolvedValueOnce(true);
    const interaction = fakeAutocomplete({ name: "player", value: "bob" }, CAMPAIGN);

    await removePlayer.autocomplete(interaction as unknown as AutocompleteArg);

    expect(db.isAdmin).toHaveBeenCalledWith("dm-1");
    expect(interaction.respond).toHaveBeenCalledWith([{ name: "Ismark (bob)", value: "222" }]);
  });

  it("suggests nobody before a campaign is picked", async () => {
    const interaction = fakeAutocomplete({ name: "player", value: "" }, NO_CAMPAIGN_VALUE);

    await removePlayer.autocomplete(interaction as unknown as AutocompleteArg);

    expect(interaction.respond).toHaveBeenCalledWith([]);
    expect(db.getCampaignMeta).not.toHaveBeenCalled();
  });

  it("uses the campaign autocomplete for the campaign option", async () => {
    db.getCampaignsForGuild.mockResolvedValue([{ id: CAMPAIGN, name: "Curse of Strahd" }]);
    const interaction = fakeAutocomplete({ name: "campaign", value: "" }, null);

    await removePlayer.autocomplete(interaction as unknown as AutocompleteArg);

    expect(interaction.respond).toHaveBeenCalledWith([
      { name: "Curse of Strahd", value: CAMPAIGN },
    ]);
  });
});

describe("/remove-player", () => {
  it("removes the picked player", async () => {
    db.removeCampaignMember.mockResolvedValue(true);
    const interaction = fakeCommand(CAMPAIGN, "222");

    await removePlayer.handler(interaction as unknown as HandlerArg);

    expect(db.removeCampaignMember).toHaveBeenCalledWith(CAMPAIGN, "222");
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Removed <@222> from the campaign.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("accepts a typed mention", async () => {
    db.removeCampaignMember.mockResolvedValue(true);
    const interaction = fakeCommand(CAMPAIGN, "<@!222>");

    await removePlayer.handler(interaction as unknown as HandlerArg);

    expect(db.removeCampaignMember).toHaveBeenCalledWith(CAMPAIGN, "222");
  });

  it("answers the no-campaign hint without querying the campaign", async () => {
    const interaction = fakeCommand(NO_CAMPAIGN_VALUE, "222");

    await removePlayer.handler(interaction as unknown as HandlerArg);

    expect(db.getCampaignMeta).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledWith({
      content: "Pick a campaign linked to this server. To link one, run `/link-campaign`.",
      flags: MessageFlags.Ephemeral,
    });
  });
});
