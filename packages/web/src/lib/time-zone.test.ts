import { describe, expect, it } from "vitest";
import { parseTimeZone } from "./time-zone.ts";

describe("parseTimeZone", () => {
  it("takes IANA zone names, old and new", () => {
    for (const zone of [
      "UTC",
      "America/St_Johns",
      "America/Argentina/Buenos_Aires",
      "Asia/Calcutta",
      "Europe/Kyiv",
      "Etc/GMT+5",
    ]) {
      expect(parseTimeZone(zone)).toBe(zone);
    }
  });

  it("rejects anything else", () => {
    for (const junk of [
      undefined,
      null,
      42,
      "",
      "Mars/Olympus_Mons",
      "+05:00",
      "-0330",
      "America/St_Johns; path=/",
      "<script>",
      "../../etc/passwd",
      `America/${"x".repeat(80)}`,
    ]) {
      expect(parseTimeZone(junk)).toBeNull();
    }
  });
});
