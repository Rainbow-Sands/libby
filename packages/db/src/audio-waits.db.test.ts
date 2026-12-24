import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { announceAudioLimit, getDifferingAudioLimits } from "./audio-limit.ts";
import {
  endExpiredWait,
  getAudioKept,
  getMissedAudio,
  listAudioReminders,
  listExpiredWaits,
  markAudioReminded,
} from "./audio-waits.ts";
import { hasRecapsAndWorld } from "./billing.ts";
import { claimInference, parkRun, parkSegment } from "./billing-waits.ts";
import { db } from "./client.ts";
import { setDmFreeAccess } from "./dm-access.ts";
import { JOB_QUEUES } from "./jobs.ts";
import { getCampaignDetail, getSessionDetail, getSessionProgress } from "./queries.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import {
  campaignMembers,
  processingRuns,
  sessionSegments,
  sessions,
  users,
  worldPages,
} from "./schema.ts";
import { listSessionProblems } from "./session-problems.ts";
import { describeMissingRecording } from "./speakers.ts";
import { storeAggregatedTranscript } from "./processing-runs.ts";
import {
  artifactWrite,
  jobs,
  recordClip,
  run,
  segment,
  session,
  startRecording,
  transcribeClip,
  type RecordingFixture,
} from "./testing/fixtures.ts";
import { uploadRoom } from "./testing/room-fixtures.ts";
import { TRACK_RECORDING_GONE } from "./unsplit-tracks.ts";
import {
  describeMissingClipAudio,
  failSegmentTranscription,
  getAudioSegmentRefs,
  getTranscriptGapSummary,
  startFailedTranscriptionRetry,
} from "./transcription.ts";

// Audio that a rule on the bucket deletes after AUDIO_KEEP_DAYS, while sessions
// wait for billing, against a real Postgres (`pnpm test:db`).

const DM = "100000000000000001";
const ADMIN = "100000000000000003";
const DAY = 86_400_000;

beforeEach(async () => {
  process.env.PADDLE_PRICE_ID = "pri_test";
  process.env.DM_TRIAL_SESSIONS = "0";
  process.env.AUDIO_KEEP_DAYS = "30";
  await db.insert(users).values([
    { id: DM, username: "morgan" },
    { id: ADMIN, username: "ada", isAdmin: true },
  ]);
});

afterEach(() => {
  delete process.env.PADDLE_PRICE_ID;
  delete process.env.DM_TRIAL_SESSIONS;
  delete process.env.AUDIO_KEEP_DAYS;
});

const ago = (days: number) => new Date(Date.now() - days * DAY);

async function ageClips(sessionId: string, days: number, segmentId?: string): Promise<void> {
  await db
    .update(sessionSegments)
    .set({ createdAt: ago(days) })
    .where(
      sql`${sessionSegments.sessionId} = ${sessionId}
        and (${segmentId ?? null}::text is null or ${sessionSegments.segmentId} = ${segmentId ?? null})`,
    );
}

// A stopped session with two clips, recorded `days` ago, that waits for billing.
async function waiting(
  days: number,
  options: { campaignId?: string; channel?: string | null } = {},
): Promise<RecordingFixture> {
  const channel = options.channel === undefined ? "text-1" : options.channel;
  const made = await startRecording(channel ? { notificationChannelId: channel } : {});
  const campaignId = options.campaignId ?? made.campaignId;
  if (!options.campaignId) {
    await db.insert(campaignMembers).values({ campaignId, userId: DM, role: "dm" });
  }
  await db
    .update(sessions)
    .set({ campaignId, startedAt: ago(days) })
    .where(eq(sessions.id, made.sessionId));
  for (const [minute, clip] of ["clip-1", "clip-2"].entries()) {
    await recordClip(made, clip, minute);
    expect(await claimInference(made.sessionId)).toBe(false);
    const { transcriptionJobId } = (await segment(made.sessionId, clip))!;
    await parkSegment(transcriptionJobId!, made.runId, made.sessionId, clip);
  }
  await beginClosingSession(made.sessionId, made.runId);
  await finishClosingSession(made.sessionId, made.runId);
  await ageClips(made.sessionId, days);
  return { ...made, campaignId };
}

const kept = async (sessionId: string) => (await getSessionDetail(sessionId))!.audioKept;

