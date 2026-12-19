import { describe, expect, it } from "vitest";
import config from "../svelte.config.js";

const csp = config.kit?.csp;
const directives = csp?.directives ?? {};

describe("content security policy", () => {
  it("lets SvelteKit nonce or hash its own inline scripts", () => {
    expect(csp?.mode).toBe("auto");
  });

  it("runs only same-origin scripts and Paddle.js", () => {
    expect(directives["default-src"]).toEqual(["self"]);
    expect(directives["script-src"]).toEqual(["self", "https://cdn.paddle.com"]);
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

  it("frames only Paddle's checkout", () => {
    expect(directives["frame-src"]).toEqual([
      "https://buy.paddle.com",
      "https://sandbox-buy.paddle.com",
    ]);
  });

  it("allows only the external origins the app loads", () => {
    expect(directives["style-src"]).toEqual([
      "self",
      "https://fonts.googleapis.com",
      "https://cdn.paddle.com",
      "https://sandbox-cdn.paddle.com",
      expect.stringMatching(/^sha256-/),
    ]);
    expect(directives["font-src"]).toEqual(["self", "https://fonts.gstatic.com"]);
    expect(directives["img-src"]).toEqual(["self", "https:", "blob:"]);
  });
});
