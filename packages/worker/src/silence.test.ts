import { planClips } from "@rainbot/db";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ffmpeg } from "./clip-audio.ts";
import {
  cutLevel,
  measureBlocks,
  parseSilences,
  silenceDetectFilter,
  speechSpans,
} from "./silence.ts";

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

type Part = { seconds: number; voiceDb?: number };
const quiet = (seconds: number): Part => ({ seconds });
const voice = (voiceDb: number, seconds = 20): Part => ({ seconds, voiceDb });

// Blocks of a voice, with others between them that keep it from being steady.
const speech = (rms: number) =>
  Array.from({ length: 200 }, (_, block) => ({
    rms: block % 5 === 4 ? rms - 10 : rms,
    peak: rms + 8,
    voiced: true,
  }));

const steadyHiss = (peak: number) =>
  Array.from({ length: 100 }, () => ({ rms: peak - 5, peak, voiced: false }));

// Tracks made of a stand-in for a voice, syllables of a buzz with pauses between
// them, cut by the real ffmpeg.
describe("the level a track is cut at", () => {
  const RATE = 16_000;
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "level-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // Peaks at `voiceDb`, over a hiss with peaks at `hissDb`.
  function track(parts: Part[], hissDb = -Infinity): Int16Array {
    const samples = new Int16Array(parts.reduce((sum, part) => sum + part.seconds * RATE, 0));
    let seed = 1;
    let at = 0;
    for (const { seconds, voiceDb = -Infinity } of parts) {
      for (let i = 0; i < seconds * RATE; i++, at++) {
        const syllable = 0.7 + 0.3 * Math.sin((2 * Math.PI * 3 * i) / RATE);
        const buzz = ((i % 100) / 50 - 1) * syllable * 10 ** (voiceDb / 20);
        seed = (seed * 48_271) % 2_147_483_647;
        const hiss = ((seed / 2_147_483_647) * 2 - 1) * 10 ** (hissDb / 20);
        samples[at] = Math.round((buzz + hiss) * 32_767);
      }
    }
    return samples;
  }

  async function cut(samples: Int16Array) {
    const wav = path.join(dir, "track.wav");
    const header = Buffer.alloc(44);
    header.write("RIFF", 0, "latin1");
    header.writeUInt32LE(36 + samples.byteLength, 4);
    header.write("WAVEfmt ", 8, "latin1");
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(RATE, 24);
    header.writeUInt32LE(RATE * 2, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write("data", 36, "latin1");
    header.writeUInt32LE(samples.byteLength, 40);
    writeFileSync(wav, Buffer.concat([header, Buffer.from(samples.buffer)]));
    const level = cutLevel(await measureBlocks(wav));
    const seconds = samples.length / RATE;
    const log = await ffmpeg(["-i", wav, "-af", silenceDetectFilter(level), "-f", "null", "-"], {
      loglevel: "info",
    });
    const spans = speechSpans(parseSilences(log, seconds), seconds);
    return { level, spans: spans.map(({ start, end }) => [Math.round(start), Math.round(end)]) };
  }

  it("keeps a loud voice, at -40 dB as ever", async () => {
    expect(await cut(track([quiet(10), voice(-3), quiet(10)]))).toEqual({
      level: -40,
      spans: [[10, 30]],
    });
  });

  it.each([-41, -42, -43])("keeps a voice whose loudest sounds are at %i dB", async (db) => {
    const { level, spans } = await cut(track([quiet(10), voice(db), quiet(10)]));
    expect(spans).toEqual([[10, 30]]);
    expect(level).toBeLessThan(-40);
  });

  it("keeps a few quiet words in a long silence", async () => {
    const { spans } = await cut(track([quiet(600), voice(-42, 2), quiet(600)]));
    expect(spans).toEqual([[600, 602]]);
  });

  it("cuts a track with a loud voice as ever, whatever quieter sounds are in it", async () => {
    const whispered = await cut(track([voice(-15, 60), quiet(5), voice(-45, 5), quiet(5)]));
    expect(whispered).toEqual({ level: -40, spans: [[0, 60]] });
  });

  it("isn't led by a knock on the microphone", async () => {
    const samples = track([quiet(10), voice(-42), quiet(10)]);
    samples.fill(30_000, 5 * RATE, 5 * RATE + 800);
    // The knock itself is too short to be a clip (TRACK_MIN_SPEECH_SECONDS).
    expect((await cut(samples)).spans.at(-1)).toEqual([10, 30]);
  });

  it("leaves out the hiss of a track whose voice is well above it", async () => {
    const { level, spans } = await cut(track([quiet(30), voice(-25), quiet(30)], -58));
    expect(level).toBeGreaterThan(-58);
    expect(spans).toEqual([[30, 50]]);
  });

  it("leaves out the hiss when all pauses between lines are short", async () => {
    const lines = Array.from({ length: 40 }, () => [voice(-10, 1), quiet(2)]).flat();
    const { spans } = await cut(track([...lines, quiet(100)], -58));
    expect(spans).toHaveLength(40);
    expect(spans.at(-1)![1]).toBeLessThan(120);
  });

  it("keeps a single quiet word", async () => {
    expect((await cut(track([quiet(30), voice(-41, 1), quiet(30)]))).spans).toHaveLength(1);
  });

  it.each([-50, -54, -58])("leaves out a hiss of %i dB behind a quiet voice", async (hiss) => {
    const { spans } = await cut(track([quiet(30), voice(-36), quiet(30)], hiss));
    expect(spans).toEqual([[30, 50]]);
  });

  it("cuts the track of someone loud who speaks seldom as ever, with others faintly in it", async () => {
    const { level, spans } = await cut(track([voice(-15, 10), voice(-44, 600), quiet(5)]));
    expect(level).toBe(-40);
    expect(spans).toEqual([[0, 10]]);
  });

  it("leaves out a fan that starts later", async () => {
    const samples = track([quiet(60), voice(-36), quiet(60)], -62);
    const fan = track([quiet(30)], -52);
    samples.set(fan, 90 * RATE);
    expect((await cut(samples)).spans).toEqual([[60, 80]]);
  });

  it("doesn't take a rumble for a voice", async () => {
    const samples = track([quiet(60)]);
    let low = 0;
    let lower = 0;
    let seed = 1;
    for (let i = 0; i < samples.length; i++) {
      seed = (seed * 48_271) % 2_147_483_647;
      low += 0.02 * ((seed / 2_147_483_647) * 2 - 1 - low);
      lower += 0.02 * (low - lower);
      samples[i] = Math.round(lower * 6_000 * (1 + Math.sin(i / 4_000)));
    }
    expect((await cut(samples)).level).toBe(-40);
  });

  it("cuts a quiet track without a clear voice as ever", async () => {
    // Bursts of noise, like typing, peaking at -44 dB.
    const samples = track([quiet(60)], -44);
    for (let i = 0; i < samples.length; i++) if (i % 4_800 > 2_400) samples[i] = 0;
    expect(await cut(samples)).toEqual({ level: -40, spans: [] });
  });

  it("cuts a track with only a very faint voice as ever", async () => {
    expect(await cut(track([quiet(10), voice(-56), quiet(10)]))).toEqual({ level: -40, spans: [] });
  });

  it("finds nothing in silence, digital or not", async () => {
    expect(await cut(track([quiet(20)]))).toEqual({ level: -40, spans: [] });
    expect(await cut(track([quiet(20)], -60))).toEqual({ level: -40, spans: [] });
    expect(cutLevel([])).toBe(-40);
  });

  it("never goes above -40 dB, however loud the hiss", async () => {
    expect((await cut(track([quiet(20), voice(-3), quiet(20)], -30))).level).toBe(-40);
  });

  it("never goes above -40 dB for hiss just under it either", () => {
    // 6 dB above the hiss, and no more than -40 dB.
    expect(cutLevel([...speech(-40), ...steadyHiss(-48)])).toBe(-42);
    expect(cutLevel([...speech(-40), ...steadyHiss(-43)])).toBe(-40);
  });

  it("cuts a voice of normal loudness as ever, and only a quieter one lower", () => {
    expect(cutLevel(speech(-35.9))).toBe(-40);
    expect(cutLevel(speech(-36.1))).toBe(-61.1);
  });

  it("leaves out faint sounds far below a loud voice", async () => {
    const { spans } = await cut(track([voice(-3), quiet(5), voice(-55, 200), quiet(5), voice(-3)]));
    expect(spans).toEqual([
      [0, 20],
      [230, 250],
    ]);
  });

  it("finds the samples behind a title that names them", async () => {
    const plain = path.join(dir, "track.wav");
    const { level } = await cut(track([quiet(5), voice(-42), quiet(5)]));
    const titled = path.join(dir, "titled.wav");
    await ffmpeg(["-i", plain, "-metadata", "title=xdata", "-c", "copy", titled]);
    expect(cutLevel(await measureBlocks(titled))).toBe(level);
    expect(level).toBeLessThan(-42);
  });

  it("refuses a file without samples", async () => {
    const wav = path.join(dir, "empty.wav");
    writeFileSync(wav, "RIFF");
    await expect(measureBlocks(wav)).rejects.toThrow("no samples");
    writeFileSync(wav, Buffer.alloc(6 << 20));
    await expect(measureBlocks(wav)).rejects.toThrow("no samples");
  });
});
