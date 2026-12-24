import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Events, Status, type Client } from "discord.js";
import {
  DEFAULT_EMPTY_CHANNEL_GRACE_MS,
  describeDuration,
  emptyChannelGraceMs,
  watchVoiceChannel,
} from "./voice-channel-watch.ts";

const BOT_ID = "bot";
const GRACE_MS = 120_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeGuild(id: string, channels: Record<string, string[]>) {
  const members = (ids: string[]) =>
    new Map(ids.map((m) => [m, { user: { bot: m === BOT_ID || m.startsWith("music") } }]));
  return {
    id,
    available: true,
    shard: { status: Status.Ready as Status },
    voiceStates: { cache: new Map<string, { channelId: string | null }>() },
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

function setup(graceMs = 0, guild?: ReturnType<typeof fakeGuild>) {
  const client = Object.assign(new EventEmitter(), {
    user: { id: BOT_ID },
    guilds: { cache: new Map(guild ? [[guild.id, guild]] : []) },
  });
  const onEmpty = vi.fn();
  const onGraceStart = vi.fn();
  const onGraceCancel = vi.fn();
  const onMoved = vi.fn();
  const watch = watchVoiceChannel(client as unknown as Client, "guild-1", "channel-1", {
    onEmpty,
    onGraceStart,
    onGraceCancel,
    onMoved,
    graceMs,
  });
  const update = (oldState: unknown, newState: unknown) =>
    client.emit(Events.VoiceStateUpdate, oldState, newState);
  return { client, onEmpty, onGraceStart, onGraceCancel, onMoved, watch, update };
}

describe("watchVoiceChannel", () => {
  it("ends when the last human leaves the recorded channel", () => {
    const { onEmpty, update } = setup();
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID, "music-bot"] });
    update(voiceState(guild, "alice", "channel-1"), voiceState(guild, "alice", null));
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("follows the bot when it is moved to another channel", () => {
    const { onEmpty, onMoved, update, watch } = setup();
    let guild = fakeGuild("guild-1", {
      "channel-1": ["bob"],
      "channel-2": [BOT_ID, "alice"],
    });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(watch.channelId).toBe("channel-2");
    expect(onMoved).toHaveBeenCalledExactlyOnceWith("channel-2");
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

describe("watchVoiceChannel grace period", () => {
  // Everyone in channel-1 leaves: the cache already reflects the departure.
  function everyoneLeaves(update: (o: unknown, n: unknown) => void) {
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID] });
    update(voiceState(guild, "alice", "channel-1"), voiceState(guild, "alice", null));
    return guild;
  }

  it("ends the session once the channel stays empty for the grace period", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    expect(onGraceStart).toHaveBeenCalledExactlyOnceWith(GRACE_MS);
    expect(onEmpty).not.toHaveBeenCalled();

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(onEmpty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("cancels the end when a human rejoins", () => {
    const { onEmpty, onGraceCancel, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    vi.advanceTimersByTime(GRACE_MS / 2);

    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID, "alice"] });
    update(voiceState(guild, "alice", null), voiceState(guild, "alice", "channel-1"));
    expect(onGraceCancel).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("starts a fresh grace period when the channel empties again", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    vi.advanceTimersByTime(GRACE_MS - 1_000);
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID, "alice"] });
    update(voiceState(guild, "alice", null), voiceState(guild, "alice", "channel-1"));
    everyoneLeaves(update);
    expect(onGraceStart).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(onEmpty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("does not restart the grace period on further updates while empty", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    const guild = everyoneLeaves(update);
    vi.advanceTimersByTime(GRACE_MS / 2);
    // A music bot leaving the empty channel changes nothing.
    update(voiceState(guild, "music-bot", "channel-1"), voiceState(guild, "music-bot", null));
    expect(onGraceStart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(GRACE_MS / 2);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("ignores a human joining a different channel", () => {
    const { onEmpty, onGraceCancel, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID], "channel-2": ["alice"] });
    update(voiceState(guild, "alice", null), voiceState(guild, "alice", "channel-2"));
    expect(onGraceCancel).not.toHaveBeenCalled();
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("never fires once stopped during the grace period (/stop, lost voice, shutdown)", () => {
    const { client, onEmpty, update, watch } = setup(GRACE_MS);
    everyoneLeaves(update);
    watch.stop();
    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(onEmpty).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(client.listenerCount(Events.VoiceStateUpdate)).toBe(0);
  });

  it("cancels the grace period when the bot is moved to a channel with humans", () => {
    const { onEmpty, onGraceCancel, update, watch } = setup(GRACE_MS);
    everyoneLeaves(update);
    vi.advanceTimersByTime(GRACE_MS / 2);

    const guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID, "alice"] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(watch.channelId).toBe("channel-2");
    expect(onGraceCancel).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("keeps counting down when the bot is moved to another empty channel", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    vi.advanceTimersByTime(GRACE_MS / 2);

    const guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(onGraceStart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(GRACE_MS / 2);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("watches the new channel after a move during the grace period", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    everyoneLeaves(update);
    let guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID, "bob"] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));

    guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID] });
    update(voiceState(guild, "bob", "channel-2"), voiceState(guild, "bob", null));
    expect(onGraceStart).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("starts the grace period when the bot is moved into an empty channel", () => {
    const { onEmpty, onGraceStart, update } = setup(GRACE_MS);
    const guild = fakeGuild("guild-1", { "channel-1": ["alice"], "channel-2": [BOT_ID] });
    update(voiceState(guild, BOT_ID, "channel-1"), voiceState(guild, BOT_ID, "channel-2"));
    expect(onGraceStart).toHaveBeenCalledTimes(1);
    expect(onEmpty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });
});

describe("watchVoiceChannel checkNow", () => {
  it("starts the grace period when the channel is already empty", () => {
    const { onEmpty, onGraceStart, watch } = setup(
      GRACE_MS,
      fakeGuild("guild-1", { "channel-1": [BOT_ID, "music-bot"] }),
    );
    expect(onGraceStart).not.toHaveBeenCalled();
    watch.checkNow();
    expect(onGraceStart).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("does nothing while humans are in the channel", () => {
    const { onEmpty, onGraceStart, watch } = setup(
      GRACE_MS,
      fakeGuild("guild-1", { "channel-1": [BOT_ID, "alice"] }),
    );
    watch.checkNow();
    vi.advanceTimersByTime(GRACE_MS * 2);
    expect(onGraceStart).not.toHaveBeenCalled();
    expect(onEmpty).not.toHaveBeenCalled();
  });
});

describe("watchVoiceChannel while the gateway is down", () => {
  function emptied() {
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID], "channel-2": ["bob"] });
    const watching = setup(GRACE_MS, guild);
    watching.watch.checkNow();
    expect(watching.onGraceStart).toHaveBeenCalledTimes(1);
    guild.shard.status = Status.Connecting;
    vi.advanceTimersByTime(10 * GRACE_MS);
    expect(watching.onEmpty).not.toHaveBeenCalled();
    return { ...watching, guild };
  }

  it("gives an empty channel a new grace period once the gateway is back, then ends", () => {
    const { guild, onEmpty, onGraceStart } = emptied();

    guild.shard.status = Status.Ready;
    vi.advanceTimersByTime(1_000);
    expect(onGraceStart).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(onEmpty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEmpty).toHaveBeenCalledTimes(1);
  });

  it("carries on when someone came back meanwhile", () => {
    const { guild, onEmpty, onGraceCancel } = emptied();

    guild.channels.cache.get("channel-1")!.members.set("alice", { user: { bot: false } });
    guild.shard.status = Status.Ready;
    vi.advanceTimersByTime(10 * GRACE_MS);
    expect(onGraceCancel).toHaveBeenCalledTimes(1);
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("waits while Discord says the server is unavailable", () => {
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID] });
    const { watch, onEmpty } = setup(GRACE_MS, guild);
    watch.checkNow();
    guild.available = false;
    vi.advanceTimersByTime(2 * GRACE_MS);
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("remembers when everyone left, through a new grace period and the end", () => {
    const leftAt = Date.now();
    const { guild, watch, onEmpty, onGraceStart } = emptied();
    guild.shard.status = Status.Ready;
    vi.advanceTimersByTime(1_000);
    expect(onGraceStart).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);
    watch.stop();
    expect(watch.emptySince).toBe(leftAt);
  });

  it("forgets it once someone is back", () => {
    const { guild, watch } = emptied();
    guild.channels.cache.get("channel-1")!.members.set("alice", { user: { bot: false } });
    guild.shard.status = Status.Ready;
    vi.advanceTimersByTime(1_000);
    expect(watch.emptySince).toBeNull();
  });

  it("stops waiting once stopped", () => {
    const { guild, watch, onEmpty, onGraceStart } = emptied();
    watch.stop();
    guild.shard.status = Status.Ready;
    vi.advanceTimersByTime(2 * GRACE_MS);
    expect(onGraceStart).toHaveBeenCalledTimes(1);
    expect(onEmpty).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("checks the channel when a new gateway session replaces the voice states", () => {
    const guild = fakeGuild("guild-1", { "channel-1": [BOT_ID] });
    const { client, watch, onEmpty } = setup(GRACE_MS, guild);

    client.emit(Events.GuildAvailable, fakeGuild("guild-2", { "channel-1": [] }));
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).not.toHaveBeenCalled();

    client.emit(Events.GuildAvailable, guild);
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).toHaveBeenCalledTimes(1);

    watch.stop();
    expect(client.listenerCount(Events.GuildAvailable)).toBe(0);
  });

  it("follows a move that happened meanwhile", () => {
    const guild = fakeGuild("guild-1", { "channel-1": [], "channel-2": [BOT_ID, "bob"] });
    const { client, watch, onGraceStart, onMoved } = setup(GRACE_MS, guild);
    guild.voiceStates.cache.set(BOT_ID, { channelId: "channel-2" });

    client.emit(Events.GuildAvailable, guild);
    expect(watch.channelId).toBe("channel-2");
    expect(onMoved).toHaveBeenCalledExactlyOnceWith("channel-2");
    expect(onGraceStart).not.toHaveBeenCalled();
  });
});

describe("emptyChannelGraceMs", () => {
  it("defaults to 15 minutes", () => {
    expect(DEFAULT_EMPTY_CHANNEL_GRACE_MS).toBe(900_000);
    expect(emptyChannelGraceMs(undefined)).toBe(900_000);
    expect(emptyChannelGraceMs("")).toBe(900_000);
  });

  it("reads seconds from the override", () => {
    expect(emptyChannelGraceMs("30")).toBe(30_000);
    expect(emptyChannelGraceMs("0")).toBe(0);
  });

  it("rejects a value that isn't whole seconds setTimeout can wait", () => {
    for (const value of ["two", "-5", "0.3", "3000000"]) {
      expect(() => emptyChannelGraceMs(value)).toThrow(/EMPTY_CHANNEL_GRACE_SECONDS/);
    }
    expect(emptyChannelGraceMs("2147482")).toBe(2_147_482_000);
  });
});

describe("describeDuration", () => {
  it("names whole minutes and otherwise seconds", () => {
    expect(describeDuration(120_000)).toBe("2 minutes");
    expect(describeDuration(60_000)).toBe("1 minute");
    expect(describeDuration(90_000)).toBe("90 seconds");
    expect(describeDuration(1_000)).toBe("1 second");
  });
});

describe("watchVoiceChannel with people who don't count", () => {
  function waiting() {
    const guild = fakeGuild("guild-1", { "channel-1": [] });
    const client = Object.assign(new EventEmitter(), {
      user: { id: BOT_ID },
      guilds: { cache: new Map([[guild.id, guild]]) },
    });
    const [onEmpty, onGraceStart, onGraceCancel] = [vi.fn(), vi.fn(), vi.fn()];
    const members = new Set(["alice"]);
    const here = () => [...guild.channels.cache.get("channel-1")!.members.keys()];
    const counts = vi.fn((_waiting: boolean) => here().some((id) => members.has(id)));
    const watch = watchVoiceChannel(client as unknown as Client, "guild-1", "channel-1", {
      onEmpty,
      onGraceStart,
      onGraceCancel,
      counts,
      graceMs: GRACE_MS,
      emptySince: 1_000,
    });
    const join = (id: string) => {
      guild.channels.cache.get("channel-1")!.members.set(id, { user: { bot: false } });
      watch.checkNow();
    };
    watch.checkNow();
    return { watch, join, counts, onEmpty, onGraceStart, onGraceCancel };
  }

  it("goes on waiting while only they come, from when the last one left", () => {
    const { watch, join, counts, onEmpty, onGraceCancel, onGraceStart } = waiting();
    vi.advanceTimersByTime(GRACE_MS - 1);
    join("mallory");
    expect(counts).toHaveBeenLastCalledWith(true);
    expect(onGraceStart).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(onEmpty).toHaveBeenCalledOnce();
    expect(onGraceCancel).not.toHaveBeenCalled();
    // From before a restart.
    expect(watch.emptySince).toBe(1_000);
  });

  it("stops waiting for someone who counts", () => {
    const { watch, join, onEmpty, onGraceCancel } = waiting();
    join("mallory");
    join("alice");
    expect(onGraceCancel).toHaveBeenCalledOnce();
    expect(watch.emptySince).toBeNull();
    vi.advanceTimersByTime(GRACE_MS);
    expect(onEmpty).not.toHaveBeenCalled();
  });

  it("starts the time again from when someone was heard", () => {
    const { watch, onEmpty } = waiting();
    vi.advanceTimersByTime(GRACE_MS - 1);
    watch.heard();
    const heardAt = Date.now();
    vi.advanceTimersByTime(GRACE_MS - 1);
    expect(onEmpty).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onEmpty).toHaveBeenCalledOnce();
    expect(watch.emptySince).toBe(heardAt);
  });
});
