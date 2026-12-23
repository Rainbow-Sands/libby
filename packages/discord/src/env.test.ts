import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Loads the real env.ts. A bad ADMIN_DISCORD_IDS must not stop the bot: it
// only words one /link-campaign reply, and a stopped bot records nothing.

const REQUIRED = [
  "DISCORD_TOKEN",
  "DISCORD_APPLICATION_ID",
  "WEB_URL",
  "S3_BUCKET_AUDIO",
  "S3_REGION",
  "S3_BUCKET_ARTIFACT",
  "SECRETS_KEY",
];
const errors = vi.spyOn(console, "error");

async function adminIds(value: string | undefined): Promise<string[]> {
  vi.stubEnv("ADMIN_DISCORD_IDS", value);
  return [...(await import("./env.ts")).ADMIN_DISCORD_IDS];
}

beforeEach(() => {
  vi.resetModules();
  errors.mockReset();
  for (const name of REQUIRED) vi.stubEnv(name, "set");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it.each([
  ["unset", undefined, []],
  ["blank", "", []],
  ["valid", "123456789012345678, 223456789012345678", ["123456789012345678", "223456789012345678"]],
])("reads ADMIN_DISCORD_IDS when %s, with nothing logged", async (_case, value, ids) => {
  expect(await adminIds(value)).toEqual(ids);
  expect(errors).not.toHaveBeenCalled();
});

it.each([
  ["semicolons between IDs", "123456789012345678;223456789012345678"],
  ["an ID that is too short", "12345"],
  ["one bad ID among good ones", "123456789012345678,someone"],
])("starts without the list, and logs why, given %s", async (_case, value) => {
  expect(await adminIds(value)).toEqual([]);
  expect(errors).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(
      /^\[env\] ADMIN_DISCORD_IDS: ".+" is not a Discord user ID\. Ignoring ADMIN_DISCORD_IDS/,
    ),
  );
});

it("still refuses to start without a variable it needs", async () => {
  vi.stubEnv("DISCORD_TOKEN", "");
  await expect(import("./env.ts")).rejects.toThrow(/DISCORD_TOKEN/);
});
