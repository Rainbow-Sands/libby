import {
  characterCast,
  correctLedgerSpelling,
  correctSpellings,
  getCampaignTable,
  getCampaignName,
  getLeftOutClips,
  getSessionArtifactRefs,
  getSessionDetail,
  getWorldPageHistory,
  getWorldSummary,
  listSpellingFixes,
  listWorldCorrections,
  listWorldSessions,
  resolveAiModel,
  type CampaignCastMember,
  type CampaignArtifactRefs,
  type WorldSession,
} from "@rainbot/db";
import {
  loadDetailedRecordArtifact,
  loadSessionLedgerArtifact,
  loadTranscriptArtifact,
} from "@rainbot/storage";
import type { SystemModelMessage } from "ai";
import { languageModel, type LanguageModelSettings } from "../ai/index.ts";
import {
  buildCampaignSystem,
  buildViewSystem,
  formatPageContent,
  type ChatContext,
  type ChatSurface,
  type ChatTimes,
  type SearchMaterial,
  type SessionViewMaterial,
} from "./campaign-chat.ts";

export interface CampaignChat {
  model: LanguageModelSettings;
  system: SystemModelMessage[];
  campaignName: string;
  cast: CampaignCastMember[];
  // The sessions the person may hear about: all of them, or those up to the
  // session a page is viewed as of.
  sessions: WorldSession[];
  // How session times are written, for the tools to match the prompt.
  times: ChatTimes;
  loadSession: (sessionId: string) => Promise<SessionViewMaterial | null>;
  loadSearchMaterial: (sessionIds: string[]) => Promise<Map<string, SearchMaterial>>;
}

// Sessions whose artifacts are read from storage at once by a search.
const SEARCH_READ_CONCURRENCY = 4;

export type CampaignChatResult =
  | { ok: true; chat: CampaignChat }
  | { ok: false; reason: "forbidden" | "no-campaign" | "no-model" };

