import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEAFENED_WARNING, LOOK_EVERY_MS, unheardWarning, watchForAudio } from "./audio-watch.ts";

const MINUTE = 60_000;
const person = (voice: Record<string, boolean> = {}, bot = false) => ({
  user: { bot },
  voice: { selfMute: false, serverMute: false, suppress: false, ...voice },
});

function watch() {
  const state = { deaf: false, connected: true, recording: true, people: [person()] };
  const reconnect = vi.fn(() => true);
  const warnings: { message: string; wanted: () => boolean }[] = [];
  const watched = watchForAudio({
    bot: () => ({ serverDeaf: state.deaf }),
    people: () => state.people as never,
    connected: () => state.connected,
    recording: () => state.recording,
    reconnect,
    warn: (message, wanted) => void warnings.push({ message, wanted }),
  });
  return { state, reconnect, warnings, ...watched };
}
const pass = (minutes: number) => vi.advanceTimersByTime(minutes * MINUTE);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("in voice without any audio", () => {
  it("connects again after 5 minutes, and tells people 2 minutes later", () => {
    const { reconnect, warnings } = watch();
    vi.advanceTimersByTime(5 * MINUTE - 1);
    expect(reconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(reconnect).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(2 * MINUTE - LOOK_EVERY_MS);
    expect(warnings).toEqual([]);
    vi.advanceTimersByTime(LOOK_EVERY_MS);
    expect(warnings.map(({ message }) => message)).toEqual([unheardWarning(7)]);
    expect(warnings[0]!.wanted()).toBe(true);
    // A quiet evening gets no more of either.
    pass(300);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(warnings).toHaveLength(1);
  });

  it("says nothing when the new connection brings audio, and may help again later", () => {
    const { heard, reconnect, warnings } = watch();
    pass(6);
    heard();
    pass(14);
    expect(warnings).toEqual([]);
    expect(reconnect).toHaveBeenCalledOnce();
    pass(3.5);
    expect(reconnect).toHaveBeenCalledTimes(2);
    expect(warnings.map(({ message }) => message)).toEqual([unheardWarning(17)]);
    heard();
    // Not posted any more if Discord takes it only now.
    expect(warnings[0]!.wanted()).toBe(false);
    // Nor is it the last one of the evening.
    pass(17.5);
    expect(reconnect).toHaveBeenCalledTimes(3);
    expect(warnings).toHaveLength(2);
  });

  it("goes by time passed, not by the clock, which may be set", () => {
    const { reconnect } = watch();
    pass(4);
    vi.setSystemTime(Date.now() + 60 * MINUTE);
    pass(0.9);
    expect(reconnect).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() - 120 * MINUTE);
    pass(0.1);
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it("counts from the last audio of anybody, and longer once she heard someone", () => {
    const { heard, reconnect } = watch();
    heard();
    for (let i = 0; i < 10; i++) {
      pass(14);
      heard();
    }
    expect(reconnect).not.toHaveBeenCalled();
    pass(15);
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it.each([
    ["nobody is there", []],
    ["only a bot is there", [person({}, true)]],
    ["everyone is muted", [person({ selfMute: true }), person({ serverMute: true })]],
    ["everyone is in the audience of a stage", [person({ suppress: true })]],
  ])("doesn't count while %s", (_why, people) => {
    const { state, reconnect, warnings } = watch();
    state.people = people;
    pass(60);
    expect(reconnect).not.toHaveBeenCalled();
    state.people = [person()];
    pass(4.5);
    expect(reconnect).not.toHaveBeenCalled();
    pass(0.5);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(warnings).toEqual([]);
  });

  it("starts over when she was away, but not for the reconnect of her own", () => {
    const { state, heard, reconnect, warnings } = watch();
    heard();
    pass(4);
    state.connected = state.recording = false;
    pass(1);
    state.connected = state.recording = true;
    // It says nothing about this connection that the last one was heard.
    pass(5);
    expect(reconnect).toHaveBeenCalledOnce();
    state.recording = false;
    vi.advanceTimersByTime(20_000);
    state.recording = true;
    pass(2);
    expect(warnings.map(({ message }) => message)).toEqual([unheardWarning(7)]);
  });

  it("leaves it to the lost connection when she doesn't get back", () => {
    const { state, reconnect, warnings } = watch();
    pass(5);
    state.recording = false;
    pass(10);
    state.recording = true;
    pass(4);
    expect(warnings).toEqual([]);
    pass(1.5);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(warnings.map(({ message }) => message)).toEqual([unheardWarning(5)]);
  });

  it("doesn't take a break for a new connection, or count it", () => {
    const { state, heard, reconnect } = watch();
    heard();
    pass(10);
    // Everyone leaves, and she waits for them.
    state.recording = false;
    pass(60);
    state.recording = true;
    pass(14.5);
    expect(reconnect).not.toHaveBeenCalled();
    pass(0.5);
    expect(reconnect).toHaveBeenCalledOnce();
  });

  it("tries later when it isn't the moment to connect again", () => {
    const { reconnect, warnings } = watch();
    reconnect.mockReturnValue(false);
    pass(8);
    expect(warnings).toEqual([]);
    reconnect.mockClear();
    reconnect.mockReturnValue(true);
    pass(1);
    expect(reconnect).toHaveBeenCalledOnce();
    expect(warnings).toEqual([]);
    pass(1.5);
    expect(warnings).toHaveLength(1);
  });

  it("never connects again more than once in 15 minutes, however briefly that helps", () => {
    const { heard, reconnect } = watch();
    // Every new connection brings a little audio, and then none.
    reconnect.mockImplementation(() => {
      setTimeout(heard, 2_000);
      return true;
    });
    pass(5 + 3 * 60);
    expect(reconnect.mock.calls.length).toBeGreaterThan(8);
    expect(reconnect.mock.calls.length).toBeLessThanOrEqual(1 + (3 * 60) / 15);
  });

  it("does nothing once the recording has ended", () => {
    const { stop, reconnect, warnings } = watch();
    stop();
    pass(60);
    expect(reconnect).not.toHaveBeenCalled();
    expect(warnings).toEqual([]);
  });
});

describe("server-deafened", () => {
  it("tells people soon, once each time, and doesn't connect again", () => {
    const { state, reconnect, warnings } = watch();
    state.deaf = true;
    vi.advanceTimersByTime(LOOK_EVERY_MS);
    expect(warnings.map(({ message }) => message)).toEqual([DEAFENED_WARNING]);
    pass(30);
    // Neither does a short drop repeat it.
    state.recording = false;
    pass(1);
    state.recording = true;
    pass(1);
    expect(warnings).toHaveLength(1);
    expect(reconnect).not.toHaveBeenCalled();
    state.deaf = false;
    expect(warnings[0]!.wanted()).toBe(false);
    pass(1);
    state.deaf = true;
    pass(1);
    expect(warnings).toHaveLength(2);
  });
});
