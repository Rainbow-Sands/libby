import { error, fail, redirect } from "@sveltejs/kit";
import {
  canContinueFromClips,
  canFinishWithGaps,
  canManageCampaign,
  correctLedgerSpelling,
  correctSessionWorldChangesSpelling,
  correctSpellings,
  countFailedTranscriptions,
  countKeptTexts,
  countUnsplitTracks,
  getFailedSessionClips,
  countSessionWorldChanges,
  getAudioKept,
  getCampaignAccess,
  getCampaignDmState,
  getCampaignMeta,
  getFailedRegeneration,
  getLatestRunError,
  getSessionDeletionPlan,
  getRoomProgress,
  getSessionDetail,
  getSessionRecapLinks,
  getSessionWorldChanges,
  getClipFailures,
  getSilentRecordings,
  getTranscriptGapSummary,
  getUnusedClips,
  getWorldSummary,
  getWorldUpdateAfterRegeneration,
  getWorldUpdateRetry,
  isAdmin,
  listCampaignRoster,
  listSpellingFixes,
  openProposedRenames,
  SessionDeletionError,
  type KeptResults,
  type SessionDetail,
} from "@rainbot/db";
import {
  findMissedAudio,
  requestFailedTranscriptionRetry,
  requestInferenceRegeneration,
  requestTranscriptRegeneration,
  requestWorldUpdateRetry,
} from "@rainbot/worker";
import { loadDetailedRecordArtifact, loadSessionLedgerArtifact } from "@rainbot/storage";
import { silentRecordingsAdvice } from "$lib/silent-recordings";
import { ifNoneWorks, unsplitTracksConfirm } from "$lib/transcript-gaps";
import { requireCampaignManager } from "$lib/server/campaign-access";
import {
  describeSessionFailure,
  nothingSaved,
  recordingsUnread,
  AUDIO_MISSING_REFUSAL,
  transcriptLostRefusal,
  audioStillGoneRefusal,
  roomRecordingRefusal,
  type SessionFailureContext,
} from "$lib/server/session-failure";
import { toWorldLinkPages } from "$lib/server/world";
import {
  failedWorldNote,
  worldPassedMessage,
  worldNotesWithheldMessage,
  worldRetryBlockedMessage,
  worldTooLateText,
} from "$lib/sessions";
import { deleteSessionAndObjects } from "$lib/server/session-deletion";
import { billingWaitLink, whyDmWaits } from "$lib/billing";
import { campaignStanding } from "$lib/server/campaign-standing";
import type { Actions, PageServerLoad } from "./$types";

