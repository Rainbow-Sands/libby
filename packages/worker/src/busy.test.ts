import { describe, expect, it, vi } from "vitest";
import type { AiBusy } from "@rainbot/db";

vi.mock("@rainbot/db", async () => ({
  ...(await import("./testing/storage-mocks.ts")).storageDbMock,
  aiHeldJob: (reason: string) => reason.slice(0, reason.indexOf("_")),
}));

const {
  BUSY_STRIKE_WINDOW_SECONDS,
  MAX_BUSY_HOLD_SECONDS,
  MAX_RETRY_AFTER_SECONDS,
  busyAfterAnswer,
  busyAfterRejection,
  busyHoldSeconds,
  parseRetryAfter,
  quotaExhausted,
  RELEASE_ANSWER_SECONDS,
  releaseFor,
  staleBusy,
} = await import("./busy.ts");

const T0 = new Date("2026-12-18T20:00:00Z").getTime();
const at = (seconds: number) => T0 + seconds * 1000;

function reject(current: AiBusy | null, seconds: number, retryAfterSeconds: number | null = null) {
  return busyAfterRejection(current, {
    providerId: "p1",
    job: "recaps",
    baseUrl: "http://gpu.local/v1",
    error: `429 at ${seconds}s`,
    now: at(seconds),
    retryAfterSeconds,
  });
}

describe("parseRetryAfter", () => {
  it("reads a number of seconds", () => {
    expect(parseRetryAfter("30", T0)).toBe(30);
    expect(parseRetryAfter(" 7 ", T0)).toBe(7);
  });

  it("reads an HTTP date", () => {
    expect(parseRetryAfter(new Date(at(90)).toUTCString(), T0)).toBe(90);
    expect(parseRetryAfter("Fri, 18 Dec 2026 20:02:00 GMT", T0)).toBe(120);
  });

  it("waits at least a second, and at most an hour before looking again", () => {
    expect(parseRetryAfter("0", T0)).toBe(1);
    expect(parseRetryAfter(new Date(at(-60)).toUTCString(), T0)).toBe(1);
    expect(parseRetryAfter("86400", T0)).toBe(MAX_RETRY_AFTER_SECONDS);
  });

  it("ignores a missing or unreadable header", () => {
    expect(parseRetryAfter(null, T0)).toBeNull();
    expect(parseRetryAfter(undefined, T0)).toBeNull();
    expect(parseRetryAfter("", T0)).toBeNull();
    expect(parseRetryAfter("soon", T0)).toBeNull();
    expect(parseRetryAfter("-5", T0)).toBeNull();
    expect(parseRetryAfter("1.5", T0)).toBeNull();
  });
});

describe("quotaExhausted", () => {
  it("tells a spent quota from a busy server", () => {
    expect(quotaExhausted('{"error":{"code":"insufficient_quota","message":"quota"}}')).toBe(true);
    expect(quotaExhausted('{"error":{"type":"insufficient_quota"}}')).toBe(true);
    expect(quotaExhausted('{"error":{"code":"rate_limit_exceeded"}}')).toBe(false);
    expect(quotaExhausted("Too many requests")).toBe(false);
    expect(quotaExhausted(null)).toBe(false);
  });
});

describe("busyAfterRejection", () => {
  it("counts a one-off 429 as a strike, not a hold", () => {
    const { next, held, began } = reject(null, 0);
    expect(held).toBe(false);
    expect(began).toBe(false);
    expect(next).toMatchObject({ strikes: 1, heldSince: null, busyUntil: null });
  });

  it("holds on a second 429 in a row, logging it once", () => {
    const first = reject(null, 0).next;
    const second = reject(first, 3);
    expect(second.held).toBe(true);
    expect(second.began).toBe(true);
    expect(second.next).toMatchObject({
      strikes: 2,
      holds: 1,
      heldSince: new Date(at(3)),
      busyUntil: new Date(at(3 + 15)),
      releaseAt: new Date(at(3 + 15)),
    });
    // A third, from a request sent before the hold, keeps it without a new log.
    const third = reject(second.next, 4);
    expect(third).toMatchObject({ held: true, began: false });
    expect(third.next.holds).toBe(1);
    expect(third.next.busyUntil).toEqual(new Date(at(18)));
  });

  it("holds on any 429 with Retry-After, for as long as it says", () => {
    const { next, held, began } = reject(null, 0, 45);
    expect(held && began).toBe(true);
    expect(next.busyUntil).toEqual(new Date(at(45)));
  });

  it("treats two 429s far apart as two one-off strikes", () => {
    const first = reject(null, 0).next;
    const second = reject(first, BUSY_STRIKE_WINDOW_SECONDS + 1);
    expect(second.held).toBe(false);
    expect(second.next.strikes).toBe(1);
  });

  it("starts over for a provider an admin moved", () => {
    const first = reject(null, 0).next;
    const moved = busyAfterRejection(
      { ...first, baseUrl: "http://old.local/v1" },
      {
        providerId: "p1",
        job: "recaps",
        baseUrl: "http://gpu.local/v1",
        error: "429",
        now: at(1),
        retryAfterSeconds: null,
      },
    );
    expect(moved.held).toBe(false);
  });

  it("backs off from 15 seconds to 3 minutes as released requests keep getting 429", () => {
    expect([1, 2, 3, 4, 5, 6, 10].map(busyHoldSeconds)).toEqual([15, 30, 60, 120, 180, 180, 180]);
    let busy = reject(reject(null, 0).next, 0).next;
    const holds: number[] = [];
    for (let i = 0; i < 6; i++) {
      const now = busy.busyUntil!.getTime();
      const seconds = (now - T0) / 1000;
      busy = reject(busy, seconds).next;
      holds.push((busy.busyUntil!.getTime() - now) / 1000);
    }
    expect(holds).toEqual([30, 60, 120, 180, 180, 180]);
    expect(Math.max(...holds)).toBe(MAX_BUSY_HOLD_SECONDS);
    // The busy period keeps the start it had, for the upper bound on holds.
    expect(busy.heldSince).toEqual(new Date(T0));
  });
});

