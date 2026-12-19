import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "./client.ts";
import { nextRecapLinkStep } from "./recap-link-store.ts";
import { createRecordingSession } from "./recording.ts";
import { sessions } from "./schema.ts";
import type { RecapSections } from "./session-notes.ts";
import type { WorldUpdate } from "./world.ts";
import {
  getWorldBeforeSession,
  getWorldPage,
  getWorldState,
  getWorldSummary,
  listWorldSessions,
  recordWorldUpdate,
  worldVersion,
} from "./world-store.ts";
import { createCampaign } from "./testing/fixtures.ts";

// Postgres keeps microseconds in sessions.started_at, as now() writes them,
// but a Date read back from it keeps only milliseconds. Every bound must still
// count the session it is taken from.
const FIRST_STARTED = "2026-12-01 20:00:00.123456";
const SECOND_STARTED = "2026-12-08 20:00:00.654321";

const recap: RecapSections = {
  recap: "Madam Eva read the cards.",
  leftOff: "At the camp.",
  openThreads: [],
  loot: [],
  epicMoments: [],
  newFaces: [],
  rulings: [],
};

function introduces(name: string): WorldUpdate {
  return {
    pages: [
      {
        page: null,
        name,
        kind: "npc",
        aliases: [],
        references: [],
        status: null,
        questStatus: null,
        newFacts: [{ text: `${name} appeared.`, at: null }],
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
}

async function finishedSession(campaignId: string, id: string, startedAt: string) {
  await createRecordingSession({ id, campaignId, channelId: "channel-1", sessionDir: `/${id}` });
  await db
    .update(sessions)
    .set({
      status: "done",
      startedAt: sql`${startedAt}::timestamp`,
      recapSections: { version: 1, sections: recap, stats: { durationSeconds: 0, speakers: [] } },
    })
    .where(eq(sessions.id, id));
}

const noRecap = { epicMoments: [], openThreads: [], newFaces: [] };
let campaignId: string;

beforeEach(async () => {
  campaignId = await createCampaign();
  await finishedSession(campaignId, "session-first", FIRST_STARTED);
  await finishedSession(campaignId, "session-second", SECOND_STARTED);
  await recordWorldUpdate(
    campaignId,
    "session-first",
    introduces("Madam Eva"),
    noRecap,
    [],
    await worldVersion(db, campaignId),
  );
  await recordWorldUpdate(
    campaignId,
    "session-second",
    introduces("Ireena"),
    noRecap,
    [],
    await worldVersion(db, campaignId),
  );
});

const names = (pages: { content: { name: string } }[]) => pages.map((page) => page.content.name);

describe("the world as of a session whose start has microseconds", () => {
  it("includes the pages that session created", async () => {
    expect(names(await getWorldState(campaignId, { throughSession: "session-first" }))).toEqual([
      "Madam Eva",
    ]);
    expect(names(await getWorldSummary(campaignId, { throughSession: "session-second" }))).toEqual([
      "Ireena",
      "Madam Eva",
    ]);
  });

  it("leaves that session out of the world before it", async () => {
    expect(await getWorldBeforeSession(campaignId, "session-first")).toEqual([]);
    expect(names(await getWorldBeforeSession(campaignId, "session-second"))).toEqual(["Madam Eva"]);
  });

  it("links a recap against the pages its own session created", async () => {
    const step = await nextRecapLinkStep(campaignId);
    expect(step).toMatchObject({ kind: "next", sessionId: "session-first" });
    if (step.kind !== "next") return;

    const world = await getWorldSummary(campaignId, { throughSession: step.sessionId });

    expect(names(world)).toEqual(["Madam Eva"]);
  });

  it("shows a page as of the session that created it", async () => {
    const asOf = (await listWorldSessions(campaignId)).find(
      (session) => session.id === "session-first",
    )!;

    const page = await getWorldPage(campaignId, "madam-eva", asOf);

    expect(page?.content?.name).toBe("Madam Eva");
    expect(page?.revisionSessionId).toBe("session-first");
  });
});
