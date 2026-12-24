import { createReadStream } from "node:fs";

// Finding speech in a per-player track from ffmpeg's silencedetect filter.
// A track holds one person's voice and silence between their lines, so
// whatever isn't silence is their speech.

// Quieter than this is silence, unless the whole track is quiet (cutLevel). Craig
// and similar tools record each person's own microphone, usually gated by
// Discord's voice activity, so the silence between lines is near digital zero.
export const SILENCE_NOISE_DB = -40;
// Pauses shorter than this stay inside a line.
export const SILENCE_MIN_SECONDS = 0.5;

export function silenceDetectFilter(noiseDb = SILENCE_NOISE_DB): string {
  return `silencedetect=noise=${noiseDb}dB:d=${SILENCE_MIN_SECONDS}`;
}

// A track is measured in blocks of a tenth of a second of toWav's 16 kHz.
const BLOCK_SAMPLES = 1600;
// A quieter block holds nothing.
const FAINTEST_DB = -70;
// A voice is as loud as its loudest 3 seconds (or the louder half, if there is less than 6),
// so other people heard faintly for hours don't make the track of someone loud who speaks
// seldom a quiet one.
const LOUDEST_BLOCKS = 30;
// A voice this loud loses no words at SILENCE_NOISE_DB.
const LOUD_ENOUGH_DB = -36;
// A fainter one is most likely other people's, heard through a headphone.
const TOO_FAINT_DB = -52;
// A quiet track is cut this far below that, about 20 dB below the voice's mean loudness.
const BELOW_VOICE_DB = 25;
// A track has a clear voice when this much of what is within VOICE_RANGE_DB of its loudest
// has a pitch. Typing, breathing and other sounds of a room mostly have less, and so does
// whispering; music, a snore or a cry can have as much.
const VOICED_SHARE = 0.45;
const VOICE_RANGE_DB = 15;
// Less sound than this says nothing about a track.
const MIN_SOUND_BLOCKS = 3;
// Sound that stays this even for 3 seconds is hiss, a fan or a hum: speech doesn't.
const HISS_BLOCKS = 30;
const HISS_RANGE_DB = 5;
// The level goes this far above the hiss's peaks, so that it counts as silence.
const HISS_MARGIN_DB = 6;

export interface TrackBlock {
  // The root mean square and the peak, in dB below full scale.
  rms: number;
  peak: number;
  // Whether it has a pitch, as most of speech does.
  voiced: boolean;
}

const toDb = (amplitude: number) => 20 * Math.log10(Math.max(amplitude, 1e-6));

// Reads a WAV from toWav once, in pieces, so a track of many hours costs a few
// megabytes.
export async function measureBlocks(wav: string, signal?: AbortSignal): Promise<TrackBlock[]> {
  const blocks: TrackBlock[] = [];
  const samples = new Float32Array(BLOCK_SAMPLES);
  let count = 0;
  let rest: Buffer = Buffer.alloc(0);
  let inSamples = false;
  for await (const chunk of createReadStream(wav, { highWaterMark: 1 << 18, signal })) {
    let bytes = rest.length > 0 ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
    if (!inSamples) {
      const from = samplesStart(bytes);
      if (from === null) {
        if (bytes.length > 4 << 20) break;
        rest = bytes;
        continue;
      }
      bytes = bytes.subarray(from);
      inSamples = true;
    }
    const end = bytes.length - (bytes.length % 2);
    for (let offset = 0; offset < end; offset += 2) {
      samples[count++] = bytes.readInt16LE(offset) / 32_768;
      if (count === BLOCK_SAMPLES) {
        blocks.push(measureBlock(samples));
        count = 0;
      }
    }
    rest = bytes.subarray(end);
  }
  if (!inSamples) throw new Error("no samples in the WAV");
  return blocks;
}

