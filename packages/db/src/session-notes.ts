import { z } from "zod";

// Structured inference output for one session. The ledger is the machine-facing
// extraction stored as a session artifact; the recap is the reader-facing
// sectioned summary stored on the session row. Both are validated with the same
// schemas the worker hands to the model, so a stored value always parses.
//
// Every `at` is an elapsed "h:mm:ss" offset copied from the times on the
// transcript's lines (see formatTranscriptForInference). Parse it with
// parseElapsed.

const at = z
  .string()
  .describe('Elapsed time in the transcript as "h:mm:ss", copied from the line it is about');

export const ENTITY_KINDS = ["character", "npc", "location", "faction", "item", "other"] as const;
// "open" is a quest carried forward from an earlier session that this session
// did not touch. The model writes only the threads a session touched
// (TOUCHED_THREAD_STATUSES); the worker adds the open ones from the world's
// quest pages (recaps written before that have model-written "open" threads).
export const THREAD_STATUSES = ["new", "advanced", "resolved", "open"] as const;
export const TOUCHED_THREAD_STATUSES = ["new", "advanced", "resolved"] as const;

// What the GM said out of character that the characters don't know ("behind
// the screen", "you don't know that yet"). The players heard it in the call,
// so it is kept and shown, but only as the GM's note, never as part of the
// story: no other field, and no world page, states it.
const gmNotes = z
  .array(
    z.object({
      text: z
        .string()
        .describe(
          "The fact the GM gave, in one plain sentence, without saying it is a GM note, an aside or a secret",
        ),
      at,
    }),
  )
  .describe(
    "Asides the GM made out of character that the characters don't know. Empty when there were none",
  );

export type GmNote = z.infer<typeof gmNotes>[number];

// How a GM note is labelled wherever people read it.
export const GM_NOTES_HEADING = "GM's notes";
export const GM_NOTES_LABEL =
  "Said out of character at the table. The characters don't know this yet.";

export const sessionLedgerSchema = z.object({
  events: z
    .array(
      z.object({
        at,
        summary: z.string().describe("One or two sentences on what happened in the game"),
      }),
    )
    .describe("Every meaningful in-game event, in chronological order"),
  entities: z
    .array(
      z.object({
        name: z.string().describe("Canonical spelling, matching earlier sessions when known"),
        kind: z.enum(ENTITY_KINDS),
        heardAs: z
          .array(z.string())
          .describe("Other spellings that appear in this transcript for the same entity"),
        firstSeenThisSession: z
          .boolean()
          .describe("True only when this session introduces the entity to the story"),
        note: z.string().describe("What this session established or changed about it"),
        at,
      }),
    )
    .describe("Characters, NPCs, places, factions and notable items involved this session"),
  loot: z.array(
    z.object({
      item: z.string(),
      holder: z.string().nullable().describe("Who took it, or null when the table never said"),
      note: z.string(),
      at,
    }),
  ),
  threads: z
    .array(
      z.object({
        title: z
          .string()
          .describe("Short name, reusing an earlier thread's title when continuing it"),
        status: z.enum(["new", "advanced", "resolved"]),
        note: z.string().describe("What changed this session"),
        at,
      }),
    )
    .describe("Quests, mysteries and promises touched or opened this session"),
  quotes: z.array(
    z.object({
      speaker: z.string().describe("Character name when in character, otherwise the player"),
      text: z.string().describe("Verbatim from the transcript, lightly cleaned of filler"),
      context: z.string(),
      at,
    }),
  ),
  rulings: z
    .array(z.object({ ruling: z.string(), at }))
    .describe("Rules calls, house rules and retcons decided at the table"),
  uncertainties: z
    .array(z.string())
    .describe("Likely mishearings, unclear attributions or disagreements worth flagging"),
  leftOff: z.string().describe("Exactly where and in what situation the party ended the session"),
  gmNotes,
});

export type SessionLedger = z.infer<typeof sessionLedgerSchema>;

const recapParagraph = z
  .string()
  .describe(
    "Markdown, 120 to 200 words in one to three paragraphs, third person past tense. No headings.",
  );
const leftOff = z.string().describe("One or two sentences on where the party is right now");
const recapRest = {
  loot: z.array(
    z.object({
      item: z.string(),
      holder: z.string().nullable(),
      note: z.string(),
      at: at.nullable(),
    }),
  ),
  epicMoments: z
    .array(
      z.object({
        description: z.string(),
        quote: z.string().nullable(),
        speaker: z.string().nullable(),
        at: at.nullable(),
      }),
    )
    .describe("At most three"),
  newFaces: z
    .array(z.object({ name: z.string(), kind: z.enum(ENTITY_KINDS) }))
    .describe("NPCs, places and factions introduced this session"),
  rulings: z.array(z.object({ ruling: z.string(), at: at.nullable() })),
  gmNotes,
};

// What the model writes: only the threads this session touched.
export const recapDraftSchema = z.object({
  recap: recapParagraph,
  leftOff,
  threads: z
    .array(
      z.object({
        title: z
          .string()
          .describe("Short name, using the quest's name when this session continues one"),
        status: z.enum(TOUCHED_THREAD_STATUSES),
        note: z.string().describe("One line on what changed this session"),
        at: at.nullable(),
      }),
    )
    .describe("Quests and plot points this session started, advanced or resolved"),
  ...recapRest,
});

