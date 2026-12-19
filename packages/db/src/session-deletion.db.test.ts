import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Runs against a real, migrated Postgres (Drizzle and pg-boss migrations) named
// by TEST_DATABASE_URL, and is skipped without one. CI starts one. Every test
// makes its own campaign, so they share the database safely.
const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;

const {
  applyWorldEditProposal,
  deleteSession,
  enqueueWorldUpdate,
  getSessionDeletionPlan,
  proposeWorldEdit,
  recordWorldUpdate,
  SessionDeletionError,
  stopJobQueue,
} = await import("./index.ts");
const { db } = await import("./client.ts");
const { sql } = await import("drizzle-orm");
type WorldUpdate = import("./world.ts").WorldUpdate;
type WorldRecap = import("./world.ts").WorldRecap;

const DM = "900000000000000001";
const PLAYER = "900000000000000002";

let sessionCount = 0;

async function campaign(): Promise<string> {
  const id = randomUUID();
  await db.execute(sql`
    insert into users (id, username) values (${DM}, 'Mira'), (${PLAYER}, 'Thorin')
    on conflict do nothing`);
  await db.execute(sql`insert into campaigns (id, name) values (${id}, 'Test campaign')`);
  await db.execute(sql`
    insert into campaign_members (campaign_id, user_id, role, character_name)
    values (${id}, ${DM}, 'dm', null), (${id}, ${PLAYER}, 'player', 'Thorin Ironvein')`);
  return id;
}

async function session(
  campaignId: string,
  daysAgo: number,
  status: "done" | "failed" = "done",
): Promise<string> {
  const id = `test-${randomUUID().slice(0, 20)}-${++sessionCount}`;
  await db.execute(sql`
    insert into sessions (id, campaign_id, channel_id, session_dir, status, started_at, title)
    values (${id}, ${campaignId}, '1', ${`media/${id}`}, ${status},
      now() - make_interval(days => ${daysAgo}), ${`Session from ${daysAgo} days ago`})`);
  return id;
}

const noRecap: WorldRecap = { epicMoments: [], openThreads: [], newFaces: [] };

function page(
  name: string,
  kind: WorldUpdate["pages"][number]["kind"],
  slug: string | null,
  facts: string[],
  summary: string,
): WorldUpdate["pages"][number] {
  return {
    page: slug,
    name,
    kind,
    aliases: [],
    references: [],
    status: null,
    questStatus: null,
    newFacts: facts.map((text) => ({ text, at: null })),
    supersededFacts: [],
    holder: null,
    holderGone: false,
    related: [],
    openThreads: [],
    newFaces: [],
    summary,
  };
}

function update(pages: WorldUpdate["pages"], epicMoments: WorldUpdate["epicMoments"] = []) {
  return { pages, possibleDuplicates: [], nameCorrections: [], epicMoments } as WorldUpdate;
}

async function applyEdit(campaignId: string, edit: Parameters<typeof proposeWorldEdit>[2]) {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, DM, edit);
  expect(preview.errors).toEqual([]);
  return applyWorldEditProposal(campaignId, DM, proposalId!);
}

// Every world row of a campaign, in a stable order. Page timestamps are left
// out: undoing an Ask Libby change stamps the pages it puts back.
async function worldOf(campaignId: string) {
  const rows = async (query: ReturnType<typeof sql>) => [...(await db.execute(query))];
  return {
    pages: await rows(sql`
      select id, slug, kind, member_user_id, avatar_id, created_in_session_id
      from world_pages where campaign_id = ${campaignId} order by slug`),
    revisions: await rows(sql`
      select r.id, r.page_id, r.session_id, r.content from world_page_revisions r
      join world_pages p on p.id = r.page_id
      where p.campaign_id = ${campaignId} order by r.id`),
    moments: await rows(sql`
      select m.* from world_page_moments m join world_pages p on p.id = m.page_id
      where p.campaign_id = ${campaignId} order by m.page_id, m.session_id, m.position`),
    recapLinks: await rows(sql`
      select l.* from world_recap_links l join world_pages p on p.id = l.page_id
      where p.campaign_id = ${campaignId} order by l.id`),
    linkRuns: await rows(sql`
      select session_id, recap_hash, status from world_recap_link_runs
      where campaign_id = ${campaignId} order by session_id`),
    redirects: await rows(sql`
      select id, slug, page_id from world_page_redirects
      where campaign_id = ${campaignId} order by slug`),
    avatars: await rows(sql`
      select a.id, a.page_id, a.object_key from world_page_avatars a
      join world_pages p on p.id = a.page_id
      where p.campaign_id = ${campaignId} order by a.id`),
    corrections: await rows(sql`
      select id, note from world_corrections
      where campaign_id = ${campaignId} and retired_at is null order by id`),
    updates: await rows(sql`
      select session_id, status from world_updates
      where campaign_id = ${campaignId} order by session_id`),
  };
}

