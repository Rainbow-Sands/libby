import type { FailedSessionClips, GoneTrack, LateClipStart } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import {
  CLIP_TRANSCRIPTION_FIX,
  FAILURE_NEXT,
  describeSessionFailure,
  roomRecordingRefusal,
} from "./session-failure.ts";

// worker storage-outage.ts storageGaveUpMessage. What the storage said can look
// like any other failure.
const gaveUp = (limit: string, raw: string) =>
  `Libby couldn't get to her stored recordings and transcripts for ${limit}, so she stopped trying. audio/s1/c1.ogg: ${raw}`;

const fixFor = (storageClips: number, retryableClips = storageClips) =>
  describeSessionFailure("No clip could be transcribed", {
    retryableClips,
    storageClips,
    storageHeldFor: "7 days",
  }).fix;

// Sessions that no clip was transcribed of.
const nothingLeft = (players: (string | null)[]) =>
  describeSessionFailure("No clip could be transcribed", {
    retryableClips: 0,
    goneTracks: players.map((username, i) => ({ username, player: `${i}`, hasMore: false })),
  });
const notFoundFix = (bucket: string) =>
  `The storage answered, but the audio isn't in ${bucket}. Check that S3_BUCKET_AUDIO names the right bucket. If a rule there deletes old files, set AUDIO_KEEP_DAYS to its number of days. Then run it again.`;

function clips(counts: Partial<FailedSessionClips>): FailedSessionClips {
  return {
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
    ...counts,
  };
}

