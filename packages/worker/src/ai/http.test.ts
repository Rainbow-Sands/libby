import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, expect, test } from "vitest";
import { fetchWithTimeout, isSlowResponse } from "./http.ts";
import { isConnectionFailure } from "./reachability.ts";

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

test.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"])(
  "%s is a slow response, not an outage",
  (code) => {
    const error = new TypeError("fetch failed", { cause: coded(code) });
    expect(isSlowResponse(error)).toBe(true);
    expect(isConnectionFailure(error)).toBe(false);
  },
);

test("a slow response is found under the AI SDK's own wrapping", () => {
  const sdk = new Error("Cannot connect to API: Headers Timeout Error", {
    cause: coded("UND_ERR_HEADERS_TIMEOUT"),
  });
  expect(isSlowResponse(new Error("stream failed", { cause: sdk }))).toBe(true);
});

test("a connect timeout is an outage, not a slow response", () => {
  const error = new TypeError("fetch failed", { cause: coded("UND_ERR_CONNECT_TIMEOUT") });
  expect(isSlowResponse(error)).toBe(false);
  expect(isConnectionFailure(error)).toBe(true);
});

test.each([
  ["a refused connection", coded("ECONNREFUSED")],
  ["a dropped connection", coded("ECONNRESET")],
  ["a plain error", new Error("500 Internal Server Error")],
  ["an abort", Object.assign(new Error("aborted"), { name: "AbortError" })],
  ["nothing", undefined],
])("%s is not a slow response", (_name, error) => {
  expect(isSlowResponse(error)).toBe(false);
});

test("an abort wrapping a timeout is the job's own, not a slow provider", () => {
  const abort = Object.assign(new Error("aborted"), {
    name: "AbortError",
    cause: coded("UND_ERR_HEADERS_TIMEOUT"),
  });
  expect(isSlowResponse(abort)).toBe(false);
});

// A server that sends its headers after `headersAfter` milliseconds. undici
// checks its timeouts about every half second, hence the margins.
let server: http.Server;
let url = "";
let headersAfter = 0;

beforeAll(async () => {
  server = http.createServer((_request, response) => {
    setTimeout(() => {
      if (response.destroyed) return;
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    }, headersAfter);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
});

test("a fetch waits for headers as long as its timeout allows", async () => {
  headersAfter = 600;
  const response = await fetchWithTimeout(3000)(url);
  expect(await response.text()).toBe("ok");
});

test("a fetch gives up as a slow response once its timeout passes", async () => {
  headersAfter = 2500;
  const failure = await fetchWithTimeout(500)(url).catch((error: unknown) => error);
  expect(isSlowResponse(failure)).toBe(true);
  expect(isConnectionFailure(failure)).toBe(false);
});
