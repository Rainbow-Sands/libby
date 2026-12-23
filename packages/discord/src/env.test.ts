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
  ["semicolons between IDs", "123456789012345678;223456789012345678", 1],
  ["an ID that is too short", "12345", 1],
  ["one bad entry among good IDs", "123456789012345678,pasted-secret", 2],
])(
  "starts without the list, and logs where but not what, given %s",
  async (_case, value, entry) => {
    expect(await adminIds(value)).toEqual([]);
    expect(errors).toHaveBeenCalledExactlyOnceWith(
      `[env] ADMIN_DISCORD_IDS: entry ${entry} is not a Discord user ID (17 to 20 digits, separated by commas). Ignoring ADMIN_DISCORD_IDS and carrying on; the web app won't start with this value.`,
    );
  },
);

it("still refuses to start without a variable it needs", async () => {
  vi.stubEnv("DISCORD_TOKEN", "");
  await expect(import("./env.ts")).rejects.toThrow(/DISCORD_TOKEN/);
});
