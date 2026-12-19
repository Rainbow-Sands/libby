import { sql } from "drizzle-orm";
import { db, type DatabaseTransaction } from "./client.ts";
import type { SessionStatus } from "./domain.ts";
import { lockWorld } from "./world-store.ts";

export class SessionDeletionError extends Error {
  readonly status: 404 | 409;
  constructor(message: string, status: 404 | 409 = 409) {
    super(message);
    this.status = status;
  }
}

// What the session's world footprint looks like, read in the same transaction
// that deletes it. Any of these means world pages cite the session.
export interface SessionDeletionState {
  campaignId: string;
  status: SessionStatus;
  activeRunId: string | null;
  worldRevisions: number;
  worldPagesCreated: number;
  worldMoments: number;
  worldRecapLinks: number;
  // Hand edits that could still be undone and whose snapshot names the session.
  undoableEdits: number;
}

// Only a session that has stopped processing and never reached the world can
// go. World pages are built session by session, oldest first, with facts that
// cite the session that taught them; removing one of those sessions would
// leave facts with no source and later revisions built on top of them. A
// failed or test session never gets that far, so it can be deleted cleanly.
export function sessionDeletionRefusal(
  state: SessionDeletionState | undefined,
  campaignId: string,
): SessionDeletionError | null {
  if (!state || state.campaignId !== campaignId) {
    return new SessionDeletionError("Libby can't find that session.", 404);
  }
  if (state.status === "recording" || state.status === "closing") {
    return new SessionDeletionError(
      "Libby is still recording this session. Stop the recording with /stop in Discord, then delete it.",
    );
  }
  if (state.activeRunId || (state.status !== "done" && state.status !== "failed")) {
    return new SessionDeletionError(
      "Libby is still working on this session. Wait until it finishes or fails, then delete it.",
    );
  }
  if (
    state.worldRevisions > 0 ||
    state.worldPagesCreated > 0 ||
    state.worldMoments > 0 ||
    state.worldRecapLinks > 0 ||
    state.undoableEdits > 0
  ) {
    return new SessionDeletionError(
      "Libby has already written this session into the campaign's world pages, so deleting it would leave facts with no source. If something it wrote there is wrong, ask Libby to correct those pages instead.",
    );
  }
  return null;
}

async function readDeletionState(
  queryable: typeof db | DatabaseTransaction,
  sessionId: string,
  lock: boolean,
): Promise<SessionDeletionState | undefined> {
  const [row] = await queryable.execute<{
    campaign_id: string;
    status: SessionStatus;
    active_run_id: string | null;
    world_revisions: number;
    world_pages_created: number;
    world_moments: number;
    world_recap_links: number;
    undoable_edits: number;
  }>(sql`
    select
      s.campaign_id,
      s.status,
      s.active_run_id,
      (select count(*)::int from world_page_revisions r where r.session_id = s.id) as world_revisions,
      (select count(*)::int from world_pages p where p.created_in_session_id = s.id) as world_pages_created,
      (select count(*)::int from world_page_moments m where m.session_id = s.id) as world_moments,
      (select count(*)::int from world_recap_links l where l.session_id = s.id) as world_recap_links,
      (select count(*)::int from world_edits e
        where e.campaign_id = s.campaign_id and e.undone_at is null
          and strpos(e.snapshot::text, s.id) > 0) as undoable_edits
    from sessions s
    where s.id = ${sessionId}
    ${lock ? sql`for update of s` : sql``}
  `);
  return (
    row && {
      campaignId: row.campaign_id,
      status: row.status,
      activeRunId: row.active_run_id,
      worldRevisions: row.world_revisions,
      worldPagesCreated: row.world_pages_created,
      worldMoments: row.world_moments,
      worldRecapLinks: row.world_recap_links,
      undoableEdits: row.undoable_edits,
    }
  );
}

// Why the session cannot be deleted right now, or null if it can. The page
// asks before offering the delete button; deleteSession checks again under lock.
export async function getSessionDeletionRefusal(
  campaignId: string,
  sessionId: string,
): Promise<string | null> {
  const state = await readDeletionState(db, sessionId, false);
  return sessionDeletionRefusal(state, campaignId)?.message ?? null;
}

export interface DeletedSessionObjects {
  // Activation audio keys, in the audio bucket.
  audioObjectKeys: string[];
  // Transcript, ledger and detailed-record objects, with the bucket each was written to.
  artifactObjects: { bucket: string; objectKey: string }[];
}

// Deletes a finished or failed session and every row that belongs to it, in one
// transaction under the campaign's world lock (so no world update or edit can
// write about it meanwhile). Processing runs, artifacts and segments go by
// cascade; the session's world update and recap-link bookkeeping are removed
// explicitly. Returns the object keys so the caller can remove the stored
// audio and artifacts once the rows are gone.
export async function deleteSession(
  campaignId: string,
  sessionId: string,
): Promise<DeletedSessionObjects> {
  return db.transaction(async (tx) => {
    await lockWorld(tx, campaignId);
    const refusal = sessionDeletionRefusal(
      await readDeletionState(tx, sessionId, true),
      campaignId,
    );
    if (refusal) throw refusal;

    // The selects read the statement's starting snapshot, so they still see
    // the segments and artifacts the session's cascade removes.
    const objects = await tx.execute<{
      kind: "audio" | "artifact";
      bucket: string | null;
      key: string;
    }>(sql`
      with
        audio as (
          select 'audio' as kind, null::text as bucket, audio_object_key as key
          from session_segments where session_id = ${sessionId}
        ),
        artifact as (
          select 'artifact' as kind, bucket, object_key as key
          from session_artifacts where session_id = ${sessionId}
        ),
        link_runs as (delete from world_recap_link_runs where session_id = ${sessionId}),
        updates as (delete from world_updates where session_id = ${sessionId}),
        removed as (delete from sessions where id = ${sessionId} and campaign_id = ${campaignId})
      select * from audio union all select * from artifact
    `);
    return {
      audioObjectKeys: objects.filter((row) => row.kind === "audio").map((row) => row.key),
      artifactObjects: objects
        .filter((row) => row.kind === "artifact")
        .map((row) => ({ bucket: row.bucket!, objectKey: row.key })),
    };
  });
}
