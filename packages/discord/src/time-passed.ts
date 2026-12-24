import os from "node:os";

// A moment in this process, to measure from. Neither part goes by the clock,
// which may be set meanwhile, in either direction.
export interface Moment {
  // From performance.now(), which stands still while the computer sleeps.
  awake: number;
  // How long the computer has been up, which counts that.
  up: number;
}

export function momentAgo(ms = 0): Moment {
  return { awake: performance.now() - ms, up: uptimeMs() - ms };
}

// The two differ only by sleep, so the longer one is right. That also holds
// where the uptime can't be read, or is only precise to a hundredth of a second.
export function msSince(moment: Moment): number {
  return Math.max(performance.now() - moment.awake, uptimeMs() - moment.up);
}

function uptimeMs(): number {
  try {
    return os.uptime() * 1000;
  } catch {
    return 0;
  }
}
