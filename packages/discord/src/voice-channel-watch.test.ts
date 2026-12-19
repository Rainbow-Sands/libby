import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Events, type Client } from "discord.js";
import { watchVoiceChannel } from "./voice-channel-watch.ts";

const BOT_ID = "bot";

afterEach(() => {
  vi.restoreAllMocks();
});

function fakeGuild(id: string, channels: Record<string, string[]>) {
  const members = (ids: string[]) =>
    new Map(ids.map((m) => [m, { user: { bot: m === BOT_ID || m.startsWith("music") } }]));
  return {
    id,
    channels: {
      cache: new Map(
        Object.entries(channels).map(([channelId, ids]) => [
          channelId,
          { isVoiceBased: () => true, members: members(ids) },
        ]),
      ),
    },
  };
}

function voiceState(guild: ReturnType<typeof fakeGuild>, userId: string, channelId: string | null) {
  return {
    id: userId,
    guild,
    channelId,
    member: { user: { bot: userId === BOT_ID || userId.startsWith("music") } },
  };
}

function setup() {
  const client = Object.assign(new EventEmitter(), { user: { id: BOT_ID } });
  const onEmpty = vi.fn();
  const watch = watchVoiceChannel(client as unknown as Client, "guild-1", "channel-1", onEmpty);
  const update = (oldState: unknown, newState: unknown) =>
    client.emit(Events.VoiceStateUpdate, oldState, newState);
  return { client, onEmpty, watch, update };
}

describe("watchVoiceChannel", () => {
  it("ends when the last human leaves the recorded channel", () => {
    const { onEmpty, update } = setup();
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID, "music-bot"] });
    update(voiceState(guild, "alice", "channel-1"), voiceState(guild, "alice", null));
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("follows the bot when it is moved to another channel", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { onEmpty, update, watch } = setup();
    let guild = fakeGuild("guild-1", {
      "channel-1": ["bob"],
      "channel-2": [BOT_ID, "alice"],
    });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(watch.channelId).toBe("channel-2");
    expect(onEmpty).not.toHaveBeenCalled();

    // Leaving the old channel no longer matters...
    guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID, "alice"] });
    update(voiceState(guild, "bob", "channel-1"), voiceState(guild, "bob", null));
    expect(onEmpty).not.toHaveBeenCalled();

    // ...but leaving the new one does.
    guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID] });
    update(voiceState(guild, "alice", "channel-2"), voiceState(guild, "alice", null));
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("ends when the bot is moved into an empty channel", () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { onEmpty, update } = setup();
    const guild = fakeGuild("guild-1", { "channel-1": ["alice"], "channel-2": [BOT_ID] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("keeps watching the last channel when the bot is disconnected", () => {
    const { onEmpty, update, watch } = setup();
    const guild = fakeGuild("guild-1", { "channel-1": ["alice"] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, null));
    expect(watch.channelId).toBe("channel-1");
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("ignores the bot's voice state in other guilds", () => {
    const { update, watch } = setup();
    const other = fakeGuild("guild-2", { "channel-9": [BOT_ID] });
    update(voiceState(other, BOT_ID, null), voiceState(other, BOT_ID, "channel-9"));
    expect(watch.channelId).toBe("channel-1");
  });

  it("stops listening once stopped", () => {
    const { client, watch } = setup();
    watch.stop();
    expect(client.listenerCount(Events.VoiceStateUpdate)).toBe(0);
  });
});
