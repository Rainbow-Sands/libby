// When to start a speaker's next clip after the encoder of one failed. Waits
// before each new clip; the last one repeats. The first is none, since one
// failure is usually a fluke. The rest keep a lasting problem, such as a full
// disk, from starting an ffmpeg for every packet.
export const RESTART_DELAYS_MS: readonly number[] = [0, 500, 1_000, 2_000, 5_000];
// A clip that recorded this long before failing worked, so its failure counts
// as the first again.
export const HEALTHY_CLIP_MS = 3_000;

interface Speaker {
  // Encoder failures in a row.
  failures: number;
  // No clip starts before this time, from performance.now(): with the clock set
  // back, they would go unrecorded until it caught up.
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

  failed(userId: string, clipMs: number): void {
    const speaker = this.speakers.get(userId);
    const failures = clipMs >= HEALTHY_CLIP_MS ? 1 : (speaker?.failures ?? 0) + 1;
    const delay = RESTART_DELAYS_MS[Math.min(failures, RESTART_DELAYS_MS.length) - 1]!;
    this.speakers.set(userId, { ...speaker, failures, retryAt: performance.now() + delay });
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
    const wait = speaker.retryAt - performance.now();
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
