import {
  DORMANT_AFTER_SESSIONS,
  formatElapsed,
  recapLinkFields,
  recapLinkIndex,
  recapLinksSchema,
  recapSectionsSchema,
  renderRecapMarkdown,
  sessionLedgerSchema,
  summaryLine,
  worldUpdateSchema,
  type CampaignCastMember,
  type PreviousSessionNotes,
  type RecapLink,
  type RecapSections,
  type SessionLedger,
  type WorldPageState,
  type WorldPageSummary,
  type WorldUpdate,
} from "@rainbot/db";
import { NoObjectGeneratedError, type FlexibleSchema } from "ai";
import { contextOverflow } from "./context-overflow.ts";
import {
  contextTokens,
  estimateTokens,
  ledgerWindowTokens,
  maxOutputTokens,
  RECAP_EXCERPT_MAX_TOKENS,
  RECAP_OUTPUT_TOKENS,
  SAFETY_TOKENS,
  smallerLimits,
  WORLD_OUTPUT_MAX_TOKENS,
  type PromptLimits,
} from "./context-budget.ts";
import { ContextOverflowError, OutputTruncatedError } from "./errors.ts";
import { mergeLedgers, partNotes } from "./ledger-merge.ts";
import {
  RECAP_LINKS_SYSTEM,
  RECAP_SYSTEM,
  SESSION_LEDGER_SYSTEM,
  TITLE_SYSTEM,
  WORLD_UPDATE_SYSTEM,
} from "./prompts.ts";
import { normalizeTitle } from "./text.ts";
import { splitTranscript, transcriptExcerpts } from "./transcript-windows.ts";

export interface CompletionOptions {
  // The most the answer may use, thinking included. Left out, the provider's
  // default applies.
  maxOutputTokens?: number;
  // Which call of a stage this is, such as "part 2 of 5", for logs.
  label?: string;
}

export type CompleteObject = <T>(
  prompt: string,
  system: string,
  schema: FlexibleSchema<T>,
  name: string,
  options?: CompletionOptions,
) => Promise<T>;

// Limits for a model nothing is known about: prompts are sized for
// DEFAULT_CONTEXT_TOKENS and answers are left to the provider.
export const UNKNOWN_LIMITS: PromptLimits = {
  contextTokens: null,
  maxOutputTokens: null,
  reasoningTokens: 0,
};

// The JSON schema an OpenAI-compatible request spells out in its system
// prompt (schemaInstructions), estimated in tokens.
const SCHEMA_TOKENS = { ledger: 1_300, recap: 900, world: 1_700 } as const;

// A plain text completion: the model's answer with any code fence removed.
export type CompleteText = (prompt: string, system: string) => Promise<string>;

