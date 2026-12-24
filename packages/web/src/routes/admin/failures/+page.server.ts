import { fail } from "@sveltejs/kit";
import {
  SESSION_PROBLEM_KINDS,
  getRecorderProblem,
  getSessionDetail,
  listAiAssignments,
  listAiBusy,
  listAiOutages,
  listAiSettingsWaits,
  listFailedWorldUpdates,
  listHandledWorldUpdates,
  listSessionProblems,
  listStorageOutages,
  listStoppedWork,
  listStuckWorldUpdates,
  listUndeletedClips,
  listUnusedClips,
  markSessionProblemHandled,
  markWorldHeadHandled,
  markWorldUpdateHandled,
  markUndeletedClipsHandled,
  markUnusedClipsHandled,
  maxHoldText,
  reopenSessionProblem,
  reopenWorldHead,
  reopenWorldUpdate,
  reopenUndeletedClips,
  reopenUnusedClips,
  restartStoppedWork,
  restartStuckRun,
  restartStuckWorldUpdate,
  stopLostRecording,
  type KeptResults,
  type SessionProblemKind,
} from "@rainbot/db";
import { audioBucketName, sharedBucketName } from "@rainbot/storage";
import { requestWorldUpdateRetry } from "@rainbot/worker";
import { requireAdmin, requireAdminPage } from "$lib/server/admin";
import { audioWarnings } from "$lib/server/audio-warnings";
import { describeAiBusy, describeAiOutages, describeAiSlow } from "$lib/server/ai-outages";
import {
  NO_OUTAGES,
  listedSessions,
  toFailureViews,
  toOutageViews,
  toStorageOutageView,
} from "$lib/server/session-problems";
import { listStuckUploads } from "$lib/server/keep-upload";
import { worldNotesWithheldMessage, worldPassedMessage } from "$lib/sessions";
import type { Actions, PageServerLoad } from "./$types";

const VIEWS = ["open", "handled", "all"] as const;
type View = (typeof VIEWS)[number];

export const load: PageServerLoad = async ({ locals, url }) => {
  await requireAdminPage(locals.user, url);
  const requested = url.searchParams.get("show");
  const view: View = VIEWS.includes(requested as View) ? (requested as View) : "open";
  const now = new Date();
  const [
    sessionProblems,
    waits,
    aiOutages,
    aiBusy,
    assignments,
    failedWorldUpdates,
    handledWorldUpdates,
    stuckWorldUpdates,
    unusedClips,
    storageOutages,
    recordingsFolder,
    stoppedWork,
    stuckUploads,
    audioSettings,
    undeletedClips,
  ] = await Promise.all([
    listSessionProblems(),
    listAiSettingsWaits(),
    listAiOutages(),
    listAiBusy(),
    listAiAssignments(),
    listFailedWorldUpdates(),
    listHandledWorldUpdates(),
    listStuckWorldUpdates(),
    listUnusedClips(),
    listStorageOutages(),
    getRecorderProblem("recordings-folder"),
    listStoppedWork(),
    listStuckUploads(now),
    audioWarnings(),
    listUndeletedClips(),
  ]);
  const maxHold = maxHoldText();
  const problems = toFailureViews(
    sessionProblems,
    waits,
    now,
    {
      failed: failedWorldUpdates,
      handled: handledWorldUpdates,
      stuck: stuckWorldUpdates,
    },
    maxHold,
    unusedClips,
    stoppedWork,
    undeletedClips,
  );
  // Outages, busy providers and slow ones are listed apart from the
  // problems, each provider and job counted once, the way the header's badge counts them
  // (countOpenSessionProblems). They clear themselves, so they are never
  // handled.
  const listed = listedSessions(sessionProblems, stuckWorldUpdates);
  const outages = toOutageViews(
    describeAiOutages(aiOutages, assignments, waits),
    sessionProblems,
    waits,
    now,
    describeAiBusy(aiBusy, assignments, waits, now),
    // A slow provider holding only sessions listed as failed or stuck holds
    // nothing on this page, as the badge counts it.
    describeAiSlow(
      assignments,
      waits.filter((wait) => !listed.has(wait.sessionId)),
      now,
    ),
    stuckWorldUpdates,
  );
  const storage = toStorageOutageView(
    storageOutages,
    sessionProblems,
    waits,
    now,
    stuckWorldUpdates,
    maxHold,
  );
  const { uploads } = stuckUploads;
  // The section about storage says it already, but only of this bucket and of
  // reading.
  const audioUnreadable = storageOutages.some(
    ({ bucket, operation }) => operation === "read" && bucket === audioBucketName(),
  );
  const uploadsError = audioUnreadable ? null : stuckUploads.error;
  const services =
    outages.outages.length +
    outages.busy.length +
    outages.slow.length +
    (storage ? 1 : 0) +
    (recordingsFolder ? 1 : 0) +
    uploads.length +
    (uploadsError ? 1 : 0);
  // Audio and artifacts in one bucket, or an AUDIO_KEEP_DAYS that needs a look:
  // warnings until the setting is changed, so they are never handled either.
  // The badge counts them too.
  const sharedBucket = sharedBucketName();
  const standing = services + audioSettings.length + (sharedBucket ? 1 : 0);
  const open = problems.filter((problem) => !problem.handledAt);
  const handled = problems.filter((problem) => problem.handledAt);
  return {
    view,
    counts: {
      open: open.length + standing,
      handled: handled.length,
      all: problems.length + standing,
    },
    problems: view === "open" ? open : view === "handled" ? handled : problems,
    outages: view === "handled" ? NO_OUTAGES : outages,
    storage: view === "handled" ? null : storage,
    recordingsFolder: view === "handled" ? null : recordingsFolder,
    audioWarnings: view === "handled" ? [] : audioSettings,
    sharedBucket: view === "handled" ? null : sharedBucket,
    uploads: view === "handled" ? [] : uploads,
    uploadsError: view === "handled" ? null : uploadsError,
  };
};