async function linkRecap(campaignId: string, sessionId: string, pageId: string, phrase: string) {
  await db.execute(sql`
    insert into world_recap_links (session_id, page_id, field, phrase, occurrence, position)
    values (${sessionId}, ${pageId}, 'recap', ${phrase}, 1, 0)`);
  await db.execute(sql`
    insert into world_recap_link_runs (session_id, campaign_id, recap_hash, status)
    values (${sessionId}, ${campaignId}, ${"0".repeat(32)}, 'done')`);
}

async function findPageId(campaignId: string, slug: string): Promise<string> {
  const [row] = await db.execute<{ id: string }>(sql`
    select id from world_pages where campaign_id = ${campaignId} and slug = ${slug}`);
  return row!.id;
}

async function sessionExists(id: string): Promise<boolean> {
  const rows = await db.execute(sql`select 1 from sessions where id = ${id}`);
  return rows.length > 0;
}

// A campaign whose first session made the silver key (and a figure the world
// only knew as "other"), and whose second, the accident, revised the key,
// named the figure an NPC, introduced the hag with a moment, recap link and
// avatar, and was followed by Ask Libby changes.
async function twoSessionWorld() {
  const campaignId = await campaign();
  const first = await session(campaignId, 14);
  const accident = await session(campaignId, 1);

  await recordWorldUpdate(
    campaignId,
    first,
    update([
      page("Silver Key", "item", null, ["Found in the smugglers' cave."], "A silver key."),
      page("Hooded Figure", "other", null, ["Watched the party from the docks."], "Someone."),
    ]),
    noRecap,
    [],
  );
  const keyId = await findPageId(campaignId, "silver-key");
  await linkRecap(campaignId, first, keyId, "silver key");
  const before = await worldOf(campaignId);
  const [figureBefore] = await db.execute<{ updated_at: string }>(sql`
    select updated_at::text from world_pages where id = ${await findPageId(campaignId, "hooded-figure")}`);

  await recordWorldUpdate(
    campaignId,
    accident,
    update(
      [
        page(
          "Silver Key",
          "item",
          "silver-key",
          ["It opens the Sunken Bell."],
          "A silver key to the bell.",
        ),
        page("Hooded Figure", "npc", "hooded-figure", [], "A smuggler in a hood."),
        page("Sea Hag", "npc", null, ["Lives under Gull Rock."], "A hag of the drowned coast."),
      ],
      [{ moment: 0, pages: ["Sea Hag"] }],
    ),
    {
      ...noRecap,
      epicMoments: [
        { description: "The hag rose from the surf.", quote: null, speaker: null, at: null },
      ],
    },
    [],
  );
  const hagId = await findPageId(campaignId, "sea-hag");
  await linkRecap(campaignId, accident, hagId, "sea hag");
  await db.execute(sql`
    insert into world_page_avatars (page_id, bucket, object_key, content_type, byte_size, sha256)
    values (${hagId}, 'libby-artifacts', ${`campaigns/${campaignId}/world/${hagId}/avatars/x.webp`},
      'image/webp', 1, ${"0".repeat(64)})`);

  return {
    campaignId,
    first,
    accident,
    keyId,
    hagId,
    before,
    figureBefore: figureBefore!.updated_at,
  };
}

