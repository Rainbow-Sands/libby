import { describe, expect, it } from "vitest";
import type { ClipFailures, SessionProblem } from "@rainbot/db";
import { sessionTitle } from "$lib/sessions";
import { CLIP_TRANSCRIPTION_FIX } from "./session-failure.ts";
import { formatDuration, toProblemView } from "./session-problems.ts";

// "Dec 18" in the test's time zone, as sessionTitle writes it.
function localDay(iso: string): string {
  return new Date(iso).toLocaleDateString("en-CA", { month: "short", day: "numeric" });
}

const now = new Date("2026-12-18T20:00:00Z");

type Overrides = Partial<Omit<SessionProblem, "clipFailures">> & {
  clipFailures?: Partial<SessionProblem["clipFailures"]>;
};

const NO_GAPS = { lost: 0, unread: 0, breaking: 0, failed: 0, transcribed: 0, seconds: 0 };

function problem({ clipFailures, ...overrides }: Overrides): SessionProblem {
  return {
    kind: "failed",
    runId: "aaaaaaaa-0000-0000-0000-000000000001",
    runKind: "recording",
    sessionId: "s1",
    sessionTitle: "The Drowned Bell",
    sessionNumber: 4,
    sessionStatus: "failed",
    sessionStartedAt: new Date("2026-12-18T14:00:00Z"),
    campaignId: "c1",
    campaignName: "The Salt Crown",
    at: new Date("2026-12-18T19:00:00Z"),
    step: "recapping",
    error: "Processing exhausted its retry limit: fetch failed",
    hasTranscript: true,
    hasRecap: true,
    lostClips: 0,
    unsplitTracks: 0,
    failedClips: 0,
    audioKept: null,
    audioBucket: null,
    lateClips: 0,
    lateClipStart: "never",
    transcribedClips: 3,
    withoutVoices: false,
    waitingClips: 0,
    silentClips: 0,
    goneClips: 0,
    emptyClips: 0,
    unreadRecordings: 0,
    readAudio: 0,
    running: null,
    gaps: { lost: 0, unread: 0, breaking: 0, failed: 0, transcribed: 0, seconds: 0 },
    leftOut: 0,
    notesLost: false,
    noRecap: false,
    worldOpen: false,
    unpublishedText: false,
    handledAt: null,
    handledBy: null,
    ...overrides,
    clipFailures: {
      retryableClips: overrides.failedClips ?? 0,
      storageClips: 0,
      storageHeldFor: null,
      lostClips: overrides.lostClips ?? 0,
      notFoundClips: 0,
      expiredClips: 0,
      clipsWithWords: 0,
      goneTracks: [],
      breakingTracks: [],
      ...clipFailures,
    },
  };
}