// Everything Ask Libby needs to answer about a campaign: the Ask Libby model
// (the campaign's override or the default), the system prompt with the cast,
// sessions, world index and corrections, and the view the person is looking
// at. The caller's access check rides along with the first reads, and
// nothing else is loaded, nor any model built, when it fails.
export async function loadCampaignChat(options: {
  campaignId: string;
  context: ChatContext;
  surface: ChatSurface;
  // The asker's IANA time zone, for the web; Discord ignores it.
  timeZone?: string;
  canAccess: Promise<boolean>;
}): Promise<CampaignChatResult> {
  const { campaignId, context, surface } = options;
  const times: ChatTimes =
    surface === "discord" ? "discord" : { timeZone: options.timeZone ?? "UTC" };
  const [canAccess, campaignName, table, allSessions, corrections, spelling, target] =
    await Promise.all([
      options.canAccess,
      getCampaignName(campaignId),
      getCampaignTable(campaignId),
      listWorldSessions(campaignId),
      listWorldCorrections(campaignId),
      listSpellingFixes(campaignId),
      resolveAiModel("chat", campaignId),
    ]);
  if (!canAccess) return { ok: false, reason: "forbidden" };
  if (!campaignName) return { ok: false, reason: "no-campaign" };
  if (!target) return { ok: false, reason: "no-model" };
  const model = languageModel(target);
  // The players' characters, which the search tools put beside their lines.
  const cast = characterCast(table);

  // A page viewed as of a session gets answers from what was known by then:
  // the world, the sessions and the tools all stop at that session.
  const asOf =
    context.kind === "page" && context.asOf
      ? allSessions.find((session) => session.id === context.asOf)
      : undefined;
  const sessions = asOf
    ? allSessions.filter((session) => session.number <= asOf.number)
    : allSessions;
  const world = await getWorldSummary(campaignId, asOf ? { throughSession: asOf.id } : {});
  const sessionsById = new Map(sessions.map((session) => [session.id, session]));

  // Sessions processed with a ledger carry it and the full transcript; older
  // ones keep their detailed record instead. Stored ledgers and records keep
  // the spellings they were written with; spelling fixes from hand edits
  // apply as they are read. Of a voice left out in Who's who nothing is read:
  // its lines are hidden from the transcript, and the notes that may hold what
  // it said wait until they are rewritten or the voice is brought back.
  async function readArtifacts(
    refs: CampaignArtifactRefs,
    leftOutClips: ReadonlySet<string> | undefined,
  ): Promise<SearchMaterial> {
    const [ledger, detailedRecord, transcript] = await Promise.all([
      refs.ledgerArtifact && !refs.notesWithheld
        ? loadSessionLedgerArtifact(refs.ledgerArtifact)
        : null,
      !refs.ledgerArtifact && !refs.notesWithheld && refs.detailedRecordArtifact
        ? loadDetailedRecordArtifact(refs.detailedRecordArtifact)
        : null,
      refs.transcriptArtifact ? loadTranscriptArtifact(refs.transcriptArtifact) : null,
    ]);
    return {
      ledger: ledger && correctLedgerSpelling(ledger, spelling),
      detailedRecord: detailedRecord && correctSpellings(detailedRecord, spelling).text,
      transcript,
      leftOutClips,
      notesWithheld: refs.notesWithheld,
    };
  }

  async function loadSession(sessionId: string): Promise<SessionViewMaterial | null> {
    const session = sessionsById.get(sessionId);
    const [detail, leftOut] = session
      ? await Promise.all([getSessionDetail(sessionId), getLeftOutClips([sessionId])])
      : [null, null];
    if (!session || !detail || detail.campaignId !== campaignId) return null;
    return {
      session,
      recap: detail.notesWithheld ? null : detail.recap,
      recapSections: detail.notesWithheld ? null : (detail.recapSections?.sections ?? null),
      ...(await readArtifacts(detail, leftOut?.get(sessionId))),
    };
  }

  // Many sessions for a search: their artifact refs in one query, then their
  // objects a few sessions at a time.
  async function loadSearchMaterial(sessionIds: string[]): Promise<Map<string, SearchMaterial>> {
    const allowed = sessionIds.filter((id) => sessionsById.has(id));
    const [bySession, leftOut] = await Promise.all([
      getSessionArtifactRefs(campaignId, allowed),
      getLeftOutClips(allowed),
    ]);
    const refs = [...bySession];
    const materials = new Map<string, SearchMaterial>();
    for (let index = 0; index < refs.length; index += SEARCH_READ_CONCURRENCY) {
      await Promise.all(
        refs
          .slice(index, index + SEARCH_READ_CONCURRENCY)
          .map(async ([id, ref]) => materials.set(id, await readArtifacts(ref, leftOut.get(id)))),
      );
    }
    return materials;
  }

  let view =
    surface === "discord"
      ? "The person is asking in the campaign's Discord server, not from a page. Questions with no clear subject are about the campaign, most often its latest session."
      : `The person is on the campaign's home page.`;
  let sessionMaterial: SessionViewMaterial | null = null;
  if (context.kind === "world") {
    view = "The person is on the world wiki's index of every page.";
  } else if (context.kind === "page") {
    const history = await getWorldPageHistory(campaignId, context.slug);
    const current = history?.revisions
      .filter((revision) => sessionsById.has(revision.sessionId))
      .at(-1)?.content;
    if (history && current) {
      const page = formatPageContent(history.slug, history.kind, current, sessionsById);
      view = asOf
        ? `The person is looking at this world page as it stood after session ${asOf.number}, and only the campaign up to that session is shown to you. Answer from what was known by then. If they ask about later events, say the page's latest view covers them.\n\n${page}`
        : `The person is looking at this world page:\n\n${page}`;
    }
  } else if (context.kind === "session") {
    sessionMaterial = await loadSession(context.sessionId);
    if (sessionMaterial) {
      const { number, title } = sessionMaterial.session;
      view = `The person is looking at session ${number}: ${title ?? "Untitled"} [${sessionMaterial.session.id}]. Its recap and ledger follow; read its transcript with readTranscriptWindow when they don't answer the question.`;
    }
  }

  return {
    ok: true,
    chat: {
      model,
      system: [
        buildCampaignSystem({ campaignName, table, sessions, world, corrections, times }, surface),
        buildViewSystem(view, sessionMaterial),
      ],
      campaignName,
      cast,
      sessions,
      times,
      loadSession,
      loadSearchMaterial,
    },
  };
}