function recapExcerpt(recap: string | null): string {
  if (!recap) return "A tabletop adventure recorded and remembered by Libby.";

  const plainText = recap
    .replace(/\[([^\]]+)]\([^)]+\)/g, "$1")
    .replace(/[*_~`>#-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (plainText.length <= 280) return plainText;
  return `${plainText.slice(0, 279).trimEnd()}…`;
}

// What of the session the notes about its world update may call safe.
function keptOf(session: SessionDetail): KeptResults {
  return {
    hasRecap: Boolean(session.recap ?? session.recapSections),
    hasTranscript: session.transcriptHasLines,
  };
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  // Each tab is its own load, so only the open tab's data is read. Everything
  // that does not depend on the session row loads alongside it; nothing is
  // returned unless the session and access checks pass.
  const user = locals.user;
  const tab = url.searchParams.get("tab");
  const recordTab = tab === "record" || tab === "summary";
  const recapTab = tab !== "transcript" && tab !== "world" && !recordTab;
  // Stored ledgers and world change records keep the spellings they were
  // written with; spelling fixes from hand edits apply as they are shown.
  const [
    session,
    access,
    meta,
    worldPages,
    recapLinks,
    storedWorldChanges,
    worldChangeCount,
    spelling,
    currentWorld,
    roster,
  ] = await Promise.all([
    getSessionDetail(params.sessionId),
    user ? getCampaignAccess(params.id, user.id) : null,
    user ? getCampaignMeta(params.id) : null,
    // Only the recap and record tabs link names to pages.
    user && (recapTab || recordTab)
      ? getWorldSummary(params.id, { throughSession: params.sessionId })
      : [],
    user && recapTab ? getSessionRecapLinks(params.sessionId) : [],
    user && tab === "world" ? getSessionWorldChanges(params.sessionId) : null,
    user ? countSessionWorldChanges(params.sessionId) : null,
    user && (recordTab || tab === "world") ? listSpellingFixes(params.id) : [],
    // Renames a session proposed are shown only while the world still needs
    // them.
    user && tab === "world" ? getWorldSummary(params.id) : [],
    // For the speakers' colours in the recap and the transcript.
    user ? listCampaignRoster(params.id) : [],
  ]);
  const worldChanges = storedWorldChanges && {
    ...correctSessionWorldChangesSpelling(storedWorldChanges, spelling),
    proposedRenames: openProposedRenames(
      storedWorldChanges.report?.proposedRenames,
      currentWorld,
      spelling,
    ),
  };
  if (!session || session.campaignId !== params.id) {
    throw error(404, "Session not found.");
  }

  const preview = {
    title: session.title ?? "Session recap",
    description: recapExcerpt(session.recap),
  };

  if (!user || !access) {
    return {
      session: {
        id: session.id,
        campaignId: session.campaignId,
        title: session.title,
        status: session.status,
        startedAt: session.startedAt,
        recap: null,
        recapSections: null,
        waitingFor: null,
        stalled: false,
        worldStalled: false,
        recordingDoubt: session.recordingDoubt,
        audioKept: null,
        regeneration: null,
        recapNamesBehind: false,
        recapLeftOut: 0,
        recordLeftOut: 0,
        worldLeftOut: 0,
        recapRenamed: false,
        notesWithheld: false,
        everyoneLeftOut: false,
        laterInWorld: false,
      },
      world: null,
      recapLinks: [],
      roster: [],
      worldChanges: null,
      worldChangeCount: null,
      hasRecord: false,
      ledger: null,
      detailedRecord: null,
      hasTranscript: Boolean(session.transcriptArtifact),
      canViewDetails: false,
      canRegenerate: false,
      nothingToRecap: false,
      canDelete: false,
      deletionPlan: null,
      failedTranscriptions: 0,
      unsplitTracks: false,
      unsplitTracksConfirm: "",
      finishWithGaps: false,
      continueFromClips: false,
      keptTexts: null,
      canRetryWorldUpdate: false,
      failedWorldNote: "",
      kept: { hasRecap: false, hasTranscript: false },
      worldRetryNote: null,
      failedRegeneration: null,
      transcriptGaps: null,
      silentRecordings: null,
      silentAdvice: null,
      unusedClips: null,
      roomProgress: null,
      billingLink: null,
      billingAdmin: null,
      preview,
    };
  }
  if (!access.canAccess) throw error(403, "You cannot view this campaign.");
  // Retrying and regenerating are for site admins only. A campaign's DM and
  // players see the same failure panel: the reason and what happens next.
  const canRegenerate = access.isAdmin;

  // The transcript tab loads its lines itself, a page at a time.
  // The record tab reads the session ledger, or the markdown detailed record
  // that sessions processed before the ledger existed still carry.
  // A finished session can still be missing clips that failed; they are gaps
  // in its transcript, and admins can retry those whose audio was saved.
  const failed = session.status === "failed";
  const finished = session.status === "done" || failed;
  // The campaign's DM and application admins can delete a session; players cannot.
  const canDelete =
    meta != null &&
    user != null &&
    canManageCampaign(meta, { id: user.id, isAdmin: access.isAdmin });
  const [
    failedTranscriptions,
    clipFailures,
    failedClips,
    worldUpdateRetry,
    finishWithGaps,
    continueFromClips,
    keptTexts,
    unsplitTracks,
    failedRegeneration,
    runError,
    audioKept,
    transcriptGaps,
    unusedClips,
    ledger,
    detailedRecord,
    worldAfterRegeneration,
    deletionPlan,
    roomProgress,
    silentRecordings,
    billing,
  ] = await Promise.all([
    canRegenerate && finished ? countFailedTranscriptions(session.id) : 0,
    // For everyone who can view a failed session: its failure reason says
    // when the audio wasn't saved.
    failed ? getClipFailures(session.id) : null,
    failed ? getFailedSessionClips(session.id) : null,
    // A failed world update can go back in the chain while nothing later
    // has been applied.
    access.isAdmin && session.status === "done" ? getWorldUpdateRetry(session.id) : null,
    // A session failed only by lost audio, from before lost audio was a gap.
    canRegenerate && failed ? canFinishWithGaps(session.id) : false,
    // A session that failed after transcribing needn't be transcribed again.
    canRegenerate && failed ? canContinueFromClips(session.id) : false,
    // Clips whose text is from before the last transcription.
    access.isAdmin && session.status === "done" && !session.regeneration
      ? countKeptTexts(session.id)
      : null,
    // Players' tracks that never became clips: Run again cuts them.
    canRegenerate && failed ? countUnsplitTracks(session.id) : 0,
    // A failed regeneration leaves the session done with its old results.
    access.isAdmin && session.status === "done" ? getFailedRegeneration(session.id) : null,
    failed ? getLatestRunError(session.id) : null,
    // For what admins read about running it again.
    canRegenerate && failed ? getAudioKept(session.id) : null,
    // Also while a run is under way: they stay gaps until it publishes.
    session.status === "done" ? getTranscriptGapSummary(session.id) : null,
    finished ? getUnusedClips(session.id) : null,
    recordTab && session.ledgerArtifact ? loadSessionLedgerArtifact(session.ledgerArtifact) : null,
    recordTab && !session.ledgerArtifact && session.detailedRecordArtifact
      ? loadDetailedRecordArtifact(session.detailedRecordArtifact)
      : null,
    // Whether the regeneration will put a failed world update back itself.
    session.status === "done" && session.regeneration && worldChanges?.status === "failed"
      ? getWorldUpdateAfterRegeneration(session.id)
      : null,
    canDelete ? getSessionDeletionPlan(params.id, session.id) : null,
    getRoomProgress(session.id),
    getSilentRecordings(session.id),
    // Where to end a wait for billing, for a session that is waiting or may
    // start to while the page is open.
    session.waitingFor || !finished || session.regeneration
      ? getCampaignDmState(params.id).then(
          (state) => ({
            link: billingWaitLink(
              campaignStanding(state, { userId: user.id, isMember: access.isMember }),
              params.id,
            ),
            // Site admins can end the wait themselves, so they read why.
            admin:
              access.isAdmin && state.pausedFor
                ? {
                    why: whyDmWaits(state.pausedFor, state.dm?.username ?? null),
                    dmName: state.dm?.username ?? null,
                  }
                : null,
          }),
          (cause: unknown) => {
            console.error(`Could not read billing for campaign ${params.id}:`, cause);
            return null;
          },
        )
      : null,
  ]);

  const silent = silentRecordings?.players.length ? silentRecordings : null;
  // To upload its recordings again, louder, someone must be able to upload to the
  // campaign, delete this session now, and have Libby work on the new one.
  const uploadAgain =
    silent && access.isMember && deletionPlan && !deletionPlan.refusal
      ? await getCampaignDmState(params.id).catch((cause: unknown) => {
          console.error(`Could not read billing for campaign ${params.id}:`, cause);
          return null;
        })
      : null;

  const kept = keptOf(session);
  // A later session may have got in between the two reads.
  const worldTooLate = worldChanges?.tooLate || worldAfterRegeneration === "later-sessions";

  // Why a failed session failed, in plain words for everyone who can view
  // it; what to fix and the raw error only for admins.
  const failure =
    clipFailures && failedClips
      ? sessionFailure(
          runError,
          { ...clipFailures, ...kept, audioKept, clips: failedClips },
          canRegenerate,
        )
      : null;

  return {
    session,
    world: {
      campaignId: session.campaignId,
      asOf: session.id,
      pages: toWorldLinkPages(worldPages),
    },
    recapLinks,
    roster,
    worldChanges,
    worldChangeCount,
    hasRecord: Boolean(session.ledgerArtifact ?? session.detailedRecordArtifact),
    ledger: ledger && correctLedgerSpelling(ledger, spelling),
    detailedRecord: detailedRecord && correctSpellings(detailedRecord, spelling).text,
    hasTranscript: Boolean(session.transcriptArtifact),
    canViewDetails: true,
    canRegenerate,
    nothingToRecap: session.nothingToRecap,
    // A failure running again can't fix offers no re-transcription. With a
    // player's track still uncut, there is only the failure's Run again.
    canRegenerateTranscript: canRegenerate && failure?.recoverable !== false && unsplitTracks === 0,
    canDelete,
    deletionPlan,
    // A failure running again can't fix offers no clip retry either.
    failedTranscriptions:
      canRegenerate && failure?.recoverable !== false ? failedTranscriptions : 0,
    finishWithGaps,
    continueFromClips,
    keptTexts,
    unsplitTracks: unsplitTracks > 0,
    // Only a failed session, which never finished, offers this here: all of its
    // words are still to be written up.
    unsplitTracksConfirm: unsplitTracksConfirm(
      unsplitTracks,
      clipFailures ?? { goneTracks: [], breakingTracks: [] },
      clipFailures ? ifNoneWorks(false, clipFailures, false) : null,
      kept.hasRecap,
      failedClips?.transcribed === 0 ? failedClips.silent : 0,
    ),
    canRetryWorldUpdate: worldUpdateRetry === "available",
    failedWorldNote: worldTooLate
      ? worldTooLateText(kept)
      : failedWorldNote(session.regeneration, worldAfterRegeneration, kept),
    kept,
    // The note above it already says a session the world passed can't be added.
    worldRetryNote:
      access.isAdmin && !worldTooLate && session.regeneration && worldChanges?.status === "failed"
        ? worldRetryBlockedMessage(session, worldAfterRegeneration)
        : worldUpdateRetry === "notes-withheld"
          ? worldNotesWithheldMessage(kept)
          : null,
    failedRegeneration: failedRegeneration ? { kind: failedRegeneration.kind } : null,
    transcriptGaps:
      transcriptGaps &&
      transcriptGaps.clips +
        transcriptGaps.unread +
        transcriptGaps.breakingTracks +
        transcriptGaps.goneTracks.length >
        0
        ? transcriptGaps
        : null,
    unusedClips,
    silentRecordings: silent,
    silentAdvice:
      silent && uploadAgain?.canRun
        ? silentRecordingsAdvice(silent, { onTrial: uploadAgain.onTrial })
        : null,
    roomProgress,
    billingLink: billing?.link ?? null,
    billingAdmin: billing?.admin ?? null,
    failure,
    preview,
  };
};

function sessionFailure(runError: string | null, context: SessionFailureContext, admin: boolean) {
  const { fix, ...failure } = describeSessionFailure(runError, context);
  return { ...failure, fix: admin ? fix : null, detail: admin ? runError : null };
}

export const actions: Actions = {
  regenerate: async ({ params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to regenerate this session.");

    const [session, admin] = await Promise.all([
      getSessionDetail(params.sessionId),
      isAdmin(locals.user.id),
    ]);
    if (!session || session.campaignId !== params.id) {
      throw error(404, "Session not found.");
    }

    if (!admin) {
      throw error(403, "Only administrators can regenerate session inference.");
    }
    if (!session.transcriptArtifact || session.nothingToRecap) {
      return fail(409, { message: "This session has no transcript to regenerate from." });
    }
    if (
      session.regeneration ||
      ["recording", "closing", "transcribing", "summarizing"].includes(session.status)
    ) {
      return fail(409, { message: "This session is already being processed." });
    }

    try {
      await requestInferenceRegeneration(session.id);
    } catch (err) {
      if (err instanceof Error && err.message.includes("already being processed")) {
        return fail(409, { message: "Regeneration is already running for this session." });
      }
      throw err;
    }

    throw redirect(303, `/campaigns/${params.id}/sessions/${params.sessionId}?tab=recap`);
  },
  regenerateTranscript: async ({ params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to regenerate this transcript.");

    const [session, admin] = await Promise.all([
      getSessionDetail(params.sessionId),
      isAdmin(locals.user.id),
    ]);
    if (!session || session.campaignId !== params.id) {
      throw error(404, "Session not found.");
    }

    if (!admin) {
      throw error(403, "Only administrators can regenerate session transcripts.");
    }
    if (
      session.regeneration ||
      ["recording", "detecting", "closing", "transcribing", "summarizing"].includes(session.status)
    ) {
      return fail(409, { message: "This session is already being processed." });
    }
    const refusal =
      session.status === "failed"
        ? roomRecordingRefusal(await getLatestRunError(session.id))
        : null;
    if (refusal) return fail(409, { message: refusal });
    const gone = session.status === "failed" && (await findMissedAudio(session.id));
    if (gone) return fail(409, { message: audioStillGoneRefusal(gone) });
    if (session.status === "failed") {
      const clips = await getFailedSessionClips(session.id);
      if (clips.unread > 0 && nothingSaved(clips)) {
        // The files are there, so this comes before "no saved audio" below.
        return fail(409, { message: recordingsUnread(clips).reason });
      }
    }

    try {
      const started = await requestTranscriptRegeneration(session.id, session.transcriptArtifact);
      if (started === "audio-missing") return fail(409, { message: AUDIO_MISSING_REFUSAL });
      if (started === "transcript-lost") {
        return fail(409, { message: transcriptLostRefusal(keptOf(session).hasRecap) });
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("already being processed")) {
        return fail(409, { message: "Regeneration is already running for this session." });
      }
      // Deleted while it was being started.
      if (err instanceof Error && err.message.endsWith("was not found")) {
        throw error(404, "Session not found.");
      }
      if (err instanceof Error && err.message.includes("no recorded audio metadata")) {
        return fail(409, {
          message: "Libby has no saved audio from this session to transcribe.",
        });
      }
      throw err;
    }

    throw redirect(303, `/campaigns/${params.id}/sessions/${params.sessionId}?tab=transcript`);
  },
  retryWorldUpdate: async ({ params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to retry this session's world update.");

    const [session, admin] = await Promise.all([
      getSessionDetail(params.sessionId),
      isAdmin(locals.user.id),
    ]);
    if (!session || session.campaignId !== params.id) {
      throw error(404, "Session not found.");
    }
    if (!admin) {
      throw error(403, "Only administrators can retry a world update.");
    }

    const result = await requestWorldUpdateRetry(session.id);
    switch (result.kind) {
      case "later-sessions":
        return fail(409, {
          message: worldPassedMessage(keptOf(session)),
        });
      case "notes-withheld":
        return fail(409, { message: worldNotesWithheldMessage(keptOf(session)) });
      case "session-unfinished":
        return fail(409, {
          message: worldRetryBlockedMessage(
            session,
            session.regeneration ? await getWorldUpdateAfterRegeneration(session.id) : null,
          ),
        });
      case "not-failed":
        return fail(409, { message: "This session's world update hasn't failed." });
      case "queued":
        throw redirect(303, `/campaigns/${params.id}/sessions/${params.sessionId}?tab=world`);
    }
  },
  retryFailedTranscriptions: async ({ params, locals }) => {
    if (!locals.user) throw error(401, "Please log in to retry failed transcriptions.");

    const [session, admin] = await Promise.all([
      getSessionDetail(params.sessionId),
      isAdmin(locals.user.id),
    ]);
    if (!session || session.campaignId !== params.id) {
      throw error(404, "Session not found.");
    }

    if (!admin) {
      throw error(403, "Only administrators can retry failed transcriptions.");
    }
    if (session.regeneration || (session.status !== "failed" && session.status !== "done")) {
      return fail(409, { message: "This session is still being processed." });
    }

    const gone = await findMissedAudio(session.id);
    if (gone) return fail(409, { message: audioStillGoneRefusal(gone) });

    try {
      await requestFailedTranscriptionRetry(session.id);
    } catch (err) {
      if (err instanceof Error && err.message.includes("already being processed")) {
        return fail(409, { message: "Regeneration is already running for this session." });
      }
      if (err instanceof Error && err.message.includes("waiting to be saved")) {
        return fail(409, { message: "Some clips are still waiting to be saved." });
      }
      if (err instanceof Error && err.message.includes("no failed transcriptions")) {
        return fail(409, { message: "This session has no failed transcriptions to retry." });
      }
      throw err;
    }

    throw redirect(303, `/campaigns/${params.id}/sessions/${params.sessionId}?tab=transcript`);
  },
  // Only the campaign's DM or an application admin, checked here rather than
  // trusted from the page. The form must carry the confirmation the dialog adds.
  delete: async ({ params, locals, request }) => {
    if (!locals.user) throw error(401, "Please log in to delete this session.");
    await requireCampaignManager(params.id, locals.user.id);

    const formData = await request.formData();
    if (formData.get("confirm") !== "delete") {
      return fail(400, { message: "Confirm that you want to delete this session." });
    }

    let deleted: { rolledBack: boolean };
    try {
      // The Ask Libby changes the dialog listed; if they no longer match what
      // deleting would undo, nothing is deleted and the dialog shows the new list.
      const confirmedEditIds = formData.getAll("edit").map(String);
      deleted = await deleteSessionAndObjects(
        params.id,
        params.sessionId,
        locals.user.id,
        confirmedEditIds,
      );
    } catch (err) {
      if (err instanceof SessionDeletionError) {
        if (err.status === 404) throw error(404, "Session not found.");
        return fail(err.status, { message: err.message });
      }
      throw err;
    }

    throw redirect(303, `/campaigns/${params.id}?deleted=${deleted.rolledBack ? "world" : "1"}`);
  },
};
