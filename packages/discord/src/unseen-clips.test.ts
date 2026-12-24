import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { trackUnseenClips } from "./unseen-clips.ts";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const pass = (ms: number) => vi.advanceTimersByTime(ms);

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
    clips.add("a", "alice")();
    pass(SECOND);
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

  describe("with someone from the session heard in the same gap", () => {
    const gap = () => {
      const { clips, known } = track();
      clips.gatewayLost();
      return { clips, known, say: (id: string, who: string) => clips.add(id, who) };
    };

    it("keeps a stranger's clip that began before theirs had ended", () => {
      const { clips, say } = gap();
      const alice = say("a", "alice");
      pass(MINUTE);
      say("during", "guest")();
      pass(MINUTE);
      alice();
      pass(SECOND);
      say("after", "guest")();
      expect(clips.ofStrangers()).toEqual(["after"]);
    });

    it.each([
      ["in the same millisecond", 0],
      ["though the clock was set back an hour meanwhile", -60 * MINUTE],
    ])("names one that began right after theirs had ended, %s", (_when, ms) => {
      const { clips, say } = gap();
      say("a", "alice")();
      vi.setSystemTime(Date.now() + ms);
      say("m", "mallory")();
      expect(clips.ofStrangers()).toEqual(["m"]);
    });

    it("keeps one from before they were heard at all", () => {
      const { clips, say } = gap();
      say("before", "guest")();
      pass(MINUTE);
      say("a", "alice")();
      pass(SECOND);
      say("after", "mallory")();
      expect(clips.ofStrangers()).toEqual(["after"]);
    });

    it("keeps all while one of them is still talking", () => {
      const { clips, say } = gap();
      say("a", "alice");
      pass(5 * MINUTE);
      say("g", "guest");
      expect(clips.ofStrangers()).toEqual([]);
    });
  });

  it("still counts a clip that was open when the last check passed", () => {
    const { clips } = track();
    clips.gatewayLost();
    clips.gatewayBack();
    const alice = clips.add("a", "alice");
    clips.confirmed();
    pass(MINUTE);
    clips.gatewayLost();
    pass(MINUTE);
    clips.add("along", "guest")();
    alice();
    pass(SECOND);
    clips.add("after", "guest")();
    expect(clips.ofStrangers()).toEqual(["after"]);
  });

  it("names nothing if the gateway was never lost", () => {
    const { clips } = track();
    clips.add("m", "mallory");
    expect(clips.ofStrangers()).toEqual([]);
  });
});
