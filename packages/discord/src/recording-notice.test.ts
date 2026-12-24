import type { Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  getRecordingNotice: vi.fn(),
  getStoppedSessionWait: vi.fn(),
}));
vi.mock("@rainbot/db", () => db);
vi.mock("./env.ts", () => ({ WEB_URL: "https://libby.example/" }));

const {
  closeRecordingNotice,
  parseStopButtonId,
  recordingNotice,
  showRecording,
  startedReply,
  stopButtonId,
  tellPlayersReply,
} = await import("./recording-notice.ts");

const RECAP = "The recap will be posted here when it's ready.";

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

const always = () => true;

describe("showRecording", () => {
  it("changes the title while nothing is recorded, and back", async () => {
    const { client, message } = fakeClient();
    await showRecording(client, "run-1", false, always);
    const [original] = started.embeds;
    const away = { ...original, title: "Libby is not recording right now", color: 0x80848e };
    // Without components, so the Stop recording button stays.
    expect(message.edit).toHaveBeenCalledExactlyOnceWith({
      embeds: [away],
      allowedMentions: { parse: [] },
    });
    message.embeds = [{ toJSON: () => away as never }];
    await showRecording(client, "run-1", true, always);
    expect(message.edit).toHaveBeenLastCalledWith({
      embeds: [original],
      allowedMentions: { parse: [] },
    });
  });

  it("leaves a notice that says so already, is closed, or is out of date by now", async () => {
    const live = fakeClient();
    await showRecording(live.client, "run-1", true, always);
    await showRecording(live.client, "run-1", false, () => false);
    expect(live.message.edit).not.toHaveBeenCalled();
    const closed = fakeClient([
      { components: [{ customId: stopButtonId("1766088000000"), disabled: true }] },
    ]);
    await showRecording(closed.client, "run-1", false, always);
    expect(closed.message.edit).not.toHaveBeenCalled();
  });
});

describe("startedReply", () => {
  it("is as true after the recording as during it", () => {
    const reply = startedReply({
      campaignName: "The Sunken Library",
      voiceChannelId: "voice-1",
      startedAt: new Date(1797636720_000),
    });
    expect(reply).toBe(
      "Libby started recording **The Sunken Library** in <#voice-1> at <t:1797636720:t>. `/stop` ends the recording.",
    );
  });
});

describe("tellPlayersReply", () => {
  it.each([
    [false, "here or in the voice channel's chat"],
    [true, "in this channel"],
  ])("says where the notice couldn't go (only one channel: %s)", (one, where) => {
    expect(tellPlayersReply("Libby started.", one)).toBe(
      `Libby started.\nLibby couldn't post the recording notice ${where}, so please tell your players about the recording.`,
    );
  });
});

