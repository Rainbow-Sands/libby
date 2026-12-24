import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OldVoicePlace } from "./old-voice-place.ts";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("excuses a leave for one minute after a new session, however many follow", () => {
  const place = new OldVoicePlace();
  expect(place.mayBeDropped()).toBe(false);
  place.outlivedSession();
  vi.advanceTimersByTime(59_999);
  expect(place.mayBeDropped()).toBe(true);
  place.outlivedSession();
  vi.advanceTimersByTime(1);
  expect(place.mayBeDropped()).toBe(false);
});

it("excuses none once Discord has put the bot in a channel since", () => {
  const place = new OldVoicePlace();
  place.outlivedSession();
  place.renewed();
  expect(place.mayBeDropped()).toBe(false);
  // The next session gets a minute of its own.
  place.outlivedSession();
  expect(place.mayBeDropped()).toBe(true);
});

it("excuses a leave for just as long with the clock set back or forward", () => {
  for (const ms of [-3_600_000, 3_600_000]) {
    const place = new OldVoicePlace();
    place.outlivedSession();
    vi.setSystemTime(Date.now() + ms);
    vi.advanceTimersByTime(59_999);
    expect(place.mayBeDropped()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(place.mayBeDropped()).toBe(false);
  }
});

it("counts the time since the session began, when it is told later", () => {
  const place = new OldVoicePlace();
  place.outlivedSession(50_000);
  vi.advanceTimersByTime(9_999);
  expect(place.mayBeDropped()).toBe(true);
  vi.advanceTimersByTime(1);
  expect(place.mayBeDropped()).toBe(false);
});