describe("how long a waiting session's audio is kept", () => {
  it("goes by its oldest clip without a transcription, the same on every page", async () => {
    const made = await waiting(3);
    await ageClips(made.sessionId, 10, "clip-1");
    const first = await kept(made.sessionId);
    expect(first).toMatchObject({ days: 30, passed: false });
    expect((await getSessionProgress(made.sessionId))!.audioKept).toEqual(first);
    expect((await getCampaignDetail(made.campaignId))!.sessions[0]!.audioKept).toEqual(first);

    await db
      .update(sessionSegments)
      .set({ transcriptionStatus: "completed" })
      .where(eq(sessionSegments.segmentId, "clip-1"));
    const second = await kept(made.sessionId);
    expect(Date.parse(second!.until!) - Date.parse(first!.until!)).toBe(7 * DAY);
  });

  it("is over after that day", async () => {
    const made = await waiting(31);
    expect(await kept(made.sessionId)).toMatchObject({ passed: true });
  });

  it("isn't said once every clip has its text, nor without a limit", async () => {
    const made = await waiting(3);
    delete process.env.AUDIO_KEEP_DAYS;
    expect(await kept(made.sessionId)).toBeNull();
    process.env.AUDIO_KEEP_DAYS = "30";
    await db.update(sessionSegments).set({ transcriptionStatus: "completed" });
    expect(await kept(made.sessionId)).toBeNull();
  });

  it("isn't said of a finished session, whose waits need no audio", async () => {
    const made = await waiting(3);
    await db.update(sessions).set({ status: "done" });
    expect(await kept(made.sessionId)).toBeNull();
  });

  it("goes by the upload, a day earlier, for a recording of the table", async () => {
    const made = await uploadRoom();
    await db.update(processingRuns).set({ createdAt: ago(5) });
    const room = await kept(made.sessionId);
    const live = await waiting(5);
    const clips = await kept(live.sessionId);
    expect(Date.parse(clips!.until!) - Date.parse(room!.until!)).toBe(DAY);
  });
});

describe("the reminder that audio won't be kept much longer", () => {
  it("is due from seven days before until the date has passed", async () => {
    const made = await waiting(0);
    const days = async (day: number) => {
      await ageClips(made.sessionId, day);
      return (await listAudioReminders()).length;
    };
    expect(await days(20)).toBe(0);
    expect(await days(24)).toBe(1);
    expect(await days(28)).toBe(1);
    expect(await days(31)).toBe(0);
  });

  it("takes along what is due soon, by campaign and channel, and is given once", async () => {
    const first = await waiting(24);
    const soon = await waiting(22, { campaignId: first.campaignId });
    await waiting(15, { campaignId: first.campaignId });
    const elsewhere = await waiting(24, { campaignId: first.campaignId, channel: "text-2" });
    const [one, two, ...rest] = await listAudioReminders();
    expect(rest).toEqual([]);
    const ids = [one, two].map((reminder) => [
      reminder!.channelId,
      reminder!.sessions.map(({ id }) => id).toSorted(),
    ]);
    expect(ids.toSorted()).toEqual([
      ["text-1", [first.sessionId, soon.sessionId].toSorted()],
      ["text-2", [elsewhere.sessionId]],
    ]);

    await markAudioReminded([first.sessionId, elsewhere.sessionId]);
    // The one left isn't due by itself yet.
    expect(await listAudioReminders()).toEqual([]);
  });

  it("isn't for uploads, sessions in line, or a limit too short for it", async () => {
    await waiting(24, { channel: null });
    expect(await listAudioReminders()).toEqual([]);

    const made = await waiting(24);
    expect(await listAudioReminders()).toHaveLength(1);
    process.env.AUDIO_KEEP_DAYS = "7";
    await ageClips(made.sessionId, 2);
    expect(await listAudioReminders()).toEqual([]);

    process.env.AUDIO_KEEP_DAYS = "30";
    await ageClips(made.sessionId, 24);
    await setDmFreeAccess(DM, ADMIN, true);
    expect(await listAudioReminders(made.campaignId)).toEqual([]);
  });

  it("isn't for a session that only waits for its recap", async () => {
    const made = await startRecording({ notificationChannelId: "text-1" });
    await db
      .insert(campaignMembers)
      .values({ campaignId: made.campaignId, userId: DM, role: "dm" });
    const ref = await recordClip(made, "clip-1");
    await transcribeClip(made.sessionId, ref.segmentId);
    await ageClips(made.sessionId, 24);
    await db.update(processingRuns).set({ status: "summarizing" });
    await db.update(sessions).set({ status: "summarizing" });
    await parkRun(made.runId, "summarizing");
    expect(await listAudioReminders()).toEqual([]);
  });
});

