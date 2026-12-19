import { InteractionContextType, PermissionFlagsBits } from "discord.js";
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

const everyone = [start, stop, skipRecapper];
const dmOnly = [linkCampaign, addPlayer, removePlayer, reminder];

describe("command registration", () => {
  it.each([...everyone, ...dmOnly].map((c) => [c.data.name, c]))(
    "/%s is only offered in servers",
    (_name, command) => {
      expect(command.data.toJSON().contexts).toEqual([InteractionContextType.Guild]);
    },
  );

  it.each(dmOnly.map((c) => [c.data.name, c]))(
    "/%s defaults to members who can manage the server",
    (_name, command) => {
      expect(command.data.toJSON().default_member_permissions).toBe(
        PermissionFlagsBits.ManageGuild.toString(),
      );
    },
  );

  it.each(everyone.map((c) => [c.data.name, c]))(
    "/%s is available to every member",
    (_name, command) => {
      expect(command.data.toJSON().default_member_permissions).toBeUndefined();
    },
  );
});
