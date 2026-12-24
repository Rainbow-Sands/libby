// Turns a failed processing run's error into a reason a DM or player can
// read, and tells site admins what to change before running it again. The raw
// error is written for whoever runs the worker; it is shown only to site
// admins, under "Technical details". Only site admins can run a session again,
// so the reasons never ask anyone to try again.
//
// A failed run is a real failure: its retries are used up, or retrying can't
// fix it. Libby doesn't restart it, so admins get the cause, the fix and one
// "Run again" for after the fix. Work Libby resumes by herself (holds for the
// AI settings or an outage) is never failed and gets no such action.
//
// Text speaks as Libby, who owns the problem. Libby is mostly a hosted
// service, so users don't know who runs it: never "ask your admin" or "the
// Libby team", and never a claim that anyone was notified.

import {
  audioLimit,
  DATABASE_ERROR,
  type AudioKept,
  type BreakingTrack,
  type ClipFailures,
  type FailedSessionClips,
  type KeptResults,
  type LateClipStart,
  type MissedAudio,
} from "@rainbot/db";
import { keepsFor, keptUntil } from "$lib/audio-kept";
import { breakingTracksNote, goneTracksNote, NAMES, nothingLeftReason } from "$lib/transcript-gaps";

export interface SessionFailureReason {
  // What went wrong, in plain words.
  reason: string;
  // What happens next. A failed run never restarts by itself (only a held
  // run does, and a held run is not failed), so this never promises that
  // Libby will pick the session back up, unless she will: a clip that came in
  // late starts a new one (lateClipStartSql). Null when nothing does: the audio is
  // gone.
  next: string | null;
  // The reason as one short line for lists such as the campaign page's
  // sessions, where it stands in for the "Libby couldn't finish" status word.
  // Like that word, it says what happened and promises nothing.
  summary: string;
  // For site admins: what to change before running it again, and the admin
  // page where they change it, if there is one.
  fix: FailureFix;
  // False when running it again can't help, such as while none of its audio
  // is saved.
  recoverable: boolean;
  // Set when the fix asks for "Regenerate transcript": Libby heard no words in
  // any saved clip, so she listens to them all again. The question to ask first,
  // or null for the usual one.
  listenAgain?: { question: string | null };
}

export interface FailureFix {
  text: string;
  href: string | null;
  label: string | null;
  // More to check, in paragraphs of its own, with an empty line between them.
  also?: string;
}

const AI_PROVIDERS = { href: "/admin/ai", label: "AI providers" };

function inAiProviders(text: string): FailureFix {
  return { text, ...AI_PROVIDERS };
}

function noLink(text: string): FailureFix {
  return { text, href: null, label: null };
}

// What follows the fix of a failure that comes back until it is fixed.
const RUN_AFTER = "then run it again.";

// What to check when clips failed to transcribe, in a failed session or as
// gaps in a finished one.
export const CLIP_TRANSCRIPTION_FIX: FailureFix = inAiProviders(
  "Check that the transcription provider and model work (Test connection), or switch model.",
);

// The same, when Libby left some or all of them out because the storage kept
// failing on their files.
export function clipFailureFix({
  retryableClips = 0,
  storageClips: count = 0,
  storageHeldFor,
  notFoundClips = 0,
  goneTracks = [],
  audioKept,
}: SessionFailureContext): FailureFix {
  const allThere = notFoundClips === 0 && goneTracks.length === 0;
  const inTime =
    allThere && audioKept?.until && !audioKept.passed
      ? ` Run it again by ${keptUntil(audioKept.until)}, while all of its audio is there.`
      : "";
  const provider = { ...CLIP_TRANSCRIPTION_FIX, text: `${CLIP_TRANSCRIPTION_FIX.text}${inTime}` };
  if (!count) return provider;
  const [what, them] = count === 1 ? ["1 clip", "it"] : [`${count} clips`, "them"];
  const storage = `The object storage kept failing on ${what} for ${storageHeldFor}, so Libby left ${them} out. Check the storage's own logs, ${RUN_AFTER}`;
  if (count >= retryableClips) return noLink(`${storage}${inTime}`);
  return { ...provider, also: storage };
}

// "the audio", or that of some clips when others are there.
const audioOf = (clips: number | null) =>
  clips === null ? "the audio" : `the audio of ${clips} ${clips === 1 ? "clip" : "clips"}`;

// Clips, or a whole session's audio, that weren't in the bucket. Libby doesn't
// know why, and looks again at each run. By the time someone reads it the audio
// may have expired anyway (`audioKept`), and then that is what a run would say. Not
// when `expiredClips` of them had: the others were missing too early, which only
// this fix says.
export function audioNotFoundFix(
  bucket: string | null,
  audioKept: AudioKept | null = null,
  expiredClips = 0,
  clips: number | null = null,
): FailureFix {
  const { days } = audioLimit();
  if (days !== null && audioKept?.passed && expiredClips === 0) return audioExpiredFix(days, clips);
  const missing = `The storage answered, but ${audioOf(clips)} isn't in ${bucket ? `the bucket "${bucket}"` : "the audio bucket"}`;
  return noLink(
    days === null
      ? `${missing}. Check that S3_BUCKET_AUDIO names the right bucket. If a rule there deletes old files, set AUDIO_KEEP_DAYS to its number of days. Then run it again.`
      : `${missing}, and it shouldn't have expired yet. Check that S3_BUCKET_AUDIO names the right bucket and that no rule there deletes files earlier than AUDIO_KEEP_DAYS says. Then run it again.`,
  );
}

