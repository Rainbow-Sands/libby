import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { db } from "./client.ts";
import { enqueueWorldUpdate } from "./jobs.ts";
import { keepAnswer } from "./kept-answers.ts";
import {
  completeProcessingRun,
  storeAggregatedTranscript,
  storeRunLedger,
  storeRunRecap,
  storeRunTitle,
} from "./processing-runs.ts";
import { nextRecapLinkStep, recordRecapLinks } from "./recap-link-store.ts";
import { beginClosingSession, finishClosingSession } from "./recording.ts";
import type { RecapSections, SessionLedger, SessionRecap } from "./session-notes.ts";
import { completeSpeakerDetection } from "./speakers.ts";
import {
  artifactWrite,
  recordClip,
  run,
  segment,
  startRecording,
  transcriptOf,
} from "./testing/fixtures.ts";
import { CLIPS, SPEAKERS, uploadRoom } from "./testing/room-fixtures.ts";
import { claimSegmentForTranscription, completeSegmentTranscription } from "./transcription.ts";
import { nextWorldStep, recordWorldUpdate } from "./world-store.ts";
import type { WorldUpdate } from "./world.ts";

// A query that was canceled or whose connection died may have been saved all
// the same, and then the worker stores what a model answered once more
// (onceDatabaseAnswers). That must change nothing.

// Every row there is, of the application and the queue, but for when it was
// last touched, and the ids of recap links, which are written anew.
async function everything(): Promise<Record<string, unknown[]>> {
  const tables = await db.execute<{ name: string }>(sql`
    select format('%I.%I', schemaname, tablename) as name from pg_tables
    where schemaname = 'public' or (schemaname = 'pgboss' and tablename = 'job')
  `);
  const all: Record<string, unknown[]> = {};
  for (const { name } of tables) {
    const kept = sql.raw(
      `to_jsonb(t) - 'updated_at' ${name.includes("recap_links") ? "- 'id'" : ""}`,
    );
    const rows = await db.execute<{ row: unknown }>(
      sql`select ${kept} as row from ${sql.raw(name)} t order by 1`,
    );
    all[name] = rows.map(({ row }) => row);
  }
  return all;
}

async function twice(store: () => Promise<unknown>): Promise<void> {
  const before = await everything();
  await store();
  const once = await everything();
  expect(once).not.toEqual(before);
  await store();
  expect(await everything()).toEqual(once);
}

const sections: RecapSections = {
  recap: "Madam Eva crossed the mirror.",
  leftOff: "In the Mirrorways.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
};
const recap: SessionRecap = {
  version: 1,
  sections,
  stats: { durationSeconds: 60, speakers: [] },
};
const ledger = { events: [], entities: [] } as unknown as SessionLedger;
const update: WorldUpdate = {
  pages: [
    {
      page: null,
      name: "Madam Eva",
      kind: "npc",
      aliases: [],
      references: [],
      status: null,
      questStatus: null,
      newFacts: [{ text: "Madam Eva appeared.", at: null }],
      supersededFacts: [],
      holder: null,
      holderGone: false,
      nameRevealed: false,
      related: [],
      summary: "",
      openThreads: [],
      newFaces: [],
    },
  ],
  possibleDuplicates: [],
  nameCorrections: [],
  epicMoments: [],
};

it("what a model answered can be stored twice, at every step of a session", async () => {
  const recording = await startRecording();
  const { sessionId, runId, campaignId } = recording;
  await recordClip(recording, "clip-1");
  await beginClosingSession(sessionId, runId);
  await finishClosingSession(sessionId, runId);
  const { transcriptionJobId } = (await segment(sessionId, "clip-1"))!;
  const claimed = await claimSegmentForTranscription(
    transcriptionJobId!,
    runId,
    sessionId,
    "clip-1",
  );
  const transcript = transcriptOf(claimed!);
  await twice(() =>
    completeSegmentTranscription(transcriptionJobId!, runId, sessionId, "clip-1", transcript),
  );
  await twice(() => storeAggregatedTranscript(runId, artifactWrite("transcript")));

  const answer = { step: "summarizing", transcriptSha256: "0".repeat(64), ledger } as const;
  await twice(() => keepAnswer(runId, answer));
  await twice(() => storeRunLedger(runId, artifactWrite("ledger")));
  // Kept after all, when only the answer to storing it was lost.
  await keepAnswer(runId, answer);
  expect((await run(runId)).keptAnswer).toBeNull();
  await twice(() => storeRunRecap(runId, sections.recap, recap));
  await twice(() => storeRunTitle(runId, "The Mirror"));
  await twice(async () => {
    await completeProcessingRun(runId);
    await enqueueWorldUpdate({ campaignId });
  });

  const step = await nextWorldStep(campaignId);
  if (step.kind !== "next") throw new Error(`the world is ${step.kind}`);
  await twice(() =>
    recordWorldUpdate(
      campaignId,
      sessionId,
      update,
      sections,
      [],
      step.worldVersion,
      step.ledgerArtifact.id,
    ),
  );
  expect(await nextWorldStep(campaignId)).toMatchObject({ kind: "finished" });

  const linking = await nextRecapLinkStep(campaignId);
  if (linking.kind !== "next") throw new Error(`linking is ${linking.kind}`);
  const [page] = await db.execute<{ id: string }>(sql`select id from world_pages`);
  const link = {
    field: "recap",
    phrase: "Madam Eva",
    occurrence: 1,
    slug: "madam-eva",
    pageId: page!.id,
  };
  await twice(() =>
    recordRecapLinks(campaignId, sessionId, linking.recapHash, linking.recapSections, [link]),
  );
});

it("the speakers found in a recording can be stored twice", async () => {
  const room = await uploadRoom();
  await twice(() => completeSpeakerDetection(room.sessionId, room.runId, SPEAKERS, CLIPS));
});