describe.skipIf(!url)("deleting a session against Postgres", () => {
  beforeAll(async () => {
    await db.execute(sql`select 1`);
  });
  afterAll(async () => {
    await stopJobQueue();
  });

  test("rolls the world back to exactly how it was before the newest session", async () => {
    const world = await twoSessionWorld();
    // Ask Libby changes made after the accident: a rename rewrites the key's
    // older revision too, a fact lands on the hag, and a note is remembered.
    await applyEdit(world.campaignId, {
      summary: "Rename the key",
      remember: "The key is called the Bell Key.",
      changes: [{ op: "rename", page: "silver-key", name: "Bell Key", keepOldName: false }],
    });
    await applyEdit(world.campaignId, {
      summary: "Add a fact to the hag",
      remember: null,
      changes: [{ op: "addFact", page: "sea-hag", text: "She hates bells." }],
    });

    const plan = await getSessionDeletionPlan(world.campaignId, world.accident);
    expect(plan.refusal).toBeNull();
    expect(plan.rollback).toMatchObject({ pagesCreated: 1, pagesRevised: 2 });
    expect(plan.rollback?.edits.map((edit) => edit.summary)).toEqual([
      "Add a fact to the hag",
      "Rename the key",
    ]);

    const objects = await deleteSession(world.campaignId, world.accident, DM);

    // Revisions, pages, moments, recap links, link runs, redirects, avatars,
    // remember notes and world updates are all as they were.
    expect(await worldOf(world.campaignId)).toEqual(world.before);
    // The figure the accident named an NPC is "other" again, with its old timestamp.
    const [figure] = await db.execute<{ kind: string; updated_at: string }>(sql`
      select kind, updated_at::text from world_pages
      where campaign_id = ${world.campaignId} and slug = 'hooded-figure'`);
    expect(figure).toEqual({ kind: "other", updated_at: world.figureBefore });
    // The edits are recorded as undone by the person who deleted the session.
    const edits = await db.execute<{ undone_by_user_id: string | null }>(sql`
      select undone_by_user_id from world_edits where campaign_id = ${world.campaignId}`);
    expect(edits.map((edit) => edit.undone_by_user_id)).toEqual([DM, DM]);
    // The hag's avatar object is handed back for removal, and the session is gone.
    expect(objects.artifactObjects.map((object) => object.objectKey)).toEqual([
      `campaigns/${world.campaignId}/world/${world.hagId}/avatars/x.webp`,
    ]);
    expect(await sessionExists(world.accident)).toBe(false);
    expect(await sessionExists(world.first)).toBe(true);
  });

  test("refuses an older session a later one built on, naming the later one", async () => {
    const world = await twoSessionWorld();
    const plan = await getSessionDeletionPlan(world.campaignId, world.first);
    expect(plan.refusal).toContain("Session 2 · Session from 1 days ago");
    await expect(deleteSession(world.campaignId, world.first, DM)).rejects.toBeInstanceOf(
      SessionDeletionError,
    );
    expect(await sessionExists(world.first)).toBe(true);
    const after = await worldOf(world.campaignId);
    expect(after.pages).toHaveLength(3);
  });

  test("waits while the session's world update is pending or one is queued", async () => {
    const world = await twoSessionWorld();
    const later = await session(world.campaignId, 0);
    await db.execute(sql`
      insert into world_updates (session_id, campaign_id, status) values (${later}, ${world.campaignId}, 'pending')`);
    await expect(deleteSession(world.campaignId, later, DM)).rejects.toThrow(
      /still writing this session into the world/,
    );

    const jobId = await enqueueWorldUpdate({ campaignId: world.campaignId });
    expect(jobId).toBeTruthy();
    await expect(deleteSession(world.campaignId, world.accident, DM)).rejects.toThrow(/right now/);
    expect(await sessionExists(world.accident)).toBe(true);

    // Once the job has finished, the newest session in the world can go.
    await db.execute(sql`update pgboss.job set state = 'completed' where id = ${jobId}`);
    await db.execute(sql`delete from world_updates where session_id = ${later}`);
    await deleteSession(world.campaignId, world.accident, DM);
    expect(await worldOf(world.campaignId)).toEqual(world.before);
  });

  test("deletes a failed session that never reached the world, leaving the world alone", async () => {
    const world = await twoSessionWorld();
    const failed = await session(world.campaignId, 7, "failed");
    const before = await worldOf(world.campaignId);
    const plan = await getSessionDeletionPlan(world.campaignId, failed);
    expect(plan).toEqual({ refusal: null, rollback: null });
    await deleteSession(world.campaignId, failed, DM);
    expect(await sessionExists(failed)).toBe(false);
    expect(await worldOf(world.campaignId)).toEqual(before);
  });

  test("refuses, deleting nothing, when an Ask Libby change since can't be undone", async () => {
    const world = await twoSessionWorld();
    // A recap fix made after the accident, whose recap was rewritten since.
    const snapshot = {
      pages: [],
      revisions: [],
      moments: [],
      avatars: [],
      links: [],
      createdPageIds: [],
      recaps: [
        {
          sessionId: world.first,
          recapSections: { version: 1, sections: {} },
          recap: "Before the fix.",
          writtenHash: "not-the-current-hash",
        },
      ],
    };
    await db.execute(sql`
      insert into world_edits (campaign_id, user_id, summary, changes, snapshot)
      select ${world.campaignId}, ${DM}, 'Fix a name in the recap', '[]'::jsonb,
        ${JSON.stringify(snapshot)}::jsonb || jsonb_build_object('worldUpdatedAt', max(updated_at)::text)
      from world_updates where campaign_id = ${world.campaignId}`);
    const before = await worldOf(world.campaignId);

    await expect(deleteSession(world.campaignId, world.accident, DM)).rejects.toThrow(
      /can't undo the changes made after this session/,
    );
    expect(await sessionExists(world.accident)).toBe(true);
    expect(await worldOf(world.campaignId)).toEqual(before);
  });
});
