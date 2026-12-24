import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioKept, SessionProblem } from "@rainbot/db";
import { missingAudioNote } from "$lib/transcript-gaps";
import { audioNotFoundFix, clipFailureFix, describeSessionFailure } from "./session-failure.ts";
import { toProblemView } from "./session-problems.ts";

// What the pages say about audio with AUDIO_KEEP_DAYS set.

const EXPIRED =
  "Libby no longer has this session's audio: it was older than 30 days and isn't in the bucket \"audio\"";
const NOT_FOUND = "Libby couldn't find this session's audio: it isn't in the bucket \"audio\"";
const AHEAD: AudioKept = { days: 30, until: "2027-01-14", passed: false };
const PASSED: AudioKept = { ...AHEAD, passed: true };
const NOW = new Date("2026-12-23T18:00:00Z");

beforeEach(() => vi.stubEnv("AUDIO_KEEP_DAYS", "30"));
afterEach(() => vi.unstubAllEnvs());

function problem(
  overrides: Partial<SessionProblem>,
  clipFailures: Partial<SessionProblem["clipFailures"]> = {},
): SessionProblem {
  return {
    kind: "partial",
    runId: "aaaaaaaa-0000-0000-0000-000000000001",
    runKind: "recording",
    sessionId: "s1",
    sessionTitle: "The Drowned Bell",
    sessionNumber: 4,
    sessionStatus: "done",
    sessionStartedAt: NOW,
    campaignId: "c1",
    campaignName: "The Salt Crown",
    at: NOW,
    step: "transcribing",
    error: null,
    hasTranscript: true,
    hasRecap: true,
    lostClips: 0,
    unsplitTracks: 0,
    failedClips: 2,
    lateClips: 0,
    audioBucket: "audio",
    audioKept: AHEAD,
    transcribedClips: 3,
    gaps: { lost: 0, unread: 0, breaking: 0, failed: 2, transcribed: 0, seconds: 60 },
    leftOut: 0,
    notesLost: false,
    noRecap: false,
    worldOpen: false,
    handledAt: null,
    handledBy: null,
    clipFailures: {
      retryableClips: 2,
      storageClips: 0,
      storageHeldFor: null,
      lostClips: 0,
      notFoundClips: 0,
      expiredClips: 0,
      clipsWithWords: 0,
      goneTracks: [],
      breakingTracks: [],
      ...clipFailures,
    },
    ...overrides,
  } as SessionProblem;
}

const note = (expired: number) =>
  missingAudioNote(
    {
      clips: 2,
      seconds: 120,
      unknownLength: 0,
      notFound: 2,
      expired,
      goneTracks: [],
      breakingTracks: 0,
      unread: 0,
    },
    null,
    { hasTranscript: true, hasRecap: true },
  );

const fix = (audioKept: AudioKept | null) => clipFailureFix({ retryableClips: 2, audioKept }).text;

