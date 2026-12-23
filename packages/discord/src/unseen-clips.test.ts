import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackUnseenClips } from "./unseen-clips.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function track() {
  const known = new Set(["alice"]);
  return { known, clips: trackUnseenClips((id) => known.has(id)) };
}

describe("trackUnseenClips", () => {
  it("names the clips a stranger began since the gateway was lost, and nobody else's", () => {
    const { clips } = track();
    clips.gatewayLost();
    clips.add("a", "alice");
    clips.add("m", "mallory");
    clips.gatewayBack();
    expect(clips.ofStrangers()).toEqual(["m"]);
  });

  it("counts from before the gateway noticed its loss", () => {
    const { clips } = track();
    clips.add("old", "uncached");
    pass(3 * MINUTE);
    clips.add("m", "mallory");
    pass(MINUTE);
    clips.gatewayLost();
    clips.gatewayBack();
    expect(clips.ofStrangers()).toEqual(["m"]);
  });

  it("still counts them after minutes of waiting outside an empty channel, or a second loss", () => {
    const { clips } = track();
    clips.gatewayLost();
    clips.add("m", "mallory");
    clips.gatewayBack();
    pass(10 * MINUTE);
    clips.gatewayLost();
    clips.gatewayBack();
    expect(clips.ofStrangers()).toEqual(["m"]);
  });

  it("keeps them once the gateway is back and someone from the session was there", () => {
    const { clips } = track();
    clips.gatewayLost();
    clips.add("g", "guest");
    // Voice is back, the gateway isn't: nobody has looked yet.
    clips.confirmed();
    clips.gatewayBack();
    expect(clips.ofStrangers()).toEqual(["g"]);
    clips.confirmed();
    expect(clips.ofStrangers()).toEqual([]);
    clips.gatewayLost();
    expect(clips.ofStrangers()).toEqual([]);
  });

  it("keeps the clip of someone met later", () => {
    const { clips, known } = track();
    clips.gatewayLost();
    clips.add("g", "guest");
    known.add("guest");
    expect(clips.ofStrangers()).toEqual([]);
  });

  it("forgets them when recording goes on with nothing to check", () => {
    const { clips } = track();
    clips.gatewayLost();
    clips.add("g", "guest");
    clips.gatewayBack();
    pass(3 * MINUTE);
    clips.add("a", "alice");
    expect(clips.ofStrangers()).toEqual([]);
  });

  describe("when the session ends with nobody there to check", () => {
    it("names a stranger's clips", () => {
      const { clips } = track();
      const stopped = clips.add("a", "alice");
      pass(5 * SECOND);
      stopped(Date.now());
      pass(MINUTE);
      clips.add("m", "mallory");
      pass(10 * SECOND);
      // Alice was heard shortly before, but not since Mallory was.
      clips.gatewayLost();
      clips.gatewayBack();
      expect(clips.ofStrangersAlone()).toEqual(["m"]);
    });

    it.each([
      ["after them", 0, 20 * SECOND],
      ["in the gap before them", 20 * SECOND, 0],
    ])("names none if someone from the session was heard %s", (_when, before, after) => {
      const { clips } = track();
      clips.gatewayLost();
      if (before) clips.add("a", "alice")(Date.now());
      pass(before);
      clips.add("g", "guest")(Date.now());
      pass(after);
      if (after) clips.add("a", "alice")(Date.now());
      pass(MINUTE);
      clips.gatewayBack();
      expect(clips.ofStrangersAlone()).toEqual([]);
      expect(clips.ofStrangers()).toEqual(["g"]);
    });

    it("names none if someone from the session was still talking", () => {
      const { clips } = track();
      const stopped = clips.add("a", "alice");
      pass(5 * MINUTE);
      clips.add("g", "guest");
      pass(SECOND);
      stopped(Date.now());
      clips.gatewayLost();
      clips.gatewayBack();
      expect(clips.ofStrangersAlone()).toEqual([]);
    });
  });

  it("names nothing if the gateway was never lost", () => {
    const { clips } = track();
    clips.add("m", "mallory");
    expect(clips.ofStrangers()).toEqual([]);
    expect(clips.ofStrangersAlone()).toEqual([]);
  });
});