const CAMPAIGN_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const SESSION_ID = /^[\w-]{1,30}$/;

const SESSION_KINDS = ["world", "world-stuck", "unused", "undeleted"] as const;

type ProblemKey =
  | { kind: SessionProblemKind; runId: string }
  // A failed world update belongs to its session, not to a run, and so does a
  // world chain stopped at a session from before session notes, and clips the
  // bot couldn't use or can't delete.
  | { kind: (typeof SESSION_KINDS)[number]; sessionId: string };

function problemKey(formData: FormData): ProblemKey | null {
  const kind = formData.get("kind");
  const sessionKind = SESSION_KINDS.find((one) => one === kind);
  if (sessionKind) {
    const sessionId = String(formData.get("sessionId") ?? "");
    return SESSION_ID.test(sessionId) ? { kind: sessionKind, sessionId } : null;
  }
  const runId = String(formData.get("runId") ?? "");
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
  if (!SESSION_PROBLEM_KINDS.includes(kind as SessionProblemKind)) return null;
  return { runId, kind: kind as SessionProblemKind };
}

function keyOf(key: ProblemKey): string {
  return "sessionId" in key ? `${key.kind}:${key.sessionId}` : `${key.kind}:${key.runId}`;
}

// The run a stuck retry is for and the last progress the page showed, which
// the retry only acts on while it is still the run's newest change.
function stuckKey(formData: FormData): { runId: string; lastProgress: number } | null {
  const runId = String(formData.get("runId") ?? "");
  const lastProgress = Number(formData.get("lastProgress"));
  if (!/^[0-9a-f-]{36}$/i.test(runId)) return null;
  if (!Number.isFinite(lastProgress) || lastProgress <= 0) return null;
  return { runId, lastProgress };
}

const REWRITING_MESSAGE =
  "Libby is rewriting the recaps of that campaign's sessions from before session notes, oldest first, adding each to the world in turn.";
const MOVED_MESSAGE =
  "That session has moved on since this page loaded, so Libby left it alone. Reload to see where it is now.";

// Why a session a later one passed can't be added, with what of it is safe.
async function kept(sessionId: string): Promise<KeptResults> {
  const session = await getSessionDetail(sessionId);
  return {
    hasRecap: Boolean(session?.recap ?? session?.recapSections),
    hasTranscript: session?.transcriptHasLines ?? false,
  };
}

