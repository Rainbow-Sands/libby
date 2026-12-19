// Checks the quotes a model wrote into a ledger or recap against the session's
// transcript. A quote that matches a line keeps its words and takes that
// line's exact time and speaker; a quote that matches nothing is dropped. Any
// other cited time past the end of the session is cut back or cleared. Pure,
// so the worker and the eval harness share it.

import {
  formatElapsed,
  nameKey,
  parseElapsed,
  transcriptLines,
  type CampaignCastMember,
  type RecapSections,
  type SessionLedger,
  type Transcript,
} from "@rainbot/db";

// ── Matching ─────────────────────────────────────────────────────────────────

const FILLER = new Set(["um", "uh", "uhm", "umm", "uhh", "er", "erm", "ah", "hmm", "mm"]);

// Lowercase words without punctuation, accents or filler, for comparing a
// quote with what was said. Straight and curly apostrophes fold away, so
// "don’t" and "don't" are the same word.
export function quoteTokens(text: string): string[] {
  return text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2018\u2019']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((word) => word && !FILLER.has(word));
}

// Length of the longest common subsequence of two word lists.
export function commonWords(a: string[], b: string[]): number {
  let previous = Array.from({ length: b.length + 1 }, () => 0);
  for (const word of a) {
    const current = [0];
    for (let j = 0; j < b.length; j++) {
      current.push(word === b[j] ? previous[j] + 1 : Math.max(previous[j + 1], current[j]));
    }
    previous = current;
  }
  return previous[b.length];
}

// Word-level edit distance between a quote and the closest stretch of what
// was said: words added, dropped or changed inside the quoted stretch all
// count, while the words before and after it are free.
export function quoteDistance(quote: string[], said: string[]): number {
  let previous = Array.from({ length: said.length + 1 }, () => 0);
  for (let i = 1; i <= quote.length; i++) {
    const current = [i];
    for (let j = 1; j <= said.length; j++) {
      current.push(
        Math.min(
          previous[j - 1] + (quote[i - 1] === said[j - 1] ? 0 : 1),
          previous[j] + 1,
          current[j - 1] + 1,
        ),
      );
    }
    previous = current;
  }
  return Math.min(...previous);
}

// A lenient match finds the line a quote came from; it tolerates paraphrase.
export const QUOTE_MATCH_THRESHOLD = 0.8;

// A verbatim quote may differ from what was said by one word in ten, for
// stutters and repeated words the ledger prompt allows cleaning up.
export function verbatimAllowance(words: number): number {
  return Math.floor(words / 10);
}

// A quote the pipeline keeps may differ from what was said by one word in
// five (at least one word): looser than verbatim, so a dropped "the" or a
// cleaned-up stutter survives, but a paraphrase does not.
export function strongAllowance(words: number): number {
  return Math.max(1, Math.floor(words / 5));
}

export interface MatchableLine {
  userId: string;
  text: string;
  // Seconds since the session's first line.
  seconds: number;
}

export interface QuoteMatch<Line extends MatchableLine = MatchableLine> {
  // The first matched line, and every line in the match.
  line: Line;
  lines: Line[];
  // Share of the quote's words found in order in the line(s).
  ratio: number;
  // Word edits between the quote and the closest stretch of the line(s).
  distance: number;
  // True when distance is within verbatimAllowance.
  verbatim: boolean;
  // True when distance is within strongAllowance.
  strong: boolean;
  // Words in the matched line(s); ties go to the tightest match.
  size: number;
}

// The line a quote came from: the best in-order word overlap with one line,
// or with up to three consecutive lines by the same speaker, when at least
// QUOTE_MATCH_THRESHOLD of the quote's words are there. Ties go to the
// tightest match, so a window that merely contains the line loses to the line
// itself; among matches still tied, `near` (the time the model cited) prefers
// the closest, so a short line said twice goes to the one the model meant.
export function findQuote<Line extends MatchableLine>(
  quote: string,
  lines: Line[],
  near: number | null = null,
): QuoteMatch<Line> | null {
  const words = quoteTokens(quote);
  if (!words.length) return null;
  const away = (line: Line) => (near === null ? 0 : Math.abs(line.seconds - near));
  let best: QuoteMatch<Line> | null = null;
  lines.forEach((line, index) => {
    let said: string[] = [];
    const window: Line[] = [];
    for (let k = index; k < Math.min(lines.length, index + 3); k++) {
      if (lines[k].userId !== line.userId) break;
      window.push(lines[k]);
      said = [...said, ...quoteTokens(lines[k].text)];
      const share = commonWords(words, said) / words.length;
      const distance = quoteDistance(words, said);
      const current = best as QuoteMatch<Line> | null;
      if (
        !current ||
        share > current.ratio ||
        (share === current.ratio && distance < current.distance) ||
        (share === current.ratio && distance === current.distance && said.length < current.size) ||
        (share === current.ratio &&
          distance === current.distance &&
          said.length === current.size &&
          away(line) < away(current.line))
      ) {
        best = {
          line,
          lines: [...window],
          ratio: share,
          distance,
          verbatim: distance <= verbatimAllowance(words.length),
          strong: distance <= strongAllowance(words.length),
          size: said.length,
        };
      }
    }
  });
  const found = best as QuoteMatch<Line> | null;
  return found && found.ratio >= QUOTE_MATCH_THRESHOLD ? found : null;
}

// ── The session's lines and who is who ──────────────────────────────────────

export interface QuoteLine extends MatchableLine {
  // The transcript's label for the speaker: their username.
  username: string;
}

