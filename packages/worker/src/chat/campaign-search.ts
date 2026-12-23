import {
  formatElapsed,
  parseElapsed,
  searchTranscriptLines,
  transcriptLineKey,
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

// The ledger entries that mention a term, as one line each. GM notes come
// first: a session has few, and an aside about someone ("Sato is on the
// Combine's payroll") is what a search for them would otherwise lose under
// the notes cap. Entries named after the term (an entity, thread, item or
// quote's speaker) come next, so the person or thing asked about isn't
// crowded out by everything that mentions them; each group is in session
// order.
function ledgerHits(
  ledger: SessionLedger,
  matching: (text: string) => boolean,
): { seconds: number | null; text: string }[] {
  const hits: { seconds: number | null; text: string; rank: number }[] = [];
  const add = (at: string | null, text: string, names: string[] = []) => {
    if (!matching(text)) return;
    hits.push({ seconds: parseElapsed(at), text, rank: names.some(matching) ? 1 : 2 });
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
  // An aside the characters don't know, found by its own words and labelled
  // on every hit, so it is never read as part of the story.
  for (const note of ledger.gmNotes) {
    if (matching(note.text)) {
      hits.push({
        seconds: parseElapsed(note.at),
        text: `GM's note (said out of character at the table; the characters don't know this yet): ${note.text}`,
        rank: 0,
      });
    }
  }
  return hits
    .toSorted((a, b) => a.rank - b.rank || (a.seconds ?? Infinity) - (b.seconds ?? Infinity))
    .map(({ seconds, text }) => ({ seconds, text }));
}

// Words a question about someone wraps around their name ("what did Toast
// say about the credits"), left out of the words their lines must contain.
const QUESTION_WORDS = new Set(
  (
    "a about an and any anything did do does during ever everything for from had has have he her him " +
    "his in is it last line lines me mention mentioned of on or said say says session she so talk " +
    "talked tell that the their them they this to told was were what when where which who why with"
  ).split(" "),
);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// `name` as a whole word (or words) of `text`, ignoring case: "Kip" is in
// "what did Kip say", not in "skipped".
function wholeWord(name: string): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, "iu");
}

// A search term read as someone who spoke: the speakers it names, by username
// (the GM and guests included) or by a player's character name, whole or any
// word of it ("Ida", "Marsh", "Ida Marsh"), and the other words the term asks
// their lines to contain.
export interface SpeakerTerm {
  userIds: Set<string>;
  // How the speakers are written in results, such as "toast (Kip Oduya)".
  labels: string[];
  // Every name of theirs, so notes that mention them are found too.
  names: string[];
  words: string[];
}

export function speakerTerm(
  term: string,
  lines: Pick<TranscriptLine, "userId" | "speaker" | "characterName">[],
): SpeakerTerm | null {
  const speakers = new Map<string, Pick<TranscriptLine, "speaker" | "characterName">>();
  for (const line of lines) if (!speakers.has(line.userId)) speakers.set(line.userId, line);
  const named: { userId: string; label: string; names: string[]; said: string[] }[] = [];
  for (const [userId, speaker] of speakers) {
    const character = speaker.characterName?.trim() ?? "";
    const names = [
      ...new Set(
        [
          speaker.speaker,
          character,
          ...character.split(/\s+/).filter((word) => word.length >= SEARCH_MIN_TERM_LENGTH),
        ]
          .map((name) => name.trim().toLocaleLowerCase())
          .filter(Boolean),
      ),
    ];
    const said = names.filter((name) => wholeWord(name).test(term));
    if (said.length) named.push({ userId, label: speakerLabel(speaker), names, said });
  }
  if (!named.length) return null;
  // The longest names are taken out first, so "Ida Marsh" goes as a whole.
  let rest = term;
  for (const name of named.flatMap((n) => n.said).toSorted((a, b) => b.length - a.length)) {
    rest = rest.replace(new RegExp(wholeWord(name).source, "giu"), " ");
  }
  const words = rest
    .toLocaleLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length >= SEARCH_MIN_TERM_LENGTH && !QUESTION_WORDS.has(word));
  return {
    userIds: new Set(named.map((n) => n.userId)),
    labels: named.map((n) => n.label),
    names: [...new Set(named.flatMap((n) => n.names))],
    words: [...new Set(words)],
  };
}

// How a term naming speakers was read, for the top of the search result.
function describeSpeakerTerm(term: string, speaker: SpeakerTerm): string {
  const who = speaker.labels.join(" and ");
  return speaker.words.length
    ? `"${term}" also finds what ${who} said containing ${speaker.words.map((word) => `"${word}"`).join(" and ")}.`
    : `"${term}" also finds every line ${who} said.`;
}