describe("toProblemView", () => {
  it("runs the failed clips again first, like the session page", () => {
    const view = toProblemView(problem({ failedClips: 2, step: "transcribing" }), now);
    expect(view.retry?.action).toBe("retryFailedTranscriptions");
    expect(view.retry?.label).toBe("Run again");
    expect(view.retry?.confirm).toMatch(/Re-transcribe 2 failed clips/);
    expect(view.step).toBe("Transcribing");
    expect(view.sessionHref).toBe("/campaigns/c1/sessions/s1");
  });

  it("reruns the recap from a saved transcript, else from its clips, else transcribes again", () => {
    expect(toProblemView(problem({}), now).retry?.action).toBe("regenerate");
    const unwritten = toProblemView(problem({ hasTranscript: false }), now).retry;
    expect(unwritten?.action).toBe("retryFailedTranscriptions");
    expect(unwritten?.confirm).toMatch(/^Libby has already transcribed/);
    const silent = { hasTranscript: false, transcribedClips: 0, silentClips: 2 };
    expect(toProblemView(problem(silent), now).retry).toEqual(unwritten);
    expect(
      toProblemView(problem({ hasTranscript: false, transcribedClips: 0 }), now).retry?.action,
    ).toBe("regenerateTranscript");
  });

  it.each(["detecting", "aggregating"] as const)("starts over without voices (%s)", (step) => {
    const detecting = { hasTranscript: false, transcribedClips: 0, withoutVoices: true, step };
    expect(toProblemView(problem({ ...detecting, error: "fetch failed" }), now).retry).toEqual({
      action: "regenerateTranscript",
      formAction: "/campaigns/c1/sessions/s1?/regenerateTranscript",
      fields: {},
      label: "Run again",
      confirm:
        'Run "The Drowned Bell" again? Libby starts over: she listens to the whole recording, tells the voices apart and then transcribes it.',
    });
    const unreadable = "Libby couldn't read the recording uploaded for this session.";
    expect(toProblemView(problem({ ...detecting, error: unreadable }), now).retry).toBeNull();
    const gone = "Libby no longer has the recording uploaded for this session.";
    expect(toProblemView(problem({ ...detecting, error: gone }), now).retry?.label).toBe(
      "Run again",
    );
  });

  it("blames the bucket, not the provider, when every failed clip's audio wasn't there", () => {
    const partial = (notFoundClips: number) =>
      toProblemView(
        problem({
          kind: "partial",
          sessionStatus: "done",
          failedClips: 2,
          clipFailures: { notFoundClips },
          audioBucket: "libby-audio",
          gaps: { lost: 0, unread: 0, breaking: 0, failed: 2, transcribed: 0, seconds: 0 },
        }),
        now,
      );
    expect(partial(2).fix?.text).toContain('the audio isn\'t in the bucket "libby-audio"');
    expect(partial(2).reason).toContain("2 clips whose audio Libby couldn't find.");
    expect(partial(2).retry?.label).toBe("Run again");
    expect(partial(1).reason).toContain("2 clips Libby couldn't transcribe.");
    expect(partial(1).fix?.text).toMatch(/^Check that the transcription provider/);
  });

  it("has her listen again to saved clips she heard no words in", () => {
    const failed = (more: object) =>
      toProblemView(
        problem({
          hasTranscript: false,
          transcribedClips: 0,
          silentClips: 2,
          error: "No clip could be transcribed",
          ...more,
        }),
        now,
      );
    const waiting = failed({ lostClips: 3, goneClips: 1 });
    expect(waiting.fix?.text).toMatch(/^Check that the transcription service works/);
    expect(waiting.retry).toMatchObject({
      action: "regenerateTranscript",
      label: "Regenerate transcript",
      confirm: expect.stringContaining("2 clips aren't saved yet."),
    });
    const gone = failed({ lostClips: 3, goneClips: 3 });
    expect(gone.fix?.text).toMatch(/^Check that the transcription service works/);
    expect(gone.retry).toMatchObject({
      action: "regenerateTranscript",
      label: "Regenerate transcript",
      confirm: expect.stringMatching(/^Re-transcribe every saved clip/),
    });
  });

  it("doesn't blame the transcription service for clips saved too late", () => {
    const partial = (failedClips: number, notFoundClips = 0) =>
      toProblemView(
        problem({
          kind: "partial",
          sessionStatus: "done",
          failedClips,
          clipFailures: { notFoundClips },
          lateClips: 1,
          gaps: {
            lost: 0,
            unread: 0,
            breaking: 0,
            failed: failedClips,
            transcribed: 0,
            seconds: 0,
          },
        }),
        now,
      );
    expect(partial(1).fix).toBeNull();
    expect(partial(1).retry?.label).toBe("Run again");
    expect(partial(1).reason).toBe(
      "Libby finished this session with 1 gap in the transcript: 1 clip saved too late for the transcript.",
    );
    expect(partial(3).fix?.text).toMatch(/^Check that the transcription provider/);
    expect(partial(3).reason).toContain(
      "1 clip saved too late for the transcript and 2 clips Libby couldn't transcribe.",
    );
    expect(partial(3, 2).fix?.text).toMatch(/^The storage answered/);
  });

  it("names the kind of run when the failed step wasn't kept", () => {
    expect(toProblemView(problem({ step: null, runKind: "inference" }), now).step).toBe(
      "Rewriting the recap",
    );
  });

  it("counts a partial transcript's gaps and runs only saved audio again", () => {
    const lostOnly = toProblemView(
      problem({
        kind: "partial",
        sessionStatus: "done",
        lostClips: 2,
        gaps: { lost: 2, unread: 0, breaking: 0, failed: 0, transcribed: 0, seconds: 330 },
      }),
      now,
    );
    expect(lostOnly.reason).toBe(
      "Libby finished this session with 2 gaps in the transcript, about 6 minutes: 2 clips not saved.",
    );
    const short = problem({ kind: "partial", gaps: { ...NO_GAPS, lost: 2, seconds: 6 } });
    expect(toProblemView(short, now).reason).toBe(
      "Libby finished this session with 2 gaps in the transcript, under a minute in all: 2 clips not saved.",
    );
    expect(lostOnly.retry).toBeNull();
    expect(lostOnly.fix).toEqual({
      text: "Libby keeps trying to save the clips she still has. Once they're saved, you can transcribe them from here.",
      href: null,
      label: null,
    });
    const retryable = toProblemView(
      problem({
        kind: "partial",
        sessionStatus: "done",
        failedClips: 3,
        gaps: { lost: 1, unread: 0, breaking: 0, failed: 1, transcribed: 0, seconds: 0 },
      }),
      now,
    );
    expect(retryable.retry?.label).toBe("Run again");
    expect(retryable.fix?.href).toBe("/admin/ai");
  });

  it("runs again for clips that have words by now, but are in no transcript", () => {
    const unwritten = problem({
      kind: "partial",
      sessionStatus: "done",
      gaps: { lost: 0, unread: 0, breaking: 0, failed: 0, transcribed: 2, seconds: 130 },
    });
    const view = toProblemView(unwritten, now);
    expect(view.reason).toBe(
      "Libby finished this session with 2 gaps in the transcript, about 2 minutes: 2 clips not in the transcript yet.",
    );
    expect(view.fix?.text).toBe(
      "Libby has now transcribed what was missing, but couldn't finish the new transcript and recap. Run it again to add the missing part.",
    );
    expect(view.retry).toMatchObject({
      action: "retryFailedTranscriptions",
      label: "Run again",
      confirm:
        'Add the newly transcribed clips to the transcript of "The Drowned Bell", and write its recap and title again?',
    });

    const single = { ...unwritten, gaps: { ...NO_GAPS, transcribed: 1 } };
    expect(toProblemView(single, now).retry?.confirm).toBe(
      'Add the newly transcribed clip to the transcript of "The Drowned Bell", and write its recap and title again?',
    );

    const gaps = { lost: 1, unread: 0, breaking: 0, failed: 1, transcribed: 1, seconds: 0 };
    const mixed = toProblemView({ ...unwritten, failedClips: 1, gaps }, now);
    expect(mixed.reason).toBe(
      "Libby finished this session with 3 gaps in the transcript: 1 clip not saved, 1 clip Libby couldn't transcribe and 1 clip not in the transcript yet.",
    );
    expect(mixed.retry?.confirm).toContain("Re-transcribe 1 failed clip");
    expect(mixed.fix?.href).toBe("/admin/ai");
  });

  it("offers nothing to run for gaps while a run is under way", () => {
    const reason =
      "Libby finished this session with 2 gaps in the transcript: 1 clip Libby couldn't transcribe and 1 clip not in the transcript yet.";
    // One that is held or stuck has an entry that says so.
    for (const [running, said] of [
      [
        "working",
        `${reason} Libby is already set to run it again. It can take a while if other recordings are ahead of it.`,
      ],
      ["waiting", reason],
    ] as const) {
      const view = toProblemView(
        problem({
          kind: "partial",
          sessionStatus: "done",
          failedClips: 1,
          gaps: { lost: 0, unread: 0, breaking: 0, failed: 1, transcribed: 1, seconds: 0 },
          running,
        }),
        now,
      );
      expect(view).toMatchObject({ reason: said, retry: null, fix: null });
    }
  });

  it("says a finished session never got its new names, why, and runs its recap again", () => {
    const names = problem({ kind: "names", sessionStatus: "done", hasTranscript: true });
    const unknown = toProblemView({ ...names, error: null }, now);
    expect(unknown.reason).toBe(
      "The names in Who's who changed since Libby wrote this recap, and she couldn't finish rewriting it.",
    );
    expect(unknown.retry).toMatchObject({ action: "regenerate", label: "Run again" });
    const known = toProblemView({ ...names, error: "fetch failed" }, now);
    expect(known.reason).toBe(`${unknown.reason} Libby couldn't reach her AI service.`);
    expect(known.fix?.href).toBe("/admin/ai");
    // Also when no clip can be transcribed any more: names don't need it.
    const lost = { ...names, failedClips: 3, error: "No clip could be transcribed" };
    // Why the re-transcription failed is no cause of this, nor its fix a fix.
    expect(toProblemView({ ...lost, step: "aggregating" }, now).fix).toBeNull();
    expect(toProblemView({ ...lost, step: "transcribing" }, now)).toMatchObject({
      retry: { action: "regenerate" },
      reason: unknown.reason,
      step: null,
      error: null,
      fix: null,
    });
  });

  it("says a voice left out may still be in the recap, and what waits for it", () => {
    const names = (leftOut: number, worldOpen: boolean, error: string | null) =>
      toProblemView(
        problem({ kind: "names", sessionStatus: "done", leftOut, worldOpen, error }),
        now,
      );
    expect(names(1, true, "fetch failed")).toMatchObject({
      label: "Left-out voice in recap",
      reason:
        "A voice was left out in Who's who after Libby wrote this recap, so it may still contain what that person said. She couldn't finish rewriting it. Libby couldn't reach her AI service. Libby won't add this session to the world until its recap is rewritten. Run it again before a later session is in the world, or this one stays out for good.",
      retry: {
        action: "regenerate",
        confirm:
          'Rewrite the recap and title of "The Drowned Bell" without the voices left out in Who\'s who?',
      },
    });
    expect(names(2, false, null).reason).toBe(
      "Some voices were left out in Who's who after Libby wrote this recap, so it may still contain what those people said. She couldn't finish rewriting it.",
    );
    // Only names changed: the entry stays as it was. When it isn't known whether
    // a voice was in the recap, the entry claims none, only what the world does.
    expect(names(0, false, null)).not.toHaveProperty("label");
    const old =
      "The names in Who's who changed since Libby wrote this recap, and she couldn't finish rewriting it.";
    expect(names(0, false, null).reason).toBe(old);
    expect(names(0, true, null).reason).toBe(
      `${old} Libby won't add this session to the world until its recap is rewritten. Run it again before a later session is in the world, or this one stays out for good.`,
    );
  });

  it("says a session's notes are gone, why, and what that means for the world", () => {
    const lost = (worldOpen: boolean, error: string | null) =>
      toProblemView(
        problem({ kind: "names", sessionStatus: "done", notesLost: true, worldOpen, error }),
        now,
      );
    const reason =
      "Libby removed this session's notes when every voice was left out in Who's who. A voice is back in the game now, but she couldn't finish writing new ones.";
    expect(lost(true, "fetch failed").reason).toBe(
      `${reason} Libby couldn't reach her AI service. Without the notes she can't add this session to the world, and once a later session is in the world it's too late.`,
    );
    expect(lost(false, null)).toMatchObject({
      reason,
      label: "Session notes missing",
      retry: {
        action: "regenerate",
        confirm: 'Write new notes for "The Drowned Bell", and rewrite its recap and title?',
      },
    });
  });

  it("says a session has no recap, not that it has an old one", () => {
    const missing = (worldOpen: boolean, error: string | null) =>
      toProblemView(
        problem({ kind: "names", sessionStatus: "done", noRecap: true, worldOpen, error }),
        now,
      );
    const reason =
      "This session has no recap: Libby couldn't finish writing one with the names in Who's who.";
    expect(missing(true, "fetch failed").reason).toBe(
      `${reason} Libby couldn't reach her AI service. Libby won't add this session to the world until its recap is written. Run it again before a later session is in the world, or this one stays out for good.`,
    );
    expect(missing(false, null)).toMatchObject({
      reason,
      label: "Recap missing",
      retry: {
        action: "regenerate",
        confirm: 'Write the recap and title of "The Drowned Bell" with the names in Who\'s who?',
      },
    });
  });

  it("offers no run while none of a failed session's audio is saved", () => {
    const failed = {
      hasTranscript: false,
      transcribedClips: 0,
      lostClips: 2,
      error: "Session could not be recovered after a restart: boom",
    };
    expect(toProblemView(problem(failed), now).retry).toBeNull();
    expect(
      toProblemView(problem({ ...failed, lostClips: 1, failedClips: 1, lateClips: 1 }), now).retry
        ?.action,
    ).toBe("retryFailedTranscriptions");
    // Not to finish without them when nobody was heard in the rest.
    expect(toProblemView(problem({ ...failed, silentClips: 2 }), now).retry).toMatchObject({
      action: "regenerateTranscript",
      label: "Run again",
    });
    expect(toProblemView(problem({ ...failed, transcribedClips: 1 }), now).retry?.label).toBe(
      "Finish without lost clips",
    );
  });

  it("says how to get uploaded recordings in that Libby couldn't read", () => {
    const view = (unread: number, failed = 0) =>
      toProblemView(
        problem({
          kind: "partial",
          sessionStatus: "done",
          lostClips: unread,
          unreadRecordings: unread,
          failedClips: failed,
          gaps: { lost: 0, unread, breaking: 0, failed, transcribed: 0, seconds: 0 },
        }),
        now,
      );
    expect(view(1)).toMatchObject({
      reason:
        "Libby finished this session with 1 gap in the transcript: 1 recording she couldn't read.",
      retry: null,
      fix: {
        text: "What was said in that recording is missing. To include it, first make sure you have all of this session's recordings, with that file saved again as MP3 or WAV. Then delete this session from its page and upload them all as a new session. Only do this while it's the newest session in the world, because Libby can't delete one that later sessions build on.",
      },
    });
    expect(view(2).reason).toMatch(/2 gaps in the transcript: 2 recordings she couldn't read\.$/);
    expect(view(2).fix?.text).toMatch(
      /^What was said in those recordings is missing\. To include them, .* with those files saved again as MP3/,
    );
    // What helps the clips, and what helps the recording.
    expect(view(1, 2).fix).toEqual({
      ...CLIP_TRANSCRIPTION_FIX,
      also: view(1).fix!.text,
    });
    const both = view(1, 2);
    expect(both.reason).toMatch(
      /: 1 recording she couldn't read and 2 clips Libby couldn't transcribe\.$/,
    );
    expect(both.retry?.action).toBe("retryFailedTranscriptions");
  });

  it("offers to finish without clips that aren't saved, not without unread recordings", () => {
    const failed = { hasTranscript: false, transcribedClips: 1, lostClips: 1 };
    expect(toProblemView(problem(failed), now).retry?.label).toBe("Finish without lost clips");
    expect(toProblemView(problem({ ...failed, unreadRecordings: 1 }), now).retry?.label).toBe(
      "Run again",
    );
  });

  it("doesn't say Libby keeps trying once a finished session's missing clips are gone", () => {
    const partial = { kind: "partial", sessionStatus: "done", lostClips: 2 } as const;
    expect(toProblemView(problem({ ...partial, goneClips: 1 }), now).fix).not.toBeNull();
    expect(toProblemView(problem({ ...partial, goneClips: 2 }), now).fix).toBeNull();
  });

  it("says how long a stuck run has gone without progress and offers to restart it", () => {
    const stuck = toProblemView(
      problem({
        kind: "stuck",
        sessionStatus: "summarizing",
        error: null,
        at: new Date("2026-12-18T17:00:00Z"),
      }),
      now,
    );
    expect(stuck.reason).toBe(
      "Libby hasn't made progress on this session for 3 hours. The worker may have stopped or lost its job. Libby lists a session here after 2 hours without progress.",
    );
    expect(stuck.retry).toMatchObject({
      action: "restartStuck",
      formAction: "?/restartStuck",
      label: "Restart this step",
      fields: {
        runId: "aaaaaaaa-0000-0000-0000-000000000001",
        lastProgress: String(new Date("2026-12-18T17:00:00Z").getTime()),
      },
    });
    expect(stuck.retry?.confirm).toContain("from writing the recap");
  });

  it("says a stuck session waits for clips the bot hasn't saved", () => {
    const waiting = (waitingClips: number) =>
      toProblemView(
        problem({
          kind: "stuck",
          sessionStatus: "transcribing",
          step: "transcribing",
          hasTranscript: false,
          error: null,
          at: new Date("2026-12-18T17:00:00Z"),
          waitingClips,
        }),
        now,
      );
    expect(waiting(4)).toMatchObject({
      reason: "Libby has been waiting 3 hours for 4 clips of this session that aren't saved yet.",
      fix: {
        text: "Check that the Discord bot is running, and look in its log for clips it can't save or a recordings folder that is missing. Once the clips are saved, Libby goes on by herself.",
        href: null,
      },
      retry: {
        action: "restartStuck",
        label: "Go on without them",
        confirm:
          'Go on with "The Drowned Bell" without the clips that aren\'t saved? They become gaps in the transcript. If they turn up later, you can still transcribe them.',
        quiet: true,
      },
    });
    expect(waiting(1)).toMatchObject({
      reason: "Libby has been waiting 3 hours for 1 clip of this session that isn't saved yet.",
      fix: { text: expect.stringMatching(/Once the clip is saved, Libby goes on by herself\.$/) },
      retry: {
        label: "Go on without it",
        confirm:
          'Go on with "The Drowned Bell" without the clip that isn\'t saved? It becomes a gap in the transcript. If it turns up later, you can still transcribe it.',
      },
    });
    // Waiting for something else as well.
    expect(waiting(0)).toMatchObject({ fix: null, retry: { label: "Restart this step" } });
    expect(waiting(0).retry).not.toHaveProperty("quiet");
  });

  it("doesn't say when it lists a session whose tracks wait to be cut, which has another rule", () => {
    const waiting = problem({
      kind: "stuck",
      sessionStatus: "transcribing",
      error: null,
      at: new Date("2026-12-17T20:00:00Z"),
      unsplitTracks: 2,
    });
    expect(toProblemView(waiting, now).reason).toMatch(
      /The worker may have stopped or lost its job\.$/,
    );
  });

  it("says a room recording's speaker detection has no job left, and offers to run it again", () => {
    const detecting = toProblemView(
      problem({
        kind: "stuck",
        sessionStatus: "detecting",
        step: "detecting",
        hasTranscript: false,
        transcribedClips: 0,
        error: null,
        at: new Date("2026-12-18T17:00:00Z"),
      }),
      now,
    );
    expect(detecting.step).toBe("Finding who is speaking");
    expect(detecting.reason).toBe(
      "Libby hasn't made progress finding who is speaking in this recording for 3 hours, and no job is working on it now. The worker may have stopped or lost its job. Libby lists a session here after 2 hours without progress.",
    );
    expect(detecting.retry).toMatchObject({
      action: "restartStuck",
      formAction: "?/restartStuck",
      label: "Restart this step",
      fields: {
        runId: "aaaaaaaa-0000-0000-0000-000000000001",
        lastProgress: String(new Date("2026-12-18T17:00:00Z").getTime()),
      },
    });
    expect(detecting.retry?.confirm).toBe(
      'Find who is speaking in "The Drowned Bell" again? Libby reads the whole recording again from the start. This is refused if a job for it is still queued or running.',
    );
  });

  it("offers to stop a recording the bot lost and process what was saved", () => {
    const recording = toProblemView(
      problem({
        kind: "stuck",
        sessionStatus: "recording",
        step: "recording",
        at: new Date("2026-12-17T14:00:00Z"),
      }),
      now,
    );
    expect(recording.reason).toBe(
      "Libby hasn't heard from this recording for 30 hours: no new clip and no heartbeat from the Discord bot. The bot may have crashed or lost it. Libby lists a recording here after 30 minutes without a new clip or a heartbeat.",
    );
    expect(recording.retry).toMatchObject({
      action: "stopRecording",
      formAction: "?/stopRecording",
      label: "Stop and process what was saved",
    });
  });

  it("says when a session still closing is listed", () => {
    const closing = toProblemView(
      problem({
        kind: "stuck",
        sessionStatus: "closing",
        step: "closing",
        at: new Date("2026-12-17T14:00:00Z"),
      }),
      now,
    );
    expect(closing.reason).toBe(
      "Libby has been closing this session for 30 hours. The Discord bot may have lost it. Libby lists a session here if it's still closing 12 hours after it started.",
    );
  });
});

describe("session titles", () => {
  it("names an untitled session by its number and date, like the rest of the site", () => {
    const view = toProblemView(
      problem({ kind: "stuck", sessionTitle: null, sessionNumber: 7, error: null }),
      now,
    );
    expect(sessionTitle(view.session)).toBe(`Session 7 · ${localDay("2026-12-18T14:00:00Z")}`);
    expect(view.retry?.confirm).toContain(`"Session 7 · ${localDay("2026-12-18T14:00:00Z")}"`);
  });

  it("keeps a title the recap chose and uses it in the retry's question", () => {
    const view = toProblemView(problem({ failedClips: 1 }), now);
    expect(sessionTitle(view.session)).toBe("The Drowned Bell");
    expect(view.retry?.confirm).toContain('"The Drowned Bell"');
    expect(view.retry?.formAction).toBe("/campaigns/c1/sessions/s1?/retryFailedTranscriptions");
  });
});

describe("failed sessions", () => {
  it("says what to fix in AI providers and offers one Run again for after the fix", () => {
    for (const [error, fix] of [
      ["No model is set for Recaps and world. Pick one.", /^Pick a model for recaps\.$/],
      ["This model's maximum context length is 32768 tokens", /larger context window/],
      ["No object generated: response did not match schema", /Switch the recaps model/],
    ] as const) {
      const view = toProblemView(problem({ error }), now);
      expect(view.fix).toEqual({
        text: expect.stringMatching(fix),
        href: "/admin/ai",
        label: "AI providers",
      });
      expect(view.retry).toMatchObject({ action: "regenerate", label: "Run again" });
      // The fix is a link in the reason, not a hold's "Fix in AI providers".
      expect(view.fixHref).toBeNull();
    }
  });

  it("never labels an action as a plain retry", () => {
    const views = [
      problem({}),
      problem({ hasTranscript: false }),
      problem({ failedClips: 1 }),
      problem({ error: "Audio file not found", hasTranscript: false, lostClips: 2 }),
      problem({ kind: "partial", sessionStatus: "done", failedClips: 1 }),
    ].map((p) => toProblemView(p, now));
    for (const view of views) {
      expect(["Run again", "Finish without lost clips"]).toContain(view.retry?.label);
    }
  });

  it("finishes a session that lost audio without the lost clips", () => {
    const view = toProblemView(
      problem({ error: "Audio file not found", hasTranscript: false, lostClips: 2 }),
      now,
    );
    expect(view.retry).toMatchObject({
      action: "retryFailedTranscriptions",
      label: "Finish without lost clips",
    });
    expect(view.fixHref).toBeNull();
  });

  it("cuts the tracks Libby couldn't cut, never finishing without them", () => {
    const view = toProblemView(
      problem({
        error: "Libby couldn't cut a player's recording into lines after several tries.",
        step: "transcribing",
        hasTranscript: false,
        failedClips: 5,
        lostClips: 1,
        transcribedClips: 9,
        unsplitTracks: 1,
      }),
      now,
    );
    expect(view.reason).toContain("couldn't cut one player's recording");
    expect(view.retry).toMatchObject({
      action: "retryFailedTranscriptions",
      label: "Run again",
      confirm: expect.stringMatching(/again\? Libby cuts up the recordings she didn't get to/),
    });
  });

  it("asks about the clips without words that are listened to again, only in a failed session", () => {
    const confirm = (overrides: Overrides) =>
      toProblemView(
        problem({
          error: "No clip could be transcribed",
          hasTranscript: false,
          unsplitTracks: 1,
          silentClips: 2,
          transcribedClips: 0,
          ...overrides,
          clipFailures: {
            goneTracks: [{ username: "Morgan", player: "track-01", hasMore: false }],
          },
        }),
        now,
      ).retry?.confirm;
    const again = "She also listens again to the 2 clips in which she heard no words.";
    expect(confirm({})).toContain(` ${again} What she has already transcribed stays.`);
    expect(confirm({ transcribedClips: 1 })).not.toContain("listens again");
    const partial = { kind: "partial", sessionStatus: "done", error: null } as const;
    expect(confirm(partial)).toMatch(/^Run "The Drowned Bell" again/);
    expect(confirm(partial)).not.toContain("listens again");
  });

  it("names the players whose recording is gone, and doesn't call it unsaved", () => {
    const partial = { kind: "partial", sessionStatus: "done", error: null } as const;
    const gone = toProblemView(
      problem({
        ...partial,
        unsplitTracks: 1,
        clipFailures: { goneTracks: [{ username: "Morgan", player: "track-01", hasMore: false }] },
      }),
      now,
    );
    expect(gone.reason).toBe(
      "Libby no longer has Morgan's recording, so what Morgan said is missing from the transcript and recap.",
    );
    expect(gone.fix?.text).toMatch(
      /^The storage answered, but the audio isn't in the audio bucket/,
    );
    expect(gone.retry).toMatchObject({ action: "retryFailedTranscriptions", label: "Run again" });
    // Only a run that can do nothing else says so.
    const confirm = (
      overrides: Partial<SessionProblem>,
      clips: Partial<SessionProblem["clipFailures"]> = {},
    ) =>
      toProblemView(
        problem({
          ...partial,
          unsplitTracks: 1,
          ...overrides,
          clipFailures: {
            goneTracks: [{ username: "Morgan", player: "track-01", hasMore: false }],
            ...clips,
          },
        }),
        now,
      ).retry?.confirm;
    expect(confirm({})).toBe(
      "Run \"The Drowned Bell\" again? Libby looks for Morgan's recording again. If it's back, she transcribes it and writes the recap and title again. If it isn't, nothing changes. What she has already transcribed stays.",
    );
    const failed = { kind: "failed", sessionStatus: "failed", hasTranscript: false } as const;
    for (const [more, clips] of [
      [{ unpublishedText: true }, {}],
      [{ failedClips: 2 }, { notFoundClips: 1 }],
      [failed, { clipsWithWords: 1 }],
    ] as const) {
      expect(confirm(more, clips)).toContain(
        "recording again, transcribes what's missing, and writes",
      );
    }
    // Nobody spoke in the other track, or its clips' audio is gone too.
    for (const [more, clips] of [
      [{ ...failed, transcribedClips: 3 }, {}],
      [{ ...failed, failedClips: 2 }, { notFoundClips: 2 }],
    ] as const) {
      const nothingYet = confirm(more, clips);
      expect(nothingYet).toContain("If it's back, she transcribes it");
      expect(nothingYet).not.toContain("nothing changes");
    }
    const gaps = { lost: 0, unread: 0, breaking: 0, failed: 2, transcribed: 0, seconds: 0 };
    const unread = toProblemView(
      problem({
        ...partial,
        lostClips: 1,
        unsplitTracks: 1,
        unreadRecordings: 1,
        gaps: { lost: 0, unread: 1, breaking: 0, failed: 0, transcribed: 0, seconds: 0 },
        clipFailures: {
          lostClips: 0,
          goneTracks: [{ username: "Morgan", player: "morgan", hasMore: false }],
        },
      }),
      now,
    );
    expect(unread.reason).toBe(
      `Libby finished this session with 1 gap in the transcript: 1 recording she couldn't read. ${gone.reason}`,
    );
    expect(unread.fix?.text).toMatch(/^The storage answered/);
    expect(unread.fix?.also).toMatch(/^What was said in that recording/);
    const both = toProblemView(
      problem({
        ...partial,
        failedClips: 2,
        gaps,
        clipFailures: { goneTracks: [{ username: "Morgan", player: "track-01", hasMore: false }] },
      }),
      now,
    );
    expect(both.reason).toBe(
      `Libby finished this session with 2 gaps in the transcript: 2 clips Libby couldn't transcribe. ${gone.reason}`,
    );
    expect(both.fix?.also).toBe(gone.fix?.text);
  });

  it("says what is lost before it finishes without it", () => {
    const view = toProblemView(problem({ hasTranscript: false, lostClips: 2 }), now);
    expect(view.retry?.confirm).toBe(
      `Some clips of "The Drowned Bell" aren't saved. Write its recap and title without them?`,
    );
  });

  it("blames the storage for clips it kept failing on", () => {
    const view = toProblemView(
      problem({
        kind: "partial",
        sessionStatus: "done",
        failedClips: 1,
        gaps: { lost: 0, unread: 0, breaking: 0, failed: 1, transcribed: 0, seconds: 0 },
        clipFailures: { storageClips: 1, storageHeldFor: "7 days" },
      }),
      now,
    );
    expect(view.fix?.text).toMatch(/^The object storage kept failing on 1 clip for 7 days/);
    expect(view.retry?.label).toBe("Run again");
  });

  it("offers nothing when none of the audio was saved", () => {
    const view = toProblemView(
      problem({
        error: "No clip could be transcribed",
        hasTranscript: false,
        lostClips: 4,
        transcribedClips: 0,
      }),
      now,
    );
    expect(view.retry).toBeNull();
  });
});

describe("formatDuration", () => {
  it("rounds to minutes and splits hours", () => {
    expect(formatDuration(20)).toBe("under a minute");
    expect(formatDuration(90)).toBe("2 minutes");
    expect(formatDuration(3 * 3600 + 25 * 60)).toBe("3h 25m");
  });

  it("says whose recordings the conversion broke on, and what to do", () => {
    const pip = { username: "Pip", place: 1, of: 1 };
    const partial = (
      breakingTracks: ClipFailures["breakingTracks"],
      { gaps, ...more }: Partial<SessionProblem> = {},
    ) =>
      toProblemView(
        problem({
          kind: "partial",
          sessionStatus: "done",
          error: null,
          unsplitTracks: breakingTracks.length,
          clipFailures: { breakingTracks },
          ...more,
          gaps: { ...NO_GAPS, ...gaps, breaking: breakingTracks.length },
        }),
        now,
      );
    const one = partial([pip]);
    expect(one.reason).toBe(
      "Libby finished this session with 1 gap in the transcript: 1 recording she couldn't prepare for transcribing.",
    );
    const text =
      "Libby tried more than once to convert this recording (Pip's), but the conversion never finished. The error is in the worker log. Use Run again to have her try once more. If that fails too, what she has already written stays.";
    const also =
      "If it keeps failing, first make sure you have all of this session's recordings. Save this one again as MP3 or WAV, delete this session from its page, then upload all the recordings again.";
    expect(one.fix).toEqual({ text, also, href: null, label: null });
    expect(one.retry).toMatchObject({ action: "retryFailedTranscriptions", label: "Run again" });
    expect(one.retry?.confirm).toBe(
      "Run \"The Drowned Bell\" again? Libby tries to convert Pip's recording again. If it works, she transcribes it and writes the recap and title again. If it doesn't, nothing changes. What she has already transcribed stays.",
    );

    // Nobody spoke in what she had, so there is no recap to write again.
    expect(partial([pip], { hasRecap: false }).retry?.confirm).toContain(
      "she transcribes it and writes the recap and title. If it doesn't",
    );

    const several = partial([pip, { username: "Quill", place: 2, of: 3 }]);
    expect(several.fix?.text).toMatch(
      /convert these recordings \(Pip's and number 2 of Quill's 3 recordings, in the order they were uploaded\), but/,
    );
    const nameless = partial([{ username: null, place: 1, of: 2 }, pip]);
    expect(nameless.fix?.text).toContain(
      "(Pip's and number 1 of 2 recordings from a player without a name, in the order they were uploaded)",
    );
    expect(several.fix?.also).toMatch(/Save these again as MP3 or WAV, /);

    const besides = partial([pip], { failedClips: 2, gaps: { ...NO_GAPS, failed: 2 } });
    expect(besides.reason).toMatch(
      /3 gaps in the transcript: 1 recording she couldn't prepare for transcribing and 2 clips/,
    );
    expect(besides.fix?.text).toMatch(/^Check that the transcription provider/);
    expect(besides.fix?.also).toBe(`${text}\n\n${also}`);

    const unread = partial([pip], {
      unreadRecordings: 1,
      lostClips: 1,
      gaps: { ...NO_GAPS, unread: 1 },
    });
    expect(unread.reason).toMatch(
      /2 gaps in the transcript: 1 recording she couldn't read and 1 recording she couldn't prepare/,
    );
    expect(unread.fix?.text).toMatch(/^What was said in that recording is missing/);
    expect(unread.fix?.also).toBe(`${text}\n\n${also}`);
  });
});
