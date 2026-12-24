import { afterEach, describe, expect, it, vi } from "vitest";
import { SESSION_MAX_AGE_SECONDS, signSessionToken } from "$lib/server/session-token";
import { fakeCookies } from "./test/route.ts";

const billing = vi.hoisted(() => ({ configured: false }));
const limits = vi.hoisted(() => [] as unknown[][]);
const keepLogPrivate = vi.hoisted(() => vi.fn());
vi.mock("@rainbot/db", () => ({
  keepLogPrivate,
  announceAudioLimit: async () => {},
  limitIdleTransactions: (...args: unknown[]) => void limits.push(args),
}));

vi.mock("$lib/server/env", () => ({
  SESSION_SECRET: "hook-test-secret",
  get BILLING_CONFIG() {
    return billing.configured ? { environment: "sandbox" } : null;
  },
}));

// The policy SvelteKit builds from kit.csp in svelte.config.js, abridged.
const KIT_POLICY =
  "default-src 'self'; script-src 'self' 'nonce-abc'; style-src 'self' https://fonts.googleapis.com 'nonce-abc'; frame-ancestors 'none'";

const { handle, handleError, init } = await import("./hooks.server.ts");

const user = { id: "user-1", username: "Wren" };

async function run(cookieValues: Record<string, string>) {
  const event = { cookies: fakeCookies(cookieValues), locals: {} as App.Locals };
  let html = "";
  const response = await handle({
    event,
    resolve: async (_event: unknown, options?: { transformPageChunk?: Function }) => {
      html = await options!.transformPageChunk!({ html: "<html%theme%>", done: true });
      return new Response(html, { headers: { "content-security-policy": KIT_POLICY } });
    },
  } as never);
  return {
    user: event.locals.user,
    timeZone: event.locals.timeZone,
    html,
    csp: response.headers.get("content-security-policy"),
  };
}

afterEach(() => {
  vi.useRealTimers();
  billing.configured = false;
});

it("has Postgres end transactions that go silent, from the start", () => {
  expect(limits).toEqual([[]]);
});

it("keeps private text out of the log from the start", async () => {
  expect(keepLogPrivate).not.toHaveBeenCalled();
  await init();
  expect(keepLogPrivate).toHaveBeenCalledOnce();
});

// As an argument of its own: keepLogPrivate can't clean what is in the text already.
it("logs an error that no page caught, and only the address of a page that isn't there", () => {
  const print = vi.spyOn(console, "error").mockImplementation(() => {});
  const event = { request: { method: "GET" }, url: new URL("http://x/campaigns/1?q=secret") };
  const error = new Error("query failed");
  const answers = [
    handleError({ event, error, status: 500, message: "Internal Error" } as never),
    handleError({ event, error, status: 404, message: "Not Found" } as never),
  ];
  // What it returned would be shown to the visitor.
  expect(answers).toEqual([undefined, undefined]);
  expect(print.mock.calls).toEqual([
    ["[%d] %s %s:", 500, "GET", "/campaigns/1", error],
    ["[%d] %s %s", 404, "GET", "/campaigns/1"],
  ]);
  print.mockRestore();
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

  it("sends the policy as built when billing isn't set up", async () => {
    const { csp } = await run({});
    expect(csp).toBe(KIT_POLICY);
    expect(csp).not.toContain("paddle");
  });

  it("lets Paddle.js load and frame its checkout when billing is set up", async () => {
    billing.configured = true;
    const { csp } = await run({});
    expect(csp).toContain("script-src 'self' 'nonce-abc' https://cdn.paddle.com;");
    expect(csp).toMatch(
      /style-src 'self' https:\/\/fonts\.googleapis\.com 'nonce-abc' https:\/\/cdn\.paddle\.com https:\/\/sandbox-cdn\.paddle\.com 'sha256-[^']+';/,
    );
    expect(csp).toContain("frame-src 'self' https://buy.paddle.com https://sandbox-buy.paddle.com");
    expect(csp).toContain("frame-ancestors 'none'");
  });
});