export const actions: Actions = {
  restartStuck: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const key = stuckKey(await request.formData());
    if (!key) return fail(400, { message: "That problem couldn't be found." });
    const result = await restartStuckRun(key.runId, key.lastProgress);
    if (result.kind === "moved") return fail(409, { message: MOVED_MESSAGE });
    if (result.kind === "live-job") {
      return fail(409, {
        message:
          "Libby still has a job queued or running for that session, so it wasn't queued again. If it stays stuck, the worker may not be running.",
      });
    }
    return { restarted: `stuck:${key.runId}`, message: "Libby picked that session up again." };
  },
  restartStuckWorld: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const formData = await request.formData();
    const sessionId = String(formData.get("sessionId") ?? "");
    const lastProgress = Number(formData.get("lastProgress"));
    if (!SESSION_ID.test(sessionId) || !Number.isFinite(lastProgress) || lastProgress <= 0) {
      return fail(400, { message: "That problem couldn't be found." });
    }
    const result = await restartStuckWorldUpdate(sessionId, lastProgress);
    switch (result.kind) {
      case "restarted":
        return {
          restarted: `world-stuck:${sessionId}`,
          message: "Libby picked that session's world update up again.",
        };
      case "backfill-started":
        return {
          restarted: `world-stuck:${sessionId}`,
          message: REWRITING_MESSAGE,
        };
      case "moved":
        return fail(409, { message: MOVED_MESSAGE });
      case "waiting":
        return fail(409, {
          message:
            "That campaign's world is waiting on another session first: one still being processed, or an earlier session Libby adds to the world before this one. It wasn't restarted.",
        });
      case "live-job":
        return fail(409, {
          message:
            "Libby still has a world job queued or running for that campaign, so it wasn't queued again. If it stays stuck, the worker may not be running.",
        });
      case "later-sessions":
        return fail(409, {
          message: worldPassedMessage(await kept(sessionId)),
        });
      case "session-unfinished":
        return fail(409, {
          message:
            "This session isn't finished: Libby is regenerating it, or it failed. A regeneration that finishes starts the world update again by itself.",
        });
    }
  },
  restartStoppedWork: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const formData = await request.formData();
    const campaignId = String(formData.get("campaignId") ?? "");
    const work = formData.get("work");
    if (!CAMPAIGN_ID.test(campaignId) || (work !== "links" && work !== "backfill")) {
      return fail(400, { message: "That problem couldn't be found." });
    }
    if (!(await restartStoppedWork(campaignId, work))) return fail(409, { message: MOVED_MESSAGE });
    return {
      restarted: `${work}-stopped:${campaignId}`,
      message:
        work === "links" ? "Libby is linking that campaign's recaps again." : REWRITING_MESSAGE,
    };
  },
  stopRecording: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const key = stuckKey(await request.formData());
    if (!key) return fail(400, { message: "That problem couldn't be found." });
    const result = await stopLostRecording(key.runId);
    if (result.kind === "moved") return fail(409, { message: MOVED_MESSAGE });
    if (result.kind === "still-recording") {
      return fail(409, {
        message:
          "Libby heard from that recording again (a new clip or a heartbeat from the Discord bot), so it may still be going. It was left running.",
      });
    }
    return {
      restarted: `stuck:${key.runId}`,
      message: "Libby stopped that recording and is writing it up from the saved clips.",
    };
  },
  handle: async ({ request, locals }) => {
    const userId = await requireAdmin(locals.user);
    const key = problemKey(await request.formData());
    if (!key) return fail(400, { message: "That problem couldn't be found." });
    if (!("sessionId" in key)) await markSessionProblemHandled(key.runId, key.kind, userId);
    else if (key.kind === "world") await markWorldUpdateHandled(key.sessionId, userId);
    else if (key.kind === "unused") await markUnusedClipsHandled(key.sessionId, userId);
    else if (key.kind === "undeleted") await markUndeletedClipsHandled(key.sessionId, userId);
    else await markWorldHeadHandled(key.sessionId, userId);
    return { handled: keyOf(key) };
  },
  reopen: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const key = problemKey(await request.formData());
    if (!key) return fail(400, { message: "That problem couldn't be found." });
    if (!("sessionId" in key)) await reopenSessionProblem(key.runId, key.kind);
    else if (key.kind === "world") await reopenWorldUpdate(key.sessionId);
    else if (key.kind === "unused") await reopenUnusedClips(key.sessionId);
    else if (key.kind === "undeleted") await reopenUndeletedClips(key.sessionId);
    else await reopenWorldHead(key.sessionId);
    return { reopened: keyOf(key) };
  },
  // The same retry as the session page's manage menu, answered here so the
  // admin stays on the list. Each refusal says why and what would fix it.
  retryWorldUpdate: async ({ request, locals }) => {
    await requireAdmin(locals.user);
    const sessionId = String((await request.formData()).get("sessionId") ?? "");
    if (!SESSION_ID.test(sessionId)) {
      return fail(400, { message: "That session couldn't be found." });
    }
    const result = await requestWorldUpdateRetry(sessionId);
    switch (result.kind) {
      case "queued":
        return {
          worldRetried: sessionId,
          message:
            "Libby put the world update back in line. It comes off this list now, and comes back if it fails again.",
        };
      case "later-sessions":
        return fail(409, {
          message: worldPassedMessage(await kept(sessionId)),
        });
      case "notes-withheld":
        return fail(409, { message: worldNotesWithheldMessage(await kept(sessionId)) });
      case "session-unfinished":
        return fail(409, {
          message:
            "This session isn't finished: Libby is regenerating it, or it failed. A regeneration that finishes puts the world update back in line by itself, unless a later session has been added to the world by then.",
        });
      case "not-failed":
        return fail(409, {
          message:
            "This session's world update isn't failed any more, so there's nothing to retry. Refresh to see where it stands.",
        });
    }
  },
};
