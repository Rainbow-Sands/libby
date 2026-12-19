import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getVoiceConnection,
  joinVoiceChannel,
  type DiscordGatewayAdapterCreator,
} from "@discordjs/voice";
import { joinRecordingVoiceChannel } from "./voice-connection.ts";

const guildId = "guild-1";

const fakeAdapterCreator: DiscordGatewayAdapterCreator = () => ({
  sendPayload: () => true,
  destroy: () => {},
});

afterEach(() => {
  getVoiceConnection(guildId)?.destroy();
  vi.restoreAllMocks();
});

describe("joinRecordingVoiceChannel", () => {
  it("a bare voice connection throws on an unhandled networking error", () => {
    const connection = joinVoiceChannel({
      channelId: "channel-1",
      guildId,
      adapterCreator: fakeAdapterCreator,
    });
    expect(() => connection.emit("error", new Error("simulated networking error"))).toThrow(
      "simulated networking error",
    );
  });

  it("logs voice connection errors instead of throwing", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const connection = joinRecordingVoiceChannel(
      { channelId: "channel-1", guildId, adapterCreator: fakeAdapterCreator, selfDeaf: false },
      "session-1",
    );

    const error = new Error("simulated networking error");
    expect(() => connection.emit("error", error)).not.toThrow();
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`${guildId}:session-1`), error);
  });

  it("replaces its listener when the guild's connection is reused", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const options = { channelId: "channel-1", guildId, adapterCreator: fakeAdapterCreator };
    const first = joinRecordingVoiceChannel(options, "session-1");
    const second = joinRecordingVoiceChannel(options, "session-2");
    expect(second).toBe(first);
    expect(second.listenerCount("error")).toBe(1);

    second.emit("error", new Error("simulated networking error"));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining(`${guildId}:session-2`),
      expect.any(Error),
    );
  });
});
