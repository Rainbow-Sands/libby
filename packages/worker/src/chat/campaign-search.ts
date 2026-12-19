import {
  formatElapsed,
  parseElapsed,
  searchTranscriptLines,
  transcriptLines,
  type CampaignCastMember,
  type SessionLedger,
  type Transcript,
  type TranscriptLine,
  type WorldSession,
} from "@rainbot/db";

// What Ask Libby's searchCampaign and readTranscriptWindow tools read: one
// session's ledger, older detailed record and transcript.
export interface SearchableSession {
  session: WorldSession;
  ledger: SessionLedger | null;
  detailedRecord: string | null;
  lines: TranscriptLine[];
}

export function searchableSession(
  session: WorldSession,
  material: {
    ledger: SessionLedger | null;
    detailedRecord: string | null;
    transcript: Transcript | null;
  },
  cast: CampaignCastMember[],
): SearchableSession {
  return {
    session,
    ledger: material.ledger,
    detailedRecord: material.detailedRecord,
    lines: material.transcript ? transcriptLines(material.transcript.segments, cast) : [],
  };
}

// The time every citation uses: "(Session N, h:mm:ss)", elapsed since the
// session's first line, as the transcript's #at-<seconds> anchors count.
export function citation(session: number, seconds: number | null): string {
  return seconds === null
    ? `(Session ${session})`
    : `(Session ${session}, ${formatElapsed(seconds)})`;
}

// "1:02:03", "42:10" or a number of seconds; null for anything else.
export function parseTime(value: string | number | null | undefined): number | null {
  if (typeof value === "number")
    return Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
  const text = value?.trim() ?? "";
  if (/^\d+$/.test(text)) return Number(text);
  if (/^\d{1,3}:[0-5]\d$/.test(text)) {
    const [m, s] = text.split(":").map(Number);
    return m * 60 + s;
  }
  return parseElapsed(text);
}

function elapsed(lines: TranscriptLine[], line: TranscriptLine): number {
  const ms = Date.parse(line.timestamp) - Date.parse(lines[0].timestamp);
  return Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0;
}

function speakerLabel(line: Pick<TranscriptLine, "speaker" | "characterName">): string {
  return line.characterName ? `${line.speaker} (${line.characterName})` : line.speaker;
}

// The longest stretch one readTranscriptWindow call returns, so a single read
// never costs a whole session's transcript.
export const WINDOW_MAX_SECONDS = 20 * 60;
export const WINDOW_DEFAULT_SECONDS = 10 * 60;

// Every line spoken between two elapsed times, each with its own time so any
// one can be cited exactly.
export function formatTranscriptWindow(
  session: WorldSession,
  lines: TranscriptLine[],
  fromSeconds: number,
  toSeconds: number | null,
): string {
  if (!lines.length) return `Session ${session.number} has no transcript.`;
  const duration = elapsed(lines, lines.at(-1)!);
  const from = Math.min(Math.max(0, fromSeconds), duration);
  const wanted =
    toSeconds === null || toSeconds <= from ? from + WINDOW_DEFAULT_SECONDS : toSeconds;
  const to = Math.min(wanted, from + WINDOW_MAX_SECONDS, duration);
  const shown = lines.filter((line) => {
    const seconds = elapsed(lines, line);
    return seconds >= from && seconds <= to;
  });
  const header = [
    `Session ${session.number}: ${session.title ?? "Untitled"}, from ${formatElapsed(from)} to ${formatElapsed(to)} of ${formatElapsed(duration)}.`,
    to < wanted && to < duration
      ? `A window is at most ${WINDOW_MAX_SECONDS / 60} minutes; read on from ${formatElapsed(to)}.`
      : "",
    shown.length ? "" : "Nobody spoke in this stretch.",
  ];
  const body = shown.map(
    (line) => `[${formatElapsed(elapsed(lines, line))}] ${speakerLabel(line)}: ${line.text}`,
  );
  return [...header.filter(Boolean), ...body].join("\n");
}

export interface CampaignSearchHit {
  session: number;
  seconds: number | null;
  source: "notes" | "transcript";
  text: string;
}

// Alternatives are separated by "|", so a misheard name can be searched under
// both spellings at once.
export function searchTerms(query: string): string[] {
  return [
    ...new Set(
      query
        .split("|")
        .map((term) => term.trim().toLocaleLowerCase())
        .filter(Boolean),
    ),
  ];
}

function matches(text: string, terms: string[]): boolean {
  const haystack = text.toLocaleLowerCase();
  return terms.some((term) => haystack.includes(term));
}

