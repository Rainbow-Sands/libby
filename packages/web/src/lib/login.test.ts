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
    ["/campaigns/../admin", "/admin"],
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
    // Not paths at all.
    "https://evil.example",
    "http://libby.example/campaigns",
    "javascript:alert(1)",
    "/javascript:alert(1)\n",
  ])("refuses %j", (path) => expect(safeReturnTo(path, origin)).toBeNull());
});