describe("releaseFor", () => {
  const held = reject(reject(null, 0).next, 0).next; // busy until 15 s

  it("lets anything through for a single strike", () => {
    expect(releaseFor(reject(null, 0).next, at(1)).release).toEqual({ pass: true });
  });

  it("gives every held job its own turn, the spacing apart, from when the hold runs out", () => {
    let busy = held;
    const turns: number[] = [];
    for (let job = 0; job < 4; job++) {
      const { next, release } = releaseFor(busy, at(1));
      busy = next;
      if (release.pass) throw new Error("released during the hold");
      turns.push(release.delaySeconds + 1);
      expect(release.heldSince).toEqual(new Date(T0));
    }
    expect(turns).toEqual([15, 20, 25, 30]);

    // The first goes through at its turn; the rest wait for its answer, each
    // taking the next free turn, until the request has had long enough.
    const first = releaseFor(busy, at(15.4));
    expect(first.release).toEqual({ pass: true });
    busy = first.next;
    const second = releaseFor(busy, at(21));
    expect(second.release).toEqual({ pass: false, delaySeconds: 14, heldSince: new Date(T0) });
    busy = second.next;
    expect(releaseFor(busy, at(15.4 + RELEASE_ANSWER_SECONDS)).release).toEqual({ pass: true });
  });

  it("does not let a late 429 to a request sent before the hold extend it", () => {
    // Busy until 15 s; at 20 s an old request, sent at 2 s, is refused.
    const late = busyAfterRejection(held, {
      providerId: "p1",
      job: "recaps",
      baseUrl: "http://gpu.local/v1",
      error: "late 429",
      now: at(20),
      sentAt: at(2),
      retryAfterSeconds: null,
    }).next;
    expect(late.holds).toBe(1);
    expect(late.busyUntil).toEqual(new Date(at(15)));
    expect(releaseFor(late, at(20)).release).toEqual({ pass: true });
  });

  it("wakes jobs waiting on an open release one turn apart, not every second", () => {
    const open = releaseFor(held, at(15)).next;
    const waits: number[] = [];
    let busy = open;
    for (const seconds of [16, 16, 16]) {
      const turn = releaseFor(busy, at(seconds));
      busy = turn.next;
      if (!turn.release.pass) waits.push(turn.release.delaySeconds);
    }
    expect(waits).toEqual([5, 10, 15]);
  });

  it("starts the turns again from a hold its released request extended", () => {
    const released = releaseFor(held, at(15)).next;
    const extended = reject(released, 15).next;
    expect(extended.holds).toBe(2);
    expect(extended.busyUntil).toEqual(new Date(at(45)));
    expect(extended.releaseAt).toEqual(new Date(at(45)));
    expect(releaseFor(extended, at(45)).release).toEqual({ pass: true });
  });
});

describe("staleBusy", () => {
  const held = reject(reject(null, 0).next, 0).next; // busy until 15 s

  it("drops a busy period nothing has touched for the strike window", () => {
    const busy = releaseFor(held, at(1)).next; // a turn at 15 s, the next free at 20 s
    expect(staleBusy(busy, at(20 + BUSY_STRIKE_WINDOW_SECONDS))).toBe(false);
    expect(staleBusy(busy, at(21 + BUSY_STRIKE_WINDOW_SECONDS))).toBe(true);
    // So a 429 days later is a strike again, not a hold at the longest backoff.
    const later = reject({ ...busy, holds: 5 }, 3 * 24 * 60 * 60);
    expect(later).toMatchObject({ held: false, began: false });
    expect(later.next).toMatchObject({ strikes: 1, holds: 0, heldSince: null });
  });
});

describe("busyAfterAnswer", () => {
  const busy = reject(reject(null, 0).next, 10).next;

  it("ends the busy period for an answer to a request sent since it began", () => {
    expect(busyAfterAnswer(busy, at(10))).toEqual({ next: null, ended: busy });
    expect(busyAfterAnswer(busy, at(30)).ended).toBe(busy);
  });

  it("keeps it for an answer to a request sent before", () => {
    expect(busyAfterAnswer(busy, at(9))).toEqual({ next: busy, ended: null });
  });

  it("ends it for a slow released request even after a later release was refused", () => {
    // Released at 25 s; another goes at 145 s and is refused; the first
    // answers at 200 s. The provider was taking work all along.
    const refusedLater = reject(releaseFor(busy, at(145)).next, 145).next;
    expect(refusedLater.lastRejectedAt).toEqual(new Date(at(145)));
    expect(busyAfterAnswer(refusedLater, at(25)).ended).toBe(refusedLater);
  });

  it("needs a strike's answer to come from a request sent after it", () => {
    const strike = reject(null, 10).next;
    expect(busyAfterAnswer(strike, at(9)).ended).toBeNull();
    expect(busyAfterAnswer(strike, at(10)).ended).toBe(strike);
  });

  it("does nothing without a busy row", () => {
    expect(busyAfterAnswer(null, at(1))).toEqual({ next: null, ended: null });
  });
});
