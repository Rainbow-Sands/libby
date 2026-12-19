import { expect, test } from "vitest";
import { estimateTokens } from "./context-budget.ts";
import { parseTranscript, splitTranscript, transcriptExcerpts } from "./transcript-windows.ts";

const HEADER =
  "Cast — the players and the characters they play:\n- bram plays Doran Vale\n\nTranscript:\n";

// A transcript of `minutes` minutes, each with `lines` lines naming its minute.
function transcript(minutes: number, lines = 4): string {
  const body = Array.from({ length: minutes }, (_, minute) => {
    const h = Math.floor(minute / 60);
    const m = String(minute % 60).padStart(2, "0");
    return [
      `[${h}:${m}:00]`,
      ...Array.from(
        { length: lines },
        (_line, i) => `bram: minute ${minute} line ${i} of the tale`,
      ),
    ].join("\n");
  });
  return `${HEADER}${body.join("\n")}\n`;
}

function minutesOf(text: string): number[] {
  return [...text.matchAll(/^\[(\d+):(\d\d):00\]$/gm)].map(
    ([, h, m]) => Number(h) * 60 + Number(m),
  );
}

test("parseTranscript keeps the cast legend as the header and one block per minute", () => {
  const parsed = parseTranscript(transcript(3));
  expect(parsed.header).toBe(HEADER);
  expect(parsed.blocks.map((block) => block.seconds)).toEqual([0, 60, 120]);
  expect(parsed.blocks[1].text).toBe(
    [
      "[0:01:00]",
      "bram: minute 1 line 0 of the tale",
      "bram: minute 1 line 1 of the tale",
      "bram: minute 1 line 2 of the tale",
      "bram: minute 1 line 3 of the tale",
    ].join("\n"),
  );
});

test("a transcript that fits is one part, unchanged", () => {
  const text = transcript(10);
  const parts = splitTranscript(text, estimateTokens(text));
  expect(parts).toEqual([{ text, start: "0:00:00", from: "0:00:00", end: "0:09:00" }]);
});

test("a long transcript splits on minute markers into parts within the window", () => {
  const text = transcript(120);
  const window = 2_000;
  const parts = splitTranscript(text, window, 3);
  expect(parts.length).toBeGreaterThan(3);
  for (const part of parts) {
    expect(part.text.startsWith(HEADER)).toBe(true);
    expect(estimateTokens(part.text)).toBeLessThanOrEqual(window);
    // Whole minutes only: every line follows its own marker.
    const minutes = minutesOf(part.text);
    for (const minute of minutes) expect(part.text).toContain(`minute ${minute} line 3`);
    expect(part.text).not.toMatch(/Transcript:\nbram/);
  }
  // Every minute is some part's own, in order, exactly once.
  const own = parts.flatMap((part) =>
    minutesOf(part.text).filter((minute) => minute * 60 >= toSeconds(part.from)),
  );
  expect(own).toEqual(Array.from({ length: 120 }, (_, minute) => minute));
  expect(parts.at(-1)!.end).toBe("1:59:00");
});

test("each part after the first repeats the previous part's last few minutes", () => {
  const parts = splitTranscript(transcript(90), 1_500, 3);
  for (const [index, part] of parts.entries()) {
    if (index === 0) {
      expect(part.start).toBe(part.from);
      continue;
    }
    const previousEnd = toSeconds(parts[index - 1].end);
    expect(toSeconds(part.from)).toBe(previousEnd + 60);
    // Three minutes of overlap: the three minutes before its own.
    expect(toSeconds(part.from) - toSeconds(part.start)).toBe(180);
    expect(minutesOf(part.text)[0]).toBe(toSeconds(part.start) / 60);
  }
});

test("a minute too long for the window is cut between lines under its marker", () => {
  const text = `${HEADER}[0:00:00]\n${Array.from({ length: 400 }, (_, i) => `bram: a long monologue, line ${i}`).join("\n")}\n[0:01:00]\nbram: done\n`;
  const parts = splitTranscript(text, 1_000, 0);
  expect(parts.length).toBeGreaterThan(2);
  for (const part of parts) {
    expect(estimateTokens(part.text)).toBeLessThanOrEqual(1_000);
    expect(part.text).toMatch(/^\[0:0[01]:00\]$/m);
  }
  const lines = parts.flatMap((part) => part.text.split("\n").filter((l) => l.startsWith("bram")));
  expect(lines).toHaveLength(401);
});

test("excerpts keep a minute either side of each time, under the header, with gaps marked", () => {
  const text = transcript(30);
  const excerpt = transcriptExcerpts(text, ["0:05:20", "0:06:10", "0:20:00", null, "junk"], 5_000);
  expect(excerpt.startsWith(HEADER)).toBe(true);
  expect(minutesOf(excerpt)).toEqual([4, 5, 6, 7, 19, 20, 21]);
  expect(excerpt).toContain("minute 7 line 3 of the tale\n[…]\n[0:19:00]");
});

test("excerpts narrow and thin out evenly to fit their budget", () => {
  const text = transcript(120);
  const times = Array.from(
    { length: 40 },
    (_, i) => `${Math.floor((i * 3) / 60)}:${String((i * 3) % 60).padStart(2, "0")}:00`,
  );
  const excerpt = transcriptExcerpts(text, times, 1_200);
  expect(estimateTokens(excerpt)).toBeLessThanOrEqual(1_200);
  const minutes = minutesOf(excerpt);
  expect(minutes.length).toBeGreaterThan(3);
  // Spread across the session rather than all from the start.
  expect(minutes.at(-1)!).toBeGreaterThan(60);
  expect(transcriptExcerpts(text, times, 10)).toBe("");
  expect(transcriptExcerpts(text, [], 5_000)).toBe("");
});

function toSeconds(label: string): number {
  const [h, m, s] = label.split(":").map(Number);
  return h * 3600 + m * 60 + s;
}
