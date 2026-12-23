import { describe, expect, it, vi } from "vitest";
import { announce, formatDuration } from "./replies.ts";

function fakeInteraction() {
  const calls: string[] = [];
  return {
    calls,
    commandName: "stop",
    editReply: vi.fn(async (content: string) => {
      calls.push(`editReply:${content}`);
    }),
    followUp: vi.fn(async (options: { content: string }) => {
      calls.push(`followUp:${options.content}`);
    }),
    deleteReply: vi.fn(async () => {
      calls.push("deleteReply");
    }),
  };
}

describe("announce", () => {
  it("fills the private reply, posts a public follow-up, then removes the private copy", async () => {
    const interaction = fakeInteraction();

    await announce(interaction, "Recording stopped.");

    expect(interaction.calls).toEqual([
      "editReply:Recording stopped.",
      "followUp:Recording stopped.",
      "deleteReply",
    ]);
    expect(interaction.followUp).toHaveBeenCalledWith({ content: "Recording stopped." });
  });

  it("leaves its own words in the private copy when it is given some", async () => {
    const interaction = fakeInteraction();
    interaction.followUp.mockRejectedValue(new Error("missing access"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await announce(interaction, "Libby is recording.", "Libby started recording.");

    expect(interaction.calls).toEqual(["editReply:Libby started recording."]);
    expect(interaction.followUp).toHaveBeenCalledWith({ content: "Libby is recording." });
  });

  it("still knows the public message when the private copy can't be removed", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const interaction = fakeInteraction();
    interaction.followUp.mockResolvedValue({ id: "public-1" } as never);
    interaction.deleteReply.mockRejectedValue(new Error("Unknown interaction"));

    await expect(announce(interaction, "Recording stopped.")).resolves.toBe("public-1");
  });

  it("keeps the private copy when the public follow-up fails", async () => {
    const interaction = fakeInteraction();
    interaction.followUp.mockRejectedValue(new Error("missing access"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(announce(interaction, "Recording stopped.")).resolves.toBeNull();

    expect(interaction.deleteReply).not.toHaveBeenCalled();
  });
});

describe("formatDuration", () => {
  it.each([
    [0, "0s"],
    [35_000, "35s"],
    [60_000, "1m"],
    [42 * 60_000 + 59_000, "42m"],
    [(3 * 60 + 2) * 60_000, "3h 02m"],
    [(10 * 60 + 45) * 60_000, "10h 45m"],
  ])("formats %d ms as %s", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});