describe("a session whose audio expired", () => {
  it("says for how long Libby keeps it, and what an admin may still do", () => {
    const failure = describeSessionFailure(EXPIRED);
    // The audio of a recording she couldn't convert is as old.
    const breakingTracks = [{ username: "Pip", place: 1, of: 1 }];
    expect(describeSessionFailure(EXPIRED, { breakingTracks })).toEqual(failure);
    expect(failure.reason).toBe(
      "Libby no longer has this session's audio. She keeps it for 30 days.",
    );
    expect(failure.next).toBe("She can't write a transcript or recap for it any more.");
    expect(failure.fix?.text).toMatch(/^The audio was older than 30 days .* then run it again\.$/);
  });

  it("isn't what an admin is told when some was missing too early", () => {
    const counts = { audioKept: PASSED, notFoundClips: 2, expiredClips: 1 };
    expect(describeSessionFailure(NOT_FOUND, counts).fix.text).toMatch(
      /shouldn't have expired yet/,
    );
  });

  it("isn't what is said of audio that shouldn't be gone yet", () => {
    const { reason, fix: advice } = describeSessionFailure(NOT_FOUND, { audioKept: AHEAD });
    expect(reason).not.toMatch(/no longer|30 days/);
    expect(advice?.text).toMatch(/shouldn't have expired yet/);
    // Read after its date, a run would only say that it expired.
    expect(describeSessionFailure(NOT_FOUND, { audioKept: PASSED }).fix?.text).toMatch(
      /^The audio was older than 30 days/,
    );
  });
});

it("says of a finished session's clips that they expired only when all of them did", () => {
  expect(note(2)).toBe(
    "Libby no longer has the audio of 2 clips (about 2 minutes), so the transcript and recap may miss what was said then.",
  );
  expect(note(1)).toMatch(/^Libby couldn't find the audio of 2 clips/);
});

describe("the date to run a session again by", () => {
  it("is said only while it lies ahead", () => {
    expect(fix(AHEAD)).toMatch(/ Run it again by January 14, while all of its audio is there\.$/);
    expect(fix(PASSED)).not.toMatch(/Run it again by/);
    expect(fix(null)).toBe(fix(PASSED));
  });

  it("isn't said beside audio that is gone already", () => {
    const goneTracks = [{ username: "Pip", player: "track-02", hasMore: false }];
    for (const gone of [{ goneTracks }, { notFoundClips: 1 }]) {
      expect(clipFailureFix({ retryableClips: 2, audioKept: AHEAD, ...gone }).text).toBe(fix(null));
    }
  });

  it("names the setting to an admin who has none", () => {
    vi.stubEnv("AUDIO_KEEP_DAYS", "");
    expect(audioNotFoundFix("audio").text).toMatch(/set AUDIO_KEEP_DAYS to its number of days/);
  });
});

describe("the failures page", () => {
  const view = (
    overrides: Partial<SessionProblem>,
    clipFailures: Partial<SessionProblem["clipFailures"]> = {},
  ) => toProblemView(problem(overrides, clipFailures), NOW);

  it("says until when the audio a retry needs is there", () => {
    expect(view({}).audio).toBe("All audio kept until Jan 14");
    expect(view({ audioKept: PASSED }).audio).toBe("Audio may be gone since Jan 14");
    expect(view({ audioKept: null }).audio).toBeNull();
    // Some of it was missing before its date.
    expect(view({}, { notFoundClips: 1 }).audio).toBeNull();
  });

  it("gives no date beside a player's track that is gone", () => {
    const {
      audio,
      reason,
      fix: advice,
    } = view(
      { audioKept: AHEAD },
      { goneTracks: [{ username: "Pip", player: "track-02", hasMore: false }] },
    );
    expect(reason).toContain("Libby no longer has Pip's recording");
    expect(audio).toBeNull();
    expect(advice?.text).not.toMatch(/Run it again by/);
  });

  it("tells expired clips from ones that shouldn't be missing", () => {
    const gone = view({}, { notFoundClips: 2, expiredClips: 2 });
    expect(gone.reason).toContain("whose audio Libby no longer has");
    expect(gone.audio).toBe("Audio gone");
    expect(gone.fix?.text).toMatch(/^The audio was older than 30 days/);
    const mixed = view({}, { notFoundClips: 2, expiredClips: 1 });
    expect(mixed.reason).toContain("whose audio Libby couldn't find");
    expect(mixed.fix?.text).toMatch(/shouldn't have expired yet/);
    const later = view({ audioKept: PASSED }, { notFoundClips: 2, expiredClips: 1 });
    expect(later.fix?.text).toBe(mixed.fix?.text);
  });

  it("looks for a player's missing track in the same words", () => {
    const clipFailures = {
      ...problem({}).clipFailures,
      goneTracks: [{ username: "Morgan", player: "track-02", hasMore: false }],
    };
    expect(view({ failedClips: 0, clipFailures }).fix?.text).toMatch(/shouldn't have expired yet/);
    expect(view({ failedClips: 0, clipFailures, audioKept: PASSED }).fix?.text).toMatch(
      /^The audio was older than 30 days/,
    );
    const both = view({ clipFailures });
    expect(both.fix?.text).toMatch(/^Check that the transcription provider/);
    expect(both.fix?.also).toMatch(/shouldn't have expired yet/);
  });
});
