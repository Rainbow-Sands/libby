import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioKept, FailedSessionClips, LateClipStart, SessionProblem } from "@rainbot/db";
import { missingAudioNote } from "$lib/transcript-gaps";
import {
  audioNotFoundFix,
  clipFailureFix,
  describeSessionFailure,
  FAILURE_NEXT,
  failureNeedsClips,
} from "./session-failure.ts";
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
    const counts = { audioKept: PASSED, notFoundClips: 3, expiredClips: 1 };
    const { text, also } = describeSessionFailure(NOT_FOUND, counts).fix;
    expect(text).toMatch(
      /the audio of 2 clips isn't in the bucket "audio", and it shouldn't have expired yet/,
    );
    expect(also).toMatch(/^The audio of 1 clip was older than 30 days .* then run it again\.$/);
    vi.stubEnv("AUDIO_KEEP_DAYS", "");
    expect(describeSessionFailure(NOT_FOUND, counts).fix).toEqual(audioNotFoundFix("audio"));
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

const NO_CLIP = "No clip could be transcribed";
const counts = (some: Partial<FailedSessionClips>): FailedSessionClips => ({
  retryable: 0,
  late: 0,
  transcribed: 0,
  silent: 0,
  unsplit: 0,
  unsaved: 0,
  gone: 0,
  empty: 0,
  unread: 0,
  read: 0,
  start: "never",
  ...some,
});

