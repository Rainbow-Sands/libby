import { sql } from "drizzle-orm";
import { beforeAll, beforeEach, expect, test } from "vitest";
import { closeDb, db } from "./client.ts";
import { sessions, users } from "./schema.ts";
import { createCampaign } from "./testing/fixtures.ts";
import { applyWorldEditProposal, proposeWorldEdit, undoWorldEdit } from "./world-edit-store.ts";
import type { WorldEdit } from "./world-edits.ts";
import {
  findWorldRedirect,
  getWorldPage,
  getWorldSummary,
  recordWorldUpdate,
  worldVersion,
} from "./world-store.ts";
import type { WorldUpdate } from "./world.ts";

// A page's history orders world updates, hand edits and their undos by the
// database's clock. The timestamp columns hold UTC, so these tests run with a
// session time zone that isn't UTC (India, UTC+5:30 all year, with no
// daylight saving time) to show the stamps don't take on the connection's zone.
const ZONE = "Asia/Kolkata";

beforeAll(async () => {
  await db.execute(sql.raw(`alter database ${await currentDatabase()} set timezone = '${ZONE}'`));
  // Only new connections pick up the database's setting.
  await closeDb();
});

async function currentDatabase(): Promise<string> {
  const [row] = await db.execute<{ name: string }>(sql`select current_database() as name`);
  return row!.name;
}

let campaignId: string;

beforeEach(async () => {
  campaignId = await createCampaign();
  await db.insert(users).values([
    { id: "u-lyra", username: "Lyra Player" },
    { id: "u-thorin", username: "Thorin DM" },
  ]);
  await db.insert(sessions).values({
    id: "s1",
    campaignId,
    channelId: "channel-1",
    sessionDir: "/media/s1",
    status: "done",
    startedAt: new Date(Date.now() - 60 * 60 * 1000),
  });
});

function npc(name: string, kind: WorldUpdate["pages"][number]["kind"] = "npc") {
  return {
    page: null,
    name,
    kind,
    aliases: [],
    references: [],
    status: null,
    questStatus: null,
    newFacts: [{ text: `${name} was there.`, at: null }],
    supersededFacts: [],
    holder: null,
    holderGone: false,
    nameRevealed: false,
    related: [],
    openThreads: [],
    newFaces: [],
    summary: `${name}.`,
  };
}

async function recordSession(...names: string[]): Promise<Map<string, string>> {
  const update: WorldUpdate = {
    pages: names.map((name) => npc(name)),
    possibleDuplicates: [],
    nameCorrections: [],
    epicMoments: [],
  };
  const recap = { epicMoments: [], openThreads: [], newFaces: [] };
  const version = await worldVersion(db, campaignId);
  expect(await recordWorldUpdate(campaignId, "s1", update, recap, [], version)).toBe("recorded");
  const summary = await getWorldSummary(campaignId);
  return new Map(summary.map((page) => [page.content.name, page.slug]));
}

async function applyEdit(userId: string, edit: WorldEdit): Promise<string> {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, userId, edit);
  expect(preview.errors).toEqual([]);
  return (await applyWorldEditProposal(campaignId, userId, proposalId!)).editId;
}

test("history times are right when the session time zone isn't UTC", async () => {
  const [zone] = await db.execute<{ zone: string; drift: number }>(
    sql`select current_setting('TimeZone') as zone,
      extract(epoch from clock_timestamp()::timestamp - (clock_timestamp() at time zone 'UTC'))::int as drift`,
  );
  // Without the conversion, a stamp would land five and a half hours late.
  expect(zone).toEqual({ zone: ZONE, drift: 5.5 * 60 * 60 });

  const before = Date.now();
  const slugs = await recordSession("Marla Ven");
  const editId = await applyEdit("u-lyra", {
    summary: "Marla's keys.",
    remember: null,
    changes: [{ op: "addFact", page: "Marla Ven", text: "Keeps the cellar keys." }],
  });
  await undoWorldEdit(campaignId, editId, "u-thorin");
  const after = Date.now();

  const page = await getWorldPage(campaignId, slugs.get("Marla Ven")!, null);
  const timeline = page!.timeline.map((item) =>
    item.revision
      ? { what: "session", at: item.revision.writtenAt }
      : { what: item.edit.action, at: item.edit.at },
  );
  expect(timeline.map((item) => item.what)).toEqual(["session", "applied", "undone"]);
  for (const item of timeline) {
    // A second either way for the gap between the two clocks.
    expect(item.at.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(item.at.getTime()).toBeLessThanOrEqual(after + 1000);
  }
});

test("one edit that merges A into B and B into C keeps every merge in C's history", async () => {
  const slugs = await recordSession("Marla Ven", "Ser Ott", "Old Thessaly");
  const editId = await applyEdit("u-lyra", {
    summary: "One person.",
    remember: null,
    changes: [
      { op: "merge", page: "Marla Ven", into: "Ser Ott" },
      { op: "merge", page: "Ser Ott", into: "Old Thessaly" },
    ],
  });

  const kept = slugs.get("Old Thessaly")!;
  // Both merged slugs lead to the page kept, not to the one in between.
  expect(await findWorldRedirect(campaignId, slugs.get("Marla Ven")!)).toBe(kept);
  expect(await findWorldRedirect(campaignId, slugs.get("Ser Ott")!)).toBe(kept);
  const page = await getWorldPage(campaignId, kept, null);
  expect(page!.timeline.flatMap((item) => (item.edit ? [item.edit.text] : []))).toEqual([
    "Lyra Player merged Marla Ven into Ser Ott",
    "Lyra Player merged Ser Ott into this page, added Marla Ven as another name, added 2 facts",
  ]);

  // Undone, the page in between is back and tells both sides of the edit.
  await undoWorldEdit(campaignId, editId, "u-thorin");
  const middle = await getWorldPage(campaignId, slugs.get("Ser Ott")!, null);
  expect(middle!.timeline.flatMap((item) => (item.edit ? [item.edit.text] : []))).toEqual([
    "Lyra Player merged this page into Old Thessaly, merged Marla Ven into this page",
    "Thorin DM undid the edit that merged this page into Old Thessaly, merged Marla Ven into this page",
  ]);
});
