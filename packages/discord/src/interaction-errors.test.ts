import { EventEmitter } from "node:events";
import { MessageFlags } from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  logClientErrors,
  runAutocomplete,
  runCommand,
  sendFallbackReply,
} from "./interaction-errors.ts";

function fakeInteraction(state: { deferred?: boolean; replied?: boolean } = {}) {
  return {
    commandName: "start",
    deferred: state.deferred ?? false,
    replied: state.replied ?? false,
    reply: vi.fn(async (_: unknown) => {}),
    editReply: vi.fn(async (_: unknown) => {}),
    followUp: vi.fn(async (_: unknown) => {}),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("runCommand", () => {
  it("resolves and sends an ephemeral reply when an unanswered handler rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();

    await expect(
      runCommand(interaction, async () => {
        throw new Error("db blip");
      }),
    ).resolves.toBeUndefined();

    expect(interaction.reply).toHaveBeenCalledWith({
      content:
        "Libby ran into a problem with that command and is looking into it. Please try it again in a moment.",
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.editReply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("edits the deferred response when a deferred handler rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction({ deferred: true });

    await runCommand(interaction, async () => {
      throw new Error("db blip");
    });

    expect(interaction.editReply).toHaveBeenCalledWith({ content: expect.any(String) });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.followUp).not.toHaveBeenCalled();
  });

  it("follows up when the handler already replied", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction({ deferred: true, replied: true });

    await runCommand(interaction, async () => {
      throw new Error("db blip");
    });

    expect(interaction.followUp).toHaveBeenCalledWith({
      content: expect.any(String),
      flags: MessageFlags.Ephemeral,
    });
    expect(interaction.reply).not.toHaveBeenCalled();
    expect(interaction.editReply).not.toHaveBeenCalled();
  });

  it("resolves when the fallback reply itself fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();
    interaction.reply.mockRejectedValue(new Error("Unknown interaction"));

    await expect(
      runCommand(interaction, async () => {
        throw new Error("db blip");
      }),
    ).resolves.toBeUndefined();
    expect(error).toHaveBeenCalledTimes(2);
  });

  it("sends nothing extra when the handler succeeds", async () => {
    const interaction = fakeInteraction();
    const handler = vi.fn(async () => {});

    await runCommand(interaction, handler);

    expect(handler).toHaveBeenCalledWith(interaction);
    expect(interaction.reply).not.toHaveBeenCalled();
  });
});

describe("sendFallbackReply", () => {
  it("swallows a failed follow-up", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction({ replied: true });
    interaction.followUp.mockRejectedValue(new Error("Unknown interaction"));

    await expect(sendFallbackReply(interaction)).resolves.toBeUndefined();
  });
});

describe("runAutocomplete", () => {
  it("resolves when the autocomplete handler rejects", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      runAutocomplete({ commandName: "start" }, async () => {
        throw new Error("db blip");
      }),
    ).resolves.toBeUndefined();
  });
});

describe("logClientErrors", () => {
  it("listens for client errors so emitting one does not throw", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = new EventEmitter();

    logClientErrors(client);

    expect(() => client.emit("error", new Error("Unknown interaction"))).not.toThrow();
    expect(error).toHaveBeenCalled();
  });
});
