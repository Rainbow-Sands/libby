import path from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fallbackDir,
  otherSessionDir,
  recordingsDir,
  recordingsDirs,
  refuseFallback,
} from "./recordings-dir.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  refuseFallback(null);
});

describe("recordingsDir", () => {
  it("uses RECORDINGS_DIR when it is set", () => {
    expect(recordingsDir({ RECORDINGS_DIR: "/var/lib/rainbot/recordings" })).toBe(
      "/var/lib/rainbot/recordings",
    );
  });

  it("defaults to the system temp directory", () => {
    expect(recordingsDir({})).toBe(path.join(tmpdir(), "rainbot"));
    expect(fallbackDir({})).toBe(path.join(tmpdir(), "rainbot-fallback"));
  });

  it("is one place when both are the same", () => {
    expect(recordingsDirs({ RECORDINGS_DIR: "/a/b", RECORDINGS_FALLBACK_DIR: "/a/b/" })).toEqual([
      "/a/b",
    ]);
  });
});

describe("the other place of a session", () => {
  it("is the same session's directory in the other folder, and no other's", () => {
    vi.stubEnv("RECORDINGS_DIR", "/usual");
    vi.stubEnv("RECORDINGS_FALLBACK_DIR", "/fallback");
    expect(otherSessionDir("/usual/guild-1/s1")).toBe("/fallback/guild-1/s1");
    expect(otherSessionDir("/fallback/guild-1/s1")).toBe("/usual/guild-1/s1");
    expect(otherSessionDir("/else/guild-1/s1")).toBeNull();
    refuseFallback("/fallback");
    expect(otherSessionDir("/usual/guild-1/s1")).toBeNull();
    expect(recordingsDirs()).toEqual(["/usual"]);
    vi.stubEnv("RECORDINGS_FALLBACK_DIR", "/usual");
    expect(otherSessionDir("/usual/guild-1/s1")).toBeNull();
  });
});