// One session's matches: its notes (ledger, or an older detailed record's
// lines) and the transcript lines that contain a term or were said by the
// speaker a term names, in the order they were said. `speakers` says how
// terms were read as speakers.
export function searchSession(
  searchable: SearchableSession,
  query: string,
): { notes: CampaignSearchHit[]; transcript: CampaignSearchHit[]; speakers: string[] } {
  const terms = searchTerms(query);
  const number = searchable.session.number;
  if (!terms.length) return { notes: [], transcript: [], speakers: [] };
  const { lines } = searchable;
  const speakerTerms = new Map<string, SpeakerTerm>();
  for (const term of terms) {
    const speaker = speakerTerm(term, lines);
    if (speaker) speakerTerms.set(term, speaker);
  }
  // A term that is only someone's name also finds the notes that call them
  // by any of their names: the ledger names players by character.
  const noteNames = [...speakerTerms.values()]
    .filter((speaker) => !speaker.words.length)
    .flatMap((speaker) => speaker.names.map(wholeWord));
  const noteMatches = (text: string) =>
    matches(text, terms) || noteNames.some((name) => name.test(text));
  const notes: CampaignSearchHit[] = searchable.ledger
    ? ledgerHits(searchable.ledger, noteMatches).map((hit) => ({
        session: number,
        source: "notes",
        ...hit,
      }))
    : (searchable.detailedRecord ?? "")
        .split("\n")
        .map((line) =>
          line
            .replace(/^[\s#>*-]+/, "")
            .replaceAll("**", "")
            .trim(),
        )
        .filter((line) => line && noteMatches(line))
        .map((text) => ({ session: number, seconds: null, source: "notes", text }));

  const labels = new Map(lines.map((line) => [line.userId, speakerLabel(line)]));
  const byKey = new Map<string, CampaignSearchHit>();
  const add = (key: string, seconds: number, userId: string, text: string) => {
    byKey.set(key, {
      session: number,
      seconds,
      source: "transcript",
      text: `${labels.get(userId) ?? userId}: ${text}`,
    });
  };
  for (const term of terms) {
    for (const match of searchTranscriptLines(lines, term, lines.length).matches) {
      add(match.key, match.seconds, match.userId, match.text);
    }
    const speaker = speakerTerms.get(term);
    if (!speaker) continue;
    for (const line of lines) {
      if (!speaker.userIds.has(line.userId)) continue;
      const text = line.text.toLocaleLowerCase();
      if (speaker.words.every((word) => text.includes(word))) {
        add(transcriptLineKey(line), elapsed(lines, line), line.userId, line.text);
      }
    }
  }
  const transcript = [...byKey.entries()]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([, hit]) => hit);
  const speakers = [...speakerTerms].map(([term, speaker]) => describeSpeakerTerm(term, speaker));
  return { notes, transcript, speakers };
}

const NOTES_PER_SESSION = 6;
const LINES_PER_SESSION = 8;
const MAX_TEXT = 280;
// How much one search may return: the sessions shown hit by hit, the
// sessions listed only by count, and the characters in all. A main
// character's name matches hundreds of lines across a long campaign, and
// every one of them would otherwise go to the model.
export const SEARCH_DETAILED_SESSIONS = 6;
export const SEARCH_LISTED_SESSIONS = 40;
export const SEARCH_MAX_CHARS = 12_000;
// Shorter terms match inside too many words to tell the model anything.
export const SEARCH_MIN_TERM_LENGTH = 3;

function clip(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT - 1)}…` : flat;
}

interface SessionMatches {
  session: WorldSession;
  notes: CampaignSearchHit[];
  transcript: CampaignSearchHit[];
}

function hitLine(number: number, hit: CampaignSearchHit): string {
  return `- ${citation(number, hit.seconds)} ${clip(hit.text)}`;
}

// One session's hits: its first notes (named entries first) and, when there
// are too many transcript lines, the first and last few, so both "when did
// they first" and "the last time" can be answered.
function detailedSection({ session, notes, transcript }: SessionMatches): {
  text: string;
  cut: boolean;
} {
  const { number, title } = session;
  const lines = [`Session ${number}: ${title ?? "Untitled"}`];
  let cut = false;
  if (notes.length) {
    // A session processed before ledgers has only its recap, with no times
    // to cite: say so where its notes are read, or an answer tends to name
    // the session in words ("that was in Session 1") and cite nothing.
    const untimed = notes.every((hit) => hit.seconds === null)
      ? ` Session ${number} has no times: cite these as ${citation(number, null)} in the sentence that uses them, even when it names the session.`
      : "";
    lines.push(
      notes.length > NOTES_PER_SESSION
        ? `Notes (first ${NOTES_PER_SESSION} of ${notes.length}; readSession shows them all):${untimed}`
        : `Notes:${untimed}`,
    );
    for (const hit of notes.slice(0, NOTES_PER_SESSION)) lines.push(hitLine(number, hit));
    cut ||= notes.length > NOTES_PER_SESSION;
  }
  if (transcript.length > LINES_PER_SESSION) {
    const half = LINES_PER_SESSION / 2;
    lines.push(
      `Transcript (${transcript.length} matching lines; the first ${half} and last ${half}):`,
    );
    for (const hit of transcript.slice(0, half)) lines.push(hitLine(number, hit));
    lines.push(`- …${transcript.length - LINES_PER_SESSION} more lines…`);
    for (const hit of transcript.slice(-half)) lines.push(hitLine(number, hit));
    cut = true;
  } else if (transcript.length) {
    lines.push(`Transcript (${transcript.length} matching lines):`);
    for (const hit of transcript) lines.push(hitLine(number, hit));
  }
  return { text: lines.join("\n"), cut };
}

// A session too many to show hit by hit: how often it matched, and where
// first, so the model can read there or search it more narrowly.
function countLine({ session, notes, transcript }: SessionMatches): string {
  const first = transcript[0] ?? notes.find((hit) => hit.seconds !== null) ?? notes[0];
  const counts = [
    notes.length ? `${notes.length} notes` : "",
    transcript.length ? `${transcript.length} lines` : "",
  ].filter(Boolean);
  return `- Session ${session.number}: ${session.title ?? "Untitled"}: ${counts.join(", ")}; first at ${citation(session.number, first?.seconds ?? null)}`;
}

// The earliest and latest matching sessions, taken in turn: the first and
// last time something comes up are what questions most often ask.
function spread<T>(items: T[]): T[] {
  const picked: T[] = [];
  for (let low = 0, high = items.length - 1; low <= high; low++, high--) {
    picked.push(items[low]);
    if (high !== low) picked.push(items[high]);
  }
  return picked;
}

// Every session's matches, oldest session first, each hit already written as
// the citation an answer should give. Output is bounded: past
// SEARCH_DETAILED_SESSIONS sessions (or SEARCH_MAX_CHARS) the earliest and
// latest are shown hit by hit and the rest by count, and the result says it
// was cut so the model can narrow the search or read a window.
export function formatCampaignSearch(searchables: SearchableSession[], query: string): string {
  const terms = searchTerms(query);
  if (!terms.length) return "Give a name or a few words to search for.";
  const short = terms.filter((term) => term.length < SEARCH_MIN_TERM_LENGTH);
  if (short.length) {
    return `${short.map((term) => `"${term}"`).join(" and ")} is too short to search for; give at least ${SEARCH_MIN_TERM_LENGTH} letters.`;
  }
  const matched: SessionMatches[] = [];
  const readAs = new Set<string>();
  for (const searchable of searchables.toSorted((a, b) => a.session.number - b.session.number)) {
    const { notes, transcript, speakers } = searchSession(searchable, query);
    for (const speaker of speakers) readAs.add(speaker);
    if (notes.length || transcript.length)
      matched.push({ session: searchable.session, notes, transcript });
  }
  const shown = terms.map((term) => `"${term}"`).join(" or ");
  if (!matched.length) {
    return `Nothing in ${searchables.length} sessions matches ${shown}. Try another spelling or a shorter phrase.`;
  }

  const lineCount = matched.reduce((sum, m) => sum + m.transcript.length, 0);
  const header = [
    `${shown}: ${lineCount} transcript lines in ${matched.length} of ${searchables.length} sessions. Times are elapsed time in each session.`,
    ...readAs,
  ].join(" ");
  const detailed = new Map<number, string>();
  // Room for the count lines and the cut notice is kept back first, so the
  // sessions shown hit by hit never push the rest out of the result.
  const counts = new Map(matched.map((m) => [m.session.number, countLine(m)]));
  const reserved =
    [...counts.values()]
      .slice(0, SEARCH_LISTED_SESSIONS)
      .reduce((sum, text) => sum + text.length + 1, 0) + 400;
  let used = header.length + reserved;
  let cut = false;
  for (const m of spread(matched)) {
    if (detailed.size >= SEARCH_DETAILED_SESSIONS) break;
    const section = detailedSection(m);
    if (used + section.text.length > SEARCH_MAX_CHARS) continue;
    detailed.set(m.session.number, section.text);
    used += section.text.length + 2;
    cut ||= section.cut;
  }
  const rest = matched.filter((m) => !detailed.has(m.session.number));
  const listed = rest.slice(0, SEARCH_LISTED_SESSIONS).map((m) => counts.get(m.session.number)!);
  if (rest.length > listed.length) {
    listed.push(`- …and ${rest.length - listed.length} more sessions.`);
  }
  cut ||= rest.length > 0;

  const sections = matched
    .filter((m) => detailed.has(m.session.number))
    .map((m) => detailed.get(m.session.number)!);
  const parts = [header];
  if (cut) {
    parts.push(
      `These results were cut${rest.length ? `: ${detailed.size} sessions are shown hit by hit and ${rest.length} more only by count` : ""}. To see more, search a more specific phrase, or read around a time with readTranscriptWindow.`,
    );
  }
  parts.push(...sections);
  if (listed.length) parts.push(["Also matched:", ...listed].join("\n"));
  const result = parts.join("\n\n");
  return result.length > SEARCH_MAX_CHARS ? `${result.slice(0, SEARCH_MAX_CHARS - 1)}…` : result;
}
