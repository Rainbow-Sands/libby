import { describe, expect, it } from "vitest";
import {
  DEFAULT_REQUEST_TIMEOUT_SECONDS,
  MAX_REQUEST_TIMEOUT_SECONDS,
  requestTimeoutMs,
} from "../request-timeout.js";

describe("requestTimeoutMs", () => {
  it("gives an upload hours, not Node's five minutes, by default", () => {
    expect(requestTimeoutMs(undefined)).toBe(DEFAULT_REQUEST_TIMEOUT_SECONDS * 1000);
    expect(requestTimeoutMs("")).toBe(3 * 60 * 60 * 1000);
  });

  it("takes REQUEST_TIMEOUT in seconds, up to a week", () => {
    expect(requestTimeoutMs("900")).toBe(900_000);
    expect(requestTimeoutMs("1")).toBe(1000);
    expect(requestTimeoutMs(String(MAX_REQUEST_TIMEOUT_SECONDS))).toBe(604_800_000);
  });

  it("refuses anything but plain digits, so Number()'s other notations can't slip in", () => {
    for (const value of ["1e3", "0x10", "0b11", "1.5", "-5", "+900", " 900", "900 ", "soon"]) {
      expect(() => requestTimeoutMs(value), value).toThrow(/REQUEST_TIMEOUT must be/);
    }
  });

  it("refuses 0, which would turn the timeout off", () => {
    expect(() => requestTimeoutMs("0")).toThrow(/REQUEST_TIMEOUT must be/);
    expect(() => requestTimeoutMs("000")).toThrow(/REQUEST_TIMEOUT must be/);
  });

  it("refuses values past a week, before Node's nanosecond conversion could overflow", () => {
    for (const value of [
      String(MAX_REQUEST_TIMEOUT_SECONDS + 1),
      "18446744073709551616",
      "9".repeat(400),
    ]) {
      expect(() => requestTimeoutMs(value), value).toThrow(/from 1 to 604800/);
    }
  });
});
