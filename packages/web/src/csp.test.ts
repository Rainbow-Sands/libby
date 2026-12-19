import { describe, expect, it } from "vitest";
import config from "../svelte.config.js";

const csp = config.kit?.csp;
const directives = csp?.directives ?? {};

describe("content security policy", () => {
  it("lets SvelteKit nonce or hash its own inline scripts", () => {
    expect(csp?.mode).toBe("auto");
  });

  // Paddle's sources are added per response only while billing is set up
  // ($lib/server/csp, hooks.server.ts).
  it("runs only same-origin scripts", () => {
    expect(directives["default-src"]).toEqual(["self"]);
    expect(directives["script-src"]).toEqual(["self"]);
    expect(directives["object-src"]).toEqual(["none"]);
    expect(directives["base-uri"]).toEqual(["self"]);
  });

  it("keeps inline styles to attributes", () => {
    expect(directives["style-src"]).not.toContain("unsafe-inline");
    expect(directives["style-src-attr"]).toEqual(["unsafe-inline"]);
  });

  it("talks only to its own server and cannot be framed", () => {
    expect(directives["connect-src"]).toEqual(["self"]);
    expect(directives["frame-ancestors"]).toEqual(["none"]);
  });

  it("lets forms redirect only to itself", () => {
    expect(directives["form-action"]).toEqual(["self"]);
  });

  it("names no third-party frame source", () => {
    expect(directives["frame-src"]).toBeUndefined();
  });

  it("allows only the external origins the app loads", () => {
    expect(directives["style-src"]).toEqual(["self", "https://fonts.googleapis.com"]);
    expect(directives["font-src"]).toEqual(["self", "https://fonts.gstatic.com"]);
    expect(directives["img-src"]).toEqual(["self", "https:", "blob:"]);
  });
});
