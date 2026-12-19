import { planClips } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import { parseSilences, silenceDetectFilter, speechSpans } from "./silence.ts";

// What `ffmpeg -af silencedetect` logs for a track with two lines in it.
const LOG = `
Input #0, wav, from 'audio.wav':
  Duration: 00:01:00.00, bitrate: 256 kb/s
[silencedetect @ 0x55d0c8a0] silence_start: 0
[silencedetect @ 0x55d0c8a0] silence_end: 31.066 | silence_duration: 31.066
[silencedetect @ 0x55d0c8a0] silence_start: 32.054
[silencedetect @ 0x55d0c8a0] silence_end: 55.604 | silence_duration: 23.55
[silencedetect @ 0x55d0c8a0] silence_start: 58.5
size=N/A time=00:01:00.00 bitrate=N/A speed= 900x
`;

describe("finding speech in a per-player track", () => {
  it("reads the silences ffmpeg logged, closing one still open at the end", () => {
    expect(parseSilences(LOG, 60)).toEqual([
      { start: 0, end: 31.066 },
      { start: 32.054, end: 55.604 },
      { start: 58.5, end: 60 },
    ]);
  });

  it("closes silences at the end of the file when ffmpeg logs it", () => {
    const log = "silence_start: 10\nsilence_end: 60.013 | silence_duration: 50.013\n";
    expect(parseSilences(log, 60)).toEqual([{ start: 10, end: 60 }]);
  });

  it("treats a slightly negative start (ffmpeg's rounding) as the start of the file", () => {
    expect(parseSilences("silence_start: -0.01\nsilence_end: 2", 10)).toEqual([
      { start: 0, end: 2 },
    ]);
  });

  it("gives the speech between the silences", () => {
    expect(speechSpans(parseSilences(LOG, 60), 60)).toEqual([
      { start: 31.066, end: 32.054 },
      { start: 55.604, end: 58.5 },
    ]);
  });

  it("gives the whole track as speech when nothing in it is silent", () => {
    expect(speechSpans([], 75)).toEqual([{ start: 0, end: 75 }]);
  });

  it("gives no speech for a track that is silent throughout", () => {
    expect(speechSpans(parseSilences("silence_start: 0\n", 40), 40)).toEqual([]);
  });

  it("keeps each line its own clip when lines are far apart, so they keep their places", () => {
    const turns = speechSpans(parseSilences(LOG, 60), 60).map((span) => ({
      ...span,
      speaker: "lyra",
    }));
    expect(planClips(turns)).toEqual([
      { speaker: "lyra", start: 31.07, end: 32.05 },
      { speaker: "lyra", start: 55.6, end: 58.5 },
    ]);
  });

  it("asks ffmpeg for silences below -40 dB lasting half a second", () => {
    expect(silenceDetectFilter()).toBe("silencedetect=noise=-40dB:d=0.5");
  });
});
