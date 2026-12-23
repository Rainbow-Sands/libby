import { sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import type { SessionStatus, WorldUpdateStatus } from "./domain.ts";
import { JOB_QUEUES } from "./jobs.ts";
import type { OrphanedObject } from "./orphaned-objects.ts";
import {
  relinkRecaps,
  restoreWorldEditSnapshot,
  type WorldEditSnapshot,
} from "./world-edit-store.ts";
import { lockWorld } from "./world-store.ts";
import type { WorldPageBefore } from "./world.ts";
import { dmBillingEnabled } from "./users.ts";

export class SessionDeletionError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409 = 409) {
    super(message);
    this.status = status;
  }
}

// An Ask Libby change that deleting the session would undo.
export interface SessionDeletionEdit {
  id: string;
  summary: string;
  appliedBy: string;
  appliedAt: Date;
}

// Everything that decides whether a session can be deleted and what deleting
// it takes back out of the world, read in one query.
export interface SessionDeletionFacts {
  campaignId: string;
  status: SessionStatus;
  activeRunId: string | null;
  // Its active run waits for the DM's billing with all its audio saved, which
  // may last for good, so nobody has to wait for it to finish.
  waitsForBilling: boolean;
  // Whether any of the session is transcribed, and whether it has a recap.
  transcribed: boolean;
  hasRecap: boolean;
  // The campaign's world chain waits for billing too.
  worldWaitsForBilling: boolean;
  // The session's world update, if it has one.
  worldUpdate: { status: WorldUpdateStatus; pagesBefore: WorldPageBefore[] | null } | null;
  // What the session wrote into the world.
  revisions: number;
  pagesCreated: number;
  pagesRevised: number;
  // Of those, the ones that are character pages now: a world update may have
  // linked them to the player whose character they are.
  charactersRevised: number;
  moments: number;
  recapLinks: number;
  // The newest later session that is in the world, or whose recap links lead
  // to a page this session created; either way it was built on this one.
  builtOnBy: { number: number; title: string | null } | null;
  // A world update job for the campaign is queued or running.
  worldJobPending: boolean;
  // Ask Libby changes applied after this session's world update, newest first.
  editsAfter: SessionDeletionEdit[];
  // Other changes that could still be undone and name this session anywhere
  // but in the recaps they fixed. (A fixed recap of this session just goes
  // with it: deleting drops it from those changes' undo.)
  otherEditsCiting: number;
}

export interface SessionDeletionPlan {
  // Why Libby can't delete the session right now, or null when it can.
  refusal: string | null;
  // Set for a session waiting for billing that has no recap yet: whether
  // any of it is transcribed, so the dialog says what deleting it really loses.
  unrecapped: { transcribed: boolean } | null;
  // What deleting it takes out of the world, or null when it never reached it.
  rollback: {
    pagesCreated: number;
    pagesRevised: number;
    edits: SessionDeletionEdit[];
    // The session's world update was written before Libby kept the rewritten
    // pages' kind and player (world_updates.pages_before), so those stay as
    // they are now; their facts and names still go back.
    kindsKept: boolean;
    // As kindsKept, and a rewritten page is a character page now, so the
    // player it is linked to stays too.
    playersKept: boolean;
  } | null;
}

function sessionLabel(session: { number: number; title: string | null }): string {
  return session.title
    ? `Session ${session.number} · ${session.title}`
    : `Session ${session.number}`;
}

export function inWorld(facts: SessionDeletionFacts): boolean {
  return (
    facts.revisions + facts.pagesCreated + facts.moments + facts.recapLinks > 0 ||
    facts.worldUpdate?.status === "done"
  );
}