describe("describeSessionFailure", () => {
  it("tells admins to pick a model in AI providers when one is missing", () => {
    const failure = describeSessionFailure(
      "No model is set for Recaps and world. An admin can pick one under Admin › AI providers.",
    );
    expect(failure.reason).toBe("Libby doesn't have an AI model to write recaps with yet.");
    expect(failure.summary).toBe("Libby has no AI model for recaps");
    expect(failure.fix).toEqual({
      text: "Pick a model for recaps.",
      href: "/admin/ai",
      label: "AI providers",
    });
  });

  it("says what to change for causes a retry alone can't fix", () => {
    const fixes: [string, RegExp][] = [
      ["401 Unauthorized", /API key/],
      ["Pick another transcription provider", /take audio/],
      ["This model's maximum context length is 32768 tokens", /larger context window/],
      ["No object generated: response did not match schema", /Switch the recaps model/],
      ["connect ECONNREFUSED 127.0.0.1:8080", /running and reachable/],
    ];
    for (const [error, fix] of fixes) {
      const failure = describeSessionFailure(error);
      expect(failure.fix.text).toMatch(fix);
      expect(failure.fix.href).toBe("/admin/ai");
    }
    expect(
      describeSessionFailure("This model's maximum context length is 32768 tokens").reason,
    ).toBe(
      "This session was too long for the AI model Libby writes recaps with: it didn't fit in what the model can read at once.",
    );
  });

  describe("a session held for the storage too long", () => {
    it.each([
      "connect ETIMEDOUT 10.0.0.5:9000 (Error, ETIMEDOUT)",
      "Please reduce your request rate (SlowDown, status 429)",
      "We encountered an internal error (InternalError, status 401)",
      "prompt is too long",
    ])("names the storage whatever it said: %s", (raw) => {
      expect(describeSessionFailure(gaveUp("7 days", raw))).toEqual({
        reason:
          "Libby couldn't get to her stored recordings and transcripts for 7 days, so she stopped trying.",
        next: FAILURE_NEXT,
        summary: "Libby couldn't get to her stored recordings",
        fix: {
          text: "Check that the object storage is running and that Libby's settings for it are right, then run it again.",
          href: null,
          label: null,
        },
        recoverable: true,
      });
    });

    it("says the limit that is set", () => {
      for (const limit of ["12 hours", "1 day", "1.5 hours"]) {
        expect(describeSessionFailure(gaveUp(limit, "timed out")).reason).toContain(
          `for ${limit}, so she stopped trying.`,
        );
      }
    });

    it("can be run again when a player's track was never cut", () => {
      // How runs stored it before their tracks could be cut again.
      const failure = describeSessionFailure(
        `${gaveUp("7 days", "no answer")} (Libby couldn't cut a player's recording into lines after several tries.)`,
      );
      expect(failure).toMatchObject({ recoverable: true });
      expect(failure.fix.text).toMatch(/are right, then run it again\.$/);
    });
  });

  describe("a session too long for the model's context", () => {
    // What the worker's ContextOverflowError stores for llama.cpp's 400.
    const llamaCpp =
      "Context overflow on Home GPU/qwen: the request needed 75528 tokens and the model's context holds 32768. Provider said (400): the request exceeds the available context size, try increasing it";

    it("names the model, its context and what the session needed", () => {
      const failure = describeSessionFailure(llamaCpp);
      expect(failure.reason).toMatch(/too long for the AI model Libby writes recaps with/);
      expect(failure.summary).toBe("Libby's recaps model couldn't fit this session");
      expect(failure.next).toBe(FAILURE_NEXT);
      expect(failure.recoverable).toBe(true);
      expect(failure.fix).toEqual({
        text: "Libby's recaps model, Home GPU/qwen, had room for 32,768 tokens, and this session's request needed 75,528. Pick a recaps model with a larger context window (or give this one more context on its server), then run it again.",
        href: "/admin/ai",
        label: "AI providers",
      });
    });

    it("says only the sizes the provider gave", () => {
      expect(
        describeSessionFailure(
          "Context overflow on Cloud/gpt: the model's context holds 8192 tokens. Provider said (400): This model's maximum context length is 8192 tokens.",
        ).fix.text,
      ).toMatch(
        /^Libby's recaps model, Cloud\/gpt, had room for 8,192 tokens, and this session's request needed more\./,
      );
      expect(
        describeSessionFailure(
          "Context overflow on Cloud/claude: the request needed 210000 tokens. Provider said (400): prompt is too long",
        ).fix.text,
      ).toMatch(/^Libby's recaps model, Cloud\/claude, couldn't fit the 210,000 tokens/);
      const unknown = describeSessionFailure(
        "Context overflow on Box/m: the request did not fit the model's context. Provider said (400): Input is too long for requested model.",
      ).fix.text;
      expect(unknown).toMatch(/^Libby's recaps model, Box\/m, couldn't fit this session/);
      expect(unknown).not.toMatch(/\d/);
    });

    it("keeps a provider name with a colon whole", () => {
      expect(
        describeSessionFailure(
          "Context overflow on Home: GPU/qwen: the model's context holds 4096 tokens. Provider said (400): the request exceeds the available context size",
        ).fix.text,
      ).toMatch(/^Libby's recaps model, Home: GPU\/qwen, had room for 4,096 tokens/);
    });

    it("leaves a 429 that mentions tokens to the rate-limit reason", () => {
      expect(
        describeSessionFailure(
          "Summarization provider rejected the request (429): Too many tokens, please wait before trying again.",
        ).summary,
      ).toBe("Libby was turned away by her busy AI service");
    });

    it("reads a provider's own words in an error stored before, stack and all", () => {
      const failure = describeSessionFailure(
        "UnrecoverableTaskError: Summarization provider rejected the request (400): the request exceeds the available context size, try increasing it\n    at rejectionError (file:///app/packages/worker/src/tasks.ts:401:12)",
      );
      expect(failure.summary).toBe("Libby's recaps model couldn't fit this session");
      expect(failure.fix.text).toBe(
        "Pick a recaps model with a larger context window, then run it again.",
      );
    });
  });

  it("never tells an admin to just try again", () => {
    for (const error of [
      null,
      "No model is set for Transcription.",
      "401 Unauthorized",
      "Audio file not found",
      "No clip could be transcribed",
      "One or more transcription jobs failed",
      "fetch failed",
      "maximum context length",
      "empty response",
      "failed checksum validation",
      "Processing exhausted its retry limit",
      "Libby couldn't cut a player's recording into lines after several tries.",
    ]) {
      expect(
        describeSessionFailure(error, { clips: clips({ retryable: 2 }) }).fix.text,
      ).not.toMatch(/try(ing)? again|retry/i);
    }
  });

  it("never asks the user to find an admin", () => {
    for (const error of [
      null,
      "No model is set for Transcription.",
      "No model is set for Recaps and world.",
      "Pick another transcription provider",
      "401 Unauthorized",
      "fetch failed",
      "Processing exhausted its retry limit",
      "Libby couldn't cut a player's recording into lines after several tries.",
    ]) {
      expect(describeSessionFailure(error).reason).not.toMatch(/admin/i);
      expect(describeSessionFailure(error).summary).not.toMatch(/admin/i);
    }
  });

  it("gives a list line in Libby's voice that promises nothing", () => {
    for (const error of [
      null,
      "No model is set for Transcription.",
      "Pick another transcription provider",
      "401 Unauthorized",
      "Audio file not found",
      "No clip could be transcribed",
      "One or more transcription jobs failed",
      "fetch failed",
      'Libby\'s provider "Home GPU" was too busy to take this for 7d, so she stopped waiting: 429',
      "429 Too Many Requests",
      "empty response",
      "failed checksum validation",
      "Processing exhausted its retry limit",
      "Libby couldn't cut a player's recording into lines after several tries.",
    ]) {
      const failure = describeSessionFailure(error);
      expect(failure.summary).toMatch(/^Libby /);
      expect(failure.summary).not.toMatch(
        /on it|retry|try again|notif|admin|team|look(ing)? into|soon|yet|once/i,
      );
    }
  });

  it("never asks anyone to try again or promises Libby resumes by itself", () => {
    expect(FAILURE_NEXT).toBe("Libby is aware of this and looking into it.");
    for (const error of [
      null,
      "No model is set for Transcription.",
      "Pick another transcription provider",
      "401 Unauthorized",
      "Audio file not found",
      "No clip could be transcribed",
      "One or more transcription jobs failed",
      "fetch failed",
      'Libby couldn\'t reach provider "Home GPU" for 7d and stopped waiting: fetch failed',
      "empty response",
      "failed checksum validation",
      "Processing exhausted its retry limit",
      "Libby couldn't cut a player's recording into lines after several tries.",
    ]) {
      const failure = describeSessionFailure(error, { clips: clips({ unsaved: 2 }) });
      expect(failure.next).toBe(FAILURE_NEXT);
      expect(`${failure.reason} ${failure.next}`).not.toMatch(
        /try(ing)? again|regenerat|retry|your DM|pick (it|this) back up|notified|admin/i,
      );
    }
  });

  it("explains a per-player track Libby couldn't cut, to run again once fixed", () => {
    // worker TRACK_SPLIT_EXHAUSTED; ffmpeg's own error stays in the log.
    const failure = describeSessionFailure(
      "Libby couldn't cut a player's recording into lines after several tries.",
      { clips: clips({ retryable: 3 }) },
    );
    expect(failure).toMatchObject({
      reason: "Libby couldn't cut one player's recording into lines, even after several tries.",
      summary: "Libby couldn't cut a player's recording into lines",
      next: FAILURE_NEXT,
      recoverable: true,
      fix: { text: "The error is in the worker log. Once it's fixed, run it again.", href: null },
    });
  });

  it("says that storage kept failing when it left clips out for that", () => {
    expect(fixFor(1)).toEqual({
      text: "The object storage kept failing on 1 clip for 7 days, so Libby left it out. Check the storage's own logs, then run it again.",
      href: null,
      label: null,
    });
    const three =
      "The object storage kept failing on 3 clips for 7 days, so Libby left them out. Check the storage's own logs, then run it again.";
    expect(fixFor(3).text).toBe(three);
    // Others the transcription provider failed on.
    expect(fixFor(3, 5)).toMatchObject({
      ...CLIP_TRANSCRIPTION_FIX,
      also: three,
    });
    expect(fixFor(0, 2)).toEqual(CLIP_TRANSCRIPTION_FIX);
  });

  it("names whose recording is gone, whatever else failed", () => {
    const goneTracks = [{ username: "Pip", player: "track-01", hasMore: false }];
    const gone = "Libby no longer has Pip's recording.";
    // Running it again asks storage for the recording once more.
    expect(nothingLeft(["Pip"])).toMatchObject({
      reason:
        "Libby couldn't transcribe any of this session's audio, and she no longer has Pip's recording.",
      next: "If you still have the file, upload it as a new session.",
      fix: { text: notFoundFix("the audio bucket") },
      recoverable: true,
    });
    expect(
      describeSessionFailure("No clip could be transcribed", { retryableClips: 2, goneTracks }),
    ).toMatchObject({
      reason: `Libby couldn't transcribe any of this session's audio. ${gone}`,
      fix: { ...CLIP_TRANSCRIPTION_FIX, also: notFoundFix("the audio bucket") },
      recoverable: true,
    });
    expect(nothingLeft(["Morgan", "Pip"])).toMatchObject({
      reason:
        "Libby couldn't transcribe any of this session's audio, and she no longer has the recordings of Morgan and Pip.",
      next: "If you still have the files, upload them as a new session.",
    });
    expect(nothingLeft([null]).reason).toBe(
      "Libby couldn't transcribe any of this session's audio, and she no longer has one player's recording.",
    );
    // The recap failed, or was written before its title did.
    const reason = (kept: { hasTranscript?: boolean; hasRecap?: boolean }) =>
      describeSessionFailure(null, { goneTracks, ...kept }).reason;
    expect(reason({})).toMatch(/\. Libby no longer has Pip's recording\.$/);
    expect(reason({ hasTranscript: true })).toMatch(
      /what Pip said is missing from the transcript\.$/,
    );
    expect(reason({ hasTranscript: true, hasRecap: true })).toMatch(
      /what Pip said is missing from the transcript and recap\.$/,
    );
  });

  it.each([
    [
      "Libby couldn't read the recording uploaded for this session.",
      "Libby couldn't read the uploaded recording",
      "Check that the file plays, or save it again as MP3 or WAV. Then upload it as a new session.",
      "Running this again won't help, because Libby can't read the file itself. The error is in the worker log. Check that the recording plays, and save it again as MP3 or WAV. Then delete this session from its page and upload the new file.",
      "Libby can't read the recording uploaded for this session, so running it again won't help.",
    ],
  ])("promises no other try for a recording of the table: %s", (error, summary, next, fix, no) => {
    expect(describeSessionFailure(error, { clips: clips({}) })).toEqual({
      reason: error,
      summary,
      next,
      fix: { text: fix, href: null, label: null },
      recoverable: false,
    });
    expect(roomRecordingRefusal(error)).toBe(no);
  });

  // It may be back, or the bucket's name corrected, by the time it runs again.
  it("lets audio that wasn't in the bucket be looked for again", () => {
    const recording = "Libby no longer has the recording uploaded for this session.";
    expect(describeSessionFailure(recording, { retryableClips: 0 })).toEqual({
      reason: recording,
      summary: "Libby no longer has the uploaded recording",
      next: "If you still have the file, upload it as a new session.",
      fix: { text: notFoundFix("the audio bucket"), href: null, label: null },
      recoverable: true,
    });
    expect(roomRecordingRefusal(recording)).toBeNull();

    // A bucket's name never reads as another failure.
    for (const bucket of ["libby-audio", "audio-401"]) {
      const error = `Libby couldn't find this session's audio: it isn't in the bucket "${bucket}"`;
      expect(describeSessionFailure(error, { retryableClips: 3 })).toEqual({
        reason: "Libby couldn't find this session's audio.",
        summary: "Libby couldn't find this session's audio",
        next: FAILURE_NEXT,
        fix: { text: notFoundFix(`the bucket "${bucket}"`), href: null, label: null },
        recoverable: true,
      });
    }
  });

  it("refuses no other failure of such a recording", () => {
    for (const error of [null, "fetch failed", "Speaker detection exhausted its retry limit"]) {
      expect(roomRecordingRefusal(error)).toBeNull();
      expect(describeSessionFailure(error, { clips: clips({}) }).recoverable).toBe(true);
    }
  });

  it("names transcription when that job has no model", () => {
    expect(
      describeSessionFailure("No model is set for Transcription. An admin can pick one.").reason,
    ).toBe("Libby doesn't have a transcription model yet.");
  });

  it("finds the cause behind an exhausted retry limit", () => {
    const failure = describeSessionFailure(
      "Processing exhausted its retry limit: No model is set for Recaps and world. An admin can pick one under Admin › AI providers.",
    );
    expect(failure.reason).toMatch(/^Libby doesn't have an AI model/);
  });

  it("explains failed clips", () => {
    expect(describeSessionFailure("One or more transcription jobs failed")).toEqual({
      reason: "Libby couldn't transcribe some of the audio clips.",
      next: FAILURE_NEXT,
      summary: "Libby couldn't transcribe some clips",
      fix: {
        text: "Check that the transcription provider and model work (Test connection), or switch model.",
        href: "/admin/ai",
        label: "AI providers",
      },
      recoverable: true,
    });
  });

  it("offers a retry when no clip was transcribed but some have audio", () => {
    const failure = describeSessionFailure("No clip could be transcribed", {
      clips: clips({ retryable: 3 }),
    });
    expect(failure.reason).toBe("Libby couldn't transcribe any of this session's audio.");
    expect(failure.recoverable).toBe(true);
  });

  it("says nothing can be run when no clip has saved audio", () => {
    const failure = describeSessionFailure(
      "Processing exhausted its retry limit: No clip could be transcribed",
      { clips: clips({ unsaved: 2 }) },
    );
    expect(failure.reason).toBe(
      "Libby couldn't save this session's audio in time to transcribe it.",
    );
    expect(failure.recoverable).toBe(false);
    expect(failure.summary).toBe("Libby couldn't save this session's audio in time");
    expect(failure.fix.text).toMatch(/^Libby keeps trying to save the clips she still has/);
  });

  const NO_CLIP = "No clip could be transcribed";

  it("can cut tracks again when nothing else of the session is left", () => {
    const failed = (unsplit: number) =>
      describeSessionFailure("Libby couldn't cut a player's recording into lines", {
        clips: clips({ unsplit, unsaved: 1, unread: 1 }),
      });
    expect(failed(1).recoverable).toBe(true);
    expect(failed(0).recoverable).toBe(false);
  });

  it("explains the recordings she couldn't read, then names whose are gone", () => {
    const failure = describeSessionFailure(NO_CLIP, {
      retryableClips: 0,
      goneTracks: [{ username: "Morgan", player: "morgan", hasMore: false }],
      clips: clips({ unsplit: 1, unsaved: 1, unread: 1, read: 1 }),
    });
    expect(failure.reason).toBe(
      "Libby couldn't read some of the recordings uploaded for this session, and didn't hear anyone speak in the rest. Libby no longer has Morgan's recording.",
    );
    expect(failure.next).toMatch(/^Check that the files play/);
    // Another run looks for Morgan's.
    expect(failure.fix.text).toMatch(/^The storage answered/);
    expect(failure.recoverable).toBe(true);
  });
  const PARTLY =
    "Libby couldn't save all of this session's audio in time, and didn't hear anyone speak in the part she had.";

  it("says only part of the audio is missing when the rest holds no speech", () => {
    // A broken transcription service hears no words either.
    expect(
      describeSessionFailure(NO_CLIP, { clips: clips({ silent: 1, unsaved: 2, gone: 1 }) }),
    ).toMatchObject({
      reason: PARTLY,
      summary: "Libby couldn't save all of this session's audio in time",
      next: FAILURE_NEXT,
      fix: {
        text: "Check that the transcription service works, then use Regenerate transcript to have Libby listen again to the clips she has saved.",
        href: "/admin/ai",
        label: "AI providers",
        also: expect.stringMatching(
          /^Libby keeps trying to save the clips that aren't saved yet, but/,
        ),
      },
      recoverable: true,
      listenAgain: {
        question:
          "Libby listens again to the clips she has saved. 1 clip isn't saved yet. If it's saved later, she won't add it by herself, so use Regenerate transcript again then.",
      },
    });
    expect(
      describeSessionFailure(NO_CLIP, { clips: clips({ silent: 1, unsaved: 3 }) }).listenAgain,
    ).toEqual({
      question:
        "Libby listens again to the clips she has saved. 3 clips aren't saved yet. If they're saved later, she won't add them by herself, so use Regenerate transcript again then.",
    });
    expect(
      describeSessionFailure(NO_CLIP, {
        clips: clips({ silent: 1, unsaved: 1, retryable: 1, late: 1, start: "waiting" }),
      }),
    ).toMatchObject({
      reason: PARTLY,
      fix: { text: expect.stringMatching(/^At least some of the audio is saved now/) },
      recoverable: true,
    });
  });

  it("has her listen to silent clips again before the session is given up", () => {
    expect(
      describeSessionFailure(NO_CLIP, { clips: clips({ silent: 1, unsaved: 2, gone: 2 }) }),
    ).toEqual({
      reason: "Libby lost some of this session's audio, and didn't hear anyone speak in the rest.",
      summary: "Libby lost some of this session's audio",
      next: FAILURE_NEXT,
      fix: {
        text: "Check that the transcription service works, then use Regenerate transcript to have Libby listen to the rest again. If she still hears no one, there's nothing left to transcribe, and you can delete the session from its page or mark it handled on the failures page.",
        href: "/admin/ai",
        label: "AI providers",
      },
      recoverable: true,
      listenAgain: { question: null },
    });
  });

  it.each([
    [
      1,
      "Libby can't read 1 of the recordings, and heard no one speak in the rest. Check that the transcription service works, then use Regenerate transcript to have her listen to the rest again. To include the recording she can't read, save it again as MP3 or WAV, delete this session from its page, then upload all the recordings again.",
    ],
    [
      2,
      "Libby can't read 2 of the recordings, and heard no one speak in the rest. Check that the transcription service works, then use Regenerate transcript to have her listen to the rest again. To include the recordings she can't read, save them again as MP3 or WAV, delete this session from its page, then upload all the recordings again.",
    ],
  ])("has her listen again beside %i unreadable recordings", (unread, text) => {
    const counts = { silent: 3, unsaved: unread, unread, read: 1 };
    expect(describeSessionFailure(NO_CLIP, { clips: clips(counts) })).toMatchObject({
      reason:
        "Libby couldn't read some of the recordings uploaded for this session, and didn't hear anyone speak in the rest.",
      fix: { text, href: "/admin/ai" },
      recoverable: true,
      listenAgain: { question: null },
    });
  });

  it("offers a run after any failure while a silent clip is saved", () => {
    for (const error of [null, NO_CLIP, "fetch failed", "Audio file not found"]) {
      for (const lost of [{ unsaved: 2 }, { unsaved: 2, gone: 2 }, { unsaved: 1, unread: 1 }]) {
        const failure = describeSessionFailure(error, { clips: clips({ silent: 1, ...lost }) });
        expect(failure.recoverable).toBe(true);
      }
    }
  });

  it("names no button for an old session of which nothing is saved", () => {
    const old = (counts: Partial<FailedSessionClips>) =>
      describeSessionFailure("Audio file not found", { clips: clips(counts) });
    expect(old({ unsaved: 2 })).toEqual(
      describeSessionFailure(NO_CLIP, { clips: clips({ unsaved: 2 }) }),
    );
    expect(old({ unsaved: 2, transcribed: 1 }).reason).toBe(
      "Some clips' audio wasn't saved, so Libby couldn't transcribe them.",
    );
  });

  it("says it is over once all of the audio is gone", () => {
    const failure = describeSessionFailure(NO_CLIP, { clips: clips({ unsaved: 2, gone: 2 }) });
    expect(failure).toEqual({
      reason: "Libby lost this session's audio before she could save it.",
      summary: "Libby lost this session's audio",
      next: null,
      fix: {
        text: "Libby can't find any of this session's clips, so there's nothing to transcribe right now. First check that the Discord bot's recordings folder is there and look in it for the missing files. If they turn up there, she still saves them. If they're gone, delete the session from its page, or mark it handled on the failures page.",
        href: null,
        label: null,
      },
      recoverable: false,
    });
  });

  it("sends nobody to look for files that held nothing", () => {
    const fix = (empty: number) =>
      describeSessionFailure(NO_CLIP, { clips: clips({ unsaved: 2, gone: 2, empty }) }).fix.text;
    expect(fix(2)).toBe(
      "The files of this session's clips held no audio Libby could use, so there's nothing to transcribe. Look for errors in the Discord bot's log, and check that its disk isn't full, so the next session is recorded. Then delete this one from its page, or mark it handled on the failures page.",
    );
    expect(fix(1)).toMatch(/look in it for the missing files/);
  });

  it("doesn't promise to start by herself when she won't", () => {
    const fix = (start: LateClipStart) =>
      describeSessionFailure(NO_CLIP, { clips: clips({ unsaved: 1, start }) }).fix.text;
    expect(fix("waiting")).toMatch(/usually starts the transcription by herself once they're in/);
    expect(fix("never")).toBe(
      "Libby keeps trying to save the clips she still has, but she won't start the transcription by herself this time. Once some are in, run it again. If none come in, look for the error in the Discord bot's log.",
    );
  });

  it("says which audio is lost for good once the rest came in late", () => {
    const fix = (counts: Partial<FailedSessionClips>) =>
      describeSessionFailure(NO_CLIP, { clips: clips({ retryable: 1, late: 1, ...counts }) }).fix
        .text;
    expect(fix({ unsaved: 2, gone: 2, start: "soon" })).toBe(
      "Libby lost some of the audio, and the rest is saved. She should start the transcription by herself in a few minutes, or you can run it again now. The lost clips will be gaps in the transcript.",
    );
    expect(fix({ unsaved: 2, gone: 1, start: "waiting" })).toBe(
      "At least some of the audio is saved now. Libby usually starts the transcription by herself once the clips she still has are in. To go ahead without waiting, run it again; clips that still aren't saved are left out.",
    );
  });

  it.each([
    [
      0,
      "Libby couldn't read any of the recordings uploaded for this session.",
      "Libby couldn't read the uploaded recordings",
    ],
    [
      1,
      "Libby couldn't read some of the recordings uploaded for this session, and didn't hear anyone speak in the rest.",
      "Libby couldn't read some of the uploaded recordings",
    ],
  ])("says when uploaded recordings couldn't be read (%i read)", (read, reason, summary) => {
    // failTrackSplit leaves the clip like one that isn't saved, but nothing retries it.
    const failure = describeSessionFailure(NO_CLIP, {
      clips: clips({ unsaved: 2, unread: 2, read, start: "waiting" }),
    });
    expect(failure).toEqual({
      reason,
      summary,
      next: "Check that the files play, or save them again as MP3 or WAV. Then upload them as a new session.",
      fix: {
        text: "Running this again won't help, because Libby can't read the files themselves. The error is in the worker log. Check that the recordings play, and save them again as MP3 or WAV. Then delete this session from its page and upload the new files.",
        href: null,
        label: null,
      },
      recoverable: false,
    });
  });

  it("blames storage, not the transcription model, while every saved clip came in late", () => {
    const late = (start: LateClipStart) =>
      describeSessionFailure("No clip could be transcribed", {
        clips: clips({ retryable: 2, late: 2, unsaved: 1, start }),
      });
    expect(late("waiting")).toMatchObject({
      reason: "Libby couldn't save this session's audio in time to transcribe it.",
      recoverable: true,
      fix: { text: expect.stringMatching(/^At least some of the audio is saved now/), href: null },
    });
    expect(late("soon").fix.text).toMatch(/^All of the audio is saved now/);
    expect(late("never").fix.text).toMatch(/^Libby won't start this one by herself/);

    const tried = describeSessionFailure("No clip could be transcribed", {
      clips: clips({ retryable: 2, late: 1 }),
    });
    expect(tried.fix.href).toBe("/admin/ai");
  });

  it("offers no run for any failure while nothing is saved", () => {
    for (const error of [null, "fetch failed", "Session could not be recovered after a restart"]) {
      expect(describeSessionFailure(error, { clips: clips({ unsaved: 2 }) }).recoverable).toBe(
        false,
      );
      expect(
        describeSessionFailure(error, { clips: clips({ unsaved: 2, retryable: 1 }) }).recoverable,
      ).toBe(true);
      // No clips at all: a room recording that failed before it was cut.
      expect(describeSessionFailure(error, { clips: clips({}) }).recoverable).toBe(true);
    }
  });

  const pip = { username: "Pip", place: 1, of: 1 };

  // Another track that ffmpeg refused changes nothing about the rest.
  it.each([0, 1])("never says there is no audio when the conversion broke on it", (lostClips) => {
    const failure = describeSessionFailure(NO_CLIP, {
      retryableClips: 0,
      lostClips,
      breakingTracks: [pip, { username: null, place: 1, of: 1 }],
    });
    expect(failure).toEqual({
      reason:
        "Libby couldn't transcribe any of this session's audio. She couldn't prepare 2 of the uploaded recordings for transcribing.",
      summary: "Libby couldn't transcribe any of the audio",
      next: FAILURE_NEXT,
      fix: {
        text: "Libby tried more than once to convert these recordings (Pip's and from a player without a name), but the conversion never finished. The error is in the worker log. Use Run again to have her try once more.",
        href: null,
        label: null,
        also: "If it keeps failing, first make sure you have all of this session's recordings. Save these again as MP3 or WAV, delete this session from its page, then upload all the recordings again.",
      },
      recoverable: true,
    });
  });

  it("explains the recordings the conversion broke on beside those she couldn't read", () => {
    const failed = (error: string, counts: Partial<FailedSessionClips>) =>
      describeSessionFailure(error, {
        retryableClips: 0,
        breakingTracks: [pip],
        clips: clips({ unsplit: 1, unsaved: 1, unread: 1, ...counts }),
      });
    for (const counts of [{ silent: 0 }, { silent: 1, read: 1 }]) {
      const unread = failed(NO_CLIP, counts);
      expect(unread.reason).toMatch(/^Libby couldn't read (any|some) .* She couldn't prepare 1 of/);
      const advice = [unread.fix.text, unread.fix.also].join("\n\n").split("\n\n");
      // She listens to the silent ones again too.
      if (counts.silent) expect(advice.shift()).toBe(CLIP_TRANSCRIPTION_FIX.text);
      expect(advice[0]).toMatch(/^What was said in that recording is missing/);
      expect(advice[1]).toMatch(/^Libby tried more than once/);
      expect(advice[2]).toMatch(/^If it keeps failing/);
      // Never that running it again won't help.
      expect(JSON.stringify(unread.fix)).not.toContain("won't help");
      expect(unread.recoverable).toBe(true);
      expect(unread.listenAgain).toBeUndefined();
    }
    const other = failed("boom", {});
    expect(other.reason).toBe(
      "Something went wrong while Libby was working on this session. Libby couldn't prepare 1 of the uploaded recordings for transcribing, and couldn't read 1 other.",
    );
    expect(other.fix.also).toMatch(
      /^What was said in that recording .*\n\nLibby tried more than once/,
    );
    const cut = failed("Libby couldn't cut a player's recording into lines", { unread: 2 });
    expect(cut.reason).toMatch(
      /^Libby couldn't cut .* She couldn't prepare 1 of the uploaded recordings for transcribing, and couldn't read 2 others\.$/,
    );
  });

  it("says first what else failed beside the recordings the conversion broke on", () => {
    const failed = (error: string, retryableClips: number, goneTracks: GoneTrack[] = []) =>
      describeSessionFailure(error, { retryableClips, goneTracks, breakingTracks: [pip] });
    const cut = failed("Libby couldn't cut a player's recording into lines", 0);
    expect(cut.reason).toMatch(/^Libby couldn't cut one player's .* She couldn't prepare 1 of/);
    expect(cut.fix.also).toMatch(/^Libby tried more than once .*\n\nIf it keeps failing/);
    const tried = failed(NO_CLIP, 2);
    expect(tried.fix.text).toMatch(/^Check that the transcription provider/);
    expect(tried.fix.also).toMatch(/^Libby tried more than once/);
    const gone = failed(NO_CLIP, 0, [{ username: "Morgan", player: "track-02", hasMore: false }]);
    expect(gone.reason).toMatch(/no longer has Morgan's recording\. She couldn't prepare 1 of/);
    expect(gone.fix.text).toMatch(/^The storage answered/);
    for (const { recoverable } of [cut, tried, gone]) expect(recoverable).toBe(true);
  });

  it("explains work that waited out a long outage and gave up", () => {
    const failure = describeSessionFailure(
      'Libby couldn\'t reach provider "Home GPU" for 7d and stopped waiting: connect ECONNREFUSED 10.0.0.2:8080',
    );
    expect(failure.reason).toBe(
      "Libby's AI service didn't answer for a long time, so Libby stopped waiting for it.",
    );
    expect(failure.next).toBe(FAILURE_NEXT);
  });

  it("explains work that waited out a busy provider and gave up", () => {
    const failure = describeSessionFailure(
      'Libby\'s provider "Home GPU" was too busy to take this for 7d, so she stopped waiting: Home GPU / llama is busy (429): Too Many Requests',
    );
    expect(failure.reason).toBe(
      "Libby's AI service was too busy to take this for a long time, so Libby stopped waiting for it.",
    );
    expect(failure.fix).toMatchObject({ href: "/admin/ai" });
    expect(failure.next).toBe(FAILURE_NEXT);
  });

  it("explains a provider that turned requests away as too many", () => {
    for (const error of [
      "Processing exhausted its retry limit: Home GPU / llama is busy (429): Too Many Requests",
      "429: You exceeded your current quota (insufficient_quota)",
    ]) {
      const failure = describeSessionFailure(error);
      expect(failure.reason).toBe("Libby's AI service turned her requests away as too many.");
      expect(failure.fix.text).toMatch(/quota and rate limits/);
    }
  });

  it("says Libby couldn't reach her AI service for older connection failures", () => {
    for (const error of [
      "Processing exhausted its retry limit: fetch failed",
      "connect ECONNREFUSED 127.0.0.1:8080",
      "read ECONNRESET",
    ]) {
      const { reason, summary } = describeSessionFailure(error);
      expect(reason).toBe("Libby couldn't reach her AI service.");
      expect(summary).toBe("Libby couldn't reach her AI service");
    }
  });

  it("doesn't take what the database said for trouble with an AI server", () => {
    const database = "Database error: connect ECONNREFUSED 10.0.0.2:5432 (ECONNREFUSED)";
    const canceled = "Database error: canceling statement due to statement timeout (57014)";
    for (const said of [database, canceled]) {
      expect(describeSessionFailure(said)).toEqual(describeSessionFailure("TypeError: x"));
      for (const before of [
        "Processing exhausted its retry limit",
        "Session could not be recovered after a restart",
        "Session could not be closed",
        "Session never started, and could not be closed",
      ]) {
        expect(describeSessionFailure(`${before}: ${said}`)).toEqual(
          describeSessionFailure(before),
        );
      }
    }
  });

  it("leaves an AI service its own words about a database", () => {
    const said = "AI_APICallError: Database error: x, 429 Too Many Requests";
    const plain = describeSessionFailure("AI_APICallError: 429 Too Many Requests");
    expect(plain.reason).not.toBe(describeSessionFailure(null).reason);
    expect(describeSessionFailure(said)).toEqual(plain);
    expect(describeSessionFailure(`Processing exhausted its retry limit: ${said}`)).toEqual(plain);
  });

  it("explains an exhausted retry limit with no recorded cause", () => {
    expect(describeSessionFailure("Processing exhausted its retry limit").reason).toBe(
      "Libby ran into errors and gave up after several tries.",
    );
  });

  it("falls back to a generic reason", () => {
    const generic = "Something went wrong while Libby was working on this session.";
    expect(describeSessionFailure(null).reason).toBe(generic);
    expect(describeSessionFailure("TypeError: x is undefined").reason).toBe(generic);
    expect(describeSessionFailure(null).summary).toBe("Libby ran into a problem");
    expect(describeSessionFailure(null).fix).toEqual({
      text: "Check the technical details below.",
      href: null,
      label: null,
    });
  });
});
