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
  test.each(["/", "/campaigns/1?tab=record#at-12"])("keeps %j", (path) =>
    expect(safeReturnTo(path)).toBe(path),
  );

  test.each([null, undefined, "", "https://evil.example", "//evil.example", "/\\evil.example"])(
    "refuses %j",
    (path) => expect(safeReturnTo(path)).toBeNull(),
  );
});
