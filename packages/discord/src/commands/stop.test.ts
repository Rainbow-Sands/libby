import { MessageFlags } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const recording = vi.hoisted(() => ({
  getActiveSession: vi.fn(),
  getUnfinishedShutdown: vi.fn(),
}));
vi.mock("../recording.ts", () => recording);

const { stop } = await import("./stop.ts");

type StopInteraction = Parameters<typeof stop.handler>[0];

function fakeInteraction(guildId: string | null = "guild-1") {
  return {
    guildId,
    commandName: "stop",
    reply: vi.fn(async () => {}),
    deferReply: vi.fn(async () => {}),
    editReply: vi.fn(async () => {}),
    followUp: vi.fn(async () => {}),
    deleteReply: vi.fn(async () => {}),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  recording.getUnfinishedShutdown.mockReturnValue(null);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-18T23:02:30Z"));
});

describe("/stop", () => {
  it("answers privately when nothing is recording", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "No recording is currently in progress.",
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("answers privately outside a server", async () => {
    const interaction = fakeInteraction(null);

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.reply).toHaveBeenCalledWith({
      content: "This command can only be used in a server.",
      flags: MessageFlags.Ephemeral,
    });
  });

  it("announces the recording length publicly", async () => {
    const end = vi.fn(async () => {});
    recording.getActiveSession.mockReturnValue({
      segmentCount: 412,
      startedAt: new Date("2026-12-18T20:00:00Z"),
      end,
    });
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    const message =
      "Recording stopped after 3h 02m. The recap will be posted here when it's ready.";
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(end).toHaveBeenCalledOnce();
    expect(interaction.followUp).toHaveBeenCalledWith({ content: message });
    expect(interaction.deleteReply).toHaveBeenCalledOnce();
  });

  it("reports a failed stop privately", async () => {
    recording.getActiveSession.mockReturnValue({
      segmentCount: 0,
      startedAt: new Date("2026-12-18T22:00:00Z"),
      end: vi.fn(async () => {
        throw new Error("boom");
      }),
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(
        /^Libby stopped recording but couldn't save the session yet\. Run `\/stop` again/,
      ),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("retries an unfinished shutdown and announces it once it succeeds", async () => {
    recording.getActiveSession.mockReturnValue(null);
    const retry = vi.fn(async () => {});
    recording.getUnfinishedShutdown.mockReturnValue(retry);
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(retry).toHaveBeenCalledOnce();
    expect(interaction.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(interaction.followUp).toHaveBeenCalledWith({
      content:
        "The previous recording is now saved. The recap will be posted here when it's ready.",
    });
  });

  it("says privately when retrying an unfinished shutdown fails again", async () => {
    recording.getActiveSession.mockReturnValue(null);
    recording.getUnfinishedShutdown.mockReturnValue(
      vi.fn(async () => {
        throw new Error("database still down");
      }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await stop.handler(interaction as unknown as StopInteraction);

    expect(interaction.editReply).toHaveBeenCalledWith(
      expect.stringMatching(/^Libby stopped recording but couldn't save the session yet/),
    );
    expect(interaction.followUp).not.toHaveBeenCalled();
  });
});