// Whether Libby can delete the session. A session that reached the world can
// only go while it is the newest one there: the world is built session by
// session, and a later session's pages build on what this one wrote.
export function sessionDeletionRefusal(
  facts: SessionDeletionFacts | undefined,
  campaignId: string,
): SessionDeletionError | null {
  if (!facts || facts.campaignId !== campaignId) {
    return new SessionDeletionError("Libby can't find that session.", 404);
  }
  if (facts.status === "recording" || facts.status === "closing") {
    return new SessionDeletionError(
      "Libby is still recording this session. Stop the recording with /stop in Discord, then delete it.",
    );
  }
  const unfinished = facts.status !== "done" && facts.status !== "failed";
  if ((facts.activeRunId || unfinished) && !facts.waitsForBilling) {
    return new SessionDeletionError(
      "Libby is still working on this session. Wait until it finishes or fails, then delete it.",
    );
  }
  if (
    facts.worldUpdate?.status === "pending" &&
    (facts.worldJobPending || !facts.worldWaitsForBilling)
  ) {
    return new SessionDeletionError(
      "Libby is still writing this session into the world. Delete it once that's finished.",
    );
  }
  // A finished session the world hasn't settled may be the one a queued or
  // running update is about to write. Updates for later sessions don't stop
  // it: recordWorldUpdate refuses one read from the world before the delete.
  if (facts.worldJobPending && facts.status === "done" && !facts.worldUpdate) {
    return new SessionDeletionError(
      "Libby is writing to this campaign's world right now. Try again in a few minutes.",
    );
  }
  if (inWorld(facts) && facts.builtOnBy) {
    return new SessionDeletionError(
      `Libby wrote ${sessionLabel(facts.builtOnBy)} into the world after this one, and it builds on what this session added. Delete the newer sessions first, starting with the newest, then this one.`,
    );
  }
  if (facts.otherEditsCiting > 0) {
    return new SessionDeletionError(
      "An earlier Ask Libby change still refers to this session, so Libby can't take it out cleanly. Undo that change from the page it touched first, then delete the session.",
    );
  }
  return null;
}

function deletionPlan(
  facts: SessionDeletionFacts | undefined,
  campaignId: string,
): SessionDeletionPlan {
  const refusal = sessionDeletionRefusal(facts, campaignId);
  return {
    refusal: refusal?.message ?? null,
    unrecapped:
      facts?.waitsForBilling && !facts.hasRecap ? { transcribed: facts.transcribed } : null,
    rollback:
      facts && inWorld(facts)
        ? {
            pagesCreated: facts.pagesCreated,
            pagesRevised: facts.pagesRevised,
            edits: facts.editsAfter,
            kindsKept: facts.pagesRevised > 0 && !facts.worldUpdate?.pagesBefore,
            playersKept: facts.charactersRevised > 0 && !facts.worldUpdate?.pagesBefore,
          }
        : null,
  };
}