// The same beside another fix, for players whose track storage didn't have.
export function alsoFindTracks(
  fix: FailureFix,
  goneTracks: ClipFailures["goneTracks"],
  audioKept: AudioKept | null = null,
): FailureFix {
  const find = audioNotFoundFix(null, audioKept);
  // One that already says where to look for audio.
  const says = `${fix.text}\n${fix.also ?? ""}`;
  if (
    goneTracks.length === 0 ||
    /^The (storage answered|audio (of \d+ clips? )?was older)/m.test(says)
  ) {
    return fix;
  }
  return { ...fix, also: [fix.also, find.text].filter(Boolean).join(" ") };
}

// The same once it was older than AUDIO_KEEP_DAYS, as expected.
export function audioExpiredFix(days: number, clips: number | null = null): FailureFix {
  const what = audioOf(clips).replace("the", "The");
  return noLink(
    `${what} was older than ${keepsFor(days)} and isn't in the bucket any more. If the bucket keeps deleted files for a while, restore ${clips === 1 ? "it" : "them"} there, then run it again.`,
  );
}

// A failed session in which no clip got words, though the transcription service may
// never have been asked: some clips weren't in the bucket, others were saved only
// after the session had failed, or aren't saved yet. Each has a paragraph of its own,
// after what to check for the clips that something did try.
function noWordsFix(context: SessionFailureContext): FailureFix {
  const { clips, notFoundClips = 0 } = context;
  if (!clips) return clipFailureFix(context);
  const unsaved = clips.unsaved - clips.gone - clips.unread;
  if (notFoundClips + clips.late + unsaved === 0) return clipFailureFix(context);
  const tried = clips.retryable - notFoundClips - clips.late;
  const fixes = [
    (tried > 0 || clips.silent > 0) && clipFailureFix({ ...context, retryableClips: tried }),
    ...missingClipsFixes(null, context),
    clips.late > 0 && lateClipsFix(clips.late),
    unsaved > 0 && notSavedYetFix(unsaved),
  ].filter((fix) => fix !== false);
  const [first, ...rest] = fixes;
  return rest.reduce(bothFixes, first!);
}

// For clips that weren't in the bucket, apart from those that had expired.
export function missingClipsFixes(
  bucket: string | null,
  { notFoundClips = 0, expiredClips = 0, audioKept }: SessionFailureContext,
): FailureFix[] {
  const { days } = audioLimit();
  // Without a limit, no text names one.
  if (days === null || expiredClips === 0) {
    return notFoundClips > 0 ? [audioNotFoundFix(bucket, audioKept, 0, notFoundClips)] : [];
  }
  const missing = notFoundClips - expiredClips;
  return [
    ...(missing > 0 ? [audioNotFoundFix(bucket, audioKept, expiredClips, missing)] : []),
    audioExpiredFix(days, expiredClips),
  ];
}

function lateClipsFix(count: number): FailureFix {
  const [were, them] = count === 1 ? ["1 clip was", "it"] : [`${count} clips were`, "them"];
  return noLink(
    `${were} saved only after this session had failed, so nothing has tried to transcribe ${them} yet. Run it again to include ${them}.`,
  );
}

function notSavedYetFix(count: number): FailureFix {
  return noLink(
    count === 1
      ? "1 clip isn't saved yet. Libby keeps trying to save it. Once it's saved, run it again to include it."
      : `${count} clips aren't saved yet. Libby keeps trying to save them. Once they're saved, run it again to include them.`,
  );
}

const SESSION_EXPIRED =
  /no longer has this session's audio: it was older than (\d+) days? and isn't in the bucket "(.*)"$/;

// Whether that is why a session failed: nothing of it is left to run again,
// unless the audio comes back.
export function isSessionExpired(error: string | null): boolean {
  return error !== null && SESSION_EXPIRED.test(error);
}

// For tracks the conversion crashes on, or never finishes: whose they are, since
// the admin has to find the files.
export function breakingTracksFix(
  tracks: BreakingTrack[],
  { hasTranscript, hasRecap }: KeptResults,
): FailureFix {
  const one = tracks.length === 1;
  const keeps = hasTranscript || hasRecap;
  return {
    ...noLink(
      [
        `Libby tried more than once to convert ${one ? "this recording" : "these recordings"} (${whichTracks(tracks)}), but the conversion never finished. The error is in the worker log. Use Run again to have her try once more.`,
        keeps && "If that fails too, what she has already written stays.",
      ]
        .filter(Boolean)
        .join(" "),
    ),
    also: `If it keeps failing, first make sure you have all of this session's recordings. Save ${one ? "this one" : "these"} again as MP3 or WAV, delete this session from its page, then upload all the recordings again.`,
  };
}

// The order is said once, after those that need it.
function whichTracks(tracks: BreakingTrack[]): string {
  const numbered = tracks.filter(({ of }) => of > 1);
  const only = tracks.filter(({ of }) => of === 1);
  const names = NAMES.format([...only, ...numbered].map(whichTrack));
  return numbered.length > 0 ? `${names}, in the order they were uploaded` : names;
}