// The ledger entries that mention a term, as one line each. Entries named
// after it (an entity, thread, item or quote's speaker) come first, so the
// person or thing asked about isn't crowded out by everything that mentions
// them; each group is in session order.
function ledgerHits(
  ledger: SessionLedger,
  terms: string[],
): { seconds: number | null; text: string }[] {
  const hits: { seconds: number | null; text: string; named: boolean }[] = [];
  const add = (at: string | null, text: string, names: string[] = []) => {
    if (!matches(text, terms)) return;
    const named = names.some((name) => matches(name, terms));
    hits.push({ seconds: parseElapsed(at), text, named });
  };
  for (const entity of ledger.entities) {
    const first = entity.firstSeenThisSession ? ", first appears this session" : "";
    const also = entity.heardAs.length ? `; also heard as ${entity.heardAs.join(", ")}` : "";
    add(entity.at, `${entity.name} (${entity.kind}${first}${also}): ${entity.note}`, [
      entity.name,
      ...entity.heardAs,
    ]);
  }
  for (const event of ledger.events) add(event.at, `Event: ${event.summary}`);
  for (const thread of ledger.threads) {
    add(thread.at, `Thread "${thread.title}" (${thread.status}): ${thread.note}`, [thread.title]);
  }
  for (const item of ledger.loot) {
    add(
      item.at,
      `Loot: ${item.item}${item.holder ? `, held by ${item.holder}` : ""}. ${item.note}`,
      [item.item],
    );
  }
  for (const quote of ledger.quotes) {
    add(quote.at, `${quote.speaker} said "${quote.text}" (${quote.context})`, [quote.speaker]);
  }
  for (const ruling of ledger.rulings) add(ruling.at, `Ruling: ${ruling.ruling}`);
  add(null, `Where they left off: ${ledger.leftOff}`);
  return hits
    .toSorted(
      (a, b) =>
        Number(b.named) - Number(a.named) || (a.seconds ?? Infinity) - (b.seconds ?? Infinity),
    )
    .map(({ seconds, text }) => ({ seconds, text }));
}

// One session's matches: its notes (ledger, or an older detailed record's
// lines) and the transcript lines that contain a term.
export function searchSession(
  searchable: SearchableSession,
  query: string,
): { notes: CampaignSearchHit[]; transcript: CampaignSearchHit[] } {
  const terms = searchTerms(query);
  const number = searchable.session.number;
  if (!terms.length) return { notes: [], transcript: [] };
  const notes: CampaignSearchHit[] = searchable.ledger
    ? ledgerHits(searchable.ledger, terms).map((hit) => ({
        session: number,
        source: "notes",
        ...hit,
      }))
    : (searchable.detailedRecord ?? "")
        .split("\n")
        .map((line) => line.replace(/^[\s#>*-]+/, "").trim())
        .filter((line) => line && matches(line, terms))
        .map((text) => ({ session: number, seconds: null, source: "notes", text }));

  const { lines } = searchable;
  const labels = new Map(lines.map((line) => [line.userId, speakerLabel(line)]));
  const byKey = new Map<string, CampaignSearchHit>();
  for (const term of terms) {
    for (const match of searchTranscriptLines(lines, term, lines.length).matches) {
      byKey.set(match.key, {
        session: number,
        seconds: match.seconds,
        source: "transcript",
        text: `${labels.get(match.userId) ?? match.userId}: ${match.text}`,
      });
    }
  }
  const transcript = [...byKey.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([, hit]) => hit);
  return { notes, transcript };
}

const NOTES_PER_SESSION = 6;
const LINES_PER_SESSION = 8;
const MAX_TEXT = 280;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

// Every session's matches, oldest session first, each hit already written as
// the citation an answer should give.
export function formatCampaignSearch(searchables: SearchableSession[], query: string): string {
  const terms = searchTerms(query);
  if (!terms.length) return "Give a name or a few words to search for.";
  const sections: string[] = [];
  let sessionsWithHits = 0;
  let lineCount = 0;
  for (const searchable of searchables.toSorted((a, b) => a.session.number - b.session.number)) {
    const { notes, transcript } = searchSession(searchable, query);
    if (!notes.length && !transcript.length) continue;
    sessionsWithHits++;
    lineCount += transcript.length;
    const { number, title } = searchable.session;
    const lines = [`Session ${number}: ${title ?? "Untitled"}`];
    if (notes.length) {
      lines.push("Notes:");
      for (const hit of notes.slice(0, NOTES_PER_SESSION)) {
        lines.push(`- ${citation(number, hit.seconds)} ${clip(hit.text)}`);
      }
      if (notes.length > NOTES_PER_SESSION) {
        lines.push(`- …and ${notes.length - NOTES_PER_SESSION} more; readSession shows them all.`);
      }
    }
    if (transcript.length) {
      lines.push(`Transcript (${transcript.length} matching lines):`);
      for (const hit of transcript.slice(0, LINES_PER_SESSION)) {
        lines.push(`- ${citation(number, hit.seconds)} ${clip(hit.text)}`);
      }
      if (transcript.length > LINES_PER_SESSION) {
        lines.push(
          `- …and ${transcript.length - LINES_PER_SESSION} more lines; read around a time with readTranscriptWindow.`,
        );
      }
    }
    sections.push(lines.join("\n"));
  }
  const shown = terms.map((term) => `"${term}"`).join(" or ");
  if (!sections.length) {
    return `Nothing in ${searchables.length} sessions matches ${shown}. Try another spelling or a shorter phrase.`;
  }
  return [
    `${shown}: ${lineCount} transcript lines in ${sessionsWithHits} of ${searchables.length} sessions. Times are elapsed time in each session.`,
    ...sections,
  ].join("\n\n");
}
