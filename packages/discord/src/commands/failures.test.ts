import { EventEmitter } from "node:events";
import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

// What each command tells the caller when the database fails. A failed write
// gets the command's own private reply; a failed read before any reply
// escapes the handler, and runCommand answers it with the fallback reply on
// whichever response is still open.

const db = vi.hoisted(() => ({
  addCampaignMember: vi.fn(),
  removeCampaignMember: vi.fn(),
  getCampaignMeta: vi.fn(),
  getCampaignReminder: vi.fn(),
  isAdmin: vi.fn(async (_userId: string) => false),
  getCampaignAccess: vi.fn(),
  getCampaignRoleHolders: vi.fn(),
  getCampaignRemindersForChannel: vi.fn(),
  getCampaignsForGuild: vi.fn(),
  getCampaignDmState: vi.fn(),
  getUnlinkedCampaignsForDm: vi.fn(),
  getRecoverableSessionsForGuild: vi.fn(async () => []),
  RecordingAlreadyOpenError: class extends Error {},
  RecordingIdUsedError: class extends Error {},
  isRecordingOpen: vi.fn(async () => false),
  isDatabaseUnreachable: () => false,
  linkCampaignToGuild: vi.fn(),
  setCampaignReminderChannel: vi.fn(),
  skipCampaignRecapper: vi.fn(),
}));
const worker = vi.hoisted(() => ({ startRecordingSession: vi.fn() }));
vi.mock("../clip-folder.ts", () => ({ nameRecordingsDisk: () => "disk-1" }));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));
const failedStart = vi.hoisted(() => ({
  closeFailedStart: vi.fn(),
  forgetFailedStart: vi.fn(),
  noteFailedStart: vi.fn(),
  retryFailedStarts: vi.fn(),
}));

vi.mock("@rainbot/db", async (importOriginal) => ({
  ...db,
  // The real rule, so these tests check who it lets in.
  canManageCampaign: (await importOriginal<typeof import("@rainbot/db")>()).canManageCampaign,
}));
vi.mock("@rainbot/worker", () => worker);
vi.mock("../session.ts", () => session);
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example/" }));
vi.mock("../failed-start.ts", () => failedStart);

const { runCommand } = await import("../interaction-errors.ts");
const { addPlayer } = await import("./add-player.ts");
const { removePlayer } = await import("./remove-player.ts");
const { reminder } = await import("./reminder.ts");
const { linkCampaign } = await import("./link-campaign.ts");
const { skipRecapper } = await import("./skip-recapper.ts");
const { start } = await import("./start.ts");
const { setActiveSession } = await import("../recording.ts");

const CAMPAIGN = "3f2c1a7e-9b1d-4c3e-8f2a-1b2c3d4e5f60";
const FALLBACK =
  "Libby ran into a problem with that command and is looking into it. Please try it again in a moment.";

type Handler = (interaction: any) => Promise<unknown>;

// An interaction that tracks whether it was answered, as discord.js does, so
// runCommand picks the response a real one would.
function fakeInteraction(commandName: string, userId = "dm-1") {
  const strings: Record<string, string> = {
    campaign: CAMPAIGN,
    player: "<@222>",
    character: "Ireena",
  };
  const guild = {
    id: "guild-1",
    name: "The Table",
    voiceStates: { cache: new Map([[userId, { channelId: "voice-1" }]]) },
    channels: { cache: new Map<string, unknown>() },
  };
  const members = new Map([[userId, { user: { bot: false } }]]);
  guild.channels.cache.set("voice-1", { id: "voice-1", name: "Tavern", guild, members });
  const interaction = {
    commandName,
    guildId: "guild-1",
    guild,
    channelId: "channel-1",
    channel: { name: "game" },
    client: new EventEmitter(),
    user: { id: userId },
    deferred: false,
    replied: false,
    options: {
      getString: (name: string) => strings[name],
      getUser: () => ({ id: "222", username: "bob" }),
    },
    reply: vi.fn(async (_options: unknown) => {
      interaction.replied = true;
    }),
    deferReply: vi.fn(async (_options: unknown) => {
      interaction.deferred = true;
    }),
    editReply: vi.fn(async (_options: unknown) => {}),
    followUp: vi.fn(async (_options: unknown) => {}),
    deleteReply: vi.fn(async () => {}),
  };
  return interaction;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  db.getCampaignMeta.mockResolvedValue({
    guildId: "guild-1",
    name: "Curse of Strahd",
    dmId: "dm-1",
  });
  db.getCampaignAccess.mockResolvedValue({ isMember: true });
  db.getCampaignRoleHolders.mockResolvedValue({ memberIds: ["dm-1"], adminIds: [] });
  db.getUnlinkedCampaignsForDm.mockResolvedValue([{ id: CAMPAIGN, name: "Curse of Strahd" }]);
  db.getCampaignsForGuild.mockResolvedValue([{ id: CAMPAIGN, name: "The Sunken Library" }]);
  // The DM is paid up; pauses and the trial are covered in start.test.ts.
  db.getCampaignDmState.mockResolvedValue({ canRun: true, onTrial: false });
  worker.startRecordingSession.mockResolvedValue("run-1");
});