function whichTrack({ username, place, of }: BreakingTrack): string {
  if (username === null) {
    return of === 1
      ? "from a player without a name"
      : `number ${place} of ${of} recordings from a player without a name`;
  }
  return of === 1 ? `${username}'s` : `number ${place} of ${username}'s ${of} recordings`;
}

// Both fixes, each in paragraphs of its own.
export function bothFixes(first: FailureFix | null, second: FailureFix): FailureFix {
  if (!first) return second;
  return { ...first, also: [first.also, second.text, second.also].filter(Boolean).join("\n\n") };
}
// Lost audio is a gap in the transcript now; only sessions that failed before
// that still carry this error.
const LOST_AUDIO = /Audio file not found|audio was never saved/;
const NO_CLIP = /No clip could be transcribed/;

interface KnownFailure {
  pattern: RegExp;
  reason: (match: RegExpMatchArray) => string;
  // Starts "Libby" and says only what happened: nothing retries a failed
  // session on its own, so it promises nothing.
  summary: (match: RegExpMatchArray) => string;
  // Instead of FAILURE_NEXT, when it is the uploader's turn.
  next?: string;
  fix: (match: RegExpMatchArray, context: SessionFailureContext) => FailureFix;
  // False when running the session again can't fix it, so admins get no
  // "Run again".
  recoverable?: boolean;
}

const CONTEXT_OVERFLOW_REASON =
  "This session was too long for the AI model Libby writes recaps with: it didn't fit in what the model can read at once.";
const CONTEXT_OVERFLOW_SUMMARY = "Libby's recaps model couldn't fit this session";

// The number is the worker's own limit (AI_OUTAGE_MAX_HOLD_HOURS).
const STORAGE_GAVE_UP =
  /Libby couldn't get to her stored recordings and transcripts for [\d.]+ \w+, so she stopped trying\./;
const STORAGE_SUMMARY = "Libby couldn't get to her stored recordings";
const STORAGE_FIX =
  "Check that the object storage is running and that Libby's settings for it are right";

function storageReason(error: string): string {
  return error.match(STORAGE_GAVE_UP)![0];
}

function tokens(count: string): string {
  return new Intl.NumberFormat("en-US").format(Number(count));
}

// The model and, when the provider said, its context size and what the
// request needed, from ContextOverflowError's message.
function contextOverflowFix(model: string, sizes: string): string {
  const context = sizes.match(/context holds (\d+)/)?.[1];
  const needed = sizes.match(/request needed (\d+) tokens/)?.[1];
  let what: string;
  if (context && needed) {
    what = `Libby's recaps model, ${model}, had room for ${tokens(context)} tokens, and this session's request needed ${tokens(needed)}.`;
  } else if (context) {
    what = `Libby's recaps model, ${model}, had room for ${tokens(context)} tokens, and this session's request needed more.`;
  } else if (needed) {
    what = `Libby's recaps model, ${model}, couldn't fit the ${tokens(needed)} tokens this session's request needed.`;
  } else {
    what = `Libby's recaps model, ${model}, couldn't fit this session in what it can read at once.`;
  }
  return `${what} Pick a recaps model with a larger context window (or give this one more context on its server), ${RUN_AFTER}`;
}

