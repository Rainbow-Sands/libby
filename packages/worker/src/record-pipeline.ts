import {
  DORMANT_AFTER_SESSIONS,
  formatElapsed,
  recapLinkFields,
  recapLinkIndex,
  recapDraftSchema,
  recapLinksSchema,
  renderRecapMarkdown,
  withoutGmNotes,
  sessionLedgerSchema,
  summaryLine,
  worldUpdateSchema,
  castLegendLines,
  type PreviousSessionNotes,
  type RecapDraft,
  type RecapLink,
  type RecapSections,
  type SessionLedger,
  type TableMember,
  type TableSpeaker,
  type WorldPageState,
  type WorldPageSummary,
  type WorldUpdate,
} from "@rainbot/db";
import type { FlexibleSchema } from "ai";
import {
  RECAP_LINKS_SYSTEM,
  RECAP_SYSTEM,
  SESSION_LEDGER_SYSTEM,
  TITLE_SYSTEM,
  WORLD_UPDATE_SYSTEM,
} from "./prompts.ts";
import { verifyLedgerQuotes, verifyRecapQuotes, type QuoteSource } from "./quotes.ts";
import { normalizeTitle, RECAP_WORDS, recapLengthDistance, wordCount } from "./text.ts";

export type CompleteObject = <T>(
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
) => Promise<T>;

// A plain text completion: the model's answer with any code fence removed.
export type CompleteText = (prompt: string, system: string) => Promise<string>;

export interface SessionMaterial {
  // Transcript already formatted for inference: cast legend, elapsed times.
  transcript: string;
  previous: PreviousSessionNotes | null;
  // The world as it stood when the session began.
  world: WorldPageState[];
  // Standing notes from the players' hand edits to the world.
  corrections: string[];
  // The world's unresolved quests, or null before the world has any pages,
  // when open threads still come from the previous recap.
  quests: QuestState[] | null;
  // The transcript's lines and cast, for checking quotes and times after the
  // ledger and recap are written. Null skips the check (a plain-text
  // transcript with nothing to check against).
  quoteSource: QuoteSource | null;
}

export interface QuestState {
  name: string;
  aliases: string[];
  summary: string;
  // Sessions since the quest last came up: since one changed its page or its
  // recap mentioned it.
  sessionsSinceActive: number;
}

// The world's unresolved quests, or null before the world has any pages, when
// open threads still come from the previous recap. sessionsSinceActive says
// how many sessions ago each quest last came up.
export function unresolvedQuests<Page extends WorldPageState>(
  world: Page[],
  sessionsSinceActive: (page: Page) => number,
): QuestState[] | null {
  if (!world.length) return null;
  return world
    .filter((page) => page.kind === "quest" && page.content.status !== "resolved")
    .map((page) => ({
      name: page.content.name,
      aliases: page.content.aliases,
      summary: page.content.summary,
      sessionsSinceActive: sessionsSinceActive(page),
    }));
}

// Names and one line each: enough to spell names consistently and recognize
// returning characters without spending the context on full pages.
export function formatWorldGlossary(world: WorldPageState[]): string {
  if (world.length === 0) return "None yet.";
  return world
    .map((page) => {
      const also = page.content.aliases.length
        ? ` (also heard as ${page.content.aliases.join(", ")})`
        : "";
      const line = summaryLine(page.content.summary);
      return `- ${page.content.name} [${page.kind}]${also}${line ? `: ${line}` : ""}`;
    })
    .join("\n");
}

