import type { GoneTrack } from "@rainbot/db";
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
      expect(describeSessionFailure(error, { retryableClips: 2 }).fix.text).not.toMatch(
        /try(ing)? again|retry/i,
      );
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
      const failure = describeSessionFailure(error, { retryableClips: 0 });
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
      { retryableClips: 3 },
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
      "Running this again won't help, because Libby can't read the file itself. The error is in the worker log. Once the recording is uploaded again, delete this session from its page.",
      "Libby can't read the recording uploaded for this session, so running it again won't help.",
    ],
  ])("promises no other try for a recording of the table: %s", (error, summary, next, fix, no) => {
    expect(describeSessionFailure(error, { retryableClips: 0 })).toEqual({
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
      expect(describeSessionFailure(error, { retryableClips: 0 }).recoverable).toBe(true);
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
    const failure = describeSessionFailure("No clip could be transcribed", { retryableClips: 3 });
    expect(failure.reason).toBe("Libby couldn't transcribe any of this session's audio.");
    expect(failure.recoverable).toBe(true);
  });

  it("says nothing can be done when no clip has saved audio", () => {
    const failure = describeSessionFailure(
      "Processing exhausted its retry limit: No clip could be transcribed",
      { retryableClips: 0 },
    );
    expect(failure.reason).toMatch(/^None of this session's audio was saved/);
    expect(failure.recoverable).toBe(false);
    expect(failure.summary).toBe("Libby has no audio saved from this session");
  });

  const NO_CLIP = "No clip could be transcribed";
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

  it("says first what else failed beside the recordings the conversion broke on", () => {
    const failed = (error: string, retryableClips: number, goneTracks: GoneTrack[] = []) =>
      describeSessionFailure(error, { retryableClips, goneTracks, breakingTracks: [pip] });
    const cut = failed("Libby couldn't cut a player's recording into lines", 0);
    expect(cut.reason).toMatch(/^Libby couldn't cut one player's .* She couldn't prepare 1 of/);
    expect(cut.fix.also).toMatch(/^Libby tried more than once .*\n\nIf it keeps failing/);
    const clips = failed(NO_CLIP, 2);
    expect(clips.fix.text).toMatch(/^Check that the transcription provider/);
    expect(clips.fix.also).toMatch(/^Libby tried more than once/);
    const gone = failed(NO_CLIP, 0, [{ username: "Morgan", player: "track-02", hasMore: false }]);
    expect(gone.reason).toMatch(/no longer has Morgan's recording\. She couldn't prepare 1 of/);
    expect(gone.fix.text).toMatch(/^The storage answered/);
    for (const { recoverable } of [cut, clips, gone]) expect(recoverable).toBe(true);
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

  it("says Libby couldn't reach its AI service for older connection failures", () => {
    for (const error of [
      "Processing exhausted its retry limit: fetch failed",
      "connect ECONNREFUSED 127.0.0.1:8080",
      "read ECONNRESET",
    ]) {
      expect(describeSessionFailure(error).reason).toBe("Libby couldn't reach her AI service.");
    }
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