describe("a session whose audio had expired before a clip came in late", () => {
  const late = (start: LateClipStart) =>
    describeSessionFailure(EXPIRED, { clips: counts({ retryable: 3, late: 1, start }) });

  it("doesn't say that nothing can be written any more", () => {
    expect(failureNeedsClips(EXPIRED)).toBe(true);
    expect(late("soon")).toEqual({
      reason: "Libby no longer has some of this session's audio. She keeps audio for 30 days.",
      summary: "Libby no longer has some of this session's audio",
      next: "The rest was saved late, and Libby should start transcribing it by herself in a few minutes.",
      fix: {
        text: "Some of the audio was saved late, so Libby still has that part. She should start the transcription by herself in a few minutes, or you can run it again now. The clips she no longer has will be gaps in the transcript.",
        href: null,
        label: null,
      },
      recoverable: true,
    });
    expect(late("waiting")).toMatchObject({
      next: "Part of it was saved late. Libby usually starts transcribing it by herself once the other clips are in.",
      fix: { text: expect.stringMatching(/^At least some of the audio is saved now/) },
    });
    expect(late("never")).toMatchObject({
      next: FAILURE_NEXT,
      fix: { text: expect.stringMatching(/^Libby won't start this one by herself/) },
    });
  });

  it("names no days once there is no limit", () => {
    vi.stubEnv("AUDIO_KEEP_DAYS", "");
    expect(late("soon").reason).toBe("Libby no longer has some of this session's audio.");
  });

  it("isn't called gone on the failures page", () => {
    const audio = (lateClips: number) =>
      toProblemView(
        problem(
          { kind: "failed", error: EXPIRED, lateClips },
          { notFoundClips: 1, expiredClips: 1 },
        ),
        NOW,
      ).audio;
    expect(audio(0)).toBe("Audio gone");
    expect(audio(1)).toBeNull();
  });
});

describe("what to check in a failed session in which no clip got words", () => {
  const advice = (
    clips: Partial<FailedSessionClips>,
    failures: Partial<SessionProblem["clipFailures"]> & { audioKept?: AudioKept } = {},
    error = NO_CLIP,
  ) => {
    const { fix: toFix } = describeSessionFailure(error, {
      retryableClips: clips.retryable,
      audioKept: AHEAD,
      ...failures,
      clips: counts(clips),
    });
    return [toFix.text, ...(toFix.also?.split("\n\n") ?? [])];
  };
  const PROVIDER = /^Check that the transcription provider and model work/;
  const LATE =
    "1 clip was saved only after this session had failed, so nothing has tried to transcribe it yet. Run it again to include it.";

  it("leaves out the service when it had no part in it", () => {
    expect(advice({ retryable: 3, late: 1, unsaved: 1 }, { notFoundClips: 2 })).toEqual([
      expect.stringMatching(
        /^The storage answered, but the audio of 2 clips isn't in the audio bucket, and it shouldn't/,
      ),
      LATE,
      "1 clip isn't saved yet. Libby keeps trying to save it. Once it's saved, run it again to include it.",
    ]);
    expect(advice({ retryable: 4, late: 3, unsaved: 4, gone: 1 }, { notFoundClips: 1 })).toEqual([
      expect.stringMatching(/but the audio of 1 clip isn't in the audio bucket/),
      "3 clips were saved only after this session had failed, so nothing has tried to transcribe them yet. Run it again to include them.",
      "3 clips aren't saved yet. Libby keeps trying to save them. Once they're saved, run it again to include them.",
    ]);
  });

  it("tells expired clips from ones that shouldn't be missing", () => {
    expect(advice({ retryable: 3, unsaved: 1 }, { notFoundClips: 3, expiredClips: 1 })).toEqual([
      expect.stringMatching(/the audio of 2 clips isn't in .* shouldn't have expired yet/),
      "The audio of 1 clip was older than 30 days and isn't in the bucket any more. If the bucket keeps deleted files for a while, restore it there, then run it again.",
      expect.stringMatching(/^1 clip isn't saved yet/),
    ]);
    // Every one that wasn't there had expired.
    expect(advice({ retryable: 2, unsaved: 1 }, { notFoundClips: 2, expiredClips: 2 })).toEqual([
      expect.stringMatching(/^The audio of 2 clips was older than 30 days/),
      expect.stringMatching(/^1 clip isn't saved yet/),
    ]);
    // Past its date too: storage said that the others were missing too early.
    const passed = { notFoundClips: 3, expiredClips: 1, audioKept: PASSED };
    expect(advice({ retryable: 3, unsaved: 1 }, passed)[0]).toMatch(
      /the audio of 2 clips isn't in .* shouldn't have expired yet/,
    );
    vi.stubEnv("AUDIO_KEEP_DAYS", "");
    const unlimited = advice({ retryable: 3, unsaved: 1 }, { notFoundClips: 3, expiredClips: 1 });
    expect(unlimited).toEqual([
      expect.stringMatching(/the audio of 3 clips isn't in the audio bucket/),
      expect.stringMatching(/^1 clip isn't saved yet/),
    ]);
    expect(unlimited.join()).not.toMatch(/\d+ days/);
  });

  it("begins with the service when it failed on some clips, or heard no words in some", () => {
    expect(advice({ retryable: 2, late: 1 })).toEqual([expect.stringMatching(PROVIDER), LATE]);
    expect(advice({ retryable: 2, late: 1, silent: 1 }, { notFoundClips: 1 })).toEqual([
      expect.stringMatching(PROVIDER),
      expect.stringMatching(/^The storage answered/),
      LATE,
    ]);
    // The storage failed on every clip that anything tried, so the service had no part.
    expect(
      advice({ retryable: 3, late: 1 }, { storageClips: 2, storageHeldFor: "7 days" }),
    ).toEqual([expect.stringMatching(/^The object storage kept failing on 2 clips/), LATE]);
    // Lost clips and recordings she couldn't read are never saved.
    expect(advice({ retryable: 1, unsaved: 2, gone: 1, unread: 1 })).toEqual([
      expect.stringMatching(PROVIDER),
    ]);
  });

  it("names a clip that came in after none had been in the bucket", () => {
    expect(advice({ retryable: 3, late: 1 }, { notFoundClips: 2 }, NOT_FOUND)).toEqual([
      expect.stringMatching(/the audio of 2 clips isn't in the bucket "audio"/),
      LATE,
    ]);
    // One of them had expired.
    const failures = { notFoundClips: 2, expiredClips: 1 };
    expect(advice({ retryable: 3, late: 1 }, failures, NOT_FOUND)).toEqual([
      expect.stringMatching(
        /the audio of 1 clip isn't in the bucket "audio", and it shouldn't have expired yet/,
      ),
      expect.stringMatching(/^The audio of 1 clip was older than 30 days/),
      LATE,
    ]);
  });

  it("doesn't say twice where audio is missing beside a player's track that is gone", () => {
    const goneTracks = [{ username: "Pip", player: "track-02", hasMore: false }];
    const said = advice({ retryable: 1, silent: 1, unsplit: 1 }, { notFoundClips: 1, goneTracks });
    expect(said.join("\n").match(/The storage answered/g)).toHaveLength(1);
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
    expect(mixed.fix?.text).toMatch(
      /the audio of 1 clip isn't in the bucket "audio", and it shouldn't have expired yet/,
    );
    expect(mixed.fix?.also).toMatch(/^The audio of 1 clip was older than 30 days/);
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
