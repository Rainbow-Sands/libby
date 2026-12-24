import { AI_WAIT_REASONS, SESSION_STATUSES } from "@rainbot/db";
import { describe, expect, it } from "vitest";
import {
  SESSION_STATUS_LABELS,
  STALLED_RECORDING_NOTE,
  STALLED_SUMMARY,
  WORLD_STALLED_LABEL,
  WORLD_STALLED_SUMMARY,
  findHint,
  roomStepRow,
  failedRegenerationNote,
  hasRecordedSession,
  recapEmptyText,
  regenerationBanner,
  deletionWarning,
  sessionProgressNote,
  sessionState,
  sessionTitle,
  sessionWaitNotice,
  transcriptNote,
  failedWorldNote,
  leftOutNote,
  safeNote,
  worldPassedMessage,
  worldStalledNote,
  worldTooLateText,
  worldUpdateFailedText,
  worldRetryBlockedMessage,
  sessionWaitSummary,
} from "./sessions.ts";

const KEPT = { hasRecap: true, hasTranscript: true };

// A session waiting for its DM's billing: a state of its own, never a failure
// or a hold, and always clear that Libby has the recording.
describe("a wait for billing", () => {
  const STEPS = ["detecting", "closing", "transcribing", "summarizing"] as const;

  it.each(STEPS)("is Waiting, not On hold, at %s", (status) => {
    for (const waitingFor of ["billing", "billing_queued"] as const) {
      const shown = sessionState({ status, waitingFor });
      expect(shown).toMatchObject({ phase: "waiting", label: "Waiting", holdNotice: null });
      expect(shown.note).toMatch(/^Libby has the recording/);
    }
    expect(sessionState({ status, waitingFor: "billing" }).note).toBe(
      "Libby has the recording and will write the recap once a subscription is active for this campaign.",
    );
  });

  it("leaves a recording recording, and says the recap waits", () => {
    expect(sessionState({ status: "recording", waitingFor: "billing" })).toMatchObject({
      phase: "recording",
      label: "Recording",
      holdNotice:
        "Libby is recording as usual. The transcript and recap will wait until a subscription is active for this campaign.",
    });
  });

  it("names no error, admin or loss anywhere", () => {
    for (const reason of ["billing", "billing_queued"] as const) {
      for (const status of ["recording", ...STEPS, "done"] as const) {
        const words =
          sessionWaitNotice(reason, status) +
          sessionWaitSummary(reason, status) +
          (transcriptNote({ status, waitingFor: reason }, false)?.text ?? "");
        expect(words).not.toMatch(/admin|error|fail|couldn't|paused|lost|billing/i);
      }
    }
  });

  it("says nothing of the transcript under a notice that says what it waits for", () => {
    for (const waitingFor of ["billing", "billing_queued"] as const) {
      for (const status of ["recording", "closing", "detecting", "transcribing"] as const) {
        const { phase, note, holdNotice } = sessionState({ status, waitingFor });
        expect(phase === "waiting" ? note : holdNotice).toBe(sessionWaitNotice(waitingFor, status));
        for (const hasLines of [false, true]) {
          expect(transcriptNote({ status, waitingFor }, hasLines)).toBeNull();
        }
      }
      // One waiting only for the world, or its recap, has its transcript.
      expect(transcriptNote({ status: "done", waitingFor }, true)).toBeNull();
      const again = { status: "done", waitingFor, step: "transcribing" } as const;
      expect(transcriptNote(again, true)?.text).toMatch(/^Libby will make the new transcript/);
      expect(transcriptNote(again, false)?.text).toBe("This session has no transcript.");
    }
    // Without a notice the line stays.
    expect(transcriptNote({ status: "transcribing", waitingFor: null }, false)).not.toBeNull();
  });

  it("keeps a finished session's results while its regeneration waits", () => {
    expect(regenerationBanner({ step: "summarizing" }, "billing")).toEqual({
      held: false,
      label: "Waiting",
      note: "Libby will rewrite the recap once a subscription is active for this campaign. The current one stays here meanwhile.",
    });
  });

  it("shows an upload's step as still to do", () => {
    expect(roomStepRow("detecting", false, undefined, true)).toEqual({
      stopped: false,
      marker: "○",
      text: "Find who is speaking",
      bar: null,
    });
    expect(roomStepRow("transcribing", false, { transcribed: 0, turns: 12 }, true).text).toBe(
      "Transcribe",
    );
    expect(roomStepRow("transcribing", false, { transcribed: 3, turns: 12 }, true).text).toBe(
      "Transcribe · 3 of 12 turns",
    );
    expect(roomStepRow("summarizing", false, undefined, true).text).toBe("Write the recap");
  });
});

describe("speaker detection holds", () => {
  it("says why Libby can't tell the voices apart yet, in her voice", () => {
    expect(sessionWaitNotice("diarization_no_model", "detecting")).toBe(
      "Libby can't tell the voices in this recording apart yet: no speaker detection model is set up. Libby will pick it back up as soon as one is.",
    );
    expect(sessionWaitNotice("diarization_unreachable", "detecting")).toMatch(
      /^Libby can't reach the speaker detection service right now\./,
    );
  });

  it("shows a held upload as on hold, with a transcript note that fits", () => {
    const input = { status: "detecting" as const, waitingFor: "diarization_no_model" as const };
    expect(sessionState(input)).toMatchObject({ phase: "on_hold", label: "On hold" });
    expect(transcriptNote(input, false)).toEqual({
      text: "Libby adds the transcript here once she has worked out who is speaking.",
      listening: false,
    });
  });
});

describe("sessionWaitNotice", () => {
  it("says what Libby is waiting for and that Libby carries on by itself", () => {
    expect(sessionWaitNotice("transcription_no_model", "transcribing")).toBe(
      "Libby can't transcribe this session yet: no transcription model is set up. Libby will pick it back up as soon as one is.",
    );
    for (const reason of AI_WAIT_REASONS) {
      const notice = sessionWaitNotice(reason, "transcribing");
      expect(notice).toMatch(/^Libby.* Libby will .*pick (it|this) back up as soon as/);
      expect(notice).not.toMatch(/She'll/);
      expect(notice).not.toMatch(/retry|try again/i);
      expect(notice).not.toMatch(/admin|contact/i);
    }
  });

  it("says Libby keeps trying a service it can't reach", () => {
    expect(sessionWaitNotice("transcription_unreachable", "transcribing")).toBe(
      "Libby can't reach the transcription service right now. Libby will keep trying and pick this back up as soon as it answers.",
    );
    expect(sessionWaitNotice("recaps_unreachable", "summarizing")).toContain("writes recaps");
    expect(sessionWaitNotice("recaps_unreachable", "done")).toContain("adds sessions to the world");
  });

  it("says Libby waits for a busy or slow service, since a slow hold uses the same reason", () => {
    expect(sessionWaitNotice("recaps_busy", "summarizing")).toBe(
      "Libby's AI service is busy or answering slowly right now. Libby will keep trying and pick this back up as soon as it answers.",
    );
    expect(sessionWaitNotice("recaps_busy", "done")).toBe(
      "Libby's AI service is busy or answering slowly right now. Libby will keep trying and add this session to the world as soon as it answers.",
    );
    expect(sessionWaitNotice("transcription_busy", "transcribing")).toBe(
      "Libby's transcription service is busy or answering slowly right now. Libby will keep trying for a while and pick this back up as soon as it answers.",
    );
    expect(sessionWaitNotice("diarization_busy", "detecting")).toBe(
      "Libby's speaker detection service is busy or answering slowly right now. Libby will keep trying and pick this back up as soon as it answers.",
    );
  });

  it("speaks of the world for a finished session", () => {
    expect(sessionWaitNotice("recaps_no_model", "done")).toContain("add this session to the world");
    expect(sessionWaitNotice("recaps_no_model", "summarizing")).toContain("recap");
  });
});

describe("hasRecordedSession", () => {
  it("doesn't count a campaign whose only sessions failed", () => {
    expect(hasRecordedSession([])).toBe(false);
    expect(hasRecordedSession([{ status: "failed" }])).toBe(false);
    expect(hasRecordedSession([{ status: "failed" }, { status: "failed" }])).toBe(false);
  });

  it("counts a finished session, or one still in progress", () => {
    for (const status of ["recording", "closing", "transcribing", "summarizing", "done"] as const) {
      expect(hasRecordedSession([{ status: "failed" }, { status }])).toBe(true);
    }
  });
});

// Nothing retries a failed session or tells anyone about it, so no text may
// suggest otherwise.
const PROMISES = /on it|retry|try again|notif|admin|team|look(ing)? into|soon|yet|once/i;

describe("failed sessions", () => {
  it("say plainly that Libby couldn't finish", () => {
    expect(SESSION_STATUS_LABELS.failed).toBe("Libby couldn't finish");
    expect(recapEmptyText("failed")).toBe(
      "Libby couldn't finish this session, so it has no recap.",
    );
    expect(sessionProgressNote("failed")).toBe(
      "Libby couldn't finish this session, so it has no recap or world changes.",
    );
  });

  it("leave saying so to the failure panel when the session page shows it", () => {
    expect(recapEmptyText("failed", true)).toBe("This session has no recap.");
    expect(recapEmptyText("failed", true)).not.toMatch(/couldn't finish/);
  });

  it("promise nothing", () => {
    for (const text of [
      SESSION_STATUS_LABELS.failed,
      recapEmptyText("failed"),
      recapEmptyText("failed", true),
      sessionProgressNote("failed"),
    ]) {
      expect(text).not.toMatch(PROMISES);
    }
  });
});

// Whatever else the page knows (a stale hold, the step a run was on, the
// stream still carrying a step), a failed session's pill, banner and
// transcript note never read as Libby still working on it.
const IN_PROGRESS =
  /on it|working|writing|transcribing|wrapping up|finding|on hold|will|soon|yet|once|listening/i;

describe("a failed session's state", () => {
  const steps = [null, "detecting", "closing", "transcribing", "summarizing"] as const;
  const waits = [null, ...AI_WAIT_REASONS];

  it("is failed in every combination, with no in-progress wording", () => {
    for (const step of steps) {
      for (const waitingFor of waits) {
        const state = sessionState({ status: "failed", waitingFor, step });
        expect(state.phase).toBe("failed");
        expect(state.label).toBe("Libby couldn't finish");
        expect(state.holdNotice).toBeNull();
        for (const text of [state.label, state.note]) {
          expect(text, `${step} ${waitingFor}`).not.toMatch(IN_PROGRESS);
        }
        for (const hasLines of [false, true]) {
          for (const failureShown of [false, true]) {
            const note = transcriptNote(
              { status: "failed", waitingFor, step },
              hasLines,
              failureShown,
            );
            if (note) {
              expect(note.listening).toBe(false);
              expect(note.text, `${step} ${waitingFor}`).not.toMatch(IN_PROGRESS);
            }
          }
        }
      }
    }
  });
});

const hiddenNote = (input: Partial<Parameters<typeof transcriptNote>[0]>) =>
  transcriptNote({ status: "done", waitingFor: null, everyoneLeftOut: true, ...input }, false)!
    .text;

describe("the transcript tab with every voice left out", () => {
  it("says the lines are hidden rather than missing", () => {
    const hidden =
      "Every voice in this session was left out in Who's who, so there are no lines to show.";
    expect(hiddenNote({})).toBe(hidden);
    expect(hiddenNote({ step: "summarizing" })).toBe(hidden);
    expect(hiddenNote({ step: "summarizing", stalled: true })).toBe(hidden);
    expect(hiddenNote({ everyoneLeftOut: false })).toBe("This session has no transcript.");
    // What is still to come is said as before.
    expect(hiddenNote({ step: "transcribing" })).toBe("Libby is re-transcribing this session now.");
  });
});

describe("sessionProgressNote", () => {
  it("waits for the end only while recording", () => {
    expect(sessionProgressNote("recording")).toBe(
      "The recap and world changes appear here once the session ends.",
    );
    for (const status of SESSION_STATUSES) {
      if (status === "recording") continue;
      expect(sessionProgressNote(status)).not.toMatch(/once the session ends/);
    }
  });

  it("says an ended session is being processed", () => {
    for (const status of ["closing", "transcribing", "summarizing"] as const) {
      expect(sessionProgressNote(status)).toMatch(/^The session has ended\. /);
    }
    expect(sessionProgressNote("summarizing")).not.toMatch(/minutes/);
  });

  it("promises no world changes once a later session is in the world", () => {
    for (const status of ["closing", "transcribing", "summarizing"] as const) {
      const note = "The session has ended. The recap appears here once Libby finishes it.";
      expect(sessionProgressNote(status, true)).toBe(note);
      expect(sessionState({ status, waitingFor: null, laterInWorld: true }).note).toBe(note);
    }
    for (const status of ["recording", "detecting", "done", "failed"] as const) {
      expect(sessionProgressNote(status, true)).toBe(sessionProgressNote(status));
    }
  });

  it("tells an uploaded table recording that its voices come first", () => {
    expect(sessionProgressNote("detecting")).toMatch(/who is speaking/);
    expect(sessionProgressNote("detecting")).toMatch(/name the voices/);
  });
});

describe("deletionWarning", () => {
  it("claims only what the session has, and that the recording goes for good", () => {
    expect(deletionWarning({ transcribed: false })).toBe(
      "Libby hasn't transcribed this session or written its recap yet. Deleting it removes the recording for good, so it will never get either. This can't be undone.",
    );
    expect(deletionWarning({ transcribed: true })).toBe(
      "Libby hasn't finished writing up this session. Deleting it removes the recording, and anything written from it so far, for good, so it will never get a recap. This can't be undone.",
    );
    expect(deletionWarning(null)).toMatch(/recording, transcript and recap for good/);
  });
});

describe("recapEmptyText", () => {
  it("never promises a recap to a finished session", () => {
    expect(recapEmptyText("done")).toBe("This session has no recap.");
    expect(recapEmptyText("transcribing")).toBe("Libby hasn't written the recap yet.");
  });
});

describe("sessionState", () => {
  const steps = ["closing", "transcribing", "summarizing"] as const;

  it("follows the session through recording, processing and done", () => {
    expect(sessionState({ status: "recording", waitingFor: null })).toEqual({
      phase: "recording",
      label: "Recording",
      note: "The recap and world changes appear here once the session ends.",
      holdNotice: null,
      worldStallNotice: null,
    });
    for (const status of steps) {
      const state = sessionState({ status, waitingFor: null });
      expect(state.phase).toBe("processing");
      expect(state.label).toBe(SESSION_STATUS_LABELS[status]);
      expect(state.note).toBe(sessionProgressNote(status));
    }
    expect(sessionState({ status: "done", waitingFor: null })).toMatchObject({
      phase: "done",
      holdNotice: null,
    });
  });

  it("says On hold instead of the step a hold stops, and why in its note", () => {
    for (const status of steps) {
      for (const reason of AI_WAIT_REASONS) {
        const state = sessionState({ status, waitingFor: reason });
        expect(state).toEqual({
          phase: "on_hold",
          label: "On hold",
          note: sessionWaitNotice(reason, status),
          holdNotice: null,
          worldStallNotice: null,
        });
      }
    }
  });

  it("promises no time and no session end while on hold", () => {
    for (const status of steps) {
      for (const reason of AI_WAIT_REASONS) {
        const { label, note } = sessionState({ status, waitingFor: reason });
        expect(`${label} ${note}`).not.toMatch(/minute|hour|once the session ends|writing .* now/i);
        expect(label).not.toBe(SESSION_STATUS_LABELS[status]);
      }
    }
  });

  it("doesn't promise the recap at the end of a recording that waits for billing", () => {
    const state = sessionState({ status: "recording", waitingFor: "billing" });
    expect(state).toMatchObject({ phase: "recording", label: "Recording", note: "" });
    expect(state.holdNotice).toBe(sessionWaitNotice("billing", "recording"));
    expect(sessionState({ status: "recording", waitingFor: "billing_queued" }).note).toBe(
      sessionProgressNote("recording"),
    );
  });

  it("keeps recording while its clips wait, and shows the hold beside it", () => {
    const state = sessionState({ status: "recording", waitingFor: "transcription_unreachable" });
    expect(state.phase).toBe("recording");
    expect(state.label).toBe("Recording");
    expect(state.holdNotice).toBe(sessionWaitNotice("transcription_unreachable", "recording"));
  });

  it("keeps a finished session done while its world update waits", () => {
    const state = sessionState({ status: "done", waitingFor: "recaps_no_model" });
    expect(state.phase).toBe("done");
    expect(state.holdNotice).toContain("add this session to the world");
  });

  it("says a finished session's stalled world update stopped, never On hold", () => {
    for (const waitingFor of [null, ...AI_WAIT_REASONS]) {
      expect(sessionState({ status: "done", waitingFor, worldStalled: true, kept: KEPT })).toEqual({
        phase: "done",
        label: "Done",
        note: sessionProgressNote("done"),
        holdNotice: null,
        worldStallNotice:
          "Libby stopped partway through adding this session to the world. Libby is aware of this and looking into it. This session's recap and transcript are safe.",
      });
    }
    expect(worldStalledNote(KEPT)).not.toMatch(/pick (it|this) back up/i);
    expect(WORLD_STALLED_SUMMARY).toBe(
      "Libby stopped adding this to the world and is looking into it",
    );
    expect(WORLD_STALLED_LABEL).toBe("World update stalled");
  });

  it("leaves a run's step, hold and stall to the run, not its world update", () => {
    expect(
      sessionState({ status: "done", step: "summarizing", waitingFor: null, worldStalled: true }),
    ).toMatchObject({ phase: "processing", worldStallNotice: null });
    expect(
      sessionState({ status: "transcribing", waitingFor: "recaps_busy", worldStalled: true }),
    ).toMatchObject({ phase: "on_hold", worldStallNotice: null });
  });

  it("shows a failed session as failed, never on hold", () => {
    for (const waitingFor of [null, ...AI_WAIT_REASONS]) {
      expect(sessionState({ status: "failed", waitingFor })).toEqual({
        phase: "failed",
        label: "Libby couldn't finish",
        note: sessionProgressNote("failed"),
        holdNotice: null,
        worldStallNotice: null,
      });
    }
  });

  it("takes an active run's step over a finished session's status", () => {
    expect(sessionState({ status: "done", step: "summarizing", waitingFor: null })).toMatchObject({
      phase: "processing",
      label: "Writing the recap",
    });
    expect(
      sessionState({ status: "done", step: "summarizing", waitingFor: "recaps_unreachable" }),
    ).toMatchObject({
      phase: "on_hold",
      note: sessionWaitNotice("recaps_unreachable", "summarizing"),
    });
  });
});

describe("a recording whose bot has not checked in", () => {
  const silent = { status: "recording", waitingFor: null, recordingDoubt: "silent" } as const;

  it("may not be recording, and never says that it isn't or that Libby listens", () => {
    expect(sessionState(silent)).toEqual({
      phase: "maybe_recording",
      label: "May not be recording",
      note: "Libby hasn't checked in for several minutes, so she may not be recording right now.",
      holdNotice: null,
      worldStallNotice: null,
    });
    expect(transcriptNote(silent, true)).toEqual({
      text: "New lines appear once Libby checks in again.",
      listening: false,
    });
    expect(transcriptNote(silent, false)).toEqual({
      text: "The transcript starts once Libby checks in again.",
      listening: false,
    });
  });

  it("gives way to a stall and to the session's end", () => {
    expect(sessionState({ ...silent, stalled: true }).phase).toBe("stalled");
    expect(sessionState({ ...silent, status: "closing" }).phase).toBe("processing");
  });
});

describe("a recording that may not be recording, with a hold", () => {
  it.each(["voice_lost", "silent"] as const)(
    "keeps the hold's own transcript text while %s",
    (recordingDoubt) => {
      for (const waitingFor of ["billing", "transcription_no_model"] as const) {
        const recording = { status: "recording", waitingFor } as const;
        for (const hasLines of [true, false]) {
          expect(transcriptNote({ ...recording, recordingDoubt }, hasLines)).toEqual(
            transcriptNote(recording, hasLines),
          );
        }
        expect(sessionState({ ...recording, recordingDoubt }).holdNotice).toBe(
          sessionState(recording).holdNotice,
        );
      }
    },
  );
});

describe("a recording whose bot is out of voice", () => {
  const away = { status: "recording", waitingFor: null, recordingDoubt: "voice_lost" } as const;

  it("isn't Recording or Listening anywhere", () => {
    expect(sessionState(away)).toEqual({
      phase: "not_recording",
      label: "Not recording",
      note: "Nothing is being recorded right now. Libby will go on as soon as she can.",
      holdNotice: null,
      worldStallNotice: null,
    });
    for (const hasLines of [true, false]) {
      expect(transcriptNote(away, hasLines)?.listening).toBe(false);
    }
  });

  it("keeps a hold beside it, and gives way to a stall and to the session's end", () => {
    expect(
      sessionState({ ...away, waitingFor: "transcription_no_model" }).holdNotice,
    ).not.toBeNull();
    expect(sessionState({ ...away, stalled: true }).phase).toBe("stalled");
    expect(sessionState({ ...away, status: "closing" }).phase).toBe("processing");
  });
});

describe("transcriptNote", () => {
  const transcriptionHolds = AI_WAIT_REASONS.filter((reason) =>
    reason.startsWith("transcription_"),
  );

  it("listens only while recording", () => {
    expect(transcriptNote({ status: "recording", waitingFor: null }, false)).toEqual({
      text: "Listening for transcription snippets…",
      listening: true,
    });
    expect(transcriptNote({ status: "recording", waitingFor: null }, true)?.listening).toBe(true);
    for (const status of SESSION_STATUSES) {
      if (status === "recording") continue;
      for (const hasLines of [false, true]) {
        const note = transcriptNote({ status, waitingFor: null }, hasLines);
        expect(note?.listening ?? false).toBe(false);
        expect(note?.text ?? "").not.toMatch(/listening/i);
      }
    }
  });

  it("says Libby adds the transcript once a transcription hold clears", () => {
    for (const status of ["recording", "closing", "transcribing"] as const) {
      for (const waitingFor of transcriptionHolds) {
        expect(transcriptNote({ status, waitingFor }, false)).toEqual({
          text: "Libby will add the transcript once transcription picks back up.",
          listening: false,
        });
        expect(transcriptNote({ status, waitingFor }, true)?.text).toBe(
          "Libby will add the rest of the transcript once transcription picks back up.",
        );
      }
    }
  });

  it("says an ended session is being transcribed, not listened to", () => {
    expect(transcriptNote({ status: "transcribing", waitingFor: null }, false)?.text).toBe(
      "Libby is transcribing this session now.",
    );
    expect(transcriptNote({ status: "closing", waitingFor: null }, true)?.text).toBe(
      "Libby is transcribing the last clips.",
    );
  });

  it("adds nothing under a transcript that is complete", () => {
    for (const status of ["summarizing", "done", "failed"] as const) {
      expect(transcriptNote({ status, waitingFor: null }, true)).toBeNull();
    }
    expect(
      transcriptNote({ status: "summarizing", waitingFor: "recaps_unreachable" }, true),
    ).toBeNull();
  });

  it("never promises a transcript to a session that won't get one", () => {
    expect(transcriptNote({ status: "done", waitingFor: null }, false)?.text).toBe(
      "This session has no transcript.",
    );
    expect(transcriptNote({ status: "done", waitingFor: "recaps_no_model" }, false)?.text).toBe(
      "This session has no transcript.",
    );
    expect(transcriptNote({ status: "failed", waitingFor: null }, false)?.text).toBe(
      "Libby couldn't finish this session, so it has no transcript.",
    );
    expect(transcriptNote({ status: "failed", waitingFor: null }, false)?.text).not.toMatch(
      PROMISES,
    );
    // Beside the failure panel, which already says so.
    expect(transcriptNote({ status: "failed", waitingFor: null }, false, true)?.text).toBe(
      "This session has no transcript.",
    );
  });
});

describe("transcriptNote during a regeneration", () => {
  it("follows a re-transcription and says the finished transcript stays", () => {
    expect(
      transcriptNote({ status: "done", waitingFor: null, step: "transcribing" }, true),
    ).toEqual({
      text: "Libby is re-transcribing this session. This transcript stays here until the new one is ready.",
      listening: false,
    });
    expect(
      transcriptNote({ status: "done", waitingFor: null, step: "transcribing" }, false)?.text,
    ).toBe("Libby is re-transcribing this session now.");
  });

  it("says a held re-transcription picks back up, and the old transcript stays", () => {
    expect(
      transcriptNote(
        { status: "done", waitingFor: "transcription_unreachable", step: "transcribing" },
        true,
      )?.text,
    ).toBe(
      "Libby will finish the new transcript once transcription picks back up. This one stays here until then.",
    );
  });

  it("adds nothing while only the recap is rewritten", () => {
    expect(
      transcriptNote({ status: "done", waitingFor: null, step: "summarizing" }, true),
    ).toBeNull();
    expect(
      transcriptNote(
        { status: "done", waitingFor: "recaps_unreachable", step: "summarizing" },
        true,
      ),
    ).toBeNull();
    expect(
      transcriptNote({ status: "done", waitingFor: null, step: "summarizing" }, false)?.text,
    ).toBe("This session has no transcript.");
  });
});

describe("regenerationBanner", () => {
  it("shows nothing without a regeneration", () => {
    expect(regenerationBanner(null, null)).toBeNull();
    expect(regenerationBanner(null, "recaps_no_model")).toBeNull();
  });

  it("says what Libby is redoing and that the current results stay", () => {
    expect(regenerationBanner({ step: "summarizing" }, null)).toEqual({
      held: false,
      label: "Rewriting the recap",
      note: "Libby is rewriting the recap. The current one stays here until the new one is ready.",
    });
    expect(regenerationBanner({ step: "transcribing" }, null)).toEqual({
      held: false,
      label: "Re-transcribing",
      note: "Libby is re-transcribing this session. The current transcript and recap stay here until the new ones are ready.",
    });
  });

  it("gives a hold the same reason as the rest of the site, for the run's step", () => {
    expect(regenerationBanner({ step: "summarizing" }, "recaps_unreachable")).toEqual({
      held: true,
      label: "On hold",
      note: `${sessionWaitNotice("recaps_unreachable", "summarizing")} The current recap stays here meanwhile.`,
    });
    expect(regenerationBanner({ step: "transcribing" }, "transcription_no_model")).toEqual({
      held: true,
      label: "On hold",
      note: `${sessionWaitNotice("transcription_no_model", "transcribing")} The current transcript and recap stay here meanwhile.`,
    });
  });

  it("promises no time", () => {
    for (const step of ["transcribing", "summarizing"] as const) {
      for (const reason of [null, ...AI_WAIT_REASONS]) {
        expect(regenerationBanner({ step }, reason)?.note).not.toMatch(/minute|hour|day|few/i);
      }
    }
  });
});

describe("worldRetryBlockedMessage", () => {
  it("is true to a done session that is being regenerated", () => {
    expect(worldRetryBlockedMessage({ status: "done", regeneration: { kind: "inference" } })).toBe(
      "Libby is regenerating this session. If the world update is still failed once that finishes, use Run again in the session menu.",
    );
    // A later session's update may be applied before the regeneration ends.
    expect(
      worldRetryBlockedMessage(
        { status: "done", regeneration: { kind: "inference" } },
        "later-pending",
      ),
    ).toBe(
      "Libby is regenerating this session. If the world update is still failed once that finishes, use Run again in the session menu.",
    );
  });

  it("says Libby adds a regenerated session itself while nothing later is in the world", () => {
    expect(
      worldRetryBlockedMessage(
        { status: "done", regeneration: { kind: "inference" } },
        "available",
      ),
    ).toBe("Libby will add this session to the world once the regeneration finishes.");
  });

  it("only promises a re-transcription's world update if she hears speech", () => {
    expect(
      worldRetryBlockedMessage(
        { status: "done", regeneration: { kind: "retranscription" } },
        "available",
      ),
    ).toBe(
      "Libby will add this session to the world once the re-transcription finishes, if she hears any speech. If she hears none, the world update stays failed.",
    );
  });

  it("says a later session in the world keeps this one out, with no retry promised", () => {
    for (const kind of ["inference", "retranscription"] as const) {
      const message = worldRetryBlockedMessage(
        { status: "done", regeneration: { kind } },
        "later-sessions",
      );
      expect(message).toBe(
        "A later session is already in the world, and Libby adds sessions in order, so she can't add this one any more.",
      );
      expect(message).not.toMatch(/retry|will add/i);
    }
  });

  it("doesn't promise a failed session will be finished", () => {
    expect(worldRetryBlockedMessage({ status: "failed", regeneration: null })).toBe(
      "Libby couldn't finish this session, so she can't add it to the world.",
    );
    expect(worldRetryBlockedMessage({ status: "summarizing", regeneration: null })).toBe(
      "Libby has to finish this session before she can add it to the world.",
    );
  });
});

describe("leftOutNote", () => {
  it("says a recap or record may still hold what a voice left out since said", () => {
    expect(leftOutNote("recap", 0)).toBeNull();
    expect(leftOutNote("recap", 1)).toBe(
      "Libby wrote this recap before a voice was left out in Who's who, so it may still contain what that person said.",
    );
    expect(leftOutNote("record", 2)).toBe(
      "Libby wrote this record before some voices were left out in Who's who, so it may still contain what those people said.",
    );
  });

  it("says so once she couldn't finish rewriting it, with other names if they changed too", () => {
    expect(leftOutNote("recap", 1, { renamed: false })).toBe(
      "Libby wrote this recap before a voice was left out in Who's who, so it may still contain what that person said. She couldn't finish rewriting it and is looking into it.",
    );
    expect(leftOutNote("recap", 1, { renamed: true })).toBe(
      "Libby wrote this recap before a voice was left out and other names changed in Who's who, so it may still contain what that person said and use the earlier names. She couldn't finish rewriting it and is looking into it.",
    );
    expect(leftOutNote("recap", 2, { renamed: true })).toBe(
      "Libby wrote this recap before some voices were left out and other names changed in Who's who, so it may still contain what those people said and use the earlier names. She couldn't finish rewriting it and is looking into it.",
    );
  });
});

describe("safeNote", () => {
  const transcriptOnly = { hasRecap: false, hasTranscript: true };
  const nothing = { hasRecap: false, hasTranscript: false };

  it("names only what the session has", () => {
    expect(safeNote([KEPT], "Its")).toBe(" Its recap and transcript are safe.");
    expect(safeNote([transcriptOnly], "This session's")).toBe(
      " This session's transcript is safe.",
    );
    expect(safeNote([{ hasRecap: true, hasTranscript: false }], "Its")).toBe(" Its recap is safe.");
    expect(safeNote([nothing], "Its")).toBe("");
  });

  it("names of several only what each of them has", () => {
    expect(safeNote([KEPT, KEPT], "Its")).toBe(" Their recaps and transcripts are safe.");
    expect(safeNote([KEPT, transcriptOnly], "Its")).toBe(" Their transcripts are safe.");
    expect(safeNote([KEPT, nothing], "Its")).toBe("");
  });

  it("ends every text about a world update", () => {
    for (const text of [worldUpdateFailedText, worldTooLateText, worldStalledNote]) {
      expect(text(KEPT)).toMatch(/\. This session's recap and transcript are safe\.$/);
      expect(text(transcriptOnly)).toMatch(/\. This session's transcript is safe\.$/);
      expect(text(nothing)).not.toMatch(/safe/);
    }
    expect(worldPassedMessage(nothing)).toMatch(/can't add this one any more\.$/);
  });
});

describe("failedWorldNote", () => {
  const plain = worldUpdateFailedText(KEPT);

  it("says Libby will try again after a recap rewrite while nothing later is in the world", () => {
    expect(failedWorldNote({ kind: "inference" }, "available", KEPT)).toBe(
      "Libby couldn't add this session to the world. Libby will try again once she finishes rewriting the recap.",
    );
  });

  it("otherwise says Libby is aware of it and the recap and transcript are safe", () => {
    expect(plain).toBe(
      "Libby couldn't add this session to the world. Libby is aware of this and looking into it. This session's recap and transcript are safe.",
    );
    // Libby owns it: no time promised, no retry offered, nobody said to be told.
    expect(plain).not.toMatch(/soon|once|retry|try again|admin|team|notif|told/i);
    expect(failedWorldNote(null, null, KEPT)).toBe(plain);
    expect(failedWorldNote({ kind: "inference" }, "later-sessions", KEPT)).toBe(plain);
    expect(failedWorldNote({ kind: "inference" }, "later-pending", KEPT)).toBe(plain);
    // A re-transcription that hears nothing writes no ledger.
    expect(failedWorldNote({ kind: "retranscription" }, "available", KEPT)).toBe(plain);
  });

  it("never mentions anyone but Libby", () => {
    for (const after of ["available", "later-sessions", "later-pending", null] as const) {
      expect(failedWorldNote({ kind: "inference" }, after, KEPT)).not.toMatch(
        /admin|team|notified|retry/i,
      );
    }
  });
});

describe("failedRegenerationNote", () => {
  it("says what Libby couldn't redo, that the old results stand, and how to regenerate", () => {
    expect(failedRegenerationNote("inference").text).toBe(
      "Libby couldn't finish rewriting this session's recap and is looking into it. The recap, transcript and world changes here are the ones from before. You can regenerate it from the session menu.",
    );
    // The lines of a voice left out since are hidden from the transcript already.
    expect(failedRegenerationNote("inference", { leftOut: true }).text).toBe(
      "Libby couldn't finish rewriting this session's recap and is looking into it. The recap and world changes here are the ones from before. You can regenerate it from the session menu.",
    );
    expect(failedRegenerationNote("retranscription").text).toMatch(
      /^Libby couldn't finish re-transcribing this session and is looking into it\./,
    );
    expect(failedRegenerationNote("inference").title).toBe("Not regenerated.");
  });

  it("speaks of no earlier results without a recap", () => {
    expect(failedRegenerationNote("inference", { hasRecap: false })).toEqual({
      title: "No recap.",
      text: "Libby couldn't finish writing this session's recap and is looking into it. You can run it again from the session menu.",
    });
    expect(failedRegenerationNote("retranscription", { hasRecap: false })).toEqual({
      title: "Not regenerated.",
      text: "Libby couldn't finish re-transcribing this session and is looking into it. You can run it again from the session menu.",
    });
  });
});

describe("sessionTitle", () => {
  const startedAt = "2026-12-20T01:30:00Z"; // Dec 19, 11:00 p.m. in St. John's

  it("keeps a session's own title", () => {
    expect(sessionTitle({ title: "The Long Night", number: 3, startedAt }, "UTC")).toBe(
      "The Long Night",
    );
  });

  it("dates an untitled session by the reader's calendar day", () => {
    expect(sessionTitle({ title: null, number: 3, startedAt }, "UTC")).toBe("Session 3 · Dec 20");
    expect(sessionTitle({ title: null, number: 3, startedAt }, "America/St_Johns")).toBe(
      "Session 3 · Dec 19",
    );
    expect(sessionTitle({ title: null, startedAt }, "America/St_Johns")).toBe("Dec 19");
  });
});

describe("a hold for the storage", () => {
  const waitingFor = "storage_unreachable" as const;

  it("says nothing is lost and that Libby carries on by herself", () => {
    for (const status of ["recording", "detecting", "transcribing", "summarizing"] as const) {
      expect(sessionWaitNotice(waitingFor, status)).toBe(
        "Libby can't get to her stored recordings and transcripts right now. She'll keep trying and pick this back up as soon as she can.",
      );
      expect(sessionWaitSummary(waitingFor, status)).toBe(
        "Libby is waiting to get to her stored recordings",
      );
    }
    expect(sessionWaitNotice(waitingFor, "done")).toBe(
      "Libby can't get to this session's notes right now. She'll keep trying and add the session to the world as soon as she can.",
    );
    expect(sessionWaitSummary(waitingFor, "done")).toBe(
      "Libby is waiting to get to this session's notes",
    );
  });

  it("never says Libby is listening or transcribing meanwhile", () => {
    const note = {
      text: "Libby will add the transcript once she can get to the recording again.",
      listening: false,
    };
    for (const status of ["recording", "closing", "transcribing", "summarizing"] as const) {
      expect(transcriptNote({ status, waitingFor }, false)).toEqual(note);
      expect(transcriptNote({ status, waitingFor }, true)).toBeNull();
    }
    const regeneration = { status: "done" as const, waitingFor };
    expect(transcriptNote({ ...regeneration, step: "transcribing" }, false)).toEqual(note);
    expect(transcriptNote({ ...regeneration, step: "transcribing" }, true)).toBeNull();
    // The world update waits, or the recap's rewrite: the transcript is done.
    expect(transcriptNote(regeneration, true)).toBeNull();
    expect(transcriptNote({ ...regeneration, step: "summarizing" }, true)).toBeNull();
  });
});

// Libby is "she": "it" in these texts is always the session or a service.
describe("what Libby waits for", () => {
  it("is hers", () => {
    expect(sessionWaitNotice("transcription_unsupported", "transcribing")).toMatch(
      /as soon as she has one that can\.$/,
    );
    expect(sessionWaitNotice("diarization_unsupported", "transcribing")).toMatch(
      /as soon as she has one that does\.$/,
    );
    for (const reason of AI_WAIT_REASONS) {
      for (const status of ["transcribing", "done"] as const) {
        expect(sessionWaitSummary(reason, status)).not.toMatch(/\bits?\b/);
      }
    }
  });
});

describe("sessionWaitSummary", () => {
  it("gives a short list line in Libby's voice for every wait", () => {
    for (const reason of AI_WAIT_REASONS) {
      const line = sessionWaitSummary(reason, "transcribing");
      expect(line).toMatch(/^Libby is waiting on /);
      expect(line).not.toMatch(/admin|contact|notified|retry|try again|Libby team/i);
    }
    expect(sessionWaitSummary("recaps_no_model", "done")).toContain("world");
    expect(sessionWaitSummary("recaps_busy", "summarizing")).toBe(
      "Libby is waiting on her busy or slow AI service",
    );
    expect(sessionWaitSummary("transcription_unreachable", "transcribing")).toBe(
      "Libby is waiting on the transcription service to answer",
    );
    expect(sessionWaitSummary("recaps_unreachable", "summarizing")).toBe(
      "Libby is waiting on the service that writes recaps to answer",
    );
    expect(sessionWaitSummary("recaps_unreachable", "done")).toContain("world");
  });
});

// A session Libby stopped partway through: /admin/failures lists its run as
// stuck, and nothing picks it back up by itself.
describe("a stalled session", () => {
  const notes = {
    detecting:
      "Libby stopped partway through finding who is speaking in this session. Libby is aware of this and looking into it.",
    closing:
      "Libby stopped partway through transcribing this session. Libby is aware of this and looking into it.",
    transcribing:
      "Libby stopped partway through transcribing this session. Libby is aware of this and looking into it.",
    summarizing:
      "Libby stopped partway through writing this session's recap. Libby is aware of this and looking into it.",
  } as const;

  it.each(Object.entries(notes))(
    "says Libby stopped while %s, and is looking into it",
    (step, note) => {
      expect(
        sessionState({ status: step as keyof typeof notes, waitingFor: null, stalled: true }),
      ).toEqual({
        phase: "stalled",
        label: "Stalled",
        note,
        holdNotice: null,
        worldStallNotice: null,
      });
    },
  );

  it("beats a hold, which nothing will pick back up", () => {
    expect(
      sessionState({ status: "transcribing", waitingFor: "transcription_no_model", stalled: true })
        .phase,
    ).toBe("stalled");
  });

  it("never promises Libby picks it back up, or a time", () => {
    for (const note of Object.values(notes)) {
      expect(note).not.toMatch(/pick|back up|soon|minute|hour|retry|try again|notif/i);
    }
  });

  it("goes back to its step once the run moves", () => {
    expect(
      sessionState({ status: "transcribing", waitingFor: null, stalled: false }),
    ).toMatchObject({ phase: "processing", label: "Transcribing" });
  });

  it("leaves failed and finished sessions as they are", () => {
    expect(sessionState({ status: "failed", waitingFor: null, stalled: true }).phase).toBe(
      "failed",
    );
    expect(sessionState({ status: "done", waitingFor: null, stalled: true }).phase).toBe("done");
  });

  it("says Libby stopped hearing a stalled recording, and is looking into it", () => {
    expect(
      sessionState({ status: "recording", waitingFor: "transcription_busy", stalled: true }),
    ).toEqual({
      phase: "stalled",
      label: "Stalled",
      note: "Libby stopped hearing from this recording partway through. Libby is aware of this and looking into it.",
      holdNotice: null,
      worldStallNotice: null,
    });
    expect(STALLED_RECORDING_NOTE).not.toMatch(
      /pick|back up|soon|minute|hour|retry|try again|notif/i,
    );
  });

  it("stops listening for a stalled recording, and goes back to recording once it moves", () => {
    const input = { status: "recording", waitingFor: null, stalled: true } as const;
    expect(transcriptNote(input, false)).toEqual({
      text: "This session has no transcript yet.",
      listening: false,
    });
    expect(transcriptNote(input, true)).toBeNull();
    expect(sessionState({ ...input, stalled: false })).toMatchObject({
      phase: "recording",
      label: "Recording",
    });
    expect(transcriptNote({ ...input, stalled: false }, true)?.listening).toBe(true);
  });

  it("says the transcript has none yet, and nothing under lines", () => {
    const input = { status: "transcribing", waitingFor: null, stalled: true } as const;
    expect(transcriptNote(input, false)).toEqual({
      text: "This session has no transcript yet.",
      listening: false,
    });
    expect(transcriptNote(input, true)).toBeNull();
    expect(
      transcriptNote({ status: "detecting", waitingFor: null, stalled: true }, false)?.text,
    ).toBe("This session has no transcript yet.");
  });

  it("keeps the recap tab's own words", () => {
    expect(recapEmptyText("transcribing")).toBe("Libby hasn't written the recap yet.");
  });

  it("says a stalled re-transcription keeps what was there before", () => {
    expect(regenerationBanner({ step: "transcribing" }, null, true)).toEqual({
      held: true,
      label: "Stalled",
      note: "Libby stopped partway through re-transcribing this session and is looking into it. The transcript and recap here are the ones from before.",
    });
  });

  it("says a stalled recap rewrite keeps the recap from before", () => {
    expect(regenerationBanner({ step: "summarizing" }, "recaps_busy", true)).toEqual({
      held: true,
      label: "Stalled",
      note: "Libby stopped partway through rewriting this session's recap and is looking into it. The recap here is the one from before.",
    });
    expect(
      transcriptNote(
        { status: "done", step: "summarizing", waitingFor: null, stalled: true },
        true,
      ),
    ).toBeNull();
  });

  it("is summed up on the campaign list as Libby looking into it", () => {
    expect(STALLED_SUMMARY).toBe("Libby is looking into it");
  });
});

describe("the transcript find bar's hint", () => {
  it("promises new matches only while lines are still coming", () => {
    expect(findHint({ live: true, stopped: false, timeline: false })).toBe(
      "Searches the whole session so far. New matches are highlighted as they arrive.",
    );
    expect(findHint({ live: true, stopped: true, timeline: false })).toBe(
      "Searches the whole session so far.",
    );
  });

  it("mentions the timeline on a finished transcript that has one", () => {
    expect(findHint({ live: false, stopped: false, timeline: true })).toBe(
      "Searches the whole session. Matches also show on the timeline.",
    );
    expect(findHint({ live: false, stopped: false, timeline: false })).toBe(
      "Searches the whole session.",
    );
  });
});

describe("a room recording's steps panel", () => {
  it("shows the step Libby is on as in progress", () => {
    expect(roomStepRow("detecting", false)).toEqual({
      stopped: false,
      marker: "◐",
      text: "Finding who is speaking",
      bar: null,
    });
    expect(roomStepRow("transcribing", false, { transcribed: 3, turns: 12 })).toEqual({
      stopped: false,
      marker: "◐",
      text: "Transcribing · 3 of 12 turns",
      bar: 0.25,
    });
    expect(roomStepRow("summarizing", false)).toEqual({
      stopped: false,
      marker: "◐",
      text: "Writing the recap and world updates",
      bar: null,
    });
  });

  it("names a stalled session's step, then says it stopped partway, with no ◐ and no bar", () => {
    expect(roomStepRow("detecting", true)).toEqual({
      stopped: true,
      marker: "■",
      text: "Finding who is speaking stopped partway",
      bar: null,
    });
    expect(roomStepRow("transcribing", true, { transcribed: 1204, turns: 1890 })).toEqual({
      stopped: true,
      marker: "■",
      text: "Transcription stopped partway · 1,204 of 1,890 turns",
      bar: null,
    });
    expect(roomStepRow("summarizing", true)).toEqual({
      stopped: true,
      marker: "■",
      text: "Recap and world updates stopped partway",
      bar: null,
    });
  });
});
