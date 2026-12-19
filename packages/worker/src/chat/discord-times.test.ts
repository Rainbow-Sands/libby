import { describe, expect, it } from "vitest";
import { tidyDiscordTimestamps } from "./discord-times.ts";

// Session 2 started at 2026-12-20T02:12:00Z.
const start = new Date("2026-12-20T02:12:00Z");
const seconds = start.getTime() / 1000;
const starts = [new Date("2026-12-13T01:30:00Z"), start];

describe("tidyDiscordTimestamps", () => {
  it("keeps a session's own timestamp, in any style", () => {
    const text = `Session 2 began <t:${seconds}:f> (<t:${seconds}:R>, <t:${seconds}>).`;
    expect(tidyDiscordTimestamps(text, starts)).toBe(text);
  });

  it("unwraps a timestamp put in code formatting", () => {
    expect(tidyDiscordTimestamps(`Session 2 began \`<t:${seconds}:f>\`.`, starts)).toBe(
      `Session 2 began <t:${seconds}:f>.`,
    );
  });

  it("turns a timestamp that isn't a session's start into a plain UTC date", () => {
    // An hour into session 2, worked out by the model.
    expect(tidyDiscordTimestamps(`The door opened <t:${seconds + 3600}:t>.`, starts)).toBe(
      "The door opened Dec 20, 2026 (UTC).",
    );
    expect(tidyDiscordTimestamps("Back then: `<t:1700000000:D>`", starts)).toBe(
      "Back then: Nov 14, 2023 (UTC)",
    );
  });

  it("leaves everything else alone", () => {
    const text =
      "At [1:02:03] Mira opened the door, on the 3rd of Frostfall. `code` and <@123> stay.";
    expect(tidyDiscordTimestamps(text, starts)).toBe(text);
  });

  it("drops a timestamp too far out to be a date", () => {
    expect(tidyDiscordTimestamps("When? <t:99999999999999999:f>", starts)).toBe("When? ");
  });
});
