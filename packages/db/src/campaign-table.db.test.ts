import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { addCampaignMember, createCampaign, removeCampaignMember } from "./campaigns.ts";
import { getCampaignTable } from "./queries.ts";
import { campaignMembers, sessions, users } from "./schema.ts";
import type { SessionRecap } from "./session-notes.ts";
import { nextWorldStep } from "./world-store.ts";
import { artifactWrite, recordClip, startRecording, transcribeClip } from "./testing/fixtures.ts";
import { beginClosingSession, createRecordingSession, finishClosingSession } from "./recording.ts";
import {
  completeProcessingRun,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";

function speaker(userId: string, name: string, characterName: string | null) {
  return { userId, name, characterName, words: 10 };
}

describe("getCampaignTable", () => {
  it("lists every member, the game master first, with or without a character", async () => {
    const { id: campaignId } = await createCampaign({
      name: "The Mirrorways",
      dm: { id: "u-moss", username: "mossgrave" },
    });
    await addCampaignMember({
      campaignId,
      user: { id: "u-kat", username: "kat" },
      characterName: "Thessaly Rook",
    });
    await db.insert(users).values({ id: "u-jun", username: "juniper" });
    await db
      .insert(campaignMembers)
      .values({ campaignId, userId: "u-jun", role: "player", characterName: null });

    expect(await getCampaignTable(campaignId)).toEqual([
      { userId: "u-moss", username: "mossgrave", role: "dm", characterName: null },
      { userId: "u-jun", username: "juniper", role: "player", characterName: null },
      { userId: "u-kat", username: "kat", role: "player", characterName: "Thessaly Rook" },
    ]);
  });

  it("adds people who have left but played a character in a recapped session", async () => {
    const { id: campaignId } = await createCampaign({
      name: "The Mirrorways",
      dm: { id: "u-moss", username: "mossgrave" },
    });
    await addCampaignMember({
      campaignId,
      user: { id: "u-kat", username: "kat" },
      characterName: "Thessaly Rook",
    });
    await addCampaignMember({
      campaignId,
      user: { id: "u-bram", username: "bram" },
      characterName: "Doran Vale",
    });
    expect(await removeCampaignMember(campaignId, "u-bram")).toBe(true);

    const recapped = async (id: string, startedAt: string, speakers: object[]) => {
      await createRecordingSession({ id, campaignId, channelId: "c", sessionDir: `/${id}` });
      await db
        .update(sessions)
        .set({
          startedAt: new Date(startedAt),
          recapSections: {
            version: 1,
            sections: {},
            stats: { durationSeconds: 60, speakers },
          } as unknown as SessionRecap,
        })
        .where(eq(sessions.id, id));
    };
    await recapped("s1", "2026-11-01T20:00:00Z", [
      speaker("u-kat", "kat", "Thessaly Rook"),
      speaker("u-bram", "bram", "Brother Doran"),
      speaker("u-pip", "pip", null),
    ]);
    await recapped("s2", "2026-11-08T20:00:00Z", [
      speaker("u-bram", "bram", "Doran Vale"),
      speaker("u-moss", "mossgrave", null),
    ]);

    expect(await getCampaignTable(campaignId)).toEqual([
      { userId: "u-moss", username: "mossgrave", role: "dm", characterName: null },
      { userId: "u-kat", username: "kat", role: "player", characterName: "Thessaly Rook" },
      { userId: "u-bram", username: "bram", role: "former", characterName: "Doran Vale" },
    ]);
  });

  it("is empty for a campaign nobody belongs to", async () => {
    expect(await getCampaignTable(randomUUID())).toEqual([]);
  });
});

describe("the next world step", () => {
  it("carries who was heard in the session, from its recap's table stats", async () => {
    const recording = await startRecording();
    await recordClip(recording, "clip-1");
    await transcribeClip(recording.sessionId, "clip-1");
    await beginClosingSession(recording.sessionId, recording.runId);
    await finishClosingSession(recording.sessionId, recording.runId);
    const recap = {
      version: 1,
      sections: {},
      stats: {
        durationSeconds: 60,
        speakers: [
          { userId: "u-moss", name: "mossgrave", characterName: null, words: 40 },
          { userId: "u-pip", name: "pip", characterName: null, words: 3 },
        ],
      },
    } as unknown as SessionRecap;
    expect(await storeAggregatedTranscript(recording.runId, artifactWrite("t"))).toBe(true);
    expect(await storeRunLedger(recording.runId, artifactWrite("l"))).toBe(true);
    expect(await storeRunRecap(recording.runId, "recap", recap)).toBe(true);
    expect(await storeRunTitle(recording.runId, "title")).toBe(true);
    expect(await completeProcessingRun(recording.runId)).toBe(true);
    const [row] = await db
      .select({ status: sessions.status })
      .from(sessions)
      .where(eq(sessions.id, recording.sessionId));
    expect(row?.status).toBe("done");

    expect(await nextWorldStep(recording.campaignId)).toMatchObject({
      kind: "next",
      sessionId: recording.sessionId,
      speakers: [
        { userId: "u-moss", name: "mossgrave" },
        { userId: "u-pip", name: "pip" },
      ],
    });
  });
});
