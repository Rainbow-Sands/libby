import type { Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecordingNotice: vi.fn(),
  getStoppedSessionWait: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
vi.mock("./env.ts", () => ({ WEB_URL: "https://libby.example/" }));

const { closeRecordingNotice, parseStopButtonId, recordingNotice, stopButtonId } =
  await import("./recording-notice.ts");

const started = recordingNotice({
  campaignId: "campaign-1",
  campaignName: "The Sunken Library",
  sessionId: "1766088000000",
  voiceChannelId: "voice-1",
  startedBy: "dm-1",
  startedAt: new Date("2026-12-18T20:00:00Z"),
  webUrl: "https://libby.example/",
});

function fakeClient(
  components = [{ components: [{ customId: stopButtonId("1766088000000"), disabled: false }] }],
) {
  const message = {
    embeds: started.embeds.map((embed) => ({ toJSON: () => embed })),
    components,
    edit: vi.fn(async () => {}),
  };
  const channel = { isTextBased: () => true, messages: { fetch: vi.fn(async () => message) } };
  const client = { channels: { fetch: vi.fn(async () => channel) } } as unknown as Client;
  return { client, channel, message };
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getStoppedSessionWait.mockResolvedValue(null);
  db.getRecordingNotice.mockResolvedValue({
    campaignId: "campaign-1",
    sessionId: "1766088000000",
    channelId: "text-1",
    messageId: "notice-1",
  });
});

describe("stop button id", () => {
  it("round-trips the session id and ignores other buttons", () => {
    expect(parseStopButtonId(stopButtonId("1766088000000"))).toBe("1766088000000");
    expect(parseStopButtonId("something-else")).toBeNull();
    expect(parseStopButtonId("stop-recording:")).toBeNull();
  });
});

describe("closeRecordingNotice", () => {
  it("disables the button and says how long it recorded", async () => {
    const { client, channel, message } = fakeClient();

    await closeRecordingNotice(client, "run-1", (3 * 60 + 2) * 60_000);

    expect(channel.messages.fetch).toHaveBeenCalledWith("notice-1");
    expect(message.edit).toHaveBeenCalledWith({
      embeds: [
        {
          color: 0x80848e,
          title: "Recording stopped after 3h 02m",
          description: "The recap will be posted here when it's ready.",
          // The original details stay.
          fields: started.embeds[0]!.fields,
        },
      ],
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              custom_id: "stop-recording:1766088000000",
              style: 2,
              label: "Recording stopped",
              disabled: true,
            },
            {
              type: 2,
              style: 5,
              label: "Transcript",
              url: "https://libby.example/campaigns/campaign-1/sessions/1766088000000",
            },
          ],
        },
      ],
      allowedMentions: { parse: [] },
    });
  });

  it.each([
    [false, "Session page"],
    [true, "Transcript"],
  ])("with billing inactive and transcribed %s, links to its %s", async (transcribed, label) => {
    db.getStoppedSessionWait.mockResolvedValue({
      campaignId: "campaign-1",
      waits: true,
      transcribed,
    });
    const { client, message } = fakeClient();
    await closeRecordingNotice(client, "run-1", 60_000);
    expect(message.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [
          expect.objectContaining({
            description: expect.stringContaining("once this campaign has an active subscription"),
          }),
        ],
        components: [
          expect.objectContaining({
            components: [expect.anything(), expect.objectContaining({ label })],
          }),
        ],
      }),
    );
  });

  it("closes a live notice after a crash without guessing the length", async () => {
    const { client, message } = fakeClient();

    await closeRecordingNotice(client, "run-1");

    expect(message.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ title: "Recording stopped" })],
      }),
    );
  });

  it("keeps a notice that already says how long it recorded", async () => {
    const { client, message } = fakeClient([
      { components: [{ customId: stopButtonId("1766088000000"), disabled: true }] },
    ]);

    await closeRecordingNotice(client, "run-1");

    expect(message.edit).not.toHaveBeenCalled();
  });

  it("does nothing for a session without a notice", async () => {
    db.getRecordingNotice.mockResolvedValue(null);
    const { client } = fakeClient();

    await closeRecordingNotice(client, "run-1", 1000);

    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it("never rejects when Discord refuses the edit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, message } = fakeClient();
    message.edit.mockRejectedValue(new Error("Missing Access"));

    await expect(closeRecordingNotice(client, "run-1", 1000)).resolves.toBeUndefined();
  });
});
