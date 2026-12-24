import { afterEach, beforeEach, expect, it, vi } from "vitest";
// All that env.ts loads. The first load takes seconds on a busy computer, and here
// it doesn't count against a test's time; loading it afresh later is quick.
import "@rainbot/db";
import "./voice-channel-watch.ts";

// Loads the real env.ts. A bad ADMIN_DISCORD_IDS must not stop the bot: it
// only words one /link-campaign reply, and a stopped bot records nothing.

const REQUIRED = [
  "DISCORD_TOKEN",
  "DISCORD_APPLICATION_ID",
  "WEB_URL",
  "S3_BUCKET_AUDIO",
  "S3_REGION",
];
const FOR_ASK_LIBBY = ["S3_BUCKET_ARTIFACT", "SECRETS_KEY"];
const errors = vi.spyOn(console, "error");

async function adminIds(value: string | undefined): Promise<string[]> {
  vi.stubEnv("ADMIN_DISCORD_IDS", value);
  return [...(await import("./env.ts")).ADMIN_DISCORD_IDS];
}

beforeEach(() => {
  vi.resetModules();
  errors.mockReset();
  for (const name of [...REQUIRED, ...FOR_ASK_LIBBY]) vi.stubEnv(name, "set");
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

it.each(REQUIRED)("still refuses to start without %s", async (name) => {
  vi.stubEnv(name, "");
  await expect(import("./env.ts")).rejects.toThrow(name);
});

it.each([
  ["S3_BUCKET_ARTIFACT", ""],
  ["SECRETS_KEY", ""],
  ["AI_CHAT_TIMEOUT_SECONDS", "five"],
])("turns off only Ask Libby when %s is '%s'", async (name, value) => {
  expect((await import("./env.ts")).ASK_LIBBY_WORKS).toBe(true);
  vi.resetModules();
  vi.stubEnv(name, value);
  expect((await import("./env.ts")).ASK_LIBBY_WORKS).toBe(false);
  expect(errors).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(name));
});

it("uses the default for a bad EMPTY_CHANNEL_GRACE_SECONDS", async () => {
  vi.stubEnv("EMPTY_CHANNEL_GRACE_SECONDS", "soon");
  expect((await import("./env.ts")).EMPTY_CHANNEL_GRACE_MS).toBe(120_000);
  expect(errors).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("EMPTY_CHANNEL_GRACE_SECONDS"),
  );
});
