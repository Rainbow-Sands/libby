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
  expect(() => parseAdminDiscordIds("12345")).toThrow(/^ADMIN_DISCORD_IDS: entry 1 is not/);
});

test("names the bad entry by position and never repeats it", () => {
  const list = "123456789012345678, pasted-secret";
  expect(() => parseAdminDiscordIds(list)).toThrow(/^ADMIN_DISCORD_IDS: entry 2 is not/);
  expect(() => parseAdminDiscordIds(list)).not.toThrow(/pasted-secret/);
});