describe("a failed database write", () => {
  it.each([
    [
      "add-player",
      addPlayer.handler,
      () => db.addCampaignMember.mockRejectedValue(new Error("db down")),
      "Libby couldn't add the player and is looking into it. Try `/add-player` again in a moment.",
    ],
    [
      "remove-player",
      removePlayer.handler,
      () => db.removeCampaignMember.mockRejectedValue(new Error("db down")),
      "Libby couldn't remove the player and is looking into it. Try `/remove-player` again in a moment.",
    ],
    [
      "reminder",
      reminder.handler,
      () => db.setCampaignReminderChannel.mockRejectedValue(new Error("db down")),
      "Libby couldn't save this channel for reminders and is looking into it. Try `/reminder` again in a moment.",
    ],
    [
      "link-campaign",
      linkCampaign.handler,
      () => db.linkCampaignToGuild.mockRejectedValue(new Error("db down")),
      "Libby couldn't link the campaign and is looking into it. Try `/link-campaign` again in a moment.",
    ],
  ])("/%s answers privately with what to do", async (name, handler, fail, content) => {
    fail();
    const interaction = fakeInteraction(name);

    await runCommand(interaction, handler as Handler);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content,
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});

describe("a failed database call before the reply", () => {
  it.each([
    ["add-player", addPlayer.handler, () => db.getCampaignMeta],
    ["remove-player", removePlayer.handler, () => db.getCampaignMeta],
    ["reminder", reminder.handler, () => db.getCampaignMeta],
    ["link-campaign", linkCampaign.handler, () => db.getUnlinkedCampaignsForDm],
  ])("/%s gets the private fallback reply", async (name, handler, query) => {
    query().mockRejectedValue(new Error("db down"));
    const interaction = fakeInteraction(name);

    await expect(runCommand(interaction, handler as Handler)).resolves.toBeUndefined();

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: FALLBACK,
      flags: MessageFlags.Ephemeral,
    });
    expect(db.addCampaignMember).not.toHaveBeenCalled();
    expect(db.removeCampaignMember).not.toHaveBeenCalled();
    expect(db.setCampaignReminderChannel).not.toHaveBeenCalled();
    expect(db.skipCampaignRecapper).not.toHaveBeenCalled();
    expect(db.linkCampaignToGuild).not.toHaveBeenCalled();
  });

  it.each([
    ["the membership check", () => db.getCampaignAccess],
    ["the channel lookup", () => db.getCampaignRemindersForChannel],
  ])("/skip-recapper fills in its deferred reply when %s fails", async (step, query) => {
    query().mockRejectedValue(new Error("db down"));
    const interaction = fakeInteraction("skip-recapper");
    if (step === "the channel lookup") {
      interaction.options.getString = () => undefined as unknown as string;
    }

    await runCommand(interaction, skipRecapper.handler as Handler);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: FALLBACK });
    expect(db.skipCampaignRecapper).not.toHaveBeenCalled();
  });

  it.each([
    ["loading the server's campaigns", () => db.getCampaignsForGuild],
    ["opening the session", () => worker.startRecordingSession],
  ])("/start fills in its deferred reply when %s fails", async (_step, query) => {
    query().mockRejectedValue(new Error("db down"));
    const interaction = fakeInteraction("start");

    await runCommand(interaction, start.handler as Handler);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledExactlyOnceWith({ content: FALLBACK });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).not.toHaveBeenCalled();
  });
});

