// A small database that can be unreachable, behind the parts of @rainbot/db and
// @rainbot/worker that recording, recovery and the passes over unsaved clips
// use. It holds one session.
import { rm } from "node:fs/promises";
import type { RecoverableSession } from "@rainbot/db";
import type { SegmentRef } from "@rainbot/worker";
import { TEXT } from "./fake-gateway.ts";

interface Row extends SegmentRef {
  audioStatus: "recording" | "ready" | "discarded";
}

export const database = {
  down: false,
  // How long it takes to answer, always correctly.
  slowMs: 0,
  status: "recording",
  rows: new Map<string, Row>(),
  // Clips queued for transcription, by who spoke.
  queued: [] as string[],
  // Who plays in the campaign, whose members may all stop a recording.
  members: [] as string[],
  // The open session recovery finds, if the test has one.
  session: null as RecoverableSession | null,
};

export function resetDatabase(): void {
  Object.assign(database, {
    down: false,
    slowMs: 0,
    status: "recording",
    queued: [],
    members: [],
    session: null,
  });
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
const isOpen = () => database.status === "recording" || database.status === "closing";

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
    database.rows.get(ref.segmentId)!.audioStatus = "ready";
    // First, so that a test that waits for the clip finds its file gone.
    await rm(file);
    database.queued.push(ref.userId);
  },
  discardAudioSegment: async (_session: string, _run: string, segmentId: string) => {
    await reach();
    database.rows.get(segmentId)!.audioStatus = "discarded";
  },
  removeAudioSegments: async (_session: string, segmentIds: string[]) => {
    await reach();
    for (const id of segmentIds) {
      const row = database.rows.get(id);
      if (row) row.audioStatus = "discarded";
    }
  },
  beginSessionShutdown: async () => {
    await reach();
    database.status = "closing";
  },
  finishSessionShutdown: async () => {
    await reach();
    database.status = "transcribing";
  },
};

export const fakeDb = {
  SessionNotRecordingError: class extends Error {},
  isDataError: () => false,
  isDatabaseUnreachable: (error: { code?: string }) => error.code === "ECONNREFUSED",
  getAudioSegmentsForRecovery: () =>
    answer(
      [...database.rows.values()].map((row) => ({
        ...row,
        runId: RUN,
        audioObjectKey: `audio/${row.segmentId}.ogg`,
      })),
    ),
  getSegmentAudioStatuses: () => answer([...database.rows.values()]),
  getRecoverableSessionsForGuild: () =>
    answer(database.session && isOpen() ? [{ ...database.session, status: database.status }] : []),
  getClosedSessionDirs: (_guildId: string, ids: string[]) =>
    answer(
      database.session && !isOpen() && ids.includes(database.session.id)
        ? [{ id: database.session.id, sessionDir: database.session.sessionDir }]
        : [],
    ),
  getDeletedSessionIds: () => answer([]),
  saveUnusedClips: () => answer(undefined),
  getSessionsMissingOnlyLateClips: () => answer([]),
  getSessionProgress: () => answer({ status: database.status }),
  waitsForMissingClips: () => answer(false),
  settleFailureNotice: () => answer(undefined),
  settleNoSpeechNotice: () => answer(undefined),
  // Whoever has a clip, and no campaign members.
  getSessionPeople: () =>
    answer({
      userIds: [...new Set([...database.rows.values()].map((row) => row.userId))],
      lastClipAt: null,
    }),
  saveRecordingChannel: () => answer(undefined),
  isRecordingOpen: () => answer(database.status === "recording"),
  getProcessingRun: () => answer({ notificationChannelId: TEXT }),
  getCampaignMeta: () =>
    answer({ name: "The Sunken Library", dmId: null, recordingControl: "members" }),
  getCampaignRoleHolders: () => answer({ memberIds: database.members, adminIds: [] }),
  recordRecordingHeartbeat: () => answer(database.status === "recording"),
};
