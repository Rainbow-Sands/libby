import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /add-player, /remove-player, /reminder and /link-campaign are visible to every
// member of a server, so their handlers are what keep them DM-only. A player
// who runs one gets a private refusal that names the rule.

const db = vi.hoisted(() => ({
  getCampaignMeta: vi.fn(),
  getUnlinkedCampaignsForDm: vi.fn(),
  linkCampaignToGuild: vi.fn(),
  addCampaignMember: vi.fn(),
  removeCampaignMember: vi.fn(),
  setCampaignReminderChannel: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example" }));

const { addPlayer } = await import("./add-player.ts");
const { removePlayer } = await import("./remove-player.ts");
const { reminder } = await import("./reminder.ts");
const { linkCampaign } = await import("./link-campaign.ts");

type HandlerArg = Parameters<typeof addPlayer.handler>[0];

const CAMPAIGN = "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60";

function fakeCommand(userId: string) {
  const strings: Record<string, string> = {
    campaign: CAMPAIGN,
    player: "222",
    character: "Ireena",
  };
  return {
    guildId: "guild-1",
    guild: { name: "The Table" },
    channelId: "channel-1",
    channel: { name: "game" },
    user: { id: userId },
    options: {
      getString: (name: string) => strings[name],
      getUser: () => ({ id: "222", username: "bob" }),
    },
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
});

describe("DM-only commands run by a player", () => {
  it.each([
    ["add-player", addPlayer.handler, "Only the DM of **Curse of Strahd** can add players."],
    [
      "remove-player",
      removePlayer.handler,
      "Only the DM of **Curse of Strahd** can remove players.",
    ],
    ["reminder", reminder.handler, "Only the DM of **Curse of Strahd** can set session reminders."],
  ])("/%s privately refuses a player and changes nothing", async (_name, handler, content) => {
    const interaction = fakeCommand("player-1");

    await handler(interaction as unknown as HandlerArg);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content,
      flags: MessageFlags.Ephemeral,
    });
    expect(db.addCampaignMember).not.toHaveBeenCalled();
    expect(db.removeCampaignMember).not.toHaveBeenCalled();
    expect(db.setCampaignReminderChannel).not.toHaveBeenCalled();
  });

  it("/link-campaign privately tells a player only a campaign's DM can link it", async () => {
    db.getUnlinkedCampaignsForDm.mockResolvedValue([]);
    const interaction = fakeCommand("player-1");

    await linkCampaign.handler(interaction as unknown as HandlerArg);

    expect(db.getUnlinkedCampaignsForDm).toHaveBeenCalledWith("player-1");
    expect(db.linkCampaignToGuild).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content:
        "Only a campaign's DM can link it, and you have no campaigns waiting to be linked. " +
        "To run your own, create one at https://libby.example, then run this again.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/link-campaign privately refuses a campaign the caller doesn't run", async () => {
    db.getUnlinkedCampaignsForDm.mockResolvedValue([
      { id: "a1b2c3d4-0000-4000-8000-000000000000", name: "Tomb of Annihilation" },
    ]);
    const interaction = fakeCommand("dm-2");

    await linkCampaign.handler(interaction as unknown as HandlerArg);

    expect(db.linkCampaignToGuild).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content:
        "You can only link a campaign you run that isn't linked yet. Pick one from the list.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/link-campaign privately refuses when the database says the caller isn't the DM", async () => {
    db.getUnlinkedCampaignsForDm.mockResolvedValue([{ id: CAMPAIGN, name: "Curse of Strahd" }]);
    db.linkCampaignToGuild.mockResolvedValue("not-dm");
    const interaction = fakeCommand("dm-1");

    await linkCampaign.handler(interaction as unknown as HandlerArg);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "Only the campaign's DM can link it to a server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/add-player still works for the campaign's DM", async () => {
    const interaction = fakeCommand("dm-1");

    await addPlayer.handler(interaction as unknown as HandlerArg);

    expect(db.addCampaignMember).toHaveBeenCalledOnce();
    expect(interaction.reply).toHaveBeenCalledWith("Added <@222> to the campaign as **Ireena**.");
  });
});
