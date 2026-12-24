import type { CampaignDmState } from "@rainbot/db";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { incompleteWaitNote, startNote, stoppedWaitNote, unsavedWaitNote } from "./dm-access.ts";

// What /start and /stop say of a recap that waits for a subscription. The words
// without a limit are in the tests of the two commands.

const SEE = "See <https://libby.example/campaigns/campaign-1>.";
const paused = { canRun: false } as CampaignDmState;

beforeEach(() => {
  vi.stubEnv("WEB_URL", "https://libby.example");
  vi.stubEnv("AUDIO_KEEP_DAYS", "30");
});
afterEach(() => vi.unstubAllEnvs());

it("promises the recap only while the audio is kept", () => {
  expect(startNote("campaign-1", paused)).toBe(
    `Libby will record this session as usual and keep the audio for 30 days. If this campaign has an active subscription by then, she'll write the recap. ${SEE}`,
  );
  expect(stoppedWaitNote("campaign-1")).toBe(
    `Libby will keep the audio for 30 days. If this campaign has an active subscription by then, she'll post the recap here. ${SEE}`,
  );
  expect(incompleteWaitNote("campaign-1")).toBe(
    `Libby hasn't been able to save some of the audio yet. She still has it and will keep trying. She keeps saved audio for 30 days. If this campaign has an active subscription by then, she'll post the recap here, but it may miss parts. ${SEE}`,
  );
  expect(unsavedWaitNote("campaign-1")).toBe(
    `Libby hasn't been able to save the audio yet. She still has it and will keep trying. She keeps saved audio for 30 days. If this campaign has an active subscription by then, she'll post the recap here. ${SEE}`,
  );
});

it("names no days without a limit, or with one nobody can read", () => {
  for (const value of ["", "soon"]) {
    vi.stubEnv("AUDIO_KEEP_DAYS", value);
    for (const note of [stoppedWaitNote, incompleteWaitNote, unsavedWaitNote]) {
      expect(note("campaign-1")).not.toMatch(/days|by then/);
      expect(note("campaign-1")).toMatch(/once .*this campaign has an active subscription/);
    }
    expect(startNote("campaign-1", paused)).toContain("The recap will wait until");
  }
});
