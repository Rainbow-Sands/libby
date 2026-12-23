import { InteractionContextType } from "discord.js";
import { describe, expect, it, vi } from "vitest";

vi.mock("@rainbot/db", () => ({}));
vi.mock("@rainbot/worker", () => ({}));
vi.mock("../session.ts", () => ({}));
vi.mock("../env.ts", () => ({ WEB_URL: "https://libby.example" }));

const { start } = await import("./start.ts");
const { stop } = await import("./stop.ts");
const { linkCampaign } = await import("./link-campaign.ts");
const { addPlayer } = await import("./add-player.ts");
const { removePlayer } = await import("./remove-player.ts");
const { reminder } = await import("./reminder.ts");
const { skipRecapper } = await import("./skip-recapper.ts");

// Every command is visible to every member. The DM-only ones refuse anyone
// else in their handler (see guard.ts and link-campaign.ts), so a DM doesn't
// need Manage Server to see them.
const commands = [start, stop, skipRecapper, linkCampaign, addPlayer, removePlayer, reminder];

describe("command registration", () => {
  it.each(commands.map((c) => [c.data.name, c]))(
    "/%s is only offered in servers",
    (_name, command) => {
      expect(command.data.toJSON().contexts).toEqual([InteractionContextType.Guild]);
    },
  );

  it.each(commands.map((c) => [c.data.name, c]))(
    "/%s is available to every member",
    (_name, command) => {
      expect(command.data.toJSON().default_member_permissions).toBeUndefined();
    },
  );

  it("lets /start be run without naming the campaign", () => {
    expect(start.data.toJSON().options).toEqual([
      expect.objectContaining({ name: "campaign", required: false, autocomplete: true }),
    ]);
  });
});