async function readDeletionFacts(
  queryable: typeof db | DatabaseTransaction,
  sessionId: string,
  lock: boolean,
): Promise<SessionDeletionFacts | undefined> {
  // Edits count as after the session's world update when the newest update
  // they saw (snapshot.worldUpdatedAt, read from the same column) was at least
  // this session's, so the two clocks never mix.
  const [row] = await queryable.execute<{
    campaign_id: string;
    status: SessionStatus;
    active_run_id: string | null;
    waits_for_billing: boolean;
    world_waits_for_billing: boolean;
    transcribed: boolean;
    has_recap: boolean;
    world_status: WorldUpdateStatus | null;
    pages_before: WorldPageBefore[] | null;
    revisions: number;
    pages_created: number;
    pages_revised: number;
    characters_revised: number;
    moments: number;
    recap_links: number;
    built_on_by: { number: number; title: string | null } | null;
    world_job_pending: boolean;
    edits_after:
      | { id: string; summary: string; appliedBy: string; appliedAt: string; cites: boolean }[]
      | null;
    other_edits_citing: number;
  }>(sql`
    with
      s as (
        select id, campaign_id, status, active_run_id, started_at,
          (recap is not null or recap_sections is not null) as has_recap
        from sessions where id = ${sessionId}
        ${lock ? sql`for update` : sql``}
      ),
      u as (select status, updated_at, pages_before from world_updates where session_id = ${sessionId}),
      after_edits as (
        select e.id, e.summary, e.created_at, coalesce(usr.username, 'someone') as applied_by,
          strpos((e.snapshot - 'recaps')::text, ${sessionId}) > 0 as cites
        from world_edits e
        join s on e.campaign_id = s.campaign_id
        join u on u.status <> 'pending'
        left join users usr on usr.id = e.user_id
        where e.undone_at is null
          and e.snapshot->>'worldUpdatedAt' is not null
          and (e.snapshot->>'worldUpdatedAt')::timestamp >= u.updated_at
      )
    select
      s.campaign_id,
      s.status,
      s.active_run_id,
      s.status not in ('recording', 'closing')
        and exists (
          select 1 from processing_runs run
          where run.id = s.active_run_id and run.billing_waiting_since is not null
        )
        -- A per-player track still being cut into clips has a job at work.
        and not exists (
          select 1 from session_segments clip
          where clip.session_id = s.id and clip.audio_status = 'recording'
        ) as waits_for_billing,
      exists (
        select 1 from campaign_billing_waits wait
        where wait.campaign_id = s.campaign_id and wait.work = 'world'
      ) as world_waits_for_billing,
      exists (
        select 1 from session_artifacts a
        where a.session_id = s.id and a.kind = 'transcript' and a.is_current
      ) or exists (
        select 1 from session_segments clip
        where clip.session_id = s.id and clip.transcription_status = 'completed'
      ) as transcribed,
      s.has_recap,
      u.status as world_status,
      u.pages_before,
      (select count(*)::int from world_page_revisions r where r.session_id = s.id) as revisions,
      (select count(*)::int from world_pages p where p.created_in_session_id = s.id) as pages_created,
      (select count(*)::int from world_page_revisions r
        join world_pages p on p.id = r.page_id
        where r.session_id = s.id and p.created_in_session_id <> s.id) as pages_revised,
      (select count(*)::int from world_page_revisions r
        join world_pages p on p.id = r.page_id
        where r.session_id = s.id and p.created_in_session_id <> s.id
          and p.kind = 'character') as characters_revised,
      (select count(*)::int from world_page_moments m where m.session_id = s.id) as moments,
      (select count(*)::int from world_recap_links l where l.session_id = s.id) as recap_links,
      (select json_build_object(
          'number', (select count(*)::int from sessions n
            where n.campaign_id = s.campaign_id and n.started_at <= later.started_at),
          'title', later.title)
        from sessions later
        where later.campaign_id = s.campaign_id
          and later.id <> s.id
          and (
            (later.started_at > s.started_at and (
              exists (select 1 from world_page_revisions r where r.session_id = later.id)
              or exists (select 1 from world_pages p where p.created_in_session_id = later.id)
              or exists (select 1 from world_page_moments m where m.session_id = later.id)
              or exists (select 1 from world_recap_links l where l.session_id = later.id)
              or exists (select 1 from world_updates w where w.session_id = later.id and w.status = 'done')
            ))
            or exists (
              select 1 from world_recap_links l
              join world_pages p on p.id = l.page_id
              where l.session_id = later.id and p.created_in_session_id = s.id
            )
          )
        order by later.started_at desc
        limit 1) as built_on_by,
      exists (
        select 1 from pgboss.job j
        where j.name = ${JOB_QUEUES.updateCampaignWorld}
          and j.data->>'campaignId' = s.campaign_id::text
          and j.state in ('created', 'retry', 'active')
      ) as world_job_pending,
      (select json_agg(json_build_object(
          'id', a.id, 'summary', a.summary, 'appliedBy', a.applied_by, 'appliedAt', a.created_at,
          'cites', a.cites)
          order by a.created_at desc)
        from after_edits a) as edits_after,
      (select count(*)::int from world_edits e
        where e.campaign_id = s.campaign_id and e.undone_at is null
          and e.id not in (select id from after_edits)
          and strpos((e.snapshot - 'recaps')::text, s.id) > 0) as other_edits_citing
    from s
    left join u on true
  `);
  if (!row) return undefined;
  const editsAfter = row.edits_after ?? [];
  const facts: SessionDeletionFacts = {
    campaignId: row.campaign_id,
    status: row.status,
    activeRunId: row.active_run_id,
    waitsForBilling: row.waits_for_billing,
    worldWaitsForBilling: row.world_waits_for_billing,
    transcribed: row.transcribed,
    hasRecap: row.has_recap,
    worldUpdate: row.world_status
      ? { status: row.world_status, pagesBefore: row.pages_before }
      : null,
    revisions: row.revisions,
    pagesCreated: row.pages_created,
    pagesRevised: row.pages_revised,
    charactersRevised: row.characters_revised,
    moments: row.moments,
    recapLinks: row.recap_links,
    builtOnBy: row.built_on_by,
    worldJobPending: row.world_job_pending,
    editsAfter: editsAfter.map(({ cites: _cites, ...edit }) => ({
      ...edit,
      appliedAt: new Date(edit.appliedAt),
    })),
    otherEditsCiting: row.other_edits_citing,
  };
  // Changes after an update that wrote nothing don't build on the session;
  // they stay, unless they name it.
  if (!inWorld(facts)) {
    facts.otherEditsCiting += editsAfter.filter((edit) => edit.cites).length;
    facts.editsAfter = [];
  }
  return facts;
}