describe("/start when joining voice fails", () => {
  it("reports the join failure and hands the session over to be closed", async () => {
    const joinFailure = new Error("could not join");
    session.attachRecordingSession.mockImplementation(() => {
      throw joinFailure;
    });
    await expect(start.handler(fakeInteraction("start") as never)).rejects.toBe(joinFailure);

    const { id, runId } = worker.startRecordingSession.mock.calls[0][0];
    expect(failedStart.closeFailedStart).toHaveBeenCalledExactlyOnceWith({
      guildId: "guild-1",
      sessionId: id,
      runId,
      sessionDir: expect.stringContaining(id),
    });

    // Through the router the caller gets the fallback in the deferred reply.
    const routed = fakeInteraction("start");
    await runCommand(routed, start.handler as Handler);
    expect(routed.editReply).toHaveBeenCalledExactlyOnceWith({ content: FALLBACK });
  });
});

describe("/start validation", () => {
  it("refuses privately while Libby is recording", async () => {
    setActiveSession("guild-1", {
      sessionId: "live",
      inVoice: true,
      isWaiting: () => false,
      control: { record: () => null },
    } as never);
    const interaction = fakeInteraction("start");

    await start.handler(interaction as never);

    expect(interaction.editReply).toHaveBeenCalledWith({
      content:
        "A recording has already started in this server. To record something else, use `/stop` first.",
      allowedMentions: { parse: [] },
    });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
    setActiveSession("guild-1", null);
  });

  it("refuses privately when the caller isn't in a voice channel", async () => {
    const interaction = fakeInteraction("start");
    interaction.guild.voiceStates.cache.clear();

    await start.handler(interaction as never);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "You must be in a voice channel to use this command.",
      flags: MessageFlags.Ephemeral,
    });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("asks the caller to rejoin when their voice channel can't be found", async () => {
    const interaction = fakeInteraction("start");
    interaction.guild.channels.cache.clear();

    await start.handler(interaction as never);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "Libby couldn't find your voice channel. Rejoin it and try `/start` again.",
      flags: MessageFlags.Ephemeral,
    });
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });
});

describe("successful replies after the database", () => {
  it("/link-campaign says privately that a campaign is already linked", async () => {
    db.linkCampaignToGuild.mockResolvedValue("already-linked");
    const interaction = fakeInteraction("link-campaign");

    await linkCampaign.handler(interaction as never);

    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "That campaign is already linked to a server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/link-campaign links the DM's campaign to this server", async () => {
    db.linkCampaignToGuild.mockResolvedValue("linked");
    const interaction = fakeInteraction("link-campaign");

    await linkCampaign.handler(interaction as never);

    expect(db.linkCampaignToGuild).toHaveBeenCalledWith(CAMPAIGN, "dm-1", {
      id: "guild-1",
      name: "The Table",
    });
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content:
        "Linked **Curse of Strahd** to this server. Use `/start` to record a session and `/reminder` to post session reminders here.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/reminder saves the channel before replying with the schedule link", async () => {
    const order: string[] = [];
    db.setCampaignReminderChannel.mockImplementation(async () => {
      order.push("saved");
    });
    const interaction = fakeInteraction("reminder");
    interaction.reply.mockImplementation(async () => {
      order.push("replied");
    });

    await reminder.handler(interaction as never);

    expect(order).toEqual(["saved", "replied"]);
    expect(db.setCampaignReminderChannel).toHaveBeenCalledWith({
      campaignId: CAMPAIGN,
      channelId: "channel-1",
      channelName: "game",
    });
    const [[reply]] = interaction.reply.mock.calls as unknown as [[any]];
    expect(reply.flags).toBe(MessageFlags.Ephemeral);
    expect(JSON.stringify(reply.components)).toContain(
      `https://libby.example/campaigns/${CAMPAIGN}/schedule`,
    );
  });

  it("/remove-player says privately when the user isn't a player", async () => {
    db.removeCampaignMember.mockResolvedValue(false);
    const interaction = fakeInteraction("remove-player");

    await removePlayer.handler(interaction as never);

    expect(db.removeCampaignMember).toHaveBeenCalledWith(CAMPAIGN, "222");
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "That user isn't a player in this campaign.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("/add-player refuses privately to add the DM as a player", async () => {
    const interaction = fakeInteraction("add-player");
    interaction.options.getUser = () => ({ id: "dm-1", username: "dm" });

    await addPlayer.handler(interaction as never);

    expect(db.addCampaignMember).not.toHaveBeenCalled();
    expect(interaction.reply).toHaveBeenCalledExactlyOnceWith({
      content: "The DM is already part of the campaign.",
      flags: MessageFlags.Ephemeral,
    });
  });
});
