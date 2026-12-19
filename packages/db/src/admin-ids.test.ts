import { expect, test } from "vitest";
import { parseAdminDiscordIds } from "./admin-ids.ts";

test("unset or blank means no admins", () => {
  expect(parseAdminDiscordIds(undefined).size).toBe(0);
  expect(parseAdminDiscordIds("").size).toBe(0);
  expect(parseAdminDiscordIds(" , ").size).toBe(0);
});

test("parses a comma-separated list, ignoring spaces and duplicates", () => {
  const ids = parseAdminDiscordIds(" 123456789012345678, 987654321098765432 ,123456789012345678,");
  expect([...ids]).toEqual(["123456789012345678", "987654321098765432"]);
});

test("rejects values that are not Discord user IDs", () => {
  expect(() => parseAdminDiscordIds("123456789012345678,someone")).toThrow(/"someone"/);
  expect(() => parseAdminDiscordIds("12345")).toThrow(/ADMIN_DISCORD_IDS/);
});