export type RecapDraft = z.infer<typeof recapDraftSchema>;

// What is stored: the touched threads, then the quests still open, which the
// worker lists from the world (at most a few, the most recently active), and
// how many other quests the world still has open (moreOpenThreads; missing
// on recaps written before the list was capped).
export const recapSectionsSchema = z.object({
  recap: recapParagraph,
  leftOff,
  openThreads: z.array(
    z.object({
      title: z.string(),
      status: z.enum(THREAD_STATUSES),
      note: z.string(),
      at: at.nullable(),
    }),
  ),
  moreOpenThreads: z.number().int().min(0).optional(),
  ...recapRest,
});

// Recaps stored before GM notes have none, and recap_sections is read from
// the database as it is, so every reader treats a missing list as empty.
export type RecapSections = Omit<z.infer<typeof recapSectionsSchema>, "gmNotes"> & {
  gmNotes?: GmNote[];
};

export interface TableStats {
  durationSeconds: number;
  speakers: { userId: string; name: string; characterName: string | null; words: number }[];
}

export interface SessionRecap {
  version: 1;
  sections: RecapSections;
  stats: TableStats;
}

export function parseSessionLedger(value: unknown): SessionLedger {
  return sessionLedgerSchema.parse(withGmNotes(withoutAbandonedThreads(value)));
}

// Ledgers written before GM notes have none.
function withGmNotes(value: unknown): unknown {
  if (!value || typeof value !== "object" || "gmNotes" in value) return value;
  return { ...value, gmNotes: [] };
}

// Ledgers written while threads could be "abandoned" stay in storage as they
// are. A thread the party gave up was still moved by that session.
function withoutAbandonedThreads(value: unknown): unknown {
  const threads = (value as { threads?: unknown } | null)?.threads;
  if (!Array.isArray(threads)) return value;
  return {
    ...(value as object),
    threads: threads.map((thread) =>
      (thread as { status?: unknown } | null)?.status === "abandoned"
        ? { ...thread, status: "advanced" }
        : thread,
    ),
  };
}

export function parseElapsed(value: string | null | undefined): number | null {
  const match = value ? /^(\d+):([0-5]\d):([0-5]\d)$/.exec(value.trim()) : null;
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

export function formatElapsed(totalSeconds: number): string {
  const seconds = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const THREAD_LABELS: Record<(typeof THREAD_STATUSES)[number], string> = {
  new: "New",
  advanced: "Advanced",
  resolved: "Resolved",
  open: "Still open",
};

// Plain markdown for every consumer that wants one string: link previews, the
// title prompt, Libby's chat context, and older sessions' recap column. GM
// notes come last, labelled, so withoutGmNotes can cut them off.
export function renderRecapMarkdown(sections: RecapSections): string {
  const parts = [sections.recap.trim(), `## Where we left off\n\n${sections.leftOff.trim()}`];

  if (sections.openThreads.length > 0) {
    const lines = sections.openThreads.map(
      (thread) => `- **${thread.title}** (${THREAD_LABELS[thread.status]}): ${thread.note}`,
    );
    parts.push(`## Open threads\n\n${lines.join("\n")}`);
  }
  const more = sections.moreOpenThreads ?? 0;
  if (more > 0) {
    const line = `- And ${more} more open ${more === 1 ? "quest" : "quests"} in the world.`;
    if (sections.openThreads.length > 0) parts[parts.length - 1] += `\n${line}`;
    else parts.push(`## Open threads\n\n${line}`);
  }
  if (sections.loot.length > 0) {
    const lines = sections.loot.map(
      (item) => `- **${item.item}**${item.holder ? ` (${item.holder})` : ""}: ${item.note}`,
    );
    parts.push(`## Loot\n\n${lines.join("\n")}`);
  }
  if (sections.epicMoments.length > 0) {
    const lines = sections.epicMoments.map((moment) => {
      const quote = moment.quote
        ? ` "${moment.quote}"${moment.speaker ? ` (${moment.speaker})` : ""}`
        : "";
      return `- ${moment.description}${quote}`;
    });
    parts.push(`## Epic moments\n\n${lines.join("\n")}`);
  }
  if (sections.newFaces.length > 0) {
    parts.push(
      `## New faces & places\n\n${sections.newFaces.map((face) => `- ${face.name}`).join("\n")}`,
    );
  }
  if (sections.rulings.length > 0) {
    parts.push(`## Rulings\n\n${sections.rulings.map((r) => `- ${r.ruling}`).join("\n")}`);
  }
  const notes = sections.gmNotes ?? [];
  if (notes.length > 0) {
    parts.push(
      `## ${GM_NOTES_HEADING}\n\n${GM_NOTES_LABEL}\n\n${notes.map((note) => `- ${note.text}`).join("\n")}`,
    );
  }

  return parts.join("\n\n");
}

// A recap's markdown without its GM notes, for the title, which is part of
// the story.
export function withoutGmNotes(markdown: string): string {
  const index = markdown.indexOf(`\n## ${GM_NOTES_HEADING}\n`);
  return index < 0 ? markdown : markdown.slice(0, index).trimEnd();
}
