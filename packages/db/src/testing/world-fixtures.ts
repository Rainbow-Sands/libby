import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import { db } from "../client.ts";
import {
  applyWorldEditProposal,
  deleteSession,
  getSessionDeletionPlan,
  proposeWorldEdit,
  recordWorldUpdate,
  worldVersion,
} from "../index.ts";
import type { WorldRecap, WorldUpdate } from "../world.ts";

// A small world for the session deletion tests: campaigns, sessions, world
// updates written as the worker writes them, Ask Libby edits, and a reader
// for every world row of a campaign.

export const DM = "900000000000000001";
export const PLAYER = "900000000000000002";

let sessionCount = 0;

export async function campaign(): Promise<string> {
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

export async function session(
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

// A finished session whose run ended `hoursAgo` hours back, with a current
// transcript with lines, so its run wrote a recap (and a ledger unless it is from before ledgers), and no world
// update: the world chain stops here when the job that should take it next
// was lost, or, for a session from before ledgers, on purpose until its
// recap is rewritten.
export async function unstartedSession(
  campaignId: string,
  daysAgo: number,
  options: { ledger?: boolean; hoursAgo?: number } = {},
) {
  const sessionId = await session(campaignId, daysAgo);
  const runId = randomUUID();
  const ended = sql`(now() at time zone 'UTC') - make_interval(hours => ${options.hoursAgo ?? 3})`;
  await db.execute(sql`
    insert into processing_runs (id, session_id, kind, status, recap, created_at, updated_at, finished_at)
    values (${runId}, ${sessionId}, 'recording', 'done', 'recap', ${ended}, ${ended}, ${ended})`);
  const kinds = options.ledger === false ? ["transcript"] : ["transcript", "session_ledger"];
  for (const kind of kinds) {
    await db.execute(sql`
      insert into session_artifacts (session_id, generated_by_run_id, kind, bucket, object_key,
        content_type, byte_size, sha256, is_current)
      values (${sessionId}, ${runId}, ${kind}, 'artifacts', ${`${sessionId}/${kind}.json`},
        'application/json', 1, ${"0".repeat(64)}, true)`);
  }
  return { sessionId, runId };
}

// Writes a session's world update as the worker does, from the world as it
// stands.
export async function record(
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
export async function remove(campaignId: string, sessionId: string) {
  const plan = await getSessionDeletionPlan(campaignId, sessionId);
  const edits = plan.rollback?.edits.map((edit) => edit.id) ?? [];
  return deleteSession(campaignId, sessionId, DM, edits);
}

export const noRecap: WorldRecap = { epicMoments: [], openThreads: [], newFaces: [] };

export function page(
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
    nameRevealed: false,
    related: [],
    openThreads: [],
    newFaces: [],
    summary,
  };
}

export function update(pages: WorldUpdate["pages"], epicMoments: WorldUpdate["epicMoments"] = []) {
  return { pages, possibleDuplicates: [], nameCorrections: [], epicMoments } as WorldUpdate;
}

export async function applyEdit(campaignId: string, edit: Parameters<typeof proposeWorldEdit>[2]) {
  const { proposalId, preview } = await proposeWorldEdit(campaignId, DM, edit);
  expect(preview.errors).toEqual([]);
  return applyWorldEditProposal(campaignId, DM, proposalId!);
}

const allRows = async (query: ReturnType<typeof sql>) => [...(await db.execute(query))];
export const isFigure = (row: Record<string, unknown>) => row.slug === "hooded-figure";

// Every world row of a campaign, in a stable order. Page timestamps are left
// out: undoing an Ask Libby change stamps the pages it puts back.
export async function worldOf(campaignId: string) {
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

export async function linkRecap(
  campaignId: string,
  sessionId: string,
  pageId: string,
  phrase: string,
) {
  await db.execute(sql`
    insert into world_recap_links (session_id, page_id, field, phrase, occurrence, position)
    values (${sessionId}, ${pageId}, 'recap', ${phrase}, 1, 0)`);
  await db.execute(sql`
    insert into world_recap_link_runs (session_id, campaign_id, recap_hash, status)
    values (${sessionId}, ${campaignId}, ${"0".repeat(32)}, 'done')`);
}

export async function findPageId(campaignId: string, slug: string): Promise<string> {
  const [row] = await db.execute<{ id: string }>(sql`
    select id from world_pages where campaign_id = ${campaignId} and slug = ${slug}`);
  return row!.id;
}

export async function sessionExists(id: string): Promise<boolean> {
  const rows = await db.execute(sql`select 1 from sessions where id = ${id}`);
  return rows.length > 0;
}

// A campaign whose first session made the silver key (and a figure the world
// only knew as "other"), and whose second, the accident, revised the key,
// named the figure an NPC, introduced the hag with a moment, recap link and
// avatar, and was followed by Ask Libby changes.
export async function twoSessionWorld() {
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

export async function setRecap(sessionId: string, text: string) {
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

export async function editIds(campaignId: string) {
  return db.execute<{ id: string; summary: string; undone_at: string | null }>(sql`
    select id, summary, undone_at::text from world_edits where campaign_id = ${campaignId}
    order by created_at`);
}
