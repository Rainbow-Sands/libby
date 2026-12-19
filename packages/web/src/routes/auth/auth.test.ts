import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifySessionToken } from "$lib/server/session-token";
import { fakeCookies, outcome, routeEvent } from "../../test/route.ts";

const SECRET = "test-session-secret";

vi.mock("$lib/server/env", () => ({
  DISCORD_APPLICATION_ID: "app-123",
  DISCORD_CLIENT_SECRET: "client-secret",
  SESSION_SECRET: "test-session-secret",
  ADMIN_DISCORD_IDS: new Set(["owner-1"]),
  DEV_LOGIN: false,
}));

vi.mock("@rainbot/db", () => ({ recordUserSignIn: vi.fn(async () => {}) }));

const { GET: discord } = await import("./discord/+server.ts");
const { GET: callback } = await import("./callback/+server.ts");
const { GET: logout } = await import("./logout/+server.ts");
const { load: loginLoad } = await import("./login/+page.server.ts");
const { recordUserSignIn } = await import("@rainbot/db");

const ORIGIN = "http://libby.test";

// Discord's token and user endpoints; nothing leaves the test.
const fetchMock = vi.fn<typeof fetch>();

function discordResponds(
  user: { id: string; username: string; global_name: string | null } = {
    id: "user-1",
    username: "wren",
    global_name: "Wren",
  },
) {
  fetchMock.mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith("/oauth2/token")) return Response.json({ access_token: "token-abc" });
    if (url.endsWith("/users/@me")) return Response.json(user);
    return new Response("unexpected", { status: 500 });
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
  vi.mocked(recordUserSignIn).mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("GET /auth/discord", () => {
  async function start(returnTo?: string, cookies = fakeCookies()) {
    const url = new URL("/auth/discord", ORIGIN);
    if (returnTo !== undefined) url.searchParams.set("returnTo", returnTo);
    const result = await outcome(() =>
      discord(routeEvent(discord, { url: url.href, cookies }) as never),
    );
    return { result, cookies };
  }

  it("sends the browser to Discord with a fresh state it also keeps in a cookie", async () => {
    const { result, cookies } = await start();
    expect(result).toMatchObject({ kind: "redirect", status: 302 });
    const location = new URL((result as { location: string }).location);
    expect(location.origin + location.pathname).toBe("https://discord.com/oauth2/authorize");

    const state = cookies.jar.get("oauth_state");
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(location.searchParams.get("state")).toBe(state);
    expect(location.searchParams.get("client_id")).toBe("app-123");
    expect(location.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(cookies.writes.find((write) => write.name === "oauth_state")?.options).toMatchObject({
      path: "/",
      httpOnly: true,
      sameSite: "lax",
    });
  });

  it("asks Discord only who the person is, never for their servers or permissions", async () => {
    const { result } = await start();
    const location = new URL((result as { location: string }).location);
    expect(location.searchParams.get("scope")).toBe("identify");
  });

  it("uses a new state each time", async () => {
    const first = await start();
    const second = await start();
    expect(first.cookies.jar.get("oauth_state")).not.toBe(second.cookies.jar.get("oauth_state"));
  });

  it("keeps a same-site returnTo for after sign-in", async () => {
    const { cookies } = await start("/campaigns/abc/sessions/def?tab=transcript");
    expect(cookies.jar.get("oauth_return")).toBe("/campaigns/abc/sessions/def?tab=transcript");
  });

  it.each(["https://evil.example/", "//evil.example", "/\\evil.example", "javascript:alert(1)"])(
    "drops an off-site returnTo %s and any stale one",
    async (returnTo) => {
      const cookies = fakeCookies({ oauth_return: "/old" });
      await start(returnTo, cookies);
      expect(cookies.jar.has("oauth_return")).toBe(false);
    },
  );
});

describe("GET /auth/callback", () => {
  async function finish(
    query: Record<string, string>,
    cookieValues: Record<string, string> = { oauth_state: "state-1" },
  ) {
    const url = new URL("/auth/callback", ORIGIN);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
    const cookies = fakeCookies(cookieValues);
    const result = await outcome(() =>
      callback(routeEvent(callback, { url: url.href, cookies }) as never),
    );
    return { result, cookies };
  }

  it("signs the person in and returns them where they were going", async () => {
    discordResponds();
    const { result, cookies } = await finish(
      { code: "code-1", state: "state-1" },
      { oauth_state: "state-1", oauth_return: "/campaigns/abc" },
    );
    expect(result).toEqual({ kind: "redirect", status: 303, location: "/campaigns/abc" });

    const token = cookies.jar.get("session")!;
    expect(verifySessionToken(token, SECRET)).toEqual({ id: "user-1", username: "Wren" });
    expect(cookies.writes.find((write) => write.name === "session")?.options).toMatchObject({
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 7,
    });
    expect(cookies.jar.has("oauth_state")).toBe(false);
    expect(cookies.jar.has("oauth_return")).toBe(false);
  });

  it("exchanges the code for the same redirect URI it sent to Discord", async () => {
    discordResponds();
    await finish({ code: "code-1", state: "state-1" });
    const [tokenUrl, init] = fetchMock.mock.calls[0]!;
    expect(String(tokenUrl)).toBe("https://discord.com/api/oauth2/token");
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("code")).toBe("code-1");
    expect(form.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    const [, userInit] = fetchMock.mock.calls[1]!;
    expect(userInit?.headers).toEqual({ Authorization: "Bearer token-abc" });
  });

  it("records the sign-in, granting admin only to the configured ids", async () => {
    discordResponds({ id: "owner-1", username: "owner", global_name: null });
    await finish({ code: "code-1", state: "state-1" });
    expect(recordUserSignIn).toHaveBeenCalledWith(
      { id: "owner-1", username: "owner" },
      { isAdmin: true },
    );

    discordResponds();
    await finish({ code: "code-1", state: "state-1" });
    expect(recordUserSignIn).toHaveBeenLastCalledWith(
      { id: "user-1", username: "Wren" },
      { isAdmin: false },
    );
  });

  it.each([
    ["a missing code", { state: "state-1" }, { oauth_state: "state-1" }],
    ["a missing state", { code: "code-1" }, { oauth_state: "state-1" }],
    ["no state cookie", { code: "code-1", state: "state-1" }, {}],
    ["a state that doesn't match", { code: "code-1", state: "forged" }, { oauth_state: "state-1" }],
  ])("refuses %s without calling Discord", async (_name, query, cookieValues) => {
    const { result, cookies } = await finish(query, cookieValues);
    expect(result).toMatchObject({ kind: "error", status: 400 });
    expect((result as { message: string }).message).toMatch(
      /^Libby couldn't finish signing you in/,
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(cookies.jar.has("session")).toBe(false);
  });

  it("goes home when the return cookie points off-site", async () => {
    discordResponds();
    const { result } = await finish(
      { code: "code-1", state: "state-1" },
      { oauth_state: "state-1", oauth_return: "//evil.example/steal" },
    );
    expect(result).toEqual({ kind: "redirect", status: 303, location: "/" });
  });

  it("sets no session when Discord refuses the code", async () => {
    fetchMock.mockResolvedValue(new Response("bad code", { status: 400 }));
    const cookies = fakeCookies({ oauth_state: "state-1" });
    const url = `${ORIGIN}/auth/callback?code=code-1&state=state-1`;
    await expect(callback(routeEvent(callback, { url, cookies }) as never)).rejects.toThrow(
      "Token exchange failed: 400",
    );
    expect(cookies.jar.has("session")).toBe(false);
    expect(recordUserSignIn).not.toHaveBeenCalled();
  });
});

describe("/auth/login", () => {
  async function load(returnTo: string | null, user: string | null) {
    const url = new URL("/auth/login", ORIGIN);
    if (returnTo !== null) url.searchParams.set("returnTo", returnTo);
    return outcome(() => loginLoad(routeEvent(loginLoad, { url: url.href, user }) as never));
  }

  it("offers the sign-in button with a safe return path", async () => {
    expect(await load("/campaigns/abc?tab=world", null)).toEqual({
      kind: "ok",
      value: { returnTo: "/campaigns/abc?tab=world", devLogin: false },
    });
    expect(await load("https://evil.example", null)).toEqual({
      kind: "ok",
      value: { returnTo: null, devLogin: false },
    });
  });

  it("sends someone already signed in on, never off-site", async () => {
    expect(await load("/campaigns/abc", "user-1")).toEqual({
      kind: "redirect",
      status: 303,
      location: "/campaigns/abc",
    });
    expect(await load("//evil.example", "user-1")).toEqual({
      kind: "redirect",
      status: 303,
      location: "/",
    });
  });
});

describe("GET /auth/logout", () => {
  it("drops the session cookie and goes home", async () => {
    const cookies = fakeCookies({ session: "token" });
    const result = await outcome(() =>
      logout(routeEvent(logout, { url: `${ORIGIN}/auth/logout`, cookies, user: "u" }) as never),
    );
    expect(result).toEqual({ kind: "redirect", status: 303, location: "/" });
    expect(cookies.writes).toEqual([{ name: "session", value: null, options: { path: "/" } }]);
  });
});
