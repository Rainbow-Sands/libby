import { describe, expect, it } from "vitest";
import { addCspSources, allowPaddle, PADDLE_CSP_SOURCES } from "./csp.ts";

describe("addCspSources", () => {
  it("appends sources to the directives the policy has", () => {
    expect(
      addCspSources("default-src 'self'; script-src 'self' 'nonce-x'", {
        "script-src": ["https://cdn.example"],
      }),
    ).toBe("default-src 'self'; script-src 'self' 'nonce-x' https://cdn.example");
  });

  it("starts a missing directive from default-src, which it fell back to", () => {
    expect(addCspSources("default-src 'self'", { "frame-src": ["https://a.example"] })).toBe(
      "default-src 'self'; frame-src 'self' https://a.example",
    );
  });

  it("adds a source only once", () => {
    expect(
      addCspSources("script-src 'self' https://a.example", { "script-src": ["https://a.example"] }),
    ).toBe("script-src 'self' https://a.example");
  });
});

describe("allowPaddle", () => {
  it("adds Paddle's sources to a page's policy", () => {
    const response = allowPaddle(
      new Response("", { headers: { "content-security-policy": "default-src 'self'" } }),
    );
    const csp = response.headers.get("content-security-policy")!;
    for (const sources of Object.values(PADDLE_CSP_SOURCES)) {
      for (const source of sources) expect(csp).toContain(source);
    }
  });

  it("adds no style hash where every inline style is already allowed", () => {
    const response = allowPaddle(
      new Response("", {
        headers: { "content-security-policy": "style-src 'self' 'unsafe-inline'" },
      }),
    );
    expect(response.headers.get("content-security-policy")).toBe(
      "style-src 'self' 'unsafe-inline' https://cdn.paddle.com https://sandbox-cdn.paddle.com; " +
        "script-src https://cdn.paddle.com; " +
        "frame-src https://buy.paddle.com https://sandbox-buy.paddle.com",
    );
  });

  it("leaves a response without a policy alone", () => {
    const response = allowPaddle(new Response(""));
    expect(response.headers.has("content-security-policy")).toBe(false);
  });
});
