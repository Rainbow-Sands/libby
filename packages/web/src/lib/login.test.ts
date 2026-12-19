import { describe, expect, test } from "vitest";
import { discordLoginHref, loginHref, safeReturnTo } from "./login.ts";

const here = { pathname: "/campaigns/1/world/hollowmere", search: "?asOf=7", hash: "#facts" };

describe("login links", () => {
  test("pages that need a login redirect to Libby's own login page", () => {
    expect(loginHref(here)).toBe(
      "/auth/login?returnTo=%2Fcampaigns%2F1%2Fworld%2Fhollowmere%3FasOf%3D7",
    );
  });

  test("links people click go straight to Discord, keeping the anchor", () => {
    expect(discordLoginHref(here, { withHash: true })).toBe(
      "/auth/discord?returnTo=%2Fcampaigns%2F1%2Fworld%2Fhollowmere%3FasOf%3D7%23facts",
    );
    expect(discordLoginHref("/campaigns/1")).toBe("/auth/discord?returnTo=%2Fcampaigns%2F1");
  });
});

describe("safeReturnTo", () => {
  const origin = "https://libby.example";

  test.each([
    ["/", "/"],
    ["/campaigns/1?tab=record#at-12", "/campaigns/1?tab=record#at-12"],
    ["/campaigns/1/world?q=a%20b", "/campaigns/1/world?q=a%20b"],
    ["/campaigns/.hidden/..x", "/campaigns/.hidden/..x"],
    ["/campaigns/1?next=/../x#/./y", "/campaigns/1?next=/../x#/./y"],
  ])("keeps %j as %j", (path, expected) => expect(safeReturnTo(path, origin)).toBe(expected));

  test.each([
    null,
    undefined,
    "",
    "campaigns/1",
    // Browsers drop tabs and newlines, which would leave //evil.example.
    "/\t/evil.example",
    "/\n/evil.example",
    "/\r/evil.example",
    "/ /evil.example",
    "/\u0000/evil.example",
    "/%09/evil.example",
    "/%0A/evil.example",
    "/%0D/evil.example",
    // Slashes and backslashes, plain and encoded.
    "//evil.example",
    "///evil.example",
    "/\\evil.example",
    "\\/evil.example",
    "/%2F/evil.example",
    "/%2f/evil.example",
    "%2F%2Fevil.example",
    "/%5Cevil.example",
    "/%5cevil.example",
    "/%",
    // Dot segments, which the URL parser removes: /.//x would come back as //x.
    "/.//evil.example",
    "/%2e//evil.example",
    "/%2E//evil.example",
    "/..//evil.example",
    "/.%2e//evil.example",
    "/a/..//evil.example",
    "/a/%2e%2e//evil.example",
    "/./%2fevil.example",
    "/..///evil.example",
    "/./",
    "/campaigns/../admin",
    "/campaigns/.",
    // Not paths at all.
    "https://evil.example",
    "http://libby.example/campaigns",
    "javascript:alert(1)",
    "/javascript:alert(1)\n",
  ])("refuses %j", (path) => expect(safeReturnTo(path, origin)).toBeNull());
});

// Whatever the input, the redirect target (null means "/") must be a path on
// this site: one "/" then something that is not a slash or backslash.
describe("safeReturnTo never leaves the site", () => {
  const origin = "https://libby.example";
  const starts = [
    "/",
    "/a/",
    "/a/b/",
    "/./",
    "/../",
    "/%2e/",
    "/%2E%2e/",
    "/.%2e/",
    "/a/..",
    "/a/%2e%2e",
  ];
  const middles = [
    "/",
    "//",
    "%2f",
    "%2F/",
    "\\",
    "%5c",
    "%5C/",
    "\t/",
    "%09/",
    "\n",
    "%0d%0a/",
    " /",
    "./",
    "../",
    "%2e/",
    "%2e%2e/",
    ".%2e/",
    "%252e/",
    "%252f",
    "",
  ];
  const ends = [
    "evil.example",
    "/evil.example",
    "evil.example/path?q=1#h",
    "@evil.example",
    ":evil",
  ];
  const inputs = [
    ...starts.flatMap((start) =>
      middles.flatMap((middle) => ends.map((end) => start + middle + end)),
    ),
    "https://evil.example",
    "javascript:alert(1)",
    "\\\\evil.example",
    "/\u3000/evil.example",
    "/\u2028/evil.example",
    "/\uff0f/evil.example",
  ];

  test("covers enough inputs to mean something", () => expect(inputs.length).toBeGreaterThan(900));

  test.each(inputs.map((input) => [input]))("%j", (input) => {
    const target = safeReturnTo(input, origin) ?? "/";
    expect(target).toMatch(/^\/(?:$|[^/\\])/);
    expect(new URL(target, origin).origin).toBe(origin);
    // The same once more, as a query parameter the routes read it from.
    const fromQuery = new URL(`${origin}/auth/login?returnTo=${encodeURIComponent(input)}`);
    const viaQuery = safeReturnTo(fromQuery.searchParams.get("returnTo"), origin) ?? "/";
    expect(viaQuery).toMatch(/^\/(?:$|[^/\\])/);
    expect(new URL(viaQuery, origin).origin).toBe(origin);
  });
});
