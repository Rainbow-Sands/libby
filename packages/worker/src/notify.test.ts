import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./env.ts", () => ({ DISCORD_TOKEN: "token", WEB_URL: "https://libby.example" }));

const { sessionLinkPosted } = await import("./notify.ts");
const { UnrecoverableTaskError } = await import("./errors.ts");
const { sessionMessage } = await import("./notification-messages.ts");

const input = { channelId: "channel-1", campaignId: "campaign-1", sessionId: "session-1" };
const link = sessionMessage(
  "ready",
  "https://libby.example/campaigns/campaign-1/sessions/session-1",
);

function channelReturns(status: number, body: unknown) {
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sessionLinkPosted", () => {
  it("finds the link a bot already posted in the channel", async () => {
    const fetch = channelReturns(200, [
      { author: { bot: false }, content: "gg everyone" },
      { author: { bot: true }, content: link },
    ]);

    await expect(sessionLinkPosted(input)).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "https://discord.com/api/v10/channels/channel-1/messages?limit=100",
      { headers: { Authorization: "Bot token" } },
    );
  });

  it("ignores a player pasting the same text", async () => {
    channelReturns(200, [{ author: { bot: false }, content: link }]);
    await expect(sessionLinkPosted(input)).resolves.toBe(false);
  });

  it("ignores the failure notice for the same session", async () => {
    channelReturns(200, [
      {
        author: { bot: true },
        content: sessionMessage(
          "failed",
          "https://libby.example/campaigns/campaign-1/sessions/session-1",
        ),
      },
    ]);
    await expect(sessionLinkPosted(input)).resolves.toBe(false);
  });

  it("finds the recap link in either wording, however this attempt words it", async () => {
    const url = "https://libby.example/campaigns/campaign-1/sessions/session-1";
    const titled = { ...input, title: "The Sunken Vault" };
    channelReturns(200, [{ author: { bot: true }, content: link }]);
    await expect(sessionLinkPosted(titled, "recovered")).resolves.toBe(true);
    channelReturns(200, [
      { author: { bot: true }, content: sessionMessage("recovered", url, "The Sunken Vault") },
    ]);
    await expect(sessionLinkPosted(titled, "ready")).resolves.toBe(true);
  });

  it("finds the note that nobody spoke, and words it with the link", async () => {
    const url = "https://libby.example/campaigns/campaign-1/sessions/session-1";
    const content = sessionMessage("no-speech", url);
    expect(content).toBe(
      `Libby didn't find any speech in this recording, so there won't be a recap: ${url}`,
    );
    channelReturns(200, [{ author: { bot: true }, content }]);
    await expect(sessionLinkPosted(input, "no-speech")).resolves.toBe(true);
  });

  it("posts anyway when the bot may not read the channel's history", async () => {
    channelReturns(403, { message: "Missing Access" });
    await expect(sessionLinkPosted(input)).resolves.toBe(false);
  });

  it("gives up on a bad token instead of retrying", async () => {
    channelReturns(401, { message: "401: Unauthorized" });
    await expect(sessionLinkPosted(input)).rejects.toBeInstanceOf(UnrecoverableTaskError);
  });

  it("throws on an outage so the job retries instead of guessing", async () => {
    channelReturns(503, { message: "unavailable" });
    await expect(sessionLinkPosted(input)).rejects.toThrow("503");
  });
});