export interface SessionMaterial {
  // Transcript already formatted for inference: cast legend, minute markers.
  transcript: string;
  previous: PreviousSessionNotes | null;
  // The world as it stood when the session began.
  world: WorldPageState[];
  // Standing notes from the players' hand edits to the world.
  corrections: string[];
  // The world's unresolved quests, or null before the world has any pages,
  // when open threads still come from the previous recap.
  quests: QuestState[] | null;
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

// A prompt that did not fit the context, or an answer cut off at its end:
// smaller parts can fix either. Returns the context size the refusal named,
// or null, and undefined for any other failure.
function tooLarge(error: unknown): number | null | undefined {
  // tasks.ts turns a refusal into ContextOverflowError; the eval harness
  // passes the provider's own error.
  if (error instanceof ContextOverflowError) return error.contextTokens;
  const overflow = contextOverflow(error);
  if (overflow) return overflow.contextTokens;
  if (error instanceof OutputTruncatedError) return null;
  if (NoObjectGeneratedError.isInstance(error) && error.finishReason === "length") return null;
  return undefined;
}

// Runs a stage, and once more with smaller limits when it did not fit.
async function fitContext<T>(
  limits: PromptLimits,
  run: (limits: PromptLimits, retry: boolean) => Promise<T>,
): Promise<T> {
  try {
    return await run(limits, false);
  } catch (error) {
    const reported = tooLarge(error);
    if (reported === undefined) throw error;
    return run(smallerLimits(limits, reported), true);
  }
}

// What earlier parts of a long session found, as passed to the next part.
const PART_NOTES_TOKENS = 2_000;
// Minutes each part repeats from the end of the one before.
const OVERLAP_MINUTES = 3;

function partIntro(index: number, count: number, start: string, from: string, end: string) {
  const lines = [
    `This transcript is part ${index + 1} of ${count} of one long session, from ${start} to ${end}. The other parts are read separately and their ledgers joined, so extract only what this part shows.`,
  ];
  if (index > 0) {
    lines.push(
      `Its minutes before ${from} repeat the end of the previous part so you can follow the scene; take events, quotes, loot and rulings only from ${from} on.`,
      "earlier_in_session lists the names and threads earlier parts found. Use the same spellings and thread titles, and give each thread the status it has by the end of this part.",
    );
  }
  lines.push("Set leftOff to where the party is at the end of this part.");
  return lines.join(" ");
}

// The ledger is written in one call when the transcript fits the model's
// context, and otherwise part by part (splitTranscript), each part told what
// the earlier ones found, then joined (mergeLedgers). A prompt the provider
// refuses as too long is tried once more in smaller parts.
export async function createSessionLedger(
  material: SessionMaterial,
  completeObject: CompleteObject,
  limits: PromptLimits = UNKNOWN_LIMITS,
): Promise<SessionLedger> {
  const context = [
    tagged("world_glossary", formatWorldGlossary(material.world)),
    ...correctionsBlock(material.corrections),
    tagged("earlier_session", formatPrevious(material.previous, material.quests)),
  ];
  const fixed =
    estimateTokens(SESSION_LEDGER_SYSTEM) +
    SCHEMA_TOKENS.ledger +
    estimateTokens(context.join("\n\n"));

  return fitContext(limits, async (attempt) => {
    const parts = splitTranscript(
      material.transcript,
      ledgerWindowTokens(attempt, fixed + PART_NOTES_TOKENS),
      OVERLAP_MINUTES,
    );
    if (parts.length === 1) {
      const prompt = [...context, tagged("transcript", material.transcript)].join("\n\n");
      return completeObject(prompt, SESSION_LEDGER_SYSTEM, sessionLedgerSchema, "session_ledger", {
        maxOutputTokens: maxOutputTokens(attempt, fixed + estimateTokens(material.transcript)),
      });
    }

    const ledgers: SessionLedger[] = [];
    for (const [index, part] of parts.entries()) {
      const prompt = [
        ...context,
        tagged("session_part", partIntro(index, parts.length, part.start, part.from, part.end)),
        ...(ledgers.length
          ? [tagged("earlier_in_session", partNotes(mergeLedgers(ledgers), PART_NOTES_TOKENS))]
          : []),
        tagged("transcript", part.text),
      ].join("\n\n");
      ledgers.push(
        await completeObject(prompt, SESSION_LEDGER_SYSTEM, sessionLedgerSchema, "session_ledger", {
          maxOutputTokens: maxOutputTokens(
            attempt,
            estimateTokens(SESSION_LEDGER_SYSTEM) + SCHEMA_TOKENS.ledger + estimateTokens(prompt),
          ),
          label: `part ${index + 1} of ${parts.length}`,
        }),
      );
    }
    return mergeLedgers(ledgers);
  });
}

// The ledger as JSON in the fewest of these forms that fits `budget` tokens:
// indented as before, then compact, then without the parts a writer reading
// it needs least (other spellings, quote context, uncertainties, entity
// notes). The last form when none fits.
export function ledgerForPrompt(ledger: SessionLedger, budget: number): string {
  const trimmed = {
    ...ledger,
    entities: ledger.entities.map(({ heardAs: _heardAs, ...entity }) => entity),
    quotes: ledger.quotes.map(({ context: _context, ...quote }) => quote),
    uncertainties: [],
  };
  const bare = {
    ...trimmed,
    entities: trimmed.entities.map(({ note: _note, ...entity }) => entity),
  };
  const forms = [
    JSON.stringify(ledger, null, 2),
    JSON.stringify(ledger),
    JSON.stringify(trimmed),
    JSON.stringify(bare),
  ];
  return forms.find((form) => estimateTokens(form) <= budget) ?? forms.at(-1)!;
}

// The recap reads the ledger rather than the whole transcript again, with
// short stretches of the transcript around the ledger's quotes and the end of
// the session, for tone, exact quotes and the cliffhanger.
export async function createRecap(
  material: SessionMaterial,
  ledger: SessionLedger,
  completeObject: CompleteObject,
  limits: PromptLimits = UNKNOWN_LIMITS,
): Promise<{ sections: RecapSections; markdown: string }> {
  const context = [
    tagged("world_glossary", formatWorldGlossary(material.world)),
    ...correctionsBlock(material.corrections),
    tagged("earlier_session", formatPrevious(material.previous, material.quests)),
  ];
  const fixed =
    estimateTokens(RECAP_SYSTEM) + SCHEMA_TOKENS.recap + estimateTokens(context.join("\n\n"));
  const times = [...ledger.quotes.map((quote) => quote.at), ledger.events.at(-1)?.at ?? null];

  const sections = await fitContext(limits, (attempt) => {
    const room =
      contextTokens(attempt) -
      fixed -
      attempt.reasoningTokens -
      RECAP_OUTPUT_TOKENS -
      SAFETY_TOKENS;
    // The ledger comes first, but leaves at least a quarter for excerpts.
    const ledgerText = ledgerForPrompt(ledger, Math.floor(room * 0.75));
    const excerpts = transcriptExcerpts(
      material.transcript,
      times,
      Math.min(RECAP_EXCERPT_MAX_TOKENS, room - estimateTokens(ledgerText)),
    );
    const prompt = [
      ...context,
      tagged("ledger", ledgerText),
      ...(excerpts ? [tagged("transcript_excerpts", excerpts)] : []),
    ].join("\n\n");
    return completeObject(prompt, RECAP_SYSTEM, recapSectionsSchema, "session_recap", {
      maxOutputTokens: maxOutputTokens(
        attempt,
        estimateTokens(RECAP_SYSTEM) + SCHEMA_TOKENS.recap + estimateTokens(prompt),
      ),
    });
  });
  const normalized = normalizeRecap(sections);
  return { sections: normalized, markdown: renderRecapMarkdown(normalized) };
}

// earlierTitles: the campaign's most recent earlier session titles, newest
// first, so the model can avoid repeating one.
export function titlePrompt(recapMarkdown: string, earlierTitles: string[]): string {
  return [
    ...(earlierTitles.length
      ? [tagged("earlier_titles", earlierTitles.map((title) => `- ${title}`).join("\n"))]
      : []),
    tagged("recap", recapMarkdown),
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
  cast: CampaignCastMember[];
  ledger: SessionLedger;
  recap: RecapSections | null;
}

// About how many tokens one page of a world update's answer takes: a summary,
// a few facts and the lists around them (about 1,600 characters each in the
// eval runs).
const WORLD_TOKENS_PER_PAGE = 450;

// What a session touching `pages` pages should leave out to answer within
// `tokens`, or null when it fits as it is.
export function outputBudget(pages: number, tokens: number): string | null {
  if (pages * WORLD_TOKENS_PER_PAGE <= tokens) return null;
  const perPage = Math.max(0, Math.floor(tokens / Math.max(1, pages)));
  const facts = Math.max(1, Math.floor((perPage - 200) / 60));
  return [
    `This session touched about ${pages} pages, more than the answer has room for in full. Keep the whole answer under about ${Math.max(1000, Math.floor(tokens * 0.8))} tokens:`,
    `- at most ${facts} newFacts per page, the ones later sessions most need;`,
    "- summaries of one or two sentences;",
    "- related limited to the three closest pages;",
    "- pages that merely appeared listed with no newFacts, no related and their existing summary unchanged.",
  ].join("\n");
}

// The world update's answer is bounded (WORLD_OUTPUT_MAX_TOKENS, or what the
// context has left), and a session that touched many pages is asked to keep
// within it (outputBudget). An answer cut off, or a prompt refused as too
// long, is tried once more asking for half as much, with a compact ledger.
export async function createWorldUpdate(
  material: WorldMaterial,
  completeObject: CompleteObject,
  limits: PromptLimits = UNKNOWN_LIMITS,
): Promise<WorldUpdate> {
  const cast = material.cast.length
    ? material.cast.map((member) => `- ${member.characterName}, played by ${member.username}`)
    : ["- No player characters are registered."];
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
  const fixed = estimateTokens(WORLD_UPDATE_SYSTEM) + SCHEMA_TOKENS.world;
  // Pages the answer will list, about WORLD_TOKENS_PER_PAGE each.
  const pages = material.ledger.entities.length + material.ledger.threads.length;

  const update = await fitContext(limits, (attempt, retry) => {
    const head = [
      tagged("world", formatWorldPages(material.world)),
      ...correctionsBlock(material.corrections),
      tagged("cast", cast.join("\n")),
    ];
    const recapText = tagged("recap", recap);
    const room =
      contextTokens(attempt) -
      fixed -
      estimateTokens(head.join("\n\n")) -
      estimateTokens(recapText) -
      attempt.reasoningTokens -
      SAFETY_TOKENS;
    // A ledger that leaves the answer less than half the room goes compact.
    const ledger = retry
      ? ledgerForPrompt(material.ledger, 0)
      : ledgerForPrompt(material.ledger, Math.floor(room / 2));
    const prompt = [...head, tagged("ledger", ledger), recapText].join("\n\n");
    const promptTokens = fixed + estimateTokens(prompt);
    const answer = Math.min(
      WORLD_OUTPUT_MAX_TOKENS,
      contextTokens(attempt) - promptTokens - attempt.reasoningTokens - SAFETY_TOKENS,
      (attempt.maxOutputTokens ?? Number.POSITIVE_INFINITY) - attempt.reasoningTokens,
    );
    const budget = outputBudget(pages, retry ? Math.floor(answer / 2) : answer);
    return completeObject(
      budget ? `${prompt}\n\n${tagged("output_budget", budget)}` : prompt,
      WORLD_UPDATE_SYSTEM,
      worldUpdateSchema,
      "world_update",
      {
        maxOutputTokens: Math.min(
          WORLD_OUTPUT_MAX_TOKENS + attempt.reasoningTokens,
          maxOutputTokens(attempt, promptTokens) ?? Number.POSITIVE_INFINITY,
        ),
      },
    );
  });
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

// Models sometimes cite "1:23" or "01:23:00"; store one canonical form so the
// page can link every citation into the transcript.
function normalizeAt(at: string | null): string | null {
  const parts = at?.trim().split(":").map(Number);
  if (!parts || parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isInteger(n))) {
    return null;
  }
  const [h, m, s] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
  return formatElapsed(h * 3600 + m * 60 + s);
}

function normalizeRecap(sections: RecapSections): RecapSections {
  return {
    ...sections,
    recap: sections.recap.replace(/^\s*#+\s+[^\n]*\n+/, "").trim(),
    openThreads: sections.openThreads.map((t) => ({ ...t, at: normalizeAt(t.at) })),
    loot: sections.loot.map((item) => ({ ...item, at: normalizeAt(item.at) })),
    epicMoments: sections.epicMoments.slice(0, 3).map((m) => ({ ...m, at: normalizeAt(m.at) })),
    rulings: sections.rulings.map((ruling) => ({ ...ruling, at: normalizeAt(ruling.at) })),
  };
}
