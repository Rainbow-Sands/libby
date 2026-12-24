import { afterEach, describe, expect, it, vi } from "vitest";
// Nearly all that env.ts loads. The first load takes seconds on a busy computer, and here
// it doesn't count against a test's time; loading it afresh later is quick.
import "@rainbot/db";
import { devLoginAllowed, devUserId } from "./dev-login";

describe("devLoginAllowed", () => {
  it("is off under NODE_ENV=production even with LIBBY_DEV_LOGIN=1", () => {
    expect(devLoginAllowed({ dev: true, nodeEnv: "production", flag: "1" })).toBe(false);
    expect(devLoginAllowed({ dev: false, nodeEnv: "production", flag: "1" })).toBe(false);
  });

  it("is off in development without LIBBY_DEV_LOGIN=1", () => {
    expect(devLoginAllowed({ dev: true, nodeEnv: "development", flag: undefined })).toBe(false);
    expect(devLoginAllowed({ dev: true, nodeEnv: "development", flag: "" })).toBe(false);
    expect(devLoginAllowed({ dev: true, nodeEnv: "development", flag: "0" })).toBe(false);
    expect(devLoginAllowed({ dev: true, nodeEnv: "development", flag: "true" })).toBe(false);
  });

  it("is off without NODE_ENV=development, whatever the flag", () => {
    expect(devLoginAllowed({ dev: true, nodeEnv: undefined, flag: "1" })).toBe(false);
    expect(devLoginAllowed({ dev: true, nodeEnv: "test", flag: "1" })).toBe(false);
  });

  it("is off in a production build, where SvelteKit's dev flag is false", () => {
    expect(devLoginAllowed({ dev: false, nodeEnv: "development", flag: "1" })).toBe(false);
  });

  it("is on only with NODE_ENV=development and LIBBY_DEV_LOGIN=1 in dev", () => {
    expect(devLoginAllowed({ dev: true, nodeEnv: "development", flag: "1" })).toBe(true);
  });
});

// The real wiring in env.ts, with SvelteKit's modules stood in for.
async function devLogin(options: {
  dev: boolean;
  nodeEnv: string;
  flag?: string;
}): Promise<boolean> {
  vi.resetModules();
  process.env.NODE_ENV = options.nodeEnv;
  vi.doMock("$app/environment", () => ({ building: false, dev: options.dev }));
  vi.doMock("$env/dynamic/private", () => ({
    env: {
      DISCORD_APPLICATION_ID: "app",
      DISCORD_CLIENT_SECRET: "secret",
      SESSION_SECRET: "session",
      S3_BUCKET_ARTIFACT: "artifacts",
      S3_BUCKET_AUDIO: "audio",
      S3_REGION: "us-east-1",
      SECRETS_KEY: "key",
      ...(options.flag === undefined ? {} : { LIBBY_DEV_LOGIN: options.flag }),
    },
  }));
  const { DEV_LOGIN } = await import("./env");
  return DEV_LOGIN;
}

describe("DEV_LOGIN in env.ts", () => {
  const savedNodeEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = savedNodeEnv;
    vi.doUnmock("$app/environment");
    vi.doUnmock("$env/dynamic/private");
    vi.resetModules();
  });

  it("is off under NODE_ENV=production with LIBBY_DEV_LOGIN=1", async () => {
    expect(await devLogin({ dev: true, nodeEnv: "production", flag: "1" })).toBe(false);
  });

  it("is off in development without the flag", async () => {
    expect(await devLogin({ dev: true, nodeEnv: "development" })).toBe(false);
  });

  it("is off in a production build even with both set", async () => {
    expect(await devLogin({ dev: false, nodeEnv: "development", flag: "1" })).toBe(false);
  });

  it("is on with NODE_ENV=development and LIBBY_DEV_LOGIN=1", async () => {
    expect(await devLogin({ dev: true, nodeEnv: "development", flag: "1" })).toBe(true);
  });
});

describe("devUserId", () => {
  it("gives the same Discord-shaped id for the same name", () => {
    expect(devUserId("Mira")).toBe(devUserId("Mira"));
    expect(devUserId("Mira")).toMatch(/^\d{18}$/);
    expect(devUserId("Mira")).not.toBe(devUserId("Thorin"));
  });
});
