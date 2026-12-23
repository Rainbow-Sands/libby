import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// /add-player, /remove-player, /reminder and /link-campaign are visible to every
// member of a server, so their handlers are what keep them DM-only. A player
// who runs one gets a private refusal that names the rule.

const db = vi.hoisted(() => ({
  getCampaignMeta: vi.fn(),
  isAdmin: vi.fn(async (_userId: string) => false),
  getCampaignCreation: vi.fn(),
  getUnlinkedCampaignsForDm: vi.fn(),
  linkCampaignToGuild: vi.fn(),
  addCampaignMember: vi.fn(),
  removeCampaignMember: vi.fn(),
  setCampaignReminderChannel: vi.fn(),
}));
vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  // The real rule, so these tests check who it lets in.
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("../env.ts", () => ({
  WEB_URL: "https://libby.example",
  ADMIN_DISCORD_IDS: new Set(),
}));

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
  db.isAdmin.mockImplementation(async () => false);
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "Curse of Strahd",
    dmId: "dm-1",
  });
});

describe("DM-only commands run by a player", () => {
  it.each([
    ["add-player", addPlayer.handler, "Libby only lets the DM of **Curse of Strahd** add players."],
    [
      "remove-player",
      removePlayer.handler,
      "Libby only lets the DM of **Curse of Strahd** remove players.",
    ],
    [
      "reminder",
      reminder.handler,
      "Libby only lets the DM of **Curse of Strahd** set session reminders.",
    ],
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
    // What each person is told about running their own is in link-campaign.test.ts.
    db.getCampaignCreation.mockResolvedValue({
      allowed: false,
      refusal: { reason: "not_subscribed", action: "subscribe" },
      hasDmAccess: false,
      billingEnabled: false,
      trial: { limit: 0, used: 0, remaining: 0 },
    });
    const interaction = fakeCommand("player-1");

    await linkCampaign.handler(interaction as unknown as HandlerArg);

    expect(db.getUnlinkedCampaignsForDm).toHaveBeenCalledWith("player-1");
    expect(db.linkCampaignToGuild).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content:
        "Only a campaign's DM can link it, and you have no campaigns waiting to be linked. " +
        "Libby is only taking on a few Dungeon Masters for now.",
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

  // The same rule as the web app's campaign pages: a site admin manages any
  // campaign, from Libby's own records, whatever their Discord permissions.
  it("/add-player works for a site admin who isn't the DM", async () => {
    db.isAdmin.mockImplementation(async (userId: string) => userId === "admin-1");
    const interaction = fakeCommand("admin-1");

    await addPlayer.handler(interaction as unknown as HandlerArg);

    expect(db.addCampaignMember).toHaveBeenCalledOnce();
  });

  it("/remove-player works for a site admin who isn't the DM", async () => {
    db.isAdmin.mockImplementation(async (userId: string) => userId === "admin-1");
    db.removeCampaignMember.mockResolvedValue(true);
    const interaction = fakeCommand("admin-1");

    await removePlayer.handler(interaction as unknown as HandlerArg);

    expect(db.removeCampaignMember).toHaveBeenCalledWith(CAMPAIGN, "222");
  });

  it("/reminder works for a site admin who isn't the DM", async () => {
    db.isAdmin.mockImplementation(async (userId: string) => userId === "admin-1");
    db.setCampaignReminderChannel.mockResolvedValue(undefined);
    const interaction = fakeCommand("admin-1");

    await reminder.handler(interaction as unknown as HandlerArg);

    expect(db.setCampaignReminderChannel).toHaveBeenCalledOnce();
  });

  it("/add-player still works for the campaign's DM", async () => {
    const interaction = fakeCommand("dm-1");

    await addPlayer.handler(interaction as unknown as HandlerArg);

    expect(db.addCampaignMember).toHaveBeenCalledOnce();
    expect(interaction.reply).toHaveBeenCalledWith("Added <@222> to the campaign as **Ireena**.");
  });
});