// What deleting the session would do, for the confirmation dialog:
// deleteSession checks again under lock.
export async function getSessionDeletionPlan(
  campaignId: string,
  sessionId: string,
): Promise<SessionDeletionPlan> {
  return deletionPlan(await readDeletionFacts(db, sessionId, false), campaignId);
}

export interface DeletedSession {
  // Whether the session was taken back out of the world first.
  rolledBack: boolean;
  // Its stored audio, transcripts and ledgers, and the avatars of pages it
  // created, now listed in orphaned_objects for removal.
  objects: OrphanedObject[];
}

function sameEdits(planned: SessionDeletionEdit[], confirmed: readonly string[]): boolean {
  const ids = new Set(confirmed);
  return planned.length === ids.size && planned.every((edit) => ids.has(edit.id));
}

// Takes the session back out of the world, as it stood before its world
// update: first the Ask Libby changes applied since, newest first, from their
// own snapshots, then everything the update wrote. The caller holds the world
// lock and has checked that no later session built on it. Lists the avatars of
// the pages it removed in orphaned_objects, returning them, and says whether
// any recap was restored.
async function rollBackWorldUpdate(
  tx: DatabaseTransaction,
  sessionId: string,
  facts: SessionDeletionFacts,
  userId: string,
): Promise<{ avatars: OrphanedObject[]; restoredRecaps: boolean }> {
  let restoredRecaps = false;
  if (facts.editsAfter.length) {
    const ids = facts.editsAfter.map((edit) => edit.id);
    const edits = await tx.execute<{ id: string; snapshot: WorldEditSnapshot }>(sql`
      select id, snapshot from world_edits
      where id in (${sql.join(
        ids.map((id) => sql`${id}::uuid`),
        sql`, `,
      )})
      order by created_at desc
    `);
    // This session's recap goes with it, and a recap rewritten since a change
    // fixed it no longer holds the fix, so neither is put back. Undoing alone
    // refuses the second; here refusing would leave no way to delete.
    for (const edit of edits) {
      const restored = await restoreWorldEditSnapshot(tx, edit, userId, {
        droppedSessionId: sessionId,
        keepRewrittenRecaps: true,
        dropMovedSlugs: true,
      });
      if (restored) restoredRecaps = true;
    }
  }

  // Updates written before pages_before was kept leave kinds and players as
  // they are (kindsKept in the plan says so).
  const pagesBefore = facts.worldUpdate?.pagesBefore ?? [];
  if (pagesBefore.length) {
    const values = sql.join(
      pagesBefore.map(
        (page) =>
          sql`(${page.id}::uuid, ${page.kind}::text, ${page.memberUserId}::text, ${page.updatedAt}::timestamp)`,
      ),
      sql`, `,
    );
    await tx.execute(sql`
      update world_pages as p
      set kind = v.kind, member_user_id = v.member_user_id, updated_at = v.updated_at
      from (values ${values}) as v(id, kind, member_user_id, updated_at)
      where p.id = v.id`);
  }

  // Data-modifying CTEs run on one snapshot, so each reads the pages the
  // session created before any of them is gone; foreign keys are checked at
  // the end of the statement, once every dependent row is deleted.
  const avatars = await tx.execute<OrphanedObject>(sql`
    with
      created as (select id from world_pages where created_in_session_id = ${sessionId}),
      moments as (
        delete from world_page_moments
        where session_id = ${sessionId} or page_id in (select id from created)
      ),
      links as (
        delete from world_recap_links
        where session_id = ${sessionId} or page_id in (select id from created)
      ),
      revisions as (
        delete from world_page_revisions
        where session_id = ${sessionId} or page_id in (select id from created)
      ),
      redirects as (delete from world_page_redirects where page_id in (select id from created)),
      avatars as (
        delete from world_page_avatars where page_id in (select id from created)
        returning bucket, object_key
      ),
      pages as (delete from world_pages where id in (select id from created))
    insert into orphaned_objects (kind, bucket, object_key)
    select 'artifact', bucket, object_key from avatars
    returning id, kind, bucket, object_key as "objectKey"
  `);
  return { avatars: [...avatars], restoredRecaps };
}