describe("a waiting session all of whose audio expired", () => {
  it("fails without using a trial session or telling the channel, and can be run again", async () => {
    const made = await waiting(31);
    const [wait] = await listExpiredWaits();
    expect(wait).toMatchObject({ sessionId: made.sessionId, runId: made.runId });
    expect(wait!.audioObjectKeys).toHaveLength(2);

    expect(await endExpiredWait(wait!, "clips")).toBe(true);
    expect(await session(made.sessionId)).toMatchObject({ status: "failed", billingBasis: null });
    const error = `Libby no longer has this session's audio: it was older than 30 days and isn't in the bucket "clips"`;
    expect(await run(made.runId)).toMatchObject({ error, notificationStatus: null });
    expect(await jobs(JOB_QUEUES.advanceProcessingRun)).toEqual([]);
    expect(await listSessionProblems()).toEqual([
      expect.objectContaining({ kind: "failed", expiredClips: 2, notFoundClips: 2 }),
    ]);
    expect(await endExpiredWait(wait!, "clips")).toBe(false);

    await startFailedTranscriptionRetry(made.sessionId);
    expect((await segment(made.sessionId, "clip-1"))!.error).toBeNull();
  });

  it("goes on waiting while its newest clip is within the limit", async () => {
    const made = await waiting(31);
    await ageClips(made.sessionId, 29, "clip-2");
    expect(await listExpiredWaits()).toEqual([]);
  });

  it("goes on waiting while Libby has text of a clip", async () => {
    const made = await waiting(31);
    const [wait] = await listExpiredWaits();
    await db
      .update(sessionSegments)
      .set({
        transcriptionStatus: "completed",
        transcript: { segmentId: "clip-1", text: "Hi" } as never,
      })
      .where(eq(sessionSegments.segmentId, "clip-1"));
    expect(await listExpiredWaits()).toEqual([]);
    expect(await endExpiredWait(wait!, "clips")).toBe(false);
    expect((await session(made.sessionId)).status).toBe("transcribing");
  });

  it("goes on waiting while the bot still holds a clip", async () => {
    const made = await waiting(31);
    const [wait] = await listExpiredWaits();
    await db
      .update(sessionSegments)
      .set({ audioStatus: "recording" })
      .where(eq(sessionSegments.segmentId, "clip-2"));
    expect(await listExpiredWaits()).toEqual([]);
    expect(await endExpiredWait(wait!, "clips")).toBe(false);
    expect((await session(made.sessionId)).status).not.toBe("failed");
  });

  it("goes on waiting without a limit", async () => {
    await waiting(300);
    delete process.env.AUDIO_KEEP_DAYS;
    expect(await listExpiredWaits()).toEqual([]);
  });
});