const GONE_NEXT = "If you still have the file, upload it as a new session.";
// Matched in order against the whole error. A run that used up its retries
// keeps the last error after "Processing exhausted its retry limit: ", so the
// underlying cause is tested before the generic retry-limit entry.
const KNOWN_FAILURES: KnownFailure[] = [
  {
    // db/src/transcription.ts sessionAudioExpired: a rule on the bucket deleted
    // all of it, at the age AUDIO_KEEP_DAYS says. Tested first, like the next.
    pattern: SESSION_EXPIRED,
    reason: ([, days]) =>
      `Libby no longer has this session's audio. She keeps it for ${keepsFor(Number(days))}.`,
    summary: () => "Libby no longer has this session's audio",
    next: "She can't write a transcript or recap for it any more.",
    fix: ([, days]) => audioExpiredFix(Number(days)),
  },
  {
    // db/src/transcription.ts noClipMessage: no clip's audio was in the bucket.
    // Tested first, since the bucket's name can be anything.
    pattern: /couldn't find this session's audio: it isn't in the bucket "(.*)"$/,
    reason: () => "Libby couldn't find this session's audio.",
    summary: () => "Libby couldn't find this session's audio",
    fix: ([, bucket], context) => {
      const { audioKept, expiredClips = 0, clips } = context;
      const late = clips?.late ?? 0;
      // All of its audio, for one reason.
      if (late === 0 && (expiredClips === 0 || audioLimit().days === null)) {
        return audioNotFoundFix(bucket!, audioKept);
      }
      const fixes = missingClipsFixes(bucket!, context);
      if (late > 0) fixes.push(lateClipsFix(late));
      return fixes.reduce(bothFixes);
    },
  },
  // worker/src/storage-outage.ts storageGaveUpMessage: work held for the object
  // storage for as long as a hold may last fails with this. It carries the
  // storage's own error, which can say anything the entries below look for, so
  // it is tested first.
  {
    pattern: STORAGE_GAVE_UP,
    reason: ([reason]) => storageReason(reason),
    summary: () => STORAGE_SUMMARY,
    fix: () => noLink(`${STORAGE_FIX}, ${RUN_AFTER}`),
  },
  {
    // worker/src/errors.ts ContextOverflowError: the request didn't fit the
    // model's context. It names the model and, when the provider said, the
    // sizes. Tested first, so token counts never read as a status code.
    pattern:
      /Context overflow on (.+?): ((?:the request|the model's context)[^.]*)\. Provider said/,
    reason: () => CONTEXT_OVERFLOW_REASON,
    summary: () => CONTEXT_OVERFLOW_SUMMARY,
    fix: ([, model, sizes]) => inAiProviders(contextOverflowFix(model, sizes)),
  },
  {
    // worker/src/outage.ts outageGaveUpMessage: work held for a busy provider
    // (429 Too Many Requests) for AI_OUTAGE_MAX_HOLD_HOURS fails with this. It
    // carries the provider's own error, so it is tested before the 429 entry.
    pattern: /was too busy to take this for .* so she stopped waiting/,
    reason: () =>
      "Libby's AI service was too busy to take this for a long time, so Libby stopped waiting for it.",
    summary: () => "Libby stopped waiting for her busy AI service",
    fix: () =>
      inAiProviders(
        "Give the provider room for more requests at once, or switch this job to another provider.",
      ),
  },
  {
    // A 429 that never made the provider busy: a used-up quota
    // (insufficient_quota, which waiting doesn't refill) or lone 429s that
    // spent the work's retries (worker busy.ts).
    pattern: /\b429\b|Too Many Requests|insufficient_quota|rate limit/i,
    reason: () => "Libby's AI service turned her requests away as too many.",
    summary: () => "Libby was turned away by her busy AI service",
    fix: () =>
      inAiProviders("Check the provider's quota and rate limits, or switch to another provider."),
  },
  {
    // The transcript and notes don't fit the model's context window, from
    // a provider's own words (runs that failed before ContextOverflowError,
    // or a failure that wraps the provider's error). Tested after the
    // busy and 429 entries (a 429 can say "too many tokens") but before the
    // 401/403 one, since a stored stack's line numbers can look like those.
    pattern:
      /context length|context window|maximum context|context_length_exceeded|exceed_context_size_error|exceeds? the available context|too many tokens|prompt is too long/i,
    reason: () => CONTEXT_OVERFLOW_REASON,
    summary: () => CONTEXT_OVERFLOW_SUMMARY,
    fix: () => inAiProviders(`Pick a recaps model with a larger context window, ${RUN_AFTER}`),
  },
  {
    // worker/src/tasks.ts aiModel()
    pattern: /No model is set for (Transcription|Recaps and world|Ask Libby)\b/,
    reason: ([, job]) =>
      job === "Transcription"
        ? "Libby doesn't have a transcription model yet."
        : "Libby doesn't have an AI model to write recaps with yet.",
    summary: ([, job]) =>
      job === "Transcription"
        ? "Libby has no transcription model"
        : "Libby has no AI model for recaps",
    fix: ([, job]) =>
      inAiProviders(
        job === "Transcription" ? "Pick a transcription model." : "Pick a model for recaps.",
      ),
  },
  {
    pattern: /Pick another transcription provider|can't transcribe audio/,
    reason: () => "The AI service Libby uses for transcription can't handle audio.",
    summary: () => "Libby needs a transcription service that handles audio",
    fix: () => inAiProviders("Pick a transcription provider and model that take audio."),
  },
  {
    pattern: /\b(401|403)\b|unauthori[sz]ed|invalid api key|incorrect api key|authentication/i,
    reason: () => "Libby's AI service turned down her request.",
    summary: () => "Libby can't sign in to her AI service",
    fix: () => inAiProviders("Check the provider's API key, or switch to another provider."),
  },
  {
    pattern: LOST_AUDIO,
    reason: () => "Some clips' audio wasn't saved, so Libby couldn't transcribe them.",
    summary: () => "Libby didn't save some clips' audio",
    fix: () =>
      noLink("Lost audio can't be recovered. Finish without the lost clips, or run it again."),
  },
  {
    // @rainbot/db TRACK_SPLIT_EXHAUSTED: splitting a per-player track kept
    // failing through every retry (ffmpeg, storage or the database). The
    // track is still stored, and running again cuts it.
    pattern: /couldn't cut a player's recording into lines/,
    reason: () => "Libby couldn't cut one player's recording into lines, even after several tries.",
    summary: () => "Libby couldn't cut a player's recording into lines",
    fix: () => noLink("The error is in the worker log. Once it's fixed, run it again."),
  },
  {
    // @rainbot/db ROOM_RECORDING_UNREADABLE: ffmpeg refused the one recording
    // of the whole table.
    pattern: /couldn't read the recording uploaded for this session/,
    reason: () => "Libby couldn't read the recording uploaded for this session.",
    summary: () => "Libby couldn't read the uploaded recording",
    next: "Check that the file plays, or save it again as MP3 or WAV. Then upload it as a new session.",
    fix: () =>
      noLink(
        "Running this again won't help, because Libby can't read the file itself. The error is in the worker log. Check that the recording plays, and save it again as MP3 or WAV. Then delete this session from its page and upload the new file.",
      ),
    recoverable: false,
  },
  {
    // @rainbot/db ROOM_RECORDING_GONE: storage doesn't have it.
    pattern: /no longer has the recording uploaded for this session/,
    reason: () => "Libby no longer has the recording uploaded for this session.",
    summary: () => "Libby no longer has the uploaded recording",
    next: GONE_NEXT,
    fix: (_match, { audioKept }) => audioNotFoundFix(null, audioKept),
  },
  {
    // db/src/transcription.ts: every clip is a gap.
    pattern: /No clip could be transcribed/,
    reason: () => "Libby couldn't transcribe any of this session's audio.",
    summary: () => "Libby couldn't transcribe any of the audio",
    fix: (_match, context) => noWordsFix(context),
  },
  {
    pattern:
      /Transcription failed for segment|transcription jobs failed|Transcription server returned/,
    reason: () => "Libby couldn't transcribe some of the audio clips.",
    summary: () => "Libby couldn't transcribe some clips",
    fix: () => CLIP_TRANSCRIPTION_FIX,
  },
  {
    // worker/src/outage.ts outageGaveUpMessage: work held through an outage
    // for AI_OUTAGE_MAX_HOLD_HOURS (7 days by default) fails with this. It
    // carries the provider's own error, so it is tested before the entry below.
    pattern: /Libby couldn't reach provider .* and stopped waiting/,
    reason: () =>
      "Libby's AI service didn't answer for a long time, so Libby stopped waiting for it.",
    summary: () => "Libby stopped waiting for her AI service",
    fix: () =>
      inAiProviders("Make sure the provider is running and reachable, or switch to another."),
  },
  {
    // An unreachable provider now puts the work on hold instead of failing it
    // (transcription_unreachable, recaps_unreachable), and the session is not
    // failed while it waits. So this matches runs that failed before holds
    // existed, and connections that dropped in the middle of a request
    // (retried, not held) until the run's retries ran out.
    pattern:
      /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|fetch failed|other side closed|Cannot connect|Couldn't reach|timed? ?out/i,
    reason: () => "Libby couldn't reach her AI service.",
    summary: () => "Libby couldn't reach her AI service",
    fix: () =>
      inAiProviders("Make sure the provider is running and reachable, or switch to another."),
  },
  {
    pattern: /empty response|No object generated|did not match schema|could not parse/i,
    reason: () => "Libby couldn't use the AI model's answer.",
    summary: () => "Libby couldn't use the AI model's answer",
    fix: () =>
      inAiProviders("Switch the recaps model to one that answers in the format Libby asks for."),
  },
  {
    pattern:
      /failed checksum validation|is not a (transcript|detailed record|session ledger)|contains an invalid/,
    reason: () => "One of Libby's saved files for this session is damaged.",
    summary: () => "Libby has a damaged file for this session",
    fix: () => noLink("Regenerate the transcript from the saved audio (session menu)."),
  },
  {
    pattern: /Processing exhausted its retry limit/,
    reason: () => "Libby ran into errors and gave up after several tries.",
    summary: () => "Libby kept running into errors",
    fix: () => inAiProviders("Check the technical details below and the AI providers."),
  },
];

// Why the session page won't run a recording of the whole table again when it
// can't be read, from the session's last error. Null when a run may help. One
// that wasn't in the bucket may be back, and the run looks for it.
export function roomRecordingRefusal(error: string | null): string | null {
  if (/couldn't read the recording uploaded for this session/.test(error ?? "")) {
    return "Libby can't read the recording uploaded for this session, so running it again won't help.";
  }
  return null;
}

// Why a transcript isn't replaced while some of the audio isn't in the bucket.
export const AUDIO_MISSING_REFUSAL =
  "Libby no longer has all of this session's audio, so she can't transcribe it again. The transcript and recap stay as they are.";

// The same when the transcript's own file is lost as well, and so is what some
// clips said.
export function transcriptLostRefusal(hasRecap: boolean): string {
  return `This session's transcript file is damaged or missing. For some clips Libby has neither the audio nor the text any more, so she can't put it together again.${hasRecap ? " The recap stays as it is." : ""}`;
}

// The answer to Run again when storage was asked once more and still has none of
// the audio it needs (findMissedAudio).
export function audioStillGoneRefusal(what: MissedAudio["what"]): string {
  return what === "session"
    ? "Libby looked again, and this session's audio still isn't in the bucket."
    : "Libby no longer has the audio of these clips.";
}

// Every failure that something can still be done about says this: only a site
// admin can retry a failed session, and the admin failures page lists them all.
export const FAILURE_NEXT = "Libby is aware of this and looking into it.";

const NOTHING_TRANSCRIBED = {
  reason: "Libby couldn't transcribe any of this session's audio.",
  summary: "Libby couldn't transcribe any of the audio",
  next: FAILURE_NEXT,
  fix: noLink(""),
  recoverable: true,
} satisfies SessionFailureReason;

const UNKNOWN_FAILURE: SessionFailureReason = {
  reason: "Something went wrong while Libby was working on this session.",
  next: FAILURE_NEXT,
  summary: "Libby ran into a problem",
  fix: noLink("Check the technical details below."),
  recoverable: true,
};

// Saved clips without a word may be silent, or the transcription service may be
// broken: it answers the same. Their audio is there, so nobody is told to delete
// the session before Libby has listened to them again.
const CHECK_SERVICE =
  "Check that the transcription service works, then use Regenerate transcript to have";

// No clip with speech reached storage before the session ended. The recorder
// keeps trying the clips it still has, so some may be saved by now.
function audioNotSaved(clips: FailedSessionClips, fix: FailureFix): SessionFailureReason {
  const words = clips.silent
    ? {
        reason:
          "Libby couldn't save all of this session's audio in time, and didn't hear anyone speak in the part she had.",
        summary: "Libby couldn't save all of this session's audio in time",
      }
    : {
        reason: "Libby couldn't save this session's audio in time to transcribe it.",
        summary: "Libby couldn't save this session's audio in time",
      };
  if (clips.silent > 0 && clips.retryable === 0) {
    const listen = `${CHECK_SERVICE} Libby listen again to the clips she has saved.`;
    return {
      ...words,
      next: FAILURE_NEXT,
      // "The clips she still has" would read as the saved ones here.
      fix: {
        ...inAiProviders(listen),
        also: fix.text.replace("the clips she still has", "the clips that aren't saved yet"),
      },
      recoverable: true,
      listenAgain: { question: listenAgainQuestion(clips.unsaved - clips.gone) },
    };
  }
  return { ...words, next: FAILURE_NEXT, fix, recoverable: clips.retryable > 0 };
}

// After the run Libby no longer starts by herself (failedForMissingClips).
function listenAgainQuestion(unsaved: number): string | null {
  if (unsaved === 0) return null;
  const rest =
    unsaved === 1
      ? "1 clip isn't saved yet. If it's saved later, she won't add it by herself"
      : `${unsaved} clips aren't saved yet. If they're saved later, she won't add them by herself`;
  return `Libby listens again to the clips she has saved. ${rest}, so use Regenerate transcript again then.`;
}

// Whether she starts by herself: not once the session has been run again.
const NO_AUDIO_FIX: Record<LateClipStart, FailureFix> = (() => {
  const starts = noLink(
    "Libby keeps trying to save the clips she still has, and usually starts the transcription by herself once they're in. If none come in, look for the error in the Discord bot's log.",
  );
  return {
    soon: starts,
    waiting: starts,
    never: noLink(
      "Libby keeps trying to save the clips she still has, but she won't start the transcription by herself this time. Once some are in, run it again. If none come in, look for the error in the Discord bot's log.",
    ),
  };
})();
const LATE_AUDIO_FIX: Record<LateClipStart, FailureFix> = {
  soon: noLink(
    "All of the audio is saved now. Libby should start the transcription by herself in a few minutes, or you can run it again now.",
  ),
  waiting: noLink(
    "At least some of the audio is saved now. Libby usually starts the transcription by herself once the clips she still has are in. To go ahead without waiting, run it again; clips that still aren't saved are left out.",
  ),
  never: noLink(
    "Libby won't start this one by herself. Run it again to transcribe the audio that is saved; any clips that still aren't saved are left out.",
  ),
};

// As "soon", when the clips that didn't come in are gone.
const LATE_AUDIO_PARTLY_GONE_FIX = noLink(
  "Libby lost some of the audio, and the rest is saved. She should start the transcription by herself in a few minutes, or you can run it again now. The lost clips will be gaps in the transcript.",
);

// All the audio had expired, and then a clip was saved late.
function partlyExpired(start: LateClipStart): SessionFailureReason {
  const { days } = audioLimit();
  const summary = "Libby no longer has some of this session's audio";
  return {
    reason: `${summary}.${days === null ? "" : ` She keeps audio for ${keepsFor(days)}.`}`,
    summary,
    next: {
      soon: "The rest was saved late, and Libby should start transcribing it by herself in a few minutes.",
      waiting:
        "Part of it was saved late. Libby usually starts transcribing it by herself once the other clips are in.",
      never: FAILURE_NEXT,
    }[start],
    fix:
      start === "soon"
        ? noLink(
            "Some of the audio was saved late, so Libby still has that part. She should start the transcription by herself in a few minutes, or you can run it again now. The clips she no longer has will be gaps in the transcript.",
          )
        : LATE_AUDIO_FIX[start],
    recoverable: true,
  };
}

// What to know about unsaved clips in a finished session.
export const UNSAVED_CLIPS_FIX: FailureFix = noLink(
  "Libby keeps trying to save the clips she still has. Once they're saved, you can transcribe them from here.",
);

// What to check when a stuck session waits for clips that aren't saved.
export function waitingClipsFix(count: number): FailureFix {
  return noLink(
    `Check that the Discord bot is running, and look in its log for clips it can't save or a recordings folder that is missing. Once the ${count === 1 ? "clip is" : "clips are"} saved, Libby goes on by herself.`,
  );
}

const EMPTY_AUDIO_FIX =
  "The files of this session's clips held no audio Libby could use, so there's nothing to transcribe. Look for errors in the Discord bot's log, and check that its disk isn't full, so the next session is recorded. Then delete this one from its page, or mark it handled on the failures page.";

// All that isn't saved is gone. It is over when nothing was saved.
function audioGone(clips: FailedSessionClips): SessionFailureReason {
  if (clips.silent > 0) {
    return {
      reason: "Libby lost some of this session's audio, and didn't hear anyone speak in the rest.",
      summary: "Libby lost some of this session's audio",
      next: FAILURE_NEXT,
      fix: inAiProviders(
        `${CHECK_SERVICE} Libby listen to the rest again. If she still hears no one, there's nothing left to transcribe, and you can delete the session from its page or mark it handled on the failures page.`,
      ),
      recoverable: true,
      listenAgain: { question: null },
    };
  }
  // Files that held nothing can't turn up.
  const empty = clips.empty === clips.unsaved;
  return {
    reason: "Libby lost this session's audio before she could save it.",
    summary: "Libby lost this session's audio",
    next: null,
    fix: noLink(
      empty
        ? EMPTY_AUDIO_FIX
        : "Libby can't find any of this session's clips, so there's nothing to transcribe right now. First check that the Discord bot's recordings folder is there and look in it for the missing files. If they turn up there, she still saves them. If they're gone, delete the session from its page, or mark it handled on the failures page.",
    ),
    recoverable: false,
  };
}

// Per-player uploads: ffmpeg refused the files, so nothing tries them again, and
// the app can't replace a file in a session, only take a new upload. Those the
// conversion breaks on are apart (breakingTracksFix).
export function recordingsUnread(clips: FailedSessionClips): SessionFailureReason {
  const words = clips.read
    ? {
        reason:
          "Libby couldn't read some of the recordings uploaded for this session, and didn't hear anyone speak in the rest.",
        summary: "Libby couldn't read some of the uploaded recordings",
      }
    : {
        reason: "Libby couldn't read any of the recordings uploaded for this session.",
        summary: "Libby couldn't read the uploaded recordings",
      };
  const result = {
    ...words,
    next: "Check that the files play, or save them again as MP3 or WAV. Then upload them as a new session.",
  };
  if (clips.silent > 0) {
    const [one, it] = clips.unread === 1 ? ["the recording", "it"] : ["the recordings", "them"];
    return {
      ...result,
      fix: inAiProviders(
        `Libby can't read ${clips.unread} of the recordings, and heard no one speak in the rest. ${CHECK_SERVICE} her listen to the rest again. To include ${one} she can't read, save ${it} again as MP3 or WAV, delete this session from its page, then upload all the recordings again.`,
      ),
      recoverable: true,
      listenAgain: { question: null },
    };
  }
  // Also when the rest were read: with nothing in them loud enough to be
  // transcribed, no service was asked.
  return {
    ...result,
    fix: noLink(
      "Running this again won't help, because Libby can't read the files themselves. The error is in the worker log. Check that the recordings play, and save them again as MP3 or WAV. Then delete this session from its page and upload the new files.",
    ),
    recoverable: false,
  };
}

// For a session finished without some of its uploaded recordings. The delete
// comes first: once the new upload is in the world, it builds on this session,
// which then can't be deleted any more (sessionDeletionRefusal).
export function unreadRecordingsFix(count: number): FailureFix {
  const [those, them, files] =
    count === 1
      ? ["that recording", "it", "that file"]
      : ["those recordings", "them", "those files"];
  return noLink(
    `What was said in ${those} is missing. To include ${them}, first make sure you have all of this session's recordings, with ${files} saved again as MP3 or WAV. Then delete this session from its page and upload them all as a new session. Only do this while it's the newest session in the world, because Libby can't delete one that later sessions build on.`,
  );
}

// Nothing was transcribed, and some players' tracks are gone from storage.
function tracksGone(
  goneTracks: ClipFailures["goneTracks"],
  audioKept: AudioKept | null,
): SessionFailureReason {
  const several = goneTracks.length > 1;
  return {
    reason: nothingLeftReason(goneTracks),
    next: several ? "If you still have the files, upload them as a new session." : GONE_NEXT,
    summary: "Libby couldn't transcribe any of the audio",
    fix: audioNotFoundFix(null, audioKept),
    recoverable: true,
  };
}

// What became of the session's clips, and what the session has, as far as
// known.
export interface SessionFailureContext extends Partial<ClipFailures & KeptResults> {
  clips?: FailedSessionClips;
  audioKept?: AudioKept | null;
}

// There were clips, but none is saved: a run would have nothing to transcribe.
export function nothingSaved(clips: FailedSessionClips): boolean {
  const { retryable, transcribed, silent, unsaved, unsplit } = clips;
  return unsaved > 0 && retryable + transcribed + silent + unsplit === 0;
}

// Whether the reason depends on SessionFailureContext.clips: when no clip was
// transcribed, they tell "couldn't transcribe" from "no audio".
export function failureNeedsClips(error: string | null): boolean {
  return (
    error !== null && (NO_CLIP.test(error) || LOST_AUDIO.test(error) || SESSION_EXPIRED.test(error))
  );
}

// An old session that lost audio may have clips with words to finish from.
function noWords(error: string, clips: FailedSessionClips): boolean {
  return (
    NO_CLIP.test(error) || (LOST_AUDIO.test(error) && clips.transcribed === 0 && clips.unsaved > 0)
  );
}

export function describeSessionFailure(
  error: string | null,
  context: SessionFailureContext = {},
): SessionFailureReason {
  const failure = describeAll(error, context);
  const { clips } = context;
  // Another run also listens to the clips without words again (startClipRetry): the
  // transcription service may have been broken.
  return clips && clips.silent > 0 && clips.unsplit > 0 && nothingLeft(error, context)
    ? { ...failure, fix: bothFixes(CLIP_TRANSCRIPTION_FIX, failure.fix) }
    : failure;
}

function describeAll(error: string | null, context: SessionFailureContext): SessionFailureReason {
  const { breakingTracks = [], goneTracks = [], hasTranscript = false, hasRecap = false } = context;
  // Once a session's audio has expired, that of those recordings has too.
  if (breakingTracks.length === 0 || isSessionExpired(error)) return describeOthers(error, context);
  const unread = context.clips?.unread ?? 0;
  const alone = nothingLeft(error, context) && goneTracks.length === 0 && unread === 0;
  const failure = alone ? NOTHING_TRANSCRIBED : describeOthers(error, context);
  // Unless the reason is about those already.
  const others = failure.reason.includes("couldn't read") ? 0 : unread;
  return describeBreaking(failure, breakingTracks, others, { hasTranscript, hasRecap }, alone);
}

function nothingLeft(error: string | null, { retryableClips }: SessionFailureContext): boolean {
  return error !== null && NO_CLIP.test(error) && retryableClips === 0;
}

function describeOthers(
  error: string | null,
  context: SessionFailureContext,
): SessionFailureReason {
  const { goneTracks = [], hasTranscript = false, hasRecap = false, audioKept = null } = context;
  if (nothingLeft(error, context) && goneTracks.length > 0 && !context.clips?.unread) {
    return tracksGone(goneTracks, audioKept);
  }
  const failure = describeError(error, context);
  const gone = goneTracksNote(goneTracks, { hasTranscript, hasRecap });
  if (!gone) return failure;
  return {
    ...failure,
    reason: `${failure.reason} ${gone}`,
    fix: alsoFindTracks(failure.fix, goneTracks, audioKept),
  };
}

// Recordings the conversion breaks on come on top of whatever else is wrong. When
// they are all that is wrong, there is nothing else to fix.
function describeBreaking(
  failure: SessionFailureReason,
  tracks: BreakingTrack[],
  unread: number,
  kept: KeptResults,
  alone: boolean,
): SessionFailureReason {
  const note = breakingTracksNote(tracks.length, kept, unread) ?? "";
  const fix = unread > 0 ? bothFixes(failure.fix, unreadRecordingsFix(unread)) : failure.fix;
  // Not her name twice in a row.
  const said = failure.reason.startsWith("Libby ") ? note.replace(/^Libby/, "She") : note;
  return {
    ...failure,
    reason: `${failure.reason} ${said}`,
    fix: bothFixes(alone ? null : fix, breakingTracksFix(tracks, kept)),
    recoverable: true,
  };
}

// What Libby's own text says before the database's words, once or more: the bot when it
// gives up on a session, exhaustProcessingRun when the worker does.
const BEFORE_DATABASE_ERROR =
  /^(?:(?:Processing exhausted its retry limit|Session could not be recovered after a restart|Session could not be closed|Session never started, and could not be closed): )*/;

// What the database said is for the admin to read: "connection refused" there has
// nothing to do with an AI server. An AI service that uses the same words keeps them.
function withoutDatabaseWords(stored: string): string {
  const [before] = BEFORE_DATABASE_ERROR.exec(stored)!;
  return stored.startsWith(DATABASE_ERROR, before.length) ? before : stored;
}

function describeError(
  stored: string | null,
  context: SessionFailureContext,
): SessionFailureReason {
  const error = stored && withoutDatabaseWords(stored);
  const { clips } = context;
  const canRun = !clips || !nothingSaved(clips);
  const unknown = { ...UNKNOWN_FAILURE, recoverable: canRun };
  if (!error) return unknown;
  if (clips && clips.late > 0 && isSessionExpired(error)) return partlyExpired(clips.start);
  if (clips && noWords(error, clips)) {
    if (clips.retryable === 0) {
      if (clips.unread > 0) {
        const unread = recordingsUnread(clips);
        if (clips.unsplit === 0) return unread;
        // Another run looks for the tracks storage didn't have, and tries those the
        // conversion breaks on again (describeBreaking).
        const breaking = context.breakingTracks?.length ?? 0;
        return {
          ...unread,
          fix:
            clips.unsplit > breaking
              ? audioNotFoundFix(null, context.audioKept)
              : unreadRecordingsFix(clips.unread),
          recoverable: true,
          listenAgain: undefined,
        };
      }
      const over = clips.unsaved > 0 && clips.gone === clips.unsaved;
      return over ? audioGone(clips) : audioNotSaved(clips, NO_AUDIO_FIX[clips.start]);
    }
    if (clips.late === clips.retryable) {
      const partlyGone = clips.start === "soon" && clips.gone > 0;
      return audioNotSaved(
        clips,
        partlyGone ? LATE_AUDIO_PARTLY_GONE_FIX : LATE_AUDIO_FIX[clips.start],
      );
    }
  }
  for (const known of KNOWN_FAILURES) {
    const match = error.match(known.pattern);
    if (match) {
      return {
        reason: known.reason(match),
        next: known.next ?? FAILURE_NEXT,
        summary: known.summary(match),
        fix: known.fix(match, context),
        recoverable: canRun && (known.recoverable ?? true),
      };
    }
  }
  return unknown;
}
