import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "../client.ts";
import {
  completeProcessingRun,
  getProcessingRun,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "../processing-runs.ts";
import { users } from "../schema.ts";
import type { SessionRecap } from "../session-notes.ts";
import {
  completeSpeakerDetection,
  createRoomRecordingSession,
  saveSpeakerAssignments,
  type DetectedClip,
  type DetectedSpeaker,
} from "../speakers.ts";
import { artifactWrite, createCampaign, transcribeClip } from "./fixtures.ts";

// Single-microphone recordings for tests, through the application's own
// functions: uploaded, its voices found and named, and written up.

export const PLAYED_AT = new Date("2026-11-28T23:30:00.000Z");
export const GM = "100000000000000001";

export interface RoomFixture {
  sessionId: string;
  runId: string;
  campaignId: string;
}

export async function uploadRoom(): Promise<RoomFixture> {
  const campaignId = await createCampaign();
  const sessionId = `room-${randomUUID().slice(0, 8)}`;
  const runId = await createRoomRecordingSession({
    id: sessionId,
    campaignId,
    startedAt: PLAYED_AT,
    recordingObjectKey: `rooms/${sessionId}/table.m4a`,
    expectedSpeakers: 3,
  });
  return { sessionId, runId, campaignId };
}

export function at(seconds: number): string {
  return new Date(PLAYED_AT.getTime() + seconds * 1000).toISOString();
}

// Three voices: the GM, a player, and someone passing through the room.
export const SPEAKERS: DetectedSpeaker[] = [
  {
    label: "speaker:1",
    position: 1,
    talkSeconds: 20,
    turns: [[0, 20]],
    samples: ["turn-00001"],
    embedding: [1, 0],
  },
  {
    label: "speaker:2",
    position: 2,
    talkSeconds: 10,
    turns: [[20, 30]],
    samples: ["turn-00002"],
    embedding: [0, 1],
  },
  {
    label: "speaker:3",
    position: 3,
    talkSeconds: 4,
    turns: [[30, 34]],
    samples: [],
    embedding: null,
  },
];

export function clip(index: number, label: string, start: number, end: number): DetectedClip {
  const segmentId = `turn-${String(index).padStart(5, "0")}`;
  return {
    segmentId,
    audioObjectKey: `audio/${segmentId}.ogg`,
    timestamp: at(start),
    endedAt: at(end),
    label,
    username: `Speaker ${label.slice(-1)}`,
  };
}

export const CLIPS = [
  clip(1, "speaker:1", 0, 20),
  clip(2, "speaker:2", 20, 30),
  clip(3, "speaker:3", 30, 34),
];

export async function detected(room: RoomFixture): Promise<void> {
  await completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS);
}

export async function addGm(campaignId: string): Promise<void> {
  await db.insert(users).values({ id: GM, username: "Mira" }).onConflictDoNothing();
  await db.execute(
    sql`insert into campaign_members (campaign_id, user_id, role) values (${campaignId}, ${GM}, 'dm')`,
  );
}

export const NAMES = [
  { label: "speaker:1", kind: "member" as const, userId: GM },
  { label: "speaker:2", kind: "guest" as const, name: "Aunt Mae" },
  { label: "speaker:3", kind: "ignore" as const },
];

// Every voice named as the same guest.
export const named = (name: string) =>
  NAMES.map(({ label }) => ({ label, kind: "guest" as const, name }));

// As the worker does: the run first, then the names, then the transcript.
export async function aggregate(
  runId: string,
  meanwhile?: () => Promise<unknown>,
): Promise<boolean> {
  const read = await getProcessingRun(runId);
  await meanwhile?.();
  return storeAggregatedTranscript(runId, artifactWrite("transcript"), read!.naming);
}

// A room recording whose voices are named (NAMES), at the first AI step.
export async function namedRoom(): Promise<RoomFixture> {
  const room = await uploadRoom();
  await addGm(room.campaignId);
  await detected(room);
  for (const { segmentId } of CLIPS) await transcribeClip(room.sessionId, segmentId);
  await saveSpeakerAssignments(room.sessionId, NAMES, true);
  await aggregate(room.runId);
  return room;
}

// The AI steps of a run at summarizing, up to its end; false when it goes
// back for new names instead.
export async function writeUp(runId: string, recap = "recap"): Promise<boolean> {
  await storeRunLedger(runId, artifactWrite("ledger"));
  await storeRunRecap(runId, recap, {} as SessionRecap);
  await storeRunTitle(runId, `${recap} title`);
  return completeProcessingRun(runId);
}
