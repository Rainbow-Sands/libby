import { describe, expect, it } from "vitest";
import { tmpdir } from "node:os";
import path from "node:path";
import { recordingsDir } from "./recordings-dir.ts";

describe("recordingsDir", () => {
  it("uses RECORDINGS_DIR when it is set", () => {
    expect(recordingsDir({ RECORDINGS_DIR: "/var/lib/rainbot/recordings" })).toBe(
      "/var/lib/rainbot/recordings",
    );
  });

  it("defaults to the system temp directory", () => {
    expect(recordingsDir({})).toBe(path.join(tmpdir(), "rainbot"));
  });
});
