import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { db } from "./client.ts";
import {
  applyWorldEditProposal,
  deleteSession,
  enqueueWorldUpdate,
  getSessionDeletionPlan,
  proposeWorldEdit,
  recordWorldUpdate,
  worldVersion,
  SessionDeletionError,
  setWorldPageAvatar,
  undoWorldEdit,
} from "./index.ts";
import type { WorldRecap, WorldUpdate } from "./world.ts";

// Deleting a session, and taking it back out of the world, against Postgres.
// The second group are the attacks from PR #78's review, one per finding.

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

// Writes a session's world update as the worker does, from the world as it
// stands.
async function record(
  campaignId: string,
  sessionId: string,
  worldUpdate: WorldUpdate,
  recap: WorldRecap,
  cast: Parameters<typeof recordWorldUpdate>[4] = [],
) {
  const version = await worldVersion(db, campaignId);
  return recordWorldUpdate(campaignId, sessionId, worldUpdate, recap, cast, version);
}

// Deletes as the dialog does, confirming the changes its plan lists.
async function remove(campaignId: string, sessionId: string) {
  const plan = await getSessionDeletionPlan(campaignId, sessionId);
  const edits = plan.rollback?.edits.map((edit) => edit.id) ?? [];
  return deleteSession(campaignId, sessionId, DM, edits);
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

const allRows = async (query: ReturnType<typeof sql>) => [...(await db.execute(query))];
const isFigure = (row: Record<string, unknown>) => row.slug === "hooded-figure";

// Every world row of a campaign, in a stable order. Page timestamps are left
// out: undoing an Ask Libby change stamps the pages it puts back.
async function worldOf(campaignId: string) {
  return {
    pages: await allRows(sql`
      select id, slug, kind, member_user_id, avatar_id, created_in_session_id
      from world_pages where campaign_id = ${campaignId} order by slug`),
    revisions: await allRows(sql`
      select r.id, r.page_id, r.session_id, r.content from world_page_revisions r
      join world_pages p on p.id = r.page_id
      where p.campaign_id = ${campaignId} order by r.id`),
    moments: await allRows(sql`
      select m.* from world_page_moments m join world_pages p on p.id = m.page_id
      where p.campaign_id = ${campaignId} order by m.page_id, m.session_id, m.position`),
    recapLinks: await allRows(sql`
      select l.* from world_recap_links l join world_pages p on p.id = l.page_id
      where p.campaign_id = ${campaignId} order by l.id`),
    linkRuns: await allRows(sql`
      select session_id, recap_hash, status from world_recap_link_runs
      where campaign_id = ${campaignId} order by session_id`),
    redirects: await allRows(sql`
      select id, slug, page_id from world_page_redirects
      where campaign_id = ${campaignId} order by slug`),
    avatars: await allRows(sql`
      select a.id, a.page_id, a.object_key from world_page_avatars a
      join world_pages p on p.id = a.page_id
      where p.campaign_id = ${campaignId} order by a.id`),
    corrections: await allRows(sql`
      select id, note from world_corrections
      where campaign_id = ${campaignId} and retired_at is null order by id`),
    updates: await allRows(sql`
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

  await record(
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

  await record(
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

async function setRecap(sessionId: string, text: string) {
  const sections = {
    recap: text,
    leftOff: "At the docks.",
    openThreads: [],
    loot: [],
    epicMoments: [],
    newFaces: [],
    rulings: [],
  };
  const recap = { version: 1, sections, stats: { durationSeconds: 60, speakers: [] } };
  await db.execute(sql`
    update sessions set recap_sections = ${JSON.stringify(recap)}::jsonb, recap = ${text}
    where id = ${sessionId}`);
}

async function editIds(campaignId: string) {
  return db.execute<{ id: string; summary: string; undone_at: string | null }>(sql`
    select id, summary, undone_at::text from world_edits where campaign_id = ${campaignId}
    order by created_at`);
}

describe("deleting a session", () => {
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

    const deleted = await remove(world.campaignId, world.accident);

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
    // The hag's avatar object is listed for removal, in the same transaction,
    // and handed back; the session is gone.
    const avatarKey = `campaigns/${world.campaignId}/world/${world.hagId}/avatars/x.webp`;
    expect(deleted.objects).toMatchObject([
      { kind: "artifact", bucket: "libby-artifacts", objectKey: avatarKey },
    ]);
    const orphans = await db.execute(
      sql`select id, kind, bucket, object_key from orphaned_objects`,
    );
    expect(orphans).toEqual([
      {
        id: deleted.objects[0]!.id,
        kind: "artifact",
        bucket: "libby-artifacts",
        object_key: avatarKey,
      },
    ]);
    expect(await sessionExists(world.accident)).toBe(false);
    expect(await sessionExists(world.first)).toBe(true);
  });

  test("refuses an older session a later one built on, naming the later one", async () => {
    const world = await twoSessionWorld();
    const plan = await getSessionDeletionPlan(world.campaignId, world.first);
    expect(plan.refusal).toContain("Session 2 · Session from 1 days ago");
    await expect(remove(world.campaignId, world.first)).rejects.toBeInstanceOf(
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
    await expect(remove(world.campaignId, later)).rejects.toThrow(
      /still writing this session into the world/,
    );

    // A queued job may be about to write the finished session the world
    // hasn't seen yet, so that one waits for it.
    await db.execute(sql`delete from world_updates where session_id = ${later}`);
    const jobId = await enqueueWorldUpdate({ campaignId: world.campaignId });
    expect(jobId).toBeTruthy();
    await expect(remove(world.campaignId, later)).rejects.toThrow(/right now/);
    expect(await sessionExists(later)).toBe(true);

    // Once the job has finished, it can go.
    await db.execute(sql`update pgboss.job set state = 'completed' where id = ${jobId}`);
    await remove(world.campaignId, later);
    expect(await sessionExists(later)).toBe(false);
  });

  test("deletes a failed session that never reached the world, leaving the world alone", async () => {
    const world = await twoSessionWorld();
    const failed = await session(world.campaignId, 7, "failed");
    const before = await worldOf(world.campaignId);
    const plan = await getSessionDeletionPlan(world.campaignId, failed);
    expect(plan).toEqual({ refusal: null, rollback: null });
    await remove(world.campaignId, failed);
    expect(await sessionExists(failed)).toBe(false);
    expect(await worldOf(world.campaignId)).toEqual(before);
  });

  test("keeps a recap rewritten since an Ask Libby change fixed it, and still deletes", async () => {
    const world = await twoSessionWorld();
    await setRecap(world.first, "The party met Marla Ven.");
    await applyEdit(world.campaignId, {
      summary: "Spell Marla's name right",
      remember: null,
      changes: [{ op: "replaceInRecaps", find: "Marla Ven", replace: "Marla Venn" }],
    });
    // The first session's recap is regenerated afterwards, dropping the fix.
    await setRecap(world.first, "A regenerated recap about Marla Ven.");
    // Undoing the fix alone is refused, but deleting the session undoes it,
    // leaving the regenerated recap as it reads.
    const [edit] = await editIds(world.campaignId);
    await expect(undoWorldEdit(world.campaignId, edit!.id, DM)).rejects.toThrow(/rewritten since/);
    await remove(world.campaignId, world.accident);
    const [first] = await db.execute<{ recap: string }>(sql`
      select recap from sessions where id = ${world.first}`);
    expect(first!.recap).toBe("A regenerated recap about Marla Ven.");
    expect((await editIds(world.campaignId))[0]!.undone_at).not.toBeNull();
  });

  test("lists a deleted session's stored objects for removal with its rows", async () => {
    const campaignId = await campaign();
    const failed = await session(campaignId, 3, "failed");
    await db.execute(sql`
      insert into session_segments
        (session_id, segment_id, audio_object_key, recorded_at, user_id, audio_status)
      values (${failed}, 'seg-1', ${`sessions/${failed}/activations/seg-1.ogg`},
        '2026-12-01T20:00:00Z', ${PLAYER}, 'ready')`);
    const deleted = await remove(campaignId, failed);
    expect(deleted.objects).toMatchObject([
      { kind: "audio", bucket: null, objectKey: `sessions/${failed}/activations/seg-1.ogg` },
    ]);
    const { listOrphanedObjects, forgetOrphanedObjects } = await import("./index.ts");
    expect(await listOrphanedObjects()).toEqual(deleted.objects);
    await forgetOrphanedObjects(deleted.objects.map((object) => object.id));
    expect(await listOrphanedObjects()).toEqual([]);
  });
});

// One test per finding of PR #78's adversarial review, lettered as there.
describe("attacks on session deletion", () => {
  test("A: a recap fix applied before the session's world update doesn't block deleting it", async () => {
    const world = await twoSessionWorld();
    const third = await session(world.campaignId, 0);
    await setRecap(third, "The party met Marla Ven at Holomere.");
    // Fixed between processing and its world update (e.g. while the world waits on AI settings).
    await applyEdit(world.campaignId, {
      summary: "Spell Marla's name right",
      remember: null,
      changes: [{ op: "replaceInRecaps", find: "Marla Ven", replace: "Marla Venn" }],
    });
    await record(
      world.campaignId,
      third,
      update([page("Marla Venn", "npc", null, ["Runs the ferry."], "A ferrywoman.")]),
      noRecap,
      [],
    );
    const plan = await getSessionDeletionPlan(world.campaignId, third);
    // The fix can't be undone (a world update wrote since), so a refusal
    // asking for that would be a dead end.
    const [edit] = await editIds(world.campaignId);
    await expect(undoWorldEdit(world.campaignId, edit!.id, DM)).rejects.toThrow(/can't be undone/);
    expect(plan.refusal).toBeNull();
    expect(plan.rollback?.edits).toEqual([]);
    await remove(world.campaignId, third);
    // The fix stands for the other recaps, and no longer offers to put back
    // the deleted session's.
    const [fix] = await db.execute<{ undone_at: string | null; sessions: string[] }>(sql`
      select undone_at::text,
        (select coalesce(jsonb_agg(r->'sessionId'), '[]') from jsonb_array_elements(snapshot->'recaps') r) as sessions
      from world_edits where id = ${edit!.id}`);
    expect(fix!.undone_at).toBeNull();
    expect(fix!.sessions).not.toContain(third);
  });

  test("B: the deleted session's own recap, regenerated after a fix, doesn't stop the undo", async () => {
    const world = await twoSessionWorld();
    await setRecap(world.accident, "The party met Marla Ven.");
    await applyEdit(world.campaignId, {
      summary: "Spell Marla's name right",
      remember: null,
      changes: [{ op: "replaceInRecaps", find: "Marla Ven", replace: "Marla Venn" }],
    });
    // An admin regenerates the session's recap afterwards.
    await setRecap(world.accident, "A regenerated recap about Marla Ven.");
    await expect(remove(world.campaignId, world.accident)).resolves.toBeTruthy();
  });

  test("C: a world update recorded before pages_before was kept rolls back, keeping page kinds, and says so", async () => {
    const world = await twoSessionWorld();
    await db.execute(
      sql`update world_updates set pages_before = null where session_id = ${world.accident}`,
    );
    const plan = await getSessionDeletionPlan(world.campaignId, world.accident);
    expect(plan.refusal).toBeNull();
    expect(plan.rollback?.kindsKept).toBe(true);
    await remove(world.campaignId, world.accident);
    const after = await worldOf(world.campaignId);
    // Everything goes back but the kind the accident gave the figure, which
    // Libby can't know was "other" before; the dialog warned.
    expect(after.pages.find(isFigure)).toMatchObject({ kind: "npc" });
    expect(after.pages.map((row) => (isFigure(row) ? { ...row, kind: "other" } : row))).toEqual(
      world.before.pages,
    );
    expect({ ...after, pages: [] }).toEqual({ ...world.before, pages: [] });
  });

  test("D: merges in both directions and a rename with a redirect after the session roll back exactly", async () => {
    const world = await twoSessionWorld();
    await applyEdit(world.campaignId, {
      summary: "Rename the hag",
      remember: null,
      changes: [{ op: "rename", page: "sea-hag", name: "Gull Rock Hag", keepOldName: true }],
    });
    await applyEdit(world.campaignId, {
      summary: "The figure is the hag",
      remember: null,
      changes: [{ op: "merge", page: "hooded-figure", into: "gull-rock-hag" }],
    });
    await applyEdit(world.campaignId, {
      summary: "Split the key",
      remember: null,
      changes: [
        {
          op: "split",
          page: "silver-key",
          name: "Bell Clapper",
          kind: "item",
          facts: [2],
          aliases: [],
          summary: "A clapper.",
        },
      ],
    });
    await remove(world.campaignId, world.accident);
    expect(await worldOf(world.campaignId)).toEqual(world.before);
  });

  test("E: an older-session page merged INTO the session's page comes back", async () => {
    const world = await twoSessionWorld();
    await applyEdit(world.campaignId, {
      summary: "The key belongs on the hag's page",
      remember: null,
      changes: [{ op: "merge", page: "silver-key", into: "sea-hag" }],
    });
    await remove(world.campaignId, world.accident);
    expect(await worldOf(world.campaignId)).toEqual(world.before);
  });

  test("F: an Ask Libby apply racing the delete never deadlocks, undoes it unlisted, or leaves edits on a deleted session", async () => {
    for (let i = 0; i < 5; i++) {
      const world = await twoSessionWorld();
      const { proposalId } = await proposeWorldEdit(world.campaignId, DM, {
        summary: "Add a fact to the key",
        remember: null,
        changes: [{ op: "addFact", page: "silver-key", text: `Fact ${i}` }],
      });
      // The dialog listed no changes; the delete either goes first or, if the
      // apply wins, is refused because the list changed.
      const [del, apply] = await Promise.allSettled([
        deleteSession(world.campaignId, world.accident, DM, []),
        applyWorldEditProposal(world.campaignId, DM, proposalId!),
      ]);
      if (del.status === "rejected") {
        expect(del.reason).toBeInstanceOf(SessionDeletionError);
        expect(String(del.reason)).toMatch(/changed the world/);
        expect(await sessionExists(world.accident)).toBe(true);
        continue;
      }
      const rows = await db.execute(sql`
        select r.session_id from world_page_revisions r join world_pages p on p.id = r.page_id
        where p.campaign_id = ${world.campaignId} and r.session_id = ${world.accident}`);
      expect(rows).toHaveLength(0);
      if (apply.status === "rejected") throw apply.reason;
    }
  });

  test("G: on a double submit the second request is not found and the world rolls back once", async () => {
    const world = await twoSessionWorld();
    const results = await Promise.allSettled([
      remove(world.campaignId, world.accident),
      remove(world.campaignId, world.accident),
    ]);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(SessionDeletionError);
    expect((rejected[0]!.reason as InstanceType<typeof SessionDeletionError>).status).toBe(404);
    expect(await worldOf(world.campaignId)).toEqual(world.before);
  });

  test("H: an edit applied before the session's update stays, even when a pending row's clock ran ahead", async () => {
    const campaignId = await campaign();
    const first = await session(campaignId, 14);
    const second = await session(campaignId, 1);
    await record(
      campaignId,
      first,
      update([page("Silver Key", "item", null, ["Found in a cave."], "A key.")]),
      noRecap,
      [],
    );
    // The second session's first attempt failed; recordWorldUpdateFailure stamps
    // updated_at with the worker's clock, here 2 minutes ahead of Postgres.
    await db.execute(sql`
      insert into world_updates (session_id, campaign_id, status, attempts, updated_at)
      values (${second}, ${campaignId}, 'pending', 1, now() + interval '2 minutes')`);
    await applyEdit(campaignId, {
      summary: "Rename the key before session 2 is written",
      remember: null,
      changes: [{ op: "rename", page: "silver-key", name: "Bell Key", keepOldName: false }],
    });
    await record(
      campaignId,
      second,
      update([page("Sea Hag", "npc", null, ["Lives under Gull Rock."], "A hag.")]),
      noRecap,
      [],
    );
    const plan = await getSessionDeletionPlan(campaignId, second);
    // The rename predates session 2's update, so deleting session 2 must keep it.
    expect(plan.rollback?.edits ?? []).toEqual([]);
  });

  test("I: a pending world job (the 60s poll while another session processes) doesn't block deleting a session already in the world", async () => {
    const world = await twoSessionWorld();
    // The world chain re-enqueues itself every minute while any session has an
    // active run; simulate that poll job sitting in 'created'.
    await enqueueWorldUpdate({ campaignId: world.campaignId });
    const plan = await getSessionDeletionPlan(world.campaignId, world.accident);
    expect(plan.refusal).toBeNull();
    // A finished session the world hasn't written yet may be the one the job
    // is writing, so that one still waits.
    const unwritten = await session(world.campaignId, 0);
    const waiting = await getSessionDeletionPlan(world.campaignId, unwritten);
    expect(waiting.refusal).toMatch(/right now/);
  });
  test("J: a held proposal naming a session by number still fixes that session after renumbering", async () => {
    const campaignId = await campaign();
    const failed = await session(campaignId, 10, "failed");
    const two = await session(campaignId, 5);
    const three = await session(campaignId, 2);
    const four = await session(campaignId, 1);
    await setRecap(four, "Marla Ven sailed away.");
    await setRecap(two, "They met Marla Ven at the ferry.");
    await setRecap(three, "Marla Ven betrayed them.");
    // Libby proposes fixing session 3's recap, by number.
    const { proposalId, preview } = await proposeWorldEdit(campaignId, PLAYER, {
      summary: "Fix Marla's name in session 3",
      remember: null,
      changes: [
        { op: "editRecap", session: "3", field: "recap", find: "Marla Ven", replace: "Marla Venn" },
      ],
    });
    expect(preview.errors).toEqual([]);
    // The DM deletes the failed test session, so every later session renumbers.
    await remove(campaignId, failed);
    await applyWorldEditProposal(campaignId, PLAYER, proposalId!);
    const rows = await db.execute<{ id: string; recap: string }>(sql`
      select id, recap_sections->'sections'->>'recap' as recap from sessions
      where id in (${two}, ${three}, ${four}) order by started_at`);
    // The proposal the player saw was for session 3 (now session 2): it must be the one fixed.
    expect(rows.map((r) => r.recap)).toEqual([
      "They met Marla Ven at the ferry.",
      "Marla Venn betrayed them.",
      "Marla Ven sailed away.",
    ]);
  });
  test("K: an update computed from the world before a delete is refused, not written over it", async () => {
    const world = await twoSessionWorld();
    const later = await session(world.campaignId, 0);
    // The worker read the world (with the hag) and called the model before
    // the delete committed.
    const version = await worldVersion(db, world.campaignId);
    const stale = update([
      page("Sea Hag", "npc", "sea-hag", ["She cursed the bell."], "A hag of the drowned coast."),
    ]);
    await remove(world.campaignId, world.accident);
    await expect(
      recordWorldUpdate(world.campaignId, later, stale, noRecap, [], version),
    ).resolves.toBe("stale");
    const pages = await db.execute<{ slug: string }>(sql`
      select slug from world_pages where campaign_id = ${world.campaignId} order by slug`);
    expect(pages.map((row) => row.slug)).not.toContain("sea-hag");
    // Nothing was written for the later session, so the job starts it again.
    expect((await worldOf(world.campaignId)).updates).toEqual([
      { session_id: world.first, status: "done" },
    ]);
  });

  test("K: racing, either the delete wins and the update is refused, or the update wins and the delete is", async () => {
    for (let i = 0; i < 5; i++) {
      const world = await twoSessionWorld();
      const later = await session(world.campaignId, 0);
      const version = await worldVersion(db, world.campaignId);
      const stale = update([
        page("Sea Hag", "npc", "sea-hag", ["She cursed the bell."], "A hag of the drowned coast."),
      ]);
      const [del, rec] = await Promise.allSettled([
        deleteSession(world.campaignId, world.accident, DM, []),
        recordWorldUpdate(world.campaignId, later, stale, noRecap, [], version),
      ]);
      const slugs = (
        await db.execute<{ slug: string }>(sql`
          select slug from world_pages where campaign_id = ${world.campaignId}`)
      ).map((row) => row.slug);
      if (del.status === "fulfilled") {
        expect(rec).toEqual({ status: "fulfilled", value: "stale" });
        expect(slugs).not.toContain("sea-hag");
      } else {
        expect(rec).toEqual({ status: "fulfilled", value: "recorded" });
        expect(String(del.reason)).toMatch(/builds on what this session added/);
      }
    }
  });

  test("L: an Ask Libby change applied after the dialog was shown stops the delete", async () => {
    const world = await twoSessionWorld();
    const plan = await getSessionDeletionPlan(world.campaignId, world.accident);
    expect(plan.rollback?.edits).toEqual([]);
    // A player applies a fix to an older page while the DM reads the dialog.
    await applyEdit(world.campaignId, {
      summary: "A player's fix to the key",
      remember: null,
      changes: [{ op: "addFact", page: "silver-key", text: "It is cold to the touch." }],
    });
    // The DM confirms the plan they were shown, which listed no changes.
    await expect(deleteSession(world.campaignId, world.accident, DM, [])).rejects.toThrow(
      /changed the world/,
    );
    const edits = await editIds(world.campaignId);
    expect(edits.map((e) => e.undone_at)).toEqual([null]);
    expect(await sessionExists(world.accident)).toBe(true);
    // Shown the new list, they can confirm it.
    await deleteSession(world.campaignId, world.accident, DM, [edits[0]!.id]);
    expect((await editIds(world.campaignId))[0]!.undone_at).not.toBeNull();
  });

  test("M: an avatar uploaded to an older page after an Ask Libby change keeps showing", async () => {
    const world = await twoSessionWorld();
    await applyEdit(world.campaignId, {
      summary: "Fix the key's summary",
      remember: null,
      changes: [{ op: "setSummary", page: "silver-key", summary: "The bell key." }],
    });
    const avatarId = await setWorldPageAvatar(
      world.keyId,
      {
        bucket: "libby-artifacts",
        objectKey: "k.webp",
        contentType: "image/webp",
        byteSize: 1,
        sha256: "0".repeat(64),
      },
      DM,
    );
    await remove(world.campaignId, world.accident);
    const [key] = await db.execute<{ avatar_id: string | null }>(
      sql`select avatar_id from world_pages where id = ${world.keyId}`,
    );
    expect(key!.avatar_id).toBe(avatarId);
  });
});
