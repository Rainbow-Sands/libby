// A small database that can be unreachable, behind the parts of @rainbot/db and
// @rainbot/worker that recording, recovery and the passes over unsaved clips
// use. It holds one session.
import { rm } from "node:fs/promises";
import type { RecoverableSession } from "@rainbot/db";
import type { SegmentRef } from "@rainbot/worker";
import { TEXT } from "./fake-gateway.ts";

interface Row extends SegmentRef {
  audioStatus: "recording" | "ready" | "failed" | "discarded";
}

export const database = {
  down: false,
  // How long it takes to answer, always correctly.
  slowMs: 0,
  status: "recording",
  rows: new Map<string, Row>(),
  // Whether the session closed more than a day ago.
  closedLongAgo: false,
  // When it ended: a clip that began later is refused.
  endedAt: null as Date | null,
  // The disk it was recorded on.
  recordingsDisk: null as string | null,
  // Clips queued for transcription, by who spoke.
  queued: [] as string[],
  // Who plays in the campaign, whose members may all stop a recording.
  members: [] as string[],
  // Whether only the campaign's members can't be read.
  membersFail: false,
  // Libby's admins, who may start and stop them too.
  admins: [] as string[],
  // Who plays in the server's other campaign, and its sessions by their status.
  otherMembers: [] as string[],
  others: new Map<string, string>(),
  // Whether storage takes no clip.
  uploadsFail: false,
  // Refuses to open any.
  opensNone: false,
  // The open session recovery finds, if the test has one.
  session: null as RecoverableSession | null,
};

export function resetDatabase(): void {
  Object.assign(database, {
    down: false,
    slowMs: 0,
    status: "recording",
    closedLongAgo: false,
    endedAt: null,
    recordingsDisk: null,
    queued: [],
    members: [],
    membersFail: false,
    admins: [],
    otherMembers: [],
    uploadsFail: false,
    opensNone: false,
    session: null,
  });
  database.others.clear();
  database.rows.clear();
}

async function reach(): Promise<void> {
  if (database.slowMs) await new Promise((resolve) => setTimeout(resolve, database.slowMs));
  if (!database.down) return;
  throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
}

async function answer<T>(value: T): Promise<T> {
  await reach();
  return value;
}

const RUN = "run-1";
export const OTHER_CAMPAIGN = "campaign-2";
const isOpen = () => database.status === "recording" || database.status === "closing";

const statusOf = (id: string) =>
  id === (database.session?.id ?? "session-1") ? database.status : database.others.get(id);

const rowsBut = (...statuses: Row["audioStatus"][]) =>
  [...database.rows.values()].filter((row) => !statuses.includes(row.audioStatus));

function register(ref: SegmentRef) {
  if (!database.rows.has(ref.segmentId)) {
    database.rows.set(ref.segmentId, { ...ref, audioStatus: "recording" });
  }
}

export const fakeWorker = {
  registerAudioSegment: async (_session: string, _run: string, ref: SegmentRef) => {
    await reach();
    register(ref);
  },
  registerLateAudioSegments: async (_session: string, _run: string, refs: SegmentRef[]) => {
    await reach();
    refs.forEach(register);
    return { refused: [], unusable: [] };
  },
  completeAudioSegment: async (_session: string, _run: string, file: string, ref: SegmentRef) => {
    await reach();
    if (database.uploadsFail) {
      database.rows.get(ref.segmentId)!.audioStatus = "failed";
      throw new Error("storage is away");
    }
    // First: without its file a clip isn't saved, and a test that waits for the
    // clip finds the file gone.
    await rm(file);
    database.rows.get(ref.segmentId)!.audioStatus = "ready";
    database.queued.push(ref.userId);
  },
  discardAudioSegment: async (_session: string, _run: string, segmentId: string) => {
    await reach();
    database.rows.get(segmentId)!.audioStatus = "discarded";
  },
  removeAudioSegments: async (_session: string, segmentIds: string[]) => {
    await reach();
    for (const id of segmentIds) {
      const ref = { segmentId: id, audioFile: "", timestamp: "", userId: "" };
      database.rows.set(id, { ...(database.rows.get(id) ?? ref), audioStatus: "discarded" });
    }
  },
  startRecordingSession: async ({ id }: { id: string }) => {
    await reach();
    if (database.opensNone) throw new Error("no");
    if (database.status === "recording" || [...database.others.values()].includes("recording")) {
      throw new fakeDb.RecordingAlreadyOpenError();
    }
    database.others.set(id, "recording");
  },
  beginSessionShutdown: async (session: string) => {
    await reach();
    if (database.others.has(session)) return void database.others.set(session, "closing");
    if (database.status === "recording") database.status = "closing";
  },
  finishSessionShutdown: async (session: string, _run: string, endedAt = new Date()) => {
    await reach();
    if (database.others.has(session)) return void database.others.set(session, "transcribing");
    // A session closes once, and keeps that end.
    if (database.status !== "closing") return;
    database.endedAt = endedAt;
    database.status = "transcribing";
  },
};

