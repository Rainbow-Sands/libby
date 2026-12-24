import { beforeEach, describe, expect, it, vi } from "vitest";
import { verifySessionToken } from "$lib/server/session-token";
import { devUserId } from "$lib/server/dev-login";
import { fakeCookies, formRequest, outcome, routeEvent } from "../../../test/route.ts";

const SECRET = "test-session-secret";
const flags = vi.hoisted(() => ({ devLogin: false }));

vi.mock("$lib/server/env", () => ({
  SESSION_SECRET: "test-session-secret",
  BILLING_CONFIG: null,
  get DEV_LOGIN() {
    return flags.devLogin;
  },
}));

vi.mock("@rainbot/db", () => ({
  audioLimit: () => ({ days: null, problem: null }),
  listUsersForAdmin: vi.fn(async () => [
    {
      id: "100000000000000001",
      username: "Ada",
      isAdmin: true,
      subscriptionStatus: "none",
      lastSeenAt: null,
      createdAt: new Date(),
      dmCount: 0,
      playerCount: 0,
    },
  ]),
  recordUserSignIn: vi.fn(async () => {}),
  setDmFreeAccess: vi.fn(async () => true),
}));

const { load, actions } = await import("./+page.server.ts");
const { load: layoutLoad } = await import("../../+layout.server.ts");
const { load: loginLoad } = await import("../login/+page.server.ts");
const db = await import("@rainbot/db");

const ORIGIN = "http://libby.test";

function signIn(fields: Record<string, string>, cookies = fakeCookies()) {
  const url = `${ORIGIN}/auth/dev`;
  return {
    cookies,
    result: outcome(() =>
      actions.default(
        routeEvent(actions.default, { url, request: formRequest(fields, url), cookies }) as never,
      ),
    ),
  };
}

function view(path = "/auth/dev") {
  return outcome(() => load(routeEvent(load, { url: `${ORIGIN}${path}` }) as never));
}

beforeEach(() => {
  vi.mocked(db.recordUserSignIn).mockClear();
  vi.mocked(db.setDmFreeAccess).mockClear();
});

describe("/auth/dev when dev sign-in is off", () => {
  beforeEach(() => {
    flags.devLogin = false;
  });

  it("answers 404 to the page, not 403", async () => {
    expect(await view()).toMatchObject({ kind: "error", status: 404 });
    expect(db.listUsersForAdmin).not.toHaveBeenCalled();
  });

  it("answers 404 to a sign-in and sets no cookie", async () => {
    const { result, cookies } = signIn({ username: "Mira", admin: "on" });
    expect(await result).toMatchObject({ kind: "error", status: 404 });
    expect(cookies.writes).toEqual([]);
    expect(db.recordUserSignIn).not.toHaveBeenCalled();
  });

  it("shows no dev sign-in marker or button", async () => {
    const layout = await outcome(() =>
      layoutLoad(routeEvent(layoutLoad, { url: ORIGIN }) as never),
    );
    expect(layout).toMatchObject({ kind: "ok", value: { devLogin: false } });
    const login = await outcome(() =>
      loginLoad(routeEvent(loginLoad, { url: `${ORIGIN}/auth/login` }) as never),
    );
    expect(login).toMatchObject({ kind: "ok", value: { devLogin: false } });
  });
});

describe("/auth/dev when dev sign-in is on", () => {
  beforeEach(() => {
    flags.devLogin = true;
  });

  it("lists local users to sign in as", async () => {
    expect(await view("/auth/dev?returnTo=/campaigns/abc")).toMatchObject({
      kind: "ok",
      value: {
        returnTo: "/campaigns/abc",
        users: [{ id: "100000000000000001", username: "Ada", isAdmin: true }],
      },
    });
  });

  it("creates the user and signs them in with the normal session cookie", async () => {
    const { result, cookies } = signIn({
      username: "Mira",
      subscribed: "on",
      returnTo: "/campaigns/abc",
    });
    expect(await result).toEqual({ kind: "redirect", status: 303, location: "/campaigns/abc" });

    const id = devUserId("Mira");
    expect(db.recordUserSignIn).toHaveBeenCalledWith(
      { id, username: "Mira" },
      { isAdmin: false, source: "dev_sign_in" },
    );
    expect(db.setDmFreeAccess).toHaveBeenCalledWith(id, id, true);

    const write = cookies.writes.find((entry) => entry.name === "session");
    expect(write?.options).toMatchObject({ path: "/", httpOnly: true, sameSite: "lax" });
    expect(verifySessionToken(write?.value ?? "", SECRET)).toEqual({ id, username: "Mira" });
  });

  it("makes an admin when asked, and signs in as an existing user by id", async () => {
    const { result, cookies } = signIn({
      id: "100000000000000001",
      username: "Ada",
      admin: "on",
    });
    expect(await result).toEqual({ kind: "redirect", status: 303, location: "/" });
    expect(db.recordUserSignIn).toHaveBeenCalledWith(
      { id: "100000000000000001", username: "Ada" },
      { isAdmin: true, source: "dev_sign_in" },
    );
    expect(db.setDmFreeAccess).not.toHaveBeenCalled();
    expect(verifySessionToken(cookies.jar.get("session") ?? "", SECRET)?.id).toBe(
      "100000000000000001",
    );
  });

  it("never returns to another site", async () => {
    const { result } = signIn({ username: "Mira", returnTo: "https://evil.example/" });
    expect(await result).toEqual({ kind: "redirect", status: 303, location: "/" });
  });

  it("asks again for a missing name", async () => {
    const { result, cookies } = signIn({ username: "  " });
    expect(await result).toMatchObject({ kind: "fail", status: 400 });
    expect(cookies.writes).toEqual([]);
  });

  it("shows the dev sign-in marker and button", async () => {
    const layout = await outcome(() =>
      layoutLoad(routeEvent(layoutLoad, { url: ORIGIN }) as never),
    );
    expect(layout).toMatchObject({ kind: "ok", value: { devLogin: true } });
    const login = await outcome(() =>
      loginLoad(routeEvent(loginLoad, { url: `${ORIGIN}/auth/login` }) as never),
    );
    expect(login).toMatchObject({ kind: "ok", value: { devLogin: true } });
  });
});