describe("a file that storage doesn't have", () => {
  it("expired only once it is older than the limit", async () => {
    const made = await waiting(31);
    await ageClips(made.sessionId, 29, "clip-2");
    const why = (clip: string) => describeMissingClipAudio(made.sessionId, clip, "clips");
    expect(await why("clip-1")).toMatch(/^Libby no longer has this clip's audio: it was older/);
    expect(await why("clip-2")).toMatch(/^Libby couldn't find this clip's audio: /);
    delete process.env.AUDIO_KEEP_DAYS;
    expect(await why("clip-1")).toMatch(/^Libby couldn't find this clip's audio: /);
  });

  it("the same for a recording of the table", async () => {
    const made = await uploadRoom();
    const why = () => describeMissingRecording(made.sessionId, "clips");
    expect(await why()).toBe("Libby no longer has the recording uploaded for this session.");
    await db.update(processingRuns).set({ createdAt: ago(31) });
    expect(await why()).toMatch(/^Libby no longer has this session's audio: it was older than/);
  });

  // The pages say "Libby is aware of this and looking into it" for the first.
  it.each([
    [20, 20, "couldn't find", 0],
    [31, 31, "no longer has", 2],
    [31, 20, "couldn't find", 1],
  ])(
    "fails its session after %i and %i days, listed for admins",
    async (first, second, says, expired) => {
      const made = await waiting(first);
      await ageClips(made.sessionId, second, "clip-2");
      await setDmFreeAccess(DM, ADMIN, true);
      for (const ref of await getAudioSegmentRefs(made.sessionId)) {
        const { transcriptionJobId } = (await segment(made.sessionId, ref.segmentId))!;
        const message = await describeMissingClipAudio(made.sessionId, ref.segmentId, "clips");
        await failSegmentTranscription(
          transcriptionJobId!,
          made.runId,
          made.sessionId,
          ref.segmentId,
          message,
        );
      }
      expect((await run(made.runId)).error).toContain(`Libby ${says} this session's audio`);
      expect(await listSessionProblems()).toEqual([
        expect.objectContaining({ sessionId: made.sessionId, expiredClips: expired }),
      ]);
    },
  );

  it("leaves a session with other clips finished in part, saying how much expired", async () => {
    const made = await waiting(31);
    await setDmFreeAccess(DM, ADMIN, true);
    await transcribeClip(made.sessionId, "clip-1");
    const { transcriptionJobId } = (await segment(made.sessionId, "clip-2"))!;
    const message = await describeMissingClipAudio(made.sessionId, "clip-2", "clips");
    await failSegmentTranscription(
      transcriptionJobId!,
      made.runId,
      made.sessionId,
      "clip-2",
      message,
    );
    expect((await run(made.runId)).status).toBe("aggregating");
    await storeAggregatedTranscript(made.runId, artifactWrite("transcript"));
    expect(await getTranscriptGapSummary(made.sessionId)).toMatchObject({
      clips: 1,
      notFound: 1,
      expired: 1,
    });
  });
});

// What Run again asks storage about before it starts anything.
describe("the audio a run would need", () => {
  async function failClips(made: RecordingFixture, ids: string[]) {
    await setDmFreeAccess(DM, ADMIN, true);
    for (const id of ids) {
      const { transcriptionJobId } = (await segment(made.sessionId, id))!;
      const message = await describeMissingClipAudio(made.sessionId, id, "clips");
      await failSegmentTranscription(transcriptionJobId!, made.runId, made.sessionId, id, message);
    }
  }
  it.each([20, 31])("is all of a failed session's after %i days", async (days) => {
    const made = await waiting(days);
    await failClips(made, ["clip-1", "clip-2"]);
    const missed = (await getMissedAudio(made.sessionId))!;
    const refs = await getAudioSegmentRefs(made.sessionId);
    expect(missed.what).toBe("session");
    expect(missed.audioObjectKeys.toSorted()).toEqual(
      refs.map(({ audioObjectKey }) => audioObjectKey).toSorted(),
    );
  });

  it("is nothing while a run may help", async () => {
    const made = await waiting(31);
    expect(await getMissedAudio(made.sessionId)).toBeNull();
    await failClips(made, ["clip-1", "clip-2"]);
    // One failed for another reason, so its audio may be there.
    await db
      .update(sessionSegments)
      .set({ error: "HTTP 500" })
      .where(eq(sessionSegments.segmentId, "clip-1"));
    expect(await getMissedAudio(made.sessionId)).toBeNull();
  });

  // Until they expired, nobody knows why they are missing.
  it.each([
    [31, "clips"],
    [20, undefined],
  ])("is a finished session's clips only once they expired: %i days", async (days, what) => {
    const made = await waiting(days);
    await setDmFreeAccess(DM, ADMIN, true);
    await transcribeClip(made.sessionId, "clip-1");
    await failClips(made, ["clip-2"]);
    await storeAggregatedTranscript(made.runId, artifactWrite("transcript"));
    await db
      .update(sessions)
      .set({ status: "done", activeRunId: null })
      .where(eq(sessions.id, made.sessionId));
    expect((await getMissedAudio(made.sessionId))?.what).toBe(what);
  });

  it("is nothing for tracks that a run looks for by itself", async () => {
    const { sessionId, ...made } = await waiting(31);
    await failClips({ sessionId, ...made }, ["clip-1", "clip-2"]);
    expect(await getMissedAudio(sessionId)).not.toBeNull();
    await db.update(sessions).set({ source: "tracks" }).where(eq(sessions.id, sessionId));
    await db
      .update(sessionSegments)
      .set({ audioStatus: "failed", error: TRACK_RECORDING_GONE })
      .where(eq(sessionSegments.segmentId, "clip-2"));
    expect(await getMissedAudio(sessionId)).toBeNull();
  });

  it("has a date only with a limit", async () => {
    const made = await waiting(3);
    expect(await getAudioKept(made.sessionId)).toMatchObject({ days: 30, passed: false });
    delete process.env.AUDIO_KEEP_DAYS;
    expect(await getAudioKept(made.sessionId)).toBeNull();
  });
});

it("knows whether a DM has both a recap and a world on the shelf", async () => {
  const { campaignId, sessionId } = await waiting(3);
  expect(await hasRecapsAndWorld(DM)).toBe(false);
  await db.update(sessions).set({ recap: "They went in." }).where(eq(sessions.id, sessionId));
  expect(await hasRecapsAndWorld(DM)).toBe(false);
  await db
    .insert(worldPages)
    .values({ campaignId, slug: "mill", kind: "location", createdInSessionId: sessionId });
  expect(await hasRecapsAndWorld(DM)).toBe(true);
  // Someone who only plays there runs none.
  expect(await hasRecapsAndWorld(ADMIN)).toBe(false);
  await db.insert(campaignMembers).values({ campaignId, userId: ADMIN, role: "player" });
  expect(await hasRecapsAndWorld(ADMIN)).toBe(false);
});

describe("what each service was started with", () => {
  it("is listed once they differ, a value nobody can read counting as no limit", async () => {
    await announceAudioLimit("web");
    await announceAudioLimit("worker");
    expect(await getDifferingAudioLimits()).toBeNull();
    process.env.AUDIO_KEEP_DAYS = "a month";
    await announceAudioLimit("discord");
    expect(
      (await getDifferingAudioLimits())!.toSorted((a, b) => (a.service < b.service ? -1 : 1)),
    ).toEqual([
      { service: "discord", days: null },
      { service: "web", days: 30 },
      { service: "worker", days: 30 },
    ]);
  });
});
