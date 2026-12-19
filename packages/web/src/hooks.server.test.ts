import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_MAX_AGE_SECONDS, signSessionToken } from "$lib/server/session-token";
import { fakeCookies } from "./test/route.ts";

vi.mock("$lib/server/env", () => ({ SESSION_SECRET: "hook-test-secret" }));

const { handle } = await import("./hooks.server.ts");

const user = { id: "user-1", username: "Wren" };

async function run(cookieValues: Record<string, string>) {
  const event = { cookies: fakeCookies(cookieValues), locals: {} as App.Locals };
  let html = "";
  await handle({
    event,
    resolve: async (_event: unknown, options?: { transformPageChunk?: Function }) => {
      html = await options!.transformPageChunk!({ html: "<html%theme%>", done: true });
      return new Response(html);
    },
  } as never);
  return { user: event.locals.user, timeZone: event.locals.timeZone, html };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("handle", () => {
  it("signs in the person whose session cookie verifies", async () => {
    const token = signSessionToken(user, "hook-test-secret");
    expect((await run({ session: token })).user).toEqual(user);
  });

  it("treats no cookie as signed out", async () => {
    expect((await run({})).user).toBeNull();
  });

  it("refuses a cookie signed with another secret", async () => {
    const token = signSessionToken(user, "someone-elses-secret");
    expect((await run({ session: token })).user).toBeNull();
  });

  it("refuses a cookie whose user was changed after signing", async () => {
    const token = signSessionToken(user, "hook-test-secret");
    const [, signature] = token.split(".");
    const payload = JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString());
    const changed = Buffer.from(JSON.stringify({ ...payload, id: "admin" })).toString("base64url");
    expect((await run({ session: `${changed}.${signature}` })).user).toBeNull();
  });

  it("refuses a cookie once its login has expired", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 0, 1));
    const token = signSessionToken(user, "hook-test-secret");
    vi.setSystemTime(Date.UTC(2026, 0, 1) + SESSION_MAX_AGE_SECONDS * 1000);
    expect((await run({ session: token })).user).toBeNull();
  });

  it("renders only a known theme into the page", async () => {
    expect((await run({ theme: "dark" })).html).toBe('<html data-theme="dark">');
    expect((await run({})).html).toBe("<html>");
    expect((await run({ theme: '"><script>alert(1)</script>' })).html).toBe("<html>");
  });

  it("reads the reader's time zone from the tz cookie", async () => {
    expect((await run({ tz: "America/St_Johns" })).timeZone).toBe("America/St_Johns");
    expect((await run({})).timeZone).toBeNull();
  });

  it("ignores a tz cookie that isn't a real time zone", async () => {
    for (const tz of ["Mars/Olympus_Mons", "+05:00", "<script>", ""]) {
      expect((await run({ tz })).timeZone).toBeNull();
    }
  });
});