export const fakeDb = {
  SessionNotRecordingError: class extends Error {},
  RecordingAlreadyOpenError: class extends Error {},
  RecordingIdUsedError: class extends Error {},
  isDataError: () => false,
  isDatabaseUnreachable: (error: { code?: string }) => error.code === "ECONNREFUSED",
  isDatabaseTrouble: (error: { code?: string }) => error.code === "ECONNREFUSED",
  getAudioSegmentsForRecovery: () =>
    answer(
      rowsBut("discarded").map((row) => ({
        ...row,
        runId: RUN,
        recordingsDisk: database.recordingsDisk,
        audioObjectKey: `audio/${row.segmentId}.ogg`,
      })),
    ),
  getSegmentAudioStatuses: () => answer([...database.rows.values()]),
  getRecoverableSessionsForGuild: () =>
    answer(database.session && isOpen() ? [{ ...database.session, status: database.status }] : []),
  getClosedSessionDirs: (_guildId: string, ids: string[]) =>
    answer(
      database.session && !isOpen() && ids.includes(database.session.id)
        ? [
            {
              id: database.session.id,
              sessionDir: database.session.sessionDir,
              recordingsDisk: database.recordingsDisk,
            },
          ]
        : [],
    ),
  getDeletedSessionIds: () => answer([]),
  saveUnusedClips: () => answer(undefined),
  getSessionsWithUndeletedClips: () => answer([]),
  saveUndeletedClips: () => answer(undefined),
  LOST_CLIP_MESSAGE: "lost",
  EMPTY_CLIP_MESSAGE: "empty",
  markSegmentAudioFailed: async (_session: string, _run: string, segmentId: string) => {
    await reach();
    database.rows.get(segmentId)!.audioStatus = "failed";
  },
  getOverdueClips: () =>
    answer(
      database.session && database.closedLongAgo && !isOpen()
        ? rowsBut("ready", "failed", "discarded").map(({ segmentId, timestamp }) => ({
            segmentId,
            timestamp,
            sessionId: database.session!.id,
            sessionDir: database.session!.sessionDir,
            recordingsDisk: database.recordingsDisk,
            runId: RUN,
          }))
        : [],
    ),
  getSessionsMissingOnlyLateClips: () => answer([]),
  getSessionProgress: () => answer({ status: database.status }),
  waitsForMissingClips: () => answer(false),
  settleFailureNotice: () => answer(undefined),
  settleNoSpeechNotice: () => answer(undefined),
  // Whoever has a clip, and the campaign's members.
  getSessionPeople: (_id: string, own = new Set<string>(), strangers = new Map()) =>
    answer({
      userIds: [
        ...database.members,
        ...new Set(
          [...database.rows.values()]
            .filter((row) => !own.has(row.segmentId) && !strangers.has(row.segmentId))
            .map((row) => row.userId),
        ),
      ],
      lastClipAt: null,
      recordingsDisk: database.recordingsDisk,
    }),
  getClipStarts: () =>
    answer(
      [...database.rows.values()].map(({ segmentId, userId, timestamp }) => ({
        segmentId,
        userId,
        recordedAt: timestamp,
      })),
    ),
  saveRecordingChannel: () => answer(undefined),
  isRecordingOpen: (id: string) => answer(statusOf(id) === "recording"),
  isRecordedElsewhere: () => answer(false),
  setRecordingNoticeMessage: () => answer(undefined),
  getCampaignDmState: () => answer(null),
  getCampaignsForGuild: () =>
    answer([
      { id: "campaign-1", name: "The Sunken Library" },
      { id: OTHER_CAMPAIGN, name: "Storm" },
    ]),
  getProcessingRun: () => answer({ notificationChannelId: TEXT }),
  getCampaignMeta: (id: string) =>
    answer({
      name: id === OTHER_CAMPAIGN ? "Storm" : "The Sunken Library",
      dmId: null,
      recordingControl: "members",
    }),
  getCampaignRoleHolders: async (id: string) => {
    if (database.membersFail) throw new Error("can't read the members");
    return answer({
      memberIds: id === OTHER_CAMPAIGN ? database.otherMembers : database.members,
      adminIds: database.admins,
    });
  },
  recordRecordingHeartbeat: async (id: string, _run: string, beat?: { startedAt?: Date }) => {
    const recording = await answer(statusOf(id) === "recording");
    const { session } = database;
    if (recording && session?.id === id && beat?.startedAt) session.startedAt = beat.startedAt;
    return recording;
  },
};
