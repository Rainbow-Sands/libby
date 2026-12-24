import { createReadStream } from "node:fs";

// Finding speech in a per-player track from ffmpeg's silencedetect filter.
// A track holds one person's voice and silence between their lines, so
// whatever isn't silence is their speech.

// Quieter than this is silence, unless the track itself is quiet (cutLevel). Craig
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
// The level never goes below this: no words are recognised that far down.
const LOWEST_NOISE_DB = -70;
// How far below a voice its quiet words are still kept: below the whole track's
// loudness, and below its quietest part's, such as after a change of microphone.
const BELOW_TRACK_DB = 20;
const BELOW_QUIET_PART_DB = 12;
// A part has this many blocks with sound in them (15 seconds). One that is further
// below the whole track than this counts as this far below.
const PART_BLOCKS = 150;
const QUIET_PART_MAX_DB = 15;
// Sound that stays this even for 3 seconds is hiss, a fan or a hum: speech doesn't.
const HISS_BLOCKS = 30;
const HISS_RANGE_DB = 5;
// What rises this far above the hiss is something else.
const ABOVE_HISS_DB = 6;
// How much of the other sound may be well below it. Short pauses hold the same hiss.
const HISS_MAX_BELOW = 0.25;
// Less sound than this says nothing about a track. The shortest words have as much.
const MIN_SOUND_BLOCKS = 3;
// The level is put this far above the hiss's peaks, so that it counts as silence,
// but only while that stays this far below the quietest part's loudness. Otherwise
// words could go with it, and the hiss is kept.
const HISS_MARGIN_DB = 3;
const HISS_BELOW_VOICE_DB = 8;

// The root mean square and the peak of each block, in dB below full scale.
export interface TrackLevels {
  rms: number[];
  peak: number[];
}

const toDb = (amplitude: number) => 20 * Math.log10(Math.max(amplitude, 1e-6));

// Reads a WAV from toWav once, in pieces, so a track of many hours costs a few
// megabytes.
export async function measureLevels(wav: string, signal?: AbortSignal): Promise<TrackLevels> {
  const levels: TrackLevels = { rms: [], peak: [] };
  let sum = 0;
  let peak = 0;
  let count = 0;
  let rest: Buffer = Buffer.alloc(0);
  let inSamples = false;
  for await (const chunk of createReadStream(wav, { highWaterMark: 1 << 20, signal })) {
    let bytes = rest.length > 0 ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
    if (!inSamples) {
      const from = samplesStart(bytes);
      if (from === null) {
        if (bytes.length > 4 << 20) throw new Error("no samples in the WAV");
        rest = bytes;
        continue;
      }
      bytes = bytes.subarray(from);
      inSamples = true;
    }
    const end = bytes.length - (bytes.length % 2);
    for (let offset = 0; offset < end; offset += 2) {
      const sample = bytes.readInt16LE(offset) / 32_768;
      sum += sample * sample;
      peak = Math.max(peak, Math.abs(sample));
      count += 1;
      if (count === BLOCK_SAMPLES) {
        levels.rms.push(toDb(Math.sqrt(sum / count)));
        levels.peak.push(toDb(peak));
        sum = peak = count = 0;
      }
    }
    rest = bytes.subarray(end);
  }
  if (!inSamples) throw new Error("no samples in the WAV");
  return levels;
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
// or lower for a quiet voice or one with quiet parts, so that no words are cut away. The same
// track always gets the same level, since its clips' ids count from its start.
export function cutLevel({ rms: levels, peak }: TrackLevels): number {
  const steady = steadyBlocks(levels);
  const rms = withoutKnocks(levels);
  const uneven = rms.filter((level, block) => !steady[block] && level > LOWEST_NOISE_DB);
  let hissRms = percentile(
    rms.filter((_, block) => steady[block]),
    0.5,
  );
  // Hiss lies under everything else. A ring tone or a held note above a quiet voice doesn't.
  if (hissRms !== null) {
    const wellBelow = hissRms - HISS_RANGE_DB;
    const below = uneven.filter((level) => level < wellBelow).length;
    if (below > uneven.length * HISS_MAX_BELOW) hissRms = null;
  }
  const floor = hissRms === null ? LOWEST_NOISE_DB : hissRms + ABOVE_HISS_DB;
  let sounds = (hissRms === null ? rms : uneven).filter((level) => level > floor);
  // A voice that hardly rises above the hiss.
  if (sounds.length < MIN_SOUND_BLOCKS) sounds = uneven;
  if (sounds.length < MIN_SOUND_BLOCKS) return SILENCE_NOISE_DB;
  const track = loudness(sounds);

  const parts = Math.max(1, Math.floor(sounds.length / PART_BLOCKS));
  let quietest = track;
  for (let part = 0; part < parts; part++) {
    const from = Math.floor((part * sounds.length) / parts);
    const to = Math.floor(((part + 1) * sounds.length) / parts);
    quietest = Math.min(quietest, loudness(sounds.slice(from, to)));
  }
  quietest = Math.max(quietest, track - QUIET_PART_MAX_DB);

  let level = Math.min(track - BELOW_TRACK_DB, quietest - BELOW_QUIET_PART_DB);
  if (hissRms !== null) {
    const hissPeaks = peak.filter((_, block) => steady[block]);
    const aboveHiss = percentile(hissPeaks, 0.5)! + HISS_MARGIN_DB;
    if (aboveHiss > level && aboveHiss <= quietest - HISS_BELOW_VOICE_DB) level = aboveHiss;
  }
  return Math.round(Math.min(SILENCE_NOISE_DB, Math.max(LOWEST_NOISE_DB, level)) * 10) / 10;
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;

// The mean loudness of the louder blocks, as EBU R 128 gates it: someone who speaks
// seldom isn't measured by the faint sounds between their lines.
function loudness(levels: number[]): number {
  const powers = levels.map((level) => 10 ** (level / 10));
  const gate = mean(powers) / 10;
  return 10 * Math.log10(mean(powers.filter((power) => power >= gate)));
}

// Each block's level as the median of the five around it: a knock on the microphone
// lasts a block or two, and would carry any mean.
function withoutKnocks(levels: number[]): number[] {
  return levels.map(
    (_, block) => percentile(levels.slice(Math.max(0, block - 2), block + 3), 0.5)!,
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

function percentile(values: number[], share: number): number | null {
  if (values.length === 0) return null;
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(share * (sorted.length - 1))]!;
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
