import { expect, test } from "vitest";
import { isConnectionFailure } from "./reachability.ts";

function fetchFailed(code: string) {
  return new TypeError("fetch failed", {
    cause: Object.assign(new Error(code), { code }),
  });
}

test.each(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ETIMEDOUT"])(
  "%s is an outage",
  (code) => {
    expect(isConnectionFailure(fetchFailed(code))).toBe(true);
  },
);

test("both addresses refused (happy eyeballs) is an outage", () => {
  const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
  const error = new TypeError("fetch failed", { cause: new AggregateError([refused, refused]) });
  expect(isConnectionFailure(error)).toBe(true);
});

test.each(["ECONNRESET", "EPIPE", "UND_ERR_SOCKET"])(
  "%s is not: the connection dropped mid-request, which one bad clip can cause",
  (code) => {
    expect(isConnectionFailure(fetchFailed(code))).toBe(false);
  },
);

test.each(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ERR_INVALID_URL"])(
  "%s is not: the server answered slowly, or the request was wrong",
  (code) => {
    expect(isConnectionFailure(fetchFailed(code))).toBe(false);
  },
);

test("an abort is not an outage", () => {
  expect(isConnectionFailure(new DOMException("aborted", "AbortError"))).toBe(false);
  expect(isConnectionFailure(new DOMException("timed out", "TimeoutError"))).toBe(false);
});
