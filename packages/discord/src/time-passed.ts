import { readFileSync } from "node:fs";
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

// A moment that another process on this computer can measure from as well.
export interface SharedMoment {
  // Which start of the computer it belongs to.
  boot: string;
  // Since then: one counter stands still while the computer sleeps, and the other may
  // begin anew with a container.
  awake: number;
  up: number;
  // By the clock, in ms since 1970. Both others may stand still while a virtual
  // machine is paused.
  clock: number;
}

// Null where the computer doesn't say when it was started.
export function sharedMoment(): SharedMoment | null {
  try {
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const awake = Number(process.hrtime.bigint() / 1_000_000n);
    return boot ? { boot, awake, up: Math.round(os.uptime() * 1000), clock: Date.now() } : null;
  } catch {
    return null;
  }
}

// Null when it can't be told, as after a restart of the computer.
export function msSinceShared(moment: SharedMoment | null): number | null {
  const now = sharedMoment();
  if (!moment || !now || moment.boot !== now.boot) return null;
  const passed = [now.awake - moment.awake, now.up - moment.up];
  // The uptime may only be precise to a hundredth of a second.
  if (passed.some((ms) => ms < -100)) return null;
  // The clock can be set meanwhile, so it only ever makes the time longer.
  return Math.max(...passed, now.clock - moment.clock);
}