export function formatWorldPages(world: WorldPageState[]): string {
  if (world.length === 0) return "No pages yet. This is the world's first session.";
  return world
    .map((page) => {
      const { content } = page;
      const lines = [
        `[${page.slug}] ${content.name} (${page.kind}${content.status ? `, ${content.status}` : ""})`,
      ];
      if (content.aliases.length) lines.push(`Also: ${content.aliases.join(", ")}`);
      if (content.references.length) {
        lines.push(`Referred to as: ${content.references.join(", ")}`);
      }
      if (content.holder) lines.push(`Held by: ${content.holder}`);
      if (content.removed?.names.length) {
        lines.push(`Never called: ${content.removed.names.join(", ")}`);
      }
      if (content.retired?.length) lines.push(`Renamed from: ${content.retired.join(", ")}`);
      if (content.summary) lines.push(`Summary: ${content.summary}`);
      for (const fact of content.facts) {
        if (!fact.supersededIn) lines.push(`#${fact.id} ${fact.text}`);
      }
      for (const fact of content.removed?.facts ?? []) lines.push(`Not true: ${fact}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

// Open threads come from the world's quest pages rather than the previous
// recap, so a quest resolved later, or by hand, stops being carried forward.
function questName(quest: QuestState): string {
  return quest.aliases.length ? `${quest.name} (also: ${quest.aliases.join(", ")})` : quest.name;
}

function formatQuests(quests: QuestState[]): string[] {
  const active = quests.filter((quest) => quest.sessionsSinceActive < DORMANT_AFTER_SESSIONS);
  const dormant = quests.filter((quest) => quest.sessionsSinceActive >= DORMANT_AFTER_SESSIONS);
  return [
    "Open quests:",
    ...(active.length
      ? active.map((quest) => {
          const line = summaryLine(quest.summary);
          const since =
            quest.sessionsSinceActive === 0
              ? "came up last session"
              : `last came up ${quest.sessionsSinceActive + 1} sessions ago`;
          return `- ${questName(quest)}${line ? `: ${line}` : ""} (${since})`;
        })
      : ["- None"]),
    "",
    `Dormant quests, not mentioned for ${DORMANT_AFTER_SESSIONS} or more sessions:`,
    ...(dormant.length ? dormant.map((quest) => `- ${questName(quest)}`) : ["- None"]),
  ];
}

function formatPrevious(
  previous: PreviousSessionNotes | null,
  quests: QuestState[] | null,
): string {
  if (!previous) return "None. This is the first recorded session of the campaign.";

  const heading = `${previous.title ?? "Untitled session"} (${previous.startedAt.toISOString().slice(0, 10)})`;
  const sections = previous.recapSections?.sections;
  if (!sections) {
    return [
      heading,
      "",
      previous.recap ?? "No recap was written.",
      ...(quests ? ["", ...formatQuests(quests)] : []),
    ].join("\n");
  }

  const threads = sections.openThreads
    .filter((thread) => thread.status !== "resolved")
    .map((thread) => `- ${thread.title}: ${thread.note}`);
  return [
    heading,
    "",
    sections.recap,
    "",
    `Where they left off: ${sections.leftOff}`,
    "",
    ...(quests
      ? formatQuests(quests)
      : ["Unresolved threads:", ...(threads.length > 0 ? threads : ["- None"])]),
    "",
    `Names introduced: ${sections.newFaces.map((face) => face.name).join(", ") || "none"}`,
  ].join("\n");
}

function tagged(name: string, body: string): string {
  return `<${name}>\n${body.trim()}\n</${name}>`;
}

function correctionsBlock(corrections: string[]): string[] {
  return corrections.length
    ? [tagged("corrections", corrections.map((note) => `- ${note}`).join("\n"))]
    : [];
}

export async function createSessionLedger(
  material: SessionMaterial,
  completeObject: CompleteObject,
): Promise<SessionLedger> {
  const prompt = [
    tagged("world_glossary", formatWorldGlossary(material.world)),
    ...correctionsBlock(material.corrections),
    tagged("earlier_session", formatPrevious(material.previous, material.quests)),
    tagged("transcript", material.transcript),
  ].join("\n\n");
  const ledger = await completeObject(
    prompt,
    SESSION_LEDGER_SYSTEM,
    sessionLedgerSchema,
    "session_ledger",
  );
  const normalized = normalizeLedger(ledger);
  return material.quoteSource ? verifyLedgerQuotes(normalized, material.quoteSource) : normalized;
}

// How many quests the session did not touch a recap lists by name, the most
// recently active first. The threads the session touched come first and are
// never cut, since they are what happened; these are only the reminders of
// what else is waiting. Three is about the most a group picks up again next
// session, and keeps the list to a glance beside a 200-word recap in a busy
// campaign, where most open quests are background. The rest are counted
// (moreOpenThreads) and the recap links to the world's quest board for them.
export const STILL_OPEN_SHOWN = 3;

type RecapThread = RecapSections["openThreads"][number];

// A thread title or quest name for matching: case, punctuation, accents and a
// leading "the" aside.
export function threadKey(title: string): string {
  return title
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .replace(/^the /, "");
}

// Whether a thread the session touched is this quest: the same name or one of
// its other names, or one containing the other when the shorter is at least
// two words ("Find the archivist" and "Find the missing archivist" are not,
// but "The Drowned Bell" and "Raise the Drowned Bell" are).
export function sameThread(names: string[], touched: string[]): boolean {
  const keys = names.map(threadKey).filter(Boolean);
  return touched.some((title) => {
    const key = threadKey(title);
    return keys.some((name) => {
      if (name === key) return true;
      const [short, long] = name.length < key.length ? [name, key] : [key, name];
      return short.includes(" ") && ` ${long} `.includes(` ${short} `);
    });
  });
}

// The quests still open that the session did not touch: from the world's
// quest pages, leaving out dormant ones, most recently active first, at most
// STILL_OPEN_SHOWN of them, and how many more the world has open. Before the
// world has pages, the previous recap's unresolved threads carry forward, all
// of them: with no quest pages to count the rest from, a thread left unnamed
// would never come back.
export function stillOpenThreads(
  material: Pick<SessionMaterial, "quests" | "previous">,
  touched: string[],
): { threads: RecapThread[]; more: number } {
  if (!material.quests) {
    const threads = (material.previous?.recapSections?.sections.openThreads ?? [])
      .filter((thread) => thread.status !== "resolved")
      .filter((thread) => !sameThread([thread.title], touched))
      .map((thread): RecapThread => ({ ...thread, status: "open", at: null }));
    return { threads, more: 0 };
  }
  const candidates = material.quests
    .filter((quest) => quest.sessionsSinceActive < DORMANT_AFTER_SESSIONS)
    .filter((quest) => !sameThread([quest.name, ...quest.aliases], touched))
    .toSorted((a, b) => a.sessionsSinceActive - b.sessionsSinceActive)
    .map(
      (quest): RecapThread => ({
        title: quest.name,
        status: "open",
        note: summaryLine(quest.summary) || "Still open from an earlier session.",
        at: null,
      }),
    );
  return {
    threads: candidates.slice(0, STILL_OPEN_SHOWN),
    more: Math.max(0, candidates.length - STILL_OPEN_SHOWN),
  };
}

// The recap paragraph as stored: without a heading the model put on top.
function recapParagraph(draft: { recap: string }): string {
  return draft.recap.replace(/^\s*#+\s+[^\n]*\n+/, "").trim();
}

function lengthNote(words: number): string {
  const { min, max } = RECAP_WORDS;
  const how =
    words > max
      ? "keeping only the main beats of the whole session, from its start to its end"
      : "covering more of the session's main beats, from its start to its end";
  return tagged(
    "length_note",
    `Your recap paragraph was ${words} words, but it must be ${min} to ${max} words. Write the whole answer again, with a recap paragraph of ${min} to ${max} words, ${how}.`,
  );
}

export type RecapLog = (line: string, level?: "warn") => void;

export async function createRecap(
  material: SessionMaterial,
  ledger: SessionLedger,
  completeObject: CompleteObject,
  log: RecapLog = (line, level) =>
    (level === "warn" ? console.warn : console.log)(`[recap] ${line}`),
): Promise<{ sections: RecapSections; markdown: string; words: number[]; kept: number }> {
  const prompt = [
    tagged("world_glossary", formatWorldGlossary(material.world)),
    ...correctionsBlock(material.corrections),
    tagged("earlier_session", formatPrevious(material.previous, material.quests)),
    tagged("ledger", JSON.stringify(ledger, null, 2)),
    tagged("transcript", material.transcript),
  ].join("\n\n");

  // The length is only asked for, so it is counted here. A paragraph far
  // outside the range is asked for once more, with its count, and whichever
  // answer is closer to the range is kept.
  const { min, max, retryBelow, retryAbove } = RECAP_WORDS;
  let draft = await completeObject(prompt, RECAP_SYSTEM, recapDraftSchema, "session_recap");
  const words = [wordCount(recapParagraph(draft))];
  let kept = 0;
  if (words[0] < retryBelow || words[0] > retryAbove) {
    log(`paragraph was ${words[0]} words (asked for ${min}-${max}); asking again`);
    // The first answer is a valid recap, so a second ask that fails in any
    // way (an error, the wrong shape, a truncated answer, a timeout) keeps it
    // rather than failing the stage and paying for the first call again.
    let second: RecapDraft;
    try {
      second = await completeObject(
        `${prompt}\n\n${lengthNote(words[0])}`,
        RECAP_SYSTEM,
        recapDraftSchema,
        "session_recap",
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      log(`asking again failed, kept the first paragraph: ${reason.split("\n")[0]}`, "warn");
      return finishRecap(material, draft, words, kept);
    }
    words.push(wordCount(recapParagraph(second)));
    const better = recapLengthDistance(words[1]) < recapLengthDistance(words[0]);
    if (better) {
      draft = second;
      kept = 1;
    }
    log(`second paragraph was ${words[1]} words; kept the ${better ? "second" : "first"}`);
  } else {
    log(`paragraph was ${words[0]} words (asked for ${min}-${max})`);
  }
  return finishRecap(material, draft, words, kept);
}

function finishRecap(
  material: SessionMaterial,
  draft: RecapDraft,
  words: number[],
  kept: number,
): { sections: RecapSections; markdown: string; words: number[]; kept: number } {
  const { threads, ...rest } = draft;
  const stillOpen = stillOpenThreads(
    material,
    threads.map((thread) => thread.title),
  );
  const normalized = normalizeRecap({
    ...rest,
    openThreads: [...threads, ...stillOpen.threads],
    moreOpenThreads: stillOpen.more,
  });
  const sections = material.quoteSource
    ? verifyRecapQuotes(normalized, material.quoteSource)
    : normalized;
  return { sections, markdown: renderRecapMarkdown(sections), words, kept };
}

// earlierTitles: the campaign's most recent earlier session titles, newest
// first, so the model can avoid repeating one. The GM's notes are left out:
// a title is part of the story.
export function titlePrompt(recapMarkdown: string, earlierTitles: string[]): string {
  return [
    ...(earlierTitles.length
      ? [tagged("earlier_titles", earlierTitles.map((title) => `- ${title}`).join("\n"))]
      : []),
    tagged("recap", withoutGmNotes(recapMarkdown)),
  ].join("\n\n");
}

export async function createTitle(
  recapMarkdown: string,
  earlierTitles: string[],
  completeText: CompleteText,
): Promise<string> {
  return normalizeTitle(
    await completeText(titlePrompt(recapMarkdown, earlierTitles), TITLE_SYSTEM),
  );
}

export interface WorldMaterial {
  world: WorldPageState[];
  corrections: string[];
  // Every campaign member, and who was heard in the session, for the same
  // cast block the ledger and recap transcripts open with.
  table: TableMember[];
  speakers: TableSpeaker[];
  ledger: SessionLedger;
  recap: RecapSections | null;
}

// The world holds what the characters know, so GM notes never reach the
// world update.
function withoutLedgerGmNotes(ledger: SessionLedger): Omit<SessionLedger, "gmNotes"> {
  const { gmNotes: _gmNotes, ...rest } = ledger;
  return rest;
}

export async function createWorldUpdate(
  material: WorldMaterial,
  completeObject: CompleteObject,
): Promise<WorldUpdate> {
  const cast = castLegendLines(material.table, material.speakers);
  if (cast.length === 0) cast.push("- No campaign members are registered.");
  const recap = material.recap
    ? JSON.stringify(
        {
          recap: material.recap.recap,
          openThreads: material.recap.openThreads.map((thread, index) => ({
            index,
            title: thread.title,
            status: thread.status,
            note: thread.note,
          })),
          newFaces: material.recap.newFaces.map((face, index) => ({ index, ...face })),
          epicMoments: material.recap.epicMoments.map((moment, index) => ({ index, ...moment })),
        },
        null,
        2,
      )
    : "No recap was written.";
  const prompt = [
    tagged("world", formatWorldPages(material.world)),
    ...correctionsBlock(material.corrections),
    tagged("cast", cast.join("\n")),
    tagged("ledger", JSON.stringify(withoutLedgerGmNotes(material.ledger), null, 2)),
    tagged("recap", recap),
  ].join("\n\n");
  const update = await completeObject(
    prompt,
    WORLD_UPDATE_SYSTEM,
    worldUpdateSchema,
    "world_update",
  );
  return {
    ...update,
    pages: update.pages.map((page) => ({
      ...page,
      newFacts: page.newFacts.map((fact) => ({ ...fact, at: normalizeAt(fact.at) })),
    })),
  };
}

export interface RecapLinkMaterial {
  // The world as the session left it.
  world: WorldPageSummary[];
  recap: RecapSections;
}

function formatLinkPages(world: WorldPageSummary[]): string {
  if (world.length === 0) return "No pages.";
  return world
    .map((page) => {
      const { content } = page;
      const names = content.aliases.length ? `; also ${content.aliases.join(", ")}` : "";
      const refs = content.references.length
        ? `; referred to as ${content.references.join(", ")}`
        : "";
      const line = summaryLine(content.summary);
      return `- [${page.slug}] ${content.name} (${page.kind}${names}${refs})${line ? `: ${line}` : ""}`;
    })
    .join("\n");
}

// Asks which phrases of a recap mean which pages. Only links that point at
// text really in the recap and at a page that exists are kept, so a confused
// answer leaves text unlinked instead of linking it wrongly. Links come back
// in reading order.
export async function createRecapLinks(
  material: RecapLinkMaterial,
  completeObject: CompleteObject,
): Promise<RecapLink[]> {
  const fields = recapLinkFields(material.recap);
  if (fields.length === 0 || material.world.length === 0) return [];
  const prompt = [
    tagged("pages", formatLinkPages(material.world)),
    tagged("recap", JSON.stringify(fields, null, 2)),
  ].join("\n\n");
  const answer = await completeObject(prompt, RECAP_LINKS_SYSTEM, recapLinksSchema, "recap_links");

  const order = new Map(fields.map((entry, index) => [entry.field, index]));
  const slugs = new Set(material.world.map((page) => page.slug));
  const seen = new Set<string>();
  return answer.links
    .flatMap((link) => {
      const field = order.get(link.field);
      const at =
        field === undefined ? -1 : recapLinkIndex(fields[field].text, link.phrase, link.occurrence);
      const key = `${link.field}|${link.phrase}|${link.occurrence}`;
      if (field === undefined || at < 0 || !slugs.has(link.page) || seen.has(key)) return [];
      seen.add(key);
      return [{ field, at, link }];
    })
    .toSorted((a, b) => a.field - b.field || a.at - b.at)
    .map(({ link }) => ({
      field: link.field,
      phrase: link.phrase,
      occurrence: link.occurrence,
      slug: link.page,
    }));
}

// Models sometimes cite "12:34" or "01:23:04"; store one canonical form so
// the page can link every citation into the transcript. Every time in the
// transcript has hours, minutes and seconds, so a two-part time has lost its
// hours ("17:00" is 0:17:00, "12:34" is 0:12:34).
function normalizeAt(at: string | null): string | null {
  const parts = at?.trim().split(":").map(Number);
  if (!parts || parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n))) {
    return null;
  }
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
  return formatElapsed(h * 3600 + m * 60 + s);
}

// The ledger requires a time on every item, so one that can't be read is
// kept as written rather than dropped.
function normalizeLedger(ledger: SessionLedger): SessionLedger {
  const times = <T extends { at: string }>(items: T[]) =>
    items.map((item) => ({ ...item, at: normalizeAt(item.at) ?? item.at }));
  return {
    ...ledger,
    events: times(ledger.events),
    entities: times(ledger.entities),
    loot: times(ledger.loot),
    threads: times(ledger.threads),
    quotes: times(ledger.quotes),
    rulings: times(ledger.rulings),
    gmNotes: times(ledger.gmNotes),
  };
}

function normalizeRecap(sections: RecapSections): RecapSections {
  return {
    ...sections,
    recap: recapParagraph(sections),
    openThreads: sections.openThreads.map((t) => ({ ...t, at: normalizeAt(t.at) })),
    loot: sections.loot.map((item) => ({ ...item, at: normalizeAt(item.at) })),
    epicMoments: sections.epicMoments.slice(0, 3).map((m) => ({ ...m, at: normalizeAt(m.at) })),
    rulings: sections.rulings.map((ruling) => ({ ...ruling, at: normalizeAt(ruling.at) })),
    gmNotes: (sections.gmNotes ?? []).map((note) => ({
      ...note,
      at: normalizeAt(note.at) ?? note.at,
    })),
  };
}
