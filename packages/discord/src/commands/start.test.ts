import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  hasOpenRecordingForGuild: vi.fn(),
  getCampaignsForGuild: vi.fn(),
}));
const worker = vi.hoisted(() => ({
  startRecordingSession: vi.fn(),
  beginSessionShutdown: vi.fn(),
  finishSessionShutdown: vi.fn(),
}));
const session = vi.hoisted(() => ({ attachRecordingSession: vi.fn() }));

vi.mock("@rainbot/db", () => db);
vi.mock("@rainbot/worker", () => worker);
vi.mock("../session.ts", () => session);
vi.mock("./autocomplete.ts", () => ({ campaignAutocomplete: vi.fn() }));

const { start } = await import("./start.ts");

// Records the order of every Discord response and database call.
const calls: string[] = [];

function fakeInteraction() {
  const voiceChannel = { id: "voice-1", name: "Tavern" };
  return {
    guildId: "guild-1",
    channelId: "text-1",
    client: {},
    user: { id: "user-1" },
    options: { getString: () => "campaign-1" },
    guild: {
      voiceStates: { cache: new Map([["user-1", { channelId: "voice-1" }]]) },
      channels: { cache: new Map([["voice-1", voiceChannel]]) },
    },
    commandName: "start",
    deferReply: vi.fn(async () => {
      calls.push("deferReply");
    }),
    reply: vi.fn(async (content: unknown) => {
      calls.push(`reply:${String(content)}`);
    }),
    editReply: vi.fn(async (content: unknown) => {
      calls.push(`editReply:${String(content)}`);
    }),
    followUp: vi.fn(async (options: { content: string }) => {
      calls.push(`followUp:${options.content}`);
    }),
    deleteReply: vi.fn(async () => {
      calls.push("deleteReply");
    }),
  };
}

type StartInteraction = Parameters<typeof start.handler>[0];

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
  db.hasOpenRecordingForGuild.mockImplementation(async () => {
    calls.push("hasOpenRecordingForGuild");
    return false;
  });
  db.getCampaignsForGuild.mockImplementation(async () => {
    calls.push("getCampaignsForGuild");
    return [{ id: "campaign-1" }];
  });
  worker.startRecordingSession.mockImplementation(async () => {
    calls.push("startRecordingSession");
    return "run-1";
  });
});

describe("/start", () => {
  it("defers privately before any database work and announces success publicly", async () => {
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(calls[0]).toBe("deferReply");
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(calls.slice(1, 4)).toEqual([
      "hasOpenRecordingForGuild",
      "getCampaignsForGuild",
      "startRecordingSession",
    ]);
    expect(calls.slice(-3)).toEqual([
      expect.stringMatching(/^editReply:Joined \*\*Tavern\*\*/),
      expect.stringMatching(/^followUp:Joined \*\*Tavern\*\*/),
      "deleteReply",
    ]);
    // A follow-up without flags is public.
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        "Joined **Tavern** and started recording. Session `" +
        String(worker.startRecordingSession.mock.calls[0][0].id) +
        "`.",
    });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(session.attachRecordingSession).toHaveBeenCalledOnce();
  });

  it("answers a validation failure privately by editing the deferred reply", async () => {
    db.getCampaignsForGuild.mockResolvedValue([]);
    const interaction = fakeInteraction();

    await start.handler(interaction as unknown as StartInteraction);

    expect(calls[0]).toBe("deferReply");
    expect(interaction.editReply).toHaveBeenCalledWith(
      "That campaign does not exist in this server.",
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(worker.startRecordingSession).not.toHaveBeenCalled();
  });

  it("answers outside a server privately", async () => {
    const interaction = { ...fakeInteraction(), guildId: null };

    await start.handler(interaction as unknown as StartInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "This command can only be used in a server.",
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.deferReply).not.toHaveBeenCalled();
  });

  it("closes the new session when joining the voice channel fails", async () => {
    worker.beginSessionShutdown.mockImplementation(async () => {
      calls.push("beginSessionShutdown");
    });
    worker.finishSessionShutdown.mockImplementation(async () => {
      calls.push("finishSessionShutdown");
    });
    const failure = new Error("could not join");
    session.attachRecordingSession.mockImplementation(() => {
      throw failure;
    });
    const interaction = fakeInteraction();

    await expect(start.handler(interaction as unknown as StartInteraction)).rejects.toBe(failure);

    expect(calls.slice(-2)).toEqual(["beginSessionShutdown", "finishSessionShutdown"]);
    expect(worker.beginSessionShutdown).toHaveBeenCalledWith(expect.any(String), "run-1");
    expect(interaction.editReply).not.toHaveBeenCalled();
  });
});