describe("closeRecordingNotice", () => {
  it("disables the button and says how long the session lasted", async () => {
    const { client, channel, message } = fakeClient();

    await expect(
      closeRecordingNotice(client, "run-1", RECAP, { durationMs: (3 * 60 + 2) * 60_000 }),
    ).resolves.toBe(true);

    expect(channel.messages.fetch).toHaveBeenCalledWith("notice-1");
    expect(message.edit).toHaveBeenCalledWith({
      embeds: [
        {
          color: 0x80848e,
          title: "Recording stopped",
          description: "The session lasted 3h 02m. The recap will be posted here when it's ready.",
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
    const { client, message } = fakeClient();
    await closeRecordingNotice(client, "run-1", RECAP, { noTranscript: !transcribed });
    expect(message.edit).toHaveBeenCalledWith(
      expect.objectContaining({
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

    await closeRecordingNotice(client, "run-1", RECAP);

    expect(message.edit).toHaveBeenCalledWith(
      expect.objectContaining({
        embeds: [expect.objectContaining({ title: "Recording stopped" })],
      }),
    );
  });

  it.each([
    [
      { title: "Recording stopped", description: "The session lasted 3h 02m. Libby is saving." },
      { title: "Recording stopped", description: `The session lasted 3h 02m. ${RECAP}` },
    ],
    // From before the length moved to the text.
    [
      { title: "Recording stopped after 3h 02m", description: "Libby is saving." },
      { title: "Recording stopped after 3h 02m", description: RECAP },
    ],
  ])("keeps the length a stopped notice already names: %o", async (before, after) => {
    const { client, message } = fakeClient([
      { components: [{ customId: stopButtonId("1766088000000"), disabled: true }] },
    ]);
    message.embeds = [{ toJSON: () => ({ ...started.embeds[0]!, ...before }) }];

    await expect(
      closeRecordingNotice(client, "run-1", RECAP, { onlyIfSaying: ["Libby is saving."] }),
    ).resolves.toBe(true);

    expect(message.edit).toHaveBeenCalledWith(
      expect.objectContaining({ embeds: [expect.objectContaining(after)] }),
    );
  });

  it("says nothing more when what became of the recording isn't known", async () => {
    const { client, message } = fakeClient();

    await closeRecordingNotice(client, "run-1", null, { durationMs: 60_000 });
    await closeRecordingNotice(client, "run-1", null);

    const [[timed], [untimed]] = message.edit.mock.calls as unknown as [{ embeds: object[] }][];
    expect(timed!.embeds[0]).toHaveProperty("description", "The session lasted 1m.");
    expect(untimed!.embeds[0]).not.toHaveProperty("description");
  });

  it("leaves a notice alone that says something else than expected", async () => {
    const { client, message } = fakeClient([
      { components: [{ customId: stopButtonId("1766088000000"), disabled: true }] },
    ]);

    await expect(
      closeRecordingNotice(client, "run-1", RECAP, {
        onlyIfSaying: ["Libby is saving the audio."],
      }),
    ).resolves.toBe(false);

    expect(message.edit).not.toHaveBeenCalled();
  });

  it("closes a notice a restart left live, whatever it says", async () => {
    const { client, message } = fakeClient();

    await expect(
      closeRecordingNotice(client, "run-1", RECAP, {
        onlyIfSaying: ["Libby is saving the audio."],
      }),
    ).resolves.toBe(true);

    expect(message.edit).toHaveBeenCalledOnce();
  });

  it("keeps linking to the session page while it isn't told of a transcript", async () => {
    const { client, message } = fakeClient([
      { components: [{ label: "Session page", url: "https://libby.example/x" } as never] },
    ]);

    await closeRecordingNotice(client, "run-1", "Libby is saving the audio.");

    expect(JSON.stringify(message.edit.mock.calls)).toContain('"label":"Session page"');
  });

  it("does nothing for a session without a notice", async () => {
    db.getRecordingNotice.mockResolvedValue(null);
    const { client } = fakeClient();

    await expect(closeRecordingNotice(client, "run-1", RECAP)).resolves.toBe(false);

    expect(client.channels.fetch).not.toHaveBeenCalled();
  });

  it("ends with what became of it, though Discord is slow with an earlier edit", async () => {
    const { client, message } = fakeClient();
    let land!: () => void;
    const shown: string[] = [];
    message.edit.mockImplementation((async (edit: { embeds: { description: string }[] }) => {
      if (!shown.length && !land) await new Promise<void>((resolve) => (land = resolve));
      shown.push(edit.embeds[0]!.description);
    }) as never);
    const saving = closeRecordingNotice(client, "run-1", "Libby is saving the audio.");
    const final = closeRecordingNotice(client, "run-1", RECAP);
    await vi.waitFor(() => expect(message.edit).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    land();
    await Promise.all([saving, final]);
    expect(shown).toEqual(["Libby is saving the audio.", RECAP]);
  });

  it("isn't made live again by a slow edit that says nothing is recorded", async () => {
    const { client, message } = fakeClient();
    let land!: () => void;
    const titles: string[] = [];
    message.edit.mockImplementation((async (edit: { embeds: { title: string }[] }) => {
      if (!land) await new Promise<void>((resolve) => (land = resolve));
      titles.push(edit.embeds[0]!.title);
    }) as never);
    const away = showRecording(client, "run-1", false, () => true);
    const final = closeRecordingNotice(client, "run-1", RECAP);
    await vi.waitFor(() => expect(message.edit).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    land();
    await Promise.all([away, final]);
    expect(titles).toHaveLength(2);
    expect(titles[1]).toMatch(/^Recording stopped/);
  });

  it("still closes the notice after an edit that failed", async () => {
    const { client, message } = fakeClient();
    message.edit.mockRejectedValueOnce(new Error("Discord is away"));
    const away = showRecording(client, "run-1", false, () => true);
    const final = closeRecordingNotice(client, "run-1", RECAP);
    await expect(away).rejects.toThrow("Discord is away");
    await expect(final).resolves.toBe(true);
  });

  it("never rejects when Discord refuses the edit", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { client, message } = fakeClient();
    message.edit.mockRejectedValue(new Error("Missing Access"));

    await expect(closeRecordingNotice(client, "run-1", RECAP)).resolves.toBe(false);
  });
});
