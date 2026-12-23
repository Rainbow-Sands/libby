// When to start a speaker's next clip after one failed. After an encoder
// failure, waits before each new clip; the last one repeats. The first is none,
// since one failure is usually a fluke. The rest keep a lasting problem, such
// as a full disk, from starting an ffmpeg for every packet.
export const RESTART_DELAYS_MS: readonly number[] = [0, 500, 1_000, 2_000, 5_000];
// A clip that recorded this long before failing worked, so its failure counts
// as the first again.
export const HEALTHY_CLIP_MS = 3_000;
// A receive stream fails on a single bad packet and says nothing about the
// encoder, so it never waits long: this only keeps a run of bad packets from
// starting an ffmpeg for each.
export const STREAM_CLIP_INTERVAL_MS = 500;

export type ClipFailure = "encoder failed" | "stream failed";

interface Speaker {
  // Encoder failures in a row.
  failures: number;
  streamFailedAt: number;
  // No clip starts before this time.
  retryAt: number;
  timer?: ReturnType<typeof setTimeout>;
}

// The failed clips of each speaker in a session. `resume` starts a clip if the
// speaker is still talking.
export class ClipRestarts {
  private readonly speakers = new Map<string, Speaker>();
  private stopped = false;
  private readonly resume: (userId: string) => void;

  constructor(resume: (userId: string) => void) {
    this.resume = resume;
  }

  failed(userId: string, failure: ClipFailure, clipMs: number): void {
    const speaker = this.speakers.get(userId);
    let failures = clipMs >= HEALTHY_CLIP_MS ? 0 : (speaker?.failures ?? 0);
    let streamFailedAt = speaker?.streamFailedAt ?? -Infinity;
    let retryAt: number;
    if (failure === "encoder failed") {
      failures++;
      retryAt = Date.now() + RESTART_DELAYS_MS[Math.min(failures, RESTART_DELAYS_MS.length) - 1]!;
    } else {
      retryAt = streamFailedAt + STREAM_CLIP_INTERVAL_MS;
      streamFailedAt = Date.now();
    }
    this.speakers.set(userId, { ...speaker, failures, streamFailedAt, retryAt });
  }

  succeeded(userId: string): void {
    const speaker = this.speakers.get(userId);
    // A wait in progress still ends in `resume`.
    if (speaker) speaker.failures = 0;
  }

  // Whether the speaker must wait. If so, `resume` runs once the wait is over:
  // someone who talks through it never "starts" speaking again.
  mustWait(userId: string): boolean {
    const speaker = this.speakers.get(userId);
    if (!speaker) return false;
    const wait = speaker.retryAt - Date.now();
    if (wait <= 0) return false;
    if (!this.stopped) {
      clearTimeout(speaker.timer);
      speaker.timer = setTimeout(() => this.resume(userId), wait);
    }
    return true;
  }

  stop(): void {
    this.stopped = true;
    for (const { timer } of this.speakers.values()) clearTimeout(timer);
  }
}