// What a quote is checked against: the transcript's lines with their elapsed
// seconds (as the inference transcript's markers count them), the session's
// length, the players' characters and the GM.
export interface QuoteSource {
  lines: QuoteLine[];
  durationSeconds: number;
  cast: CampaignCastMember[];
  gmUserId: string | null;
}

// What a GM line is credited to when the model's speaker can't stand.
export const GM_LABEL = "GM";

export function quoteSource(
  transcript: Transcript,
  cast: CampaignCastMember[],
  gmUserId: string | null,
): QuoteSource {
  const all = transcriptLines(transcript.segments, cast);
  const start = all.length ? new Date(all[0].timestamp).getTime() : NaN;
  const lines = all.map((line) => {
    const ms = new Date(line.timestamp).getTime() - start;
    return {
      userId: line.userId,
      username: line.speaker,
      text: line.text,
      seconds: Number.isFinite(ms) ? Math.max(0, Math.floor(ms / 1000)) : 0,
    };
  });
  return { lines, durationSeconds: lines.at(-1)?.seconds ?? 0, cast, gmUserId };
}

function nameWords(name: string): string[] {
  return nameKey(name.replace(/\([^)]*\)/g, " "))
    .split(" ")
    .filter(Boolean);
}

// Whether a credited speaker names one of these people: every word of the
// speaker in one name, so "Kip" names "Kip Marlow".
function namesAny(speaker: string, names: string[]): boolean {
  const words = nameWords(speaker);
  if (!words.length) return false;
  return names.some((name) => {
    const own = nameWords(name);
    return words.every((word) => own.includes(word));
  });
}

// Who a matched line is credited to. A player with a character is credited
// as the character, and anyone else at the table without one by the
// transcript's username. The GM voices every NPC, so a GM line keeps the
// model's speaker (usually the NPC) unless it names someone else at the
// table, and is otherwise credited to the GM.
export function lineSpeaker(line: QuoteLine, credited: string | null, source: QuoteSource): string {
  const member = source.cast.find((candidate) => candidate.userId === line.userId);
  if (member) return member.characterName;
  if (line.userId !== source.gmUserId) return line.username;
  const others = [
    ...source.cast.flatMap((candidate) => [candidate.characterName, candidate.username]),
    ...source.lines.filter((other) => other.userId !== line.userId).map((other) => other.username),
  ];
  if (credited === null || !credited.trim() || namesAny(credited, others)) return GM_LABEL;
  return credited.trim();
}

// ── Checking a ledger and a recap ───────────────────────────────────────────

// The line a quote came from, when the match is strong enough to keep.
export function verifyQuote(
  text: string,
  at: string | null,
  source: QuoteSource,
): QuoteLine | null {
  const match = findQuote(text, source.lines, parseElapsed(at));
  return match?.strong ? match.line : null;
}

// A cited time past the session's end: the ledger requires a time, so it is
// cut back to the last line; elsewhere it is cleared.
function clampAt(at: string, source: QuoteSource): string;
function clampAt(at: string | null, source: QuoteSource): string | null;
function clampAt(at: string | null, source: QuoteSource): string | null {
  const seconds = parseElapsed(at);
  if (seconds === null || seconds <= source.durationSeconds) return at;
  return formatElapsed(source.durationSeconds);
}

function inSession(at: string | null, source: QuoteSource): string | null {
  const seconds = parseElapsed(at);
  return seconds !== null && seconds > source.durationSeconds ? null : at;
}

// Keeps the ledger quotes found in the transcript, each with its line's time
// and speaker, and keeps every other time inside the session.
export function verifyLedgerQuotes(ledger: SessionLedger, source: QuoteSource): SessionLedger {
  const clamp = <T extends { at: string }>(items: T[]) =>
    items.map((item) => ({ ...item, at: clampAt(item.at, source) }));
  return {
    ...ledger,
    events: clamp(ledger.events),
    entities: clamp(ledger.entities),
    loot: clamp(ledger.loot),
    threads: clamp(ledger.threads),
    rulings: clamp(ledger.rulings),
    quotes: ledger.quotes.flatMap((quote) => {
      const line = verifyQuote(quote.text, quote.at, source);
      if (!line) return [];
      return [
        {
          ...quote,
          speaker: lineSpeaker(line, quote.speaker, source),
          at: formatElapsed(line.seconds),
        },
      ];
    }),
  };
}

// Keeps each epic moment, but its quote only when it is found in the
// transcript, with the line's time and speaker; a moment whose quote is not
// found loses the quote and its speaker. Other times stay inside the session.
export function verifyRecapQuotes(sections: RecapSections, source: QuoteSource): RecapSections {
  const clear = <T extends { at: string | null }>(items: T[]) =>
    items.map((item) => ({ ...item, at: inSession(item.at, source) }));
  return {
    ...sections,
    openThreads: clear(sections.openThreads),
    loot: clear(sections.loot),
    rulings: clear(sections.rulings),
    epicMoments: sections.epicMoments.map((moment) => {
      if (!moment.quote?.trim()) {
        return { ...moment, quote: null, at: inSession(moment.at, source) };
      }
      const line = verifyQuote(moment.quote, moment.at, source);
      if (!line) return { ...moment, quote: null, speaker: null, at: inSession(moment.at, source) };
      return {
        ...moment,
        speaker: lineSpeaker(line, moment.speaker, source),
        at: formatElapsed(line.seconds),
      };
    }),
  };
}
