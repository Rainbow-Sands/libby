// Finding speech in a per-player track from ffmpeg's silencedetect filter.
// A track holds one person's voice and silence between their lines, so
// whatever isn't silence is their speech.

// Quieter than this is silence. Craig and similar tools record each person's
// own microphone, usually gated by Discord's voice activity, so the silence
// between lines is near digital zero and speech is far louder.
export const SILENCE_NOISE_DB = -40;
// Pauses shorter than this stay inside a line.
export const SILENCE_MIN_SECONDS = 0.5;

export function silenceDetectFilter(): string {
  return `silencedetect=noise=${SILENCE_NOISE_DB}dB:d=${SILENCE_MIN_SECONDS}`;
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