function measureBlock(samples: Float32Array): TrackBlock {
  let sum = 0;
  let peak = 0;
  for (const sample of samples) {
    sum += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  const rms = toDb(Math.sqrt(sum / samples.length));
  return { rms, peak: toDb(peak), voiced: rms > FAINTEST_DB && hasPitch(samples) };
}

// Whether the sound repeats itself 75 to 400 times a second. Sums of four samples (4 kHz)
// are enough to tell. A rumble is like itself a moment later too, but only ever less so,
// while a voice is again more like itself after each period.
function hasPitch(samples: Float32Array): boolean {
  const low = Array.from(
    { length: samples.length / 4 },
    (_, i) => samples[4 * i]! + samples[4 * i + 1]! + samples[4 * i + 2]! + samples[4 * i + 3]!,
  );
  let lowest = 1;
  for (let lag = 1; lag <= 53; lag++) {
    let both = 0;
    let one = 0;
    let other = 0;
    for (let i = lag; i < low.length; i++) {
      both += low[i]! * low[i - lag]!;
      one += low[i]! ** 2;
      other += low[i - lag]! ** 2;
    }
    const likeness = both / Math.sqrt(one * other);
    if (lag >= 10 && likeness > 0.5 && likeness > lowest + 0.1) return true;
    lowest = Math.min(lowest, likeness);
  }
  return false;
}

// Where the samples start, once `bytes`, the start of a WAV, reaches that far. ffmpeg
// puts an upload's title and comment before them, which may hold any words.
function samplesStart(bytes: Buffer): number | null {
  let at = 12;
  while (at + 8 <= bytes.length) {
    if (bytes.toString("latin1", at, at + 4) === "data") return at + 8;
    const size = bytes.readUInt32LE(at + 4);
    at += 8 + size + (size % 2);
  }
  return null;
}

// The level under which a track is silent, for silenceDetectFilter: SILENCE_NOISE_DB,
// or lower for a track that is quiet as a whole, as if it were turned up. Whatever is
// unsure gives SILENCE_NOISE_DB. The same track always gets the same level, since its
// clips' ids count from its start.
export function cutLevel(blocks: TrackBlock[]): number {
  const steady = steadyBlocks(blocks.map(({ rms }) => rms));
  const hiss = blocks.filter((_, block) => steady[block]);
  const hissRms = hiss.map(({ rms }) => rms);
  const hissPeaks = hiss.map(({ peak }) => peak);
  const floor = Math.max(FAINTEST_DB, percentile(hissRms, 0.9) + HISS_RANGE_DB);
  const levels = withoutKnocks(blocks.map(({ rms }) => rms));
  const sounds = blocks
    .map(({ voiced }, block) => ({ rms: levels[block]!, voiced }))
    .filter(({ rms }, block) => !steady[block] && rms > floor)
    .toSorted((a, b) => b.rms - a.rms);
  if (sounds.length < MIN_SOUND_BLOCKS) return SILENCE_NOISE_DB;

  const loudness = sounds[Math.min(LOUDEST_BLOCKS, Math.ceil(sounds.length / 2)) - 1]!.rms;
  if (loudness >= LOUD_ENOUGH_DB || loudness < TOO_FAINT_DB) return SILENCE_NOISE_DB;
  const voice = sounds.filter(({ rms }) => rms >= loudness - VOICE_RANGE_DB);
  const voiced = voice.filter((sound) => sound.voiced).length;
  if (voiced < voice.length * VOICED_SHARE) return SILENCE_NOISE_DB;

  const level = Math.max(loudness - BELOW_VOICE_DB, percentile(hissPeaks, 0.9) + HISS_MARGIN_DB);
  return Math.round(Math.min(SILENCE_NOISE_DB, level) * 10) / 10;
}

// Each block's level, but no louder than the median of the five around it: a knock on the
// microphone lasts a block or two, and would pass for a voice.
function withoutKnocks(levels: number[]): number[] {
  return levels.map((level, block) =>
    Math.min(level, percentile(levels.slice(Math.max(0, block - 2), block + 3), 0.5)),
  );
}

// Which blocks lie in a stretch of HISS_BLOCKS whose levels are all alike. Digital
// silence isn't one: there is nothing in it to keep out.
function steadyBlocks(rms: number[]): boolean[] {
  const steady = rms.map(() => false);
  for (let from = 0; from + HISS_BLOCKS <= rms.length; from++) {
    let low = Infinity;
    let high = -Infinity;
    for (let block = from; block < from + HISS_BLOCKS; block++) {
      low = Math.min(low, rms[block]!);
      high = Math.max(high, rms[block]!);
    }
    if (low > -95 && high - low <= HISS_RANGE_DB) steady.fill(true, from, from + HISS_BLOCKS);
  }
  return steady;
}

function percentile(values: number[], share: number): number {
  if (values.length === 0) return -Infinity;
  return values.toSorted((a, b) => a - b)[Math.floor((values.length - 1) * share)]!;
}

export interface Span {
  start: number;
  end: number;
}

// The silences silencedetect logged, in seconds. A silence still open at the
// end of the file runs to `duration`.
export function parseSilences(log: string, duration: number): Span[] {
  const silences: Span[] = [];
  let open: number | null = null;
  for (const match of log.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
    const seconds = Math.max(0, Number(match[2]));
    if (match[1] === "start") {
      open = seconds;
    } else if (open !== null) {
      silences.push({ start: open, end: Math.min(seconds, duration) });
      open = null;
    }
  }
  if (open !== null && open < duration) silences.push({ start: open, end: duration });
  return silences;
}

// The stretches of a track between its silences.
export function speechSpans(silences: Span[], duration: number): Span[] {
  const spans: Span[] = [];
  let from = 0;
  for (const silence of silences.toSorted((a, b) => a.start - b.start)) {
    if (silence.start > from) spans.push({ start: from, end: silence.start });
    from = Math.max(from, silence.end);
  }
  if (duration > from) spans.push({ start: from, end: duration });
  return spans;
}