// Holds a session whose run waits for billing, in the order everything holding
// a run follows (run, then session), plus its clips. Each lock is taken only
// if it is free, so this never waits for a transaction that waits for it: a
// release starting the run, a clip being transcribed, a late clip saving. True
// when it holds them; false when the session has no such run.
async function lockWaitingSession(tx: DatabaseTransaction, sessionId: string): Promise<boolean> {
  try {
    const run = await tx.execute(sql`
      select id from processing_runs
      where id = (select active_run_id from sessions where id = ${sessionId})
        and billing_waiting_since is not null
      for update nowait
    `);
    if (!run.length) return false;
    await tx.execute(sql`select id from sessions where id = ${sessionId} for update nowait`);
    await tx.execute(
      sql`select segment_id from session_segments where session_id = ${sessionId} for update nowait`,
    );
    return true;
  } catch (error) {
    if ((error as { cause?: { code?: string } }).cause?.code !== LOCK_NOT_AVAILABLE) throw error;
    throw new SessionDeletionError(
      "Libby is busy with this session right now. Try again in a moment.",
    );
  }
}

const LOCK_NOT_AVAILABLE = "55P03";

// Deletes a finished or failed session, or one waiting for billing, and every row that belongs to it, in one
// transaction under the campaign's world lock. A session in the world is first
// rolled back out of it (see rollBackWorldUpdate). confirmedEditIds are the Ask
// Libby changes the person was shown would be undone; if that list no longer
// matches, nothing is deleted. Processing runs, artifacts and segments go by
// cascade, and their stored objects are listed in orphaned_objects in the same
// transaction, so the caller (or the worker's sweep) can remove them.
export async function deleteSession(
  campaignId: string,
  sessionId: string,
  userId: string,
  confirmedEditIds: readonly string[],
): Promise<DeletedSession> {
  const { deleted, restoredRecaps } = await db.transaction(async (tx) => {
    await lockWorld(tx, campaignId);
    const held = await lockWaitingSession(tx, sessionId);
    const facts = await readDeletionFacts(tx, sessionId, true);
    // Only under those locks may a session go while it has an active run.
    if (facts && !held) facts.waitsForBilling = false;
    const refusal = sessionDeletionRefusal(facts, campaignId);
    if (refusal) throw refusal;
    const rolledBack = inWorld(facts!);
    if (!sameEdits(rolledBack ? facts!.editsAfter : [], confirmedEditIds)) {
      throw new SessionDeletionError(
        "Someone changed the world while you were deciding, so deleting this session would undo something different now. Libby has updated the list; look it over and delete again.",
      );
    }

    const rollback = rolledBack
      ? await rollBackWorldUpdate(tx, sessionId, facts!, userId)
      : { avatars: [], restoredRecaps: false };

    // The selects read the statement's starting snapshot, so they still see
    // the segments and artifacts the session's cascade removes. Changes that
    // fixed this session's recap stop offering to put it back.
    const objects = await tx.execute<OrphanedObject>(sql`
      with
        stored as (
          select 'audio' as kind, null::text as bucket, audio_object_key as key
          from session_segments where session_id = ${sessionId}
          union all
          select 'artifact', bucket, object_key
          from session_artifacts where session_id = ${sessionId}
          union all
          -- A room upload's whole recording, and its Who's who samples
          -- (speakerSampleObjectKey; its ids need no URL encoding).
          select 'audio', null, recording_object_key
          from sessions where id = ${sessionId} and recording_object_key is not null
          union all
          select 'artifact', null,
            'campaigns/' || ${campaignId} || '/sessions/' || ${sessionId} || '/speakers/' || sample || '.ogg'
          from session_speakers, jsonb_array_elements_text(samples) as sample
          where session_id = ${sessionId}
        ),
        edits as (
          update world_edits e
          set snapshot = jsonb_set(e.snapshot, '{recaps}', coalesce(
            (select jsonb_agg(r) from jsonb_array_elements(e.snapshot->'recaps') r
              where r->>'sessionId' <> ${sessionId}),
            '[]'::jsonb))
          where e.campaign_id = ${campaignId}
            and e.snapshot->'recaps' @> ${JSON.stringify([{ sessionId }])}::jsonb
        ),
        link_runs as (delete from world_recap_link_runs where session_id = ${sessionId}),
        updates as (delete from world_updates where session_id = ${sessionId}),
        -- A deleted session keeps its trial slot used (a failed one, or one
        -- Libby never ran AI on, never used one): the campaign's DM is
        -- charged it once the row is gone.
        -- With billing off there is no trial, so nothing is counted.
        trial as (
          update users set dm_trial_sessions_deleted = dm_trial_sessions_deleted + 1
          where ${dmBillingEnabled()} and id in (
            select user_id from campaign_members
            where campaign_id = ${campaignId} and role = 'dm'
          )
          and exists (
            select 1 from sessions
            where id = ${sessionId} and campaign_id = ${campaignId} and status <> 'failed'
              and billing_basis is not null
          )
          -- Nor one that took its slot but was still waiting: its release lost
          -- to this delete before Libby did anything.
          and not (
            exists (
              select 1 from processing_runs
              where id = (select active_run_id from sessions where id = ${sessionId})
                and billing_waiting_since is not null
            )
            and not exists (
              select 1 from processing_runs where session_id = ${sessionId} and status = 'done'
            )
            and not exists (
              select 1 from session_segments
              where session_id = ${sessionId} and transcription_status = 'completed'
            )
          )
        ),
        tombstone as (
          insert into deleted_sessions (id)
          select id from sessions where id = ${sessionId} and campaign_id = ${campaignId}
          on conflict do nothing
        ),
        removed as (delete from sessions where id = ${sessionId} and campaign_id = ${campaignId})
      insert into orphaned_objects (kind, bucket, object_key)
      select kind, bucket, key from stored
      returning id, kind, bucket, object_key as "objectKey"
    `);
    return {
      deleted: { rolledBack, objects: [...objects, ...rollback.avatars] },
      restoredRecaps: rollback.restoredRecaps,
    };
  });
  // An undone change put a recap back, so its links follow the restored text.
  if (restoredRecaps) await relinkRecaps(campaignId);
  return deleted;
}
