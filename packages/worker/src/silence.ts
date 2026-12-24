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
const QUIET_PART_MAX_DB = 20;
// Sound that stays this even for 3 seconds is hiss, a fan or a hum: speech doesn't.
const HISS_BLOCKS = 30;
const HISS_RANGE_DB = 8;
// What rises this far above the hiss is something else.
const ABOVE_HISS_DB = 6;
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
  let inData = false;
  for await (const chunk of createReadStream(wav, { highWaterMark: 1 << 20, signal })) {
    let bytes = rest.length > 0 ? Buffer.concat([rest, chunk as Buffer]) : (chunk as Buffer);
    if (!inData) {
      // ffmpeg writes its own name between the header and the samples.
      const at = bytes.indexOf("data", 12, "latin1");
      if (at < 0 || bytes.length < at + 8) {
        if (bytes.length > 1 << 20) throw new Error("no samples in the WAV");
        rest = bytes;
        continue;
      }
      bytes = bytes.subarray(at + 8);
      inData = true;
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
  return levels;
}

// The level under which a track is silent, for silenceDetectFilter: SILENCE_NOISE_DB,
// or lower for a quiet voice or one with quiet parts, so that no words are cut away. The same
// track always gets the same level, since its clips' ids count from its start.
export function cutLevel({ rms, peak }: TrackLevels): number {
  const hiss = steadyBlocks(rms);
  const hissRms = percentile(
    rms.filter((_, block) => hiss[block]),
    0.5,
  );
  const sounds = rms.filter(
    (level, block) =>
      !hiss[block] && level > Math.max(LOWEST_NOISE_DB, (hissRms ?? -Infinity) + ABOVE_HISS_DB),
  );
  // A percentile, since one knock on the microphone would carry an average.
  const track = percentile(sounds, 0.75);
  if (track === null) return SILENCE_NOISE_DB;

  const parts = Math.max(1, Math.floor(sounds.length / PART_BLOCKS));
  let quietest = track;
  for (let part = 0; part < parts; part++) {
    const from = Math.floor((part * sounds.length) / parts);
    const to = Math.floor(((part + 1) * sounds.length) / parts);
    quietest = Math.min(quietest, percentile(sounds.slice(from, to), 0.75)!);
  }
  quietest = Math.max(quietest, track - QUIET_PART_MAX_DB);

  let level = Math.min(track - BELOW_TRACK_DB, quietest - BELOW_QUIET_PART_DB);
  const hissPeak = percentile(
    peak.filter((_, block) => hiss[block]),
    0.5,
  );
  if (hissPeak !== null) {
    const aboveHiss = hissPeak + HISS_MARGIN_DB;
    if (aboveHiss > level && aboveHiss <= quietest - HISS_BELOW_VOICE_DB) level = aboveHiss;
  }
  return Math.round(Math.min(SILENCE_NOISE_DB, Math.max(LOWEST_NOISE_DB, level)) * 10) / 10;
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
