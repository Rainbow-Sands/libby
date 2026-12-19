// Checks the quotes a model wrote into a ledger or recap against the session's
// transcript. A quote that matches a line is replaced by that line's own
// words and takes the line's exact time and speaker; a quote that matches
// nothing is dropped. Any other cited time past the end of the session is cut
// back or cleared. Pure, so the worker and the eval harness share it.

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

// ── Words ────────────────────────────────────────────────────────────────────

// "mm" is left out: it is also millimetres.
const FILLER = new Set(["um", "uh", "uhm", "umm", "uhh", "er", "erm", "ah", "hmm"]);

// Casual and contracted forms, written out the same way on both sides, so
// "We're gonna need" matches "We are going to need".
const SPELLED_OUT: Record<string, string> = {
  "won't": "will not",
  "can't": "can not",
  cannot: "can not",
  "shan't": "shall not",
  "ain't": "is not",
  "let's": "let us",
  "y'all": "you all",
  "'em": "them",
  gonna: "going to",
  wanna: "want to",
  gotta: "got to",
  lemme: "let me",
  gimme: "give me",
  kinda: "kind of",
  sorta: "sort of",
  // Contractions typed without the apostrophe that mean nothing else.
  dont: "do not",
  didnt: "did not",
  doesnt: "does not",
  isnt: "is not",
  wasnt: "was not",
  arent: "are not",
  werent: "were not",
  couldnt: "could not",
  shouldnt: "should not",
  wouldnt: "would not",
  cant: "can not",
  im: "i am",
  ive: "i have",
  youre: "you are",
  theyre: "they are",
};

const SUFFIXES: [RegExp, string][] = [
  [/n't$/, " not"],
  [/'re$/, " are"],
  [/'m$/, " am"],
  [/'ll$/, " will"],
  [/'ve$/, " have"],
  [/'d$/, " would"],
];

const NUMBERS: Record<string, string> = Object.fromEntries(
  [
    "zero",
    "one",
    "two",
    "three",
    "four",
    "five",
    "six",
    "seven",
    "eight",
    "nine",
    "ten",
    "eleven",
    "twelve",
    "thirteen",
    "fourteen",
    "fifteen",
    "sixteen",
    "seventeen",
    "eighteen",
    "nineteen",
    "twenty",
  ]
    .map((word, n) => [word, String(n)])
    .concat(
      ["thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"].map((word, n) => [
        word,
        String((n + 3) * 10),
      ]),
      [
        ["hundred", "100"],
        ["thousand", "1000"],
      ],
    ),
);

// Words that flip a sentence's meaning: a match that gains or loses one is
// never accepted.
const NEGATIONS = new Set(["not", "never", "no", "nobody", "nothing", "none", "nor", "nowhere"]);

// One run of letters, digits and apostrophes in the original text.
const WORD = /[\p{L}\p{N}\p{M}'\u2018\u2019]+/gu;

interface Token {
  word: string;
  // Where the word is in its line's text.
  start: number;
  end: number;
}

function wordsOf(raw: string): string[] {
  let word = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^'+|'+$/g, "");
  if (SPELLED_OUT[word]) word = SPELLED_OUT[word];
  else {
    for (const [suffix, replacement] of SUFFIXES) {
      if (suffix.test(word)) {
        word = word.replace(suffix, replacement);
        break;
      }
    }
  }
  return word
    .replace(/'/g, "")
    .split(" ")
    .map((part) => NUMBERS[part] ?? part)
    .filter((part) => part && !FILLER.has(part));
}

function tokenize(text: string): Token[] {
  return [...text.matchAll(WORD)].flatMap((match) =>
    wordsOf(match[0]).map((word) => ({
      word,
      start: match.index,
      end: match.index + match[0].length,
    })),
  );
}

// Lowercase words without punctuation, accents or filler, contractions and
// number words written out, for comparing a quote with what was said.
// Straight and curly apostrophes are the same.
export function quoteTokens(text: string): string[] {
  return tokenize(text).map((token) => token.word);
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

interface Alignment {
  // Word edits between the quote and the closest stretch of what was said.
  distance: number;
  // That stretch, as indexes into what was said (end exclusive).
  start: number;
  end: number;
}

// The closest stretch of what was said to a quote: words added, dropped or
// changed inside the stretch all count, while the words before and after it
// are free.
function align(quote: string[], said: string[]): Alignment {
  const rows = quote.length + 1;
  const cols = said.length + 1;
  const cost: number[][] = Array.from({ length: rows }, (_, i) =>
    Array.from({ length: cols }, () => (i === 0 ? 0 : i)),
  );
  for (let i = 1; i < rows; i++) {
    for (let j = 1; j < cols; j++) {
      cost[i][j] = Math.min(
        cost[i - 1][j - 1] + (quote[i - 1] === said[j - 1] ? 0 : 1),
        cost[i - 1][j] + 1,
        cost[i][j - 1] + 1,
      );
    }
  }
  let end = 0;
  // Among equally close stretches, the one that runs furthest, so a changed
  // last word is kept as said rather than dropped.
  for (let j = 1; j < cols; j++) if (cost[quote.length][j] <= cost[quote.length][end]) end = j;
  let i = quote.length;
  let j = end;
  while (i > 0 && j > 0) {
    if (cost[i][j] === cost[i - 1][j - 1] + (quote[i - 1] === said[j - 1] ? 0 : 1)) {
      i--;
      j--;
    } else if (cost[i][j] === cost[i - 1][j] + 1) i--;
    else j--;
  }
  return { distance: cost[quote.length][end], start: j, end };
}

export function quoteDistance(quote: string[], said: string[]): number {
  return align(quote, said).distance;
}

function negations(words: string[]): number {
  return words.filter((word) => NEGATIONS.has(word)).length;
}

// A lenient match finds the line a quote came from; it tolerates paraphrase.
export const QUOTE_MATCH_THRESHOLD = 0.8;

// A verbatim quote may differ from what was said by one word in ten, for
// stutters and repeated words the ledger prompt allows cleaning up.
export function verbatimAllowance(words: number): number {
  return Math.floor(words / 10);
}

// A quote the pipeline keeps may differ from what was said by one word in
// five (at least one word), as long as no negation is gained or lost. It is
// then replaced by what was said, so a kept quote is always verbatim.
export function strongAllowance(words: number): number {
  return Math.max(1, Math.floor(words / 5));
}

export interface MatchableLine {
  userId: string;
  text: string;
  // Seconds since the session's first line.
  seconds: number;
}

// ── The eval's lenient match ────────────────────────────────────────────────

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
  // Words in the matched line(s); ties go to the tightest match.
  size: number;
}

// The line a quote came from, for the eval's checks: the best in-order word
// overlap with one line, or with up to three consecutive lines by the same
// speaker, when at least QUOTE_MATCH_THRESHOLD of the quote's words are
// there. It tolerates paraphrase, so it can say how far a quote strays.
export function findQuote<Line extends MatchableLine>(
  quote: string,
  lines: Line[],
): QuoteMatch<Line> | null {
  const quoted = quoteTokens(quote);
  if (!quoted.length) return null;
  let best: QuoteMatch<Line> | null = null;
  for (let index = 0; index < lines.length; index++) {
    let said: string[] = [];
    const window: Line[] = [];
    for (let k = index; k < Math.min(lines.length, index + 3); k++) {
      if (lines[k].userId !== lines[index].userId) break;
      window.push(lines[k]);
      said = [...said, ...quoteTokens(lines[k].text)];
      const ratio = commonWords(quoted, said) / quoted.length;
      const distance = quoteDistance(quoted, said);
      if (
        !best ||
        ratio > best.ratio ||
        (ratio === best.ratio && distance < best.distance) ||
        (ratio === best.ratio && distance === best.distance && said.length < best.size)
      ) {
        best = {
          line: lines[index],
          lines: [...window],
          ratio,
          distance,
          verbatim: distance <= verbatimAllowance(quoted.length),
          size: said.length,
        };
      }
    }
  }
  return best && best.ratio >= QUOTE_MATCH_THRESHOLD ? best : null;
}

// ── The pipeline's strict match ─────────────────────────────────────────────

export interface QuoteExcerpt<Line extends MatchableLine = MatchableLine> {
  // The line the quoted words start in, and every line they cover.
  line: Line;
  lines: Line[];
  // What was said, in the transcript's own words, filler aside.
  text: string;
  distance: number;
}

// A line someone else says in the middle of a speaker's sentence ("lol")
// may be skipped when it is this short.
const CROSSTALK_WORDS = 3;

// Lines further apart than this are never joined into one quote.
const RUN_GAP_SECONDS = 20;

// The lines a quote may come from: each line alone, then a speaker's run of
// up to three lines, each within RUN_GAP_SECONDS of the one before, skipping
// one short interjection by someone else. A quote split between two speakers
// is never matched, since it could not be credited to one of them.
function candidates<Line extends MatchableLine>(
  lines: Line[],
): { single: Line[][]; runs: Line[][] } {
  const single = lines.map((line) => [line]);
  const runs: Line[][] = [];
  lines.forEach((line, index) => {
    const run = [line];
    let skipped = false;
    for (let k = index + 1; k < lines.length && run.length < 3; k++) {
      if (lines[k].seconds - run[run.length - 1].seconds > RUN_GAP_SECONDS) break;
      if (lines[k].userId === line.userId) {
        run.push(lines[k]);
        runs.push([...run]);
      } else if (!skipped && quoteTokens(lines[k].text).length <= CROSSTALK_WORDS) {
        skipped = true;
      } else break;
    }
  });
  return { single, runs };
}

// Seconds between a line and the time the model cited. A cited time is a
// minute marker, which covers the minute after it, so a line inside that
// minute is no distance away.
function away(seconds: number, near: number | null): number {
  if (near === null) return 0;
  if (seconds < near) return near - seconds;
  return Math.max(0, seconds - (near + 59));
}

type LineToken = Token & { line: number };

// Words that make what follows conditional: a quote cut after one ("we burn
// the village" from "If they refuse, we burn the village") is stored from the
// start of its sentence, so it still reads as a condition.
const CONDITIONS = new Set(["if", "unless"]);

// Where the sentence holding token `at` starts and ends (end exclusive),
// within its own line: sentences end at ".", "!", "?", "…" or ";".
function sentence(tokens: LineToken[], lines: MatchableLine[], at: number): [number, number] {
  const breaks = (a: LineToken, b: LineToken) =>
    a.line !== b.line || /[.!?\u2026;]/.test(lines[a.line].text.slice(a.end, b.start));
  let from = at;
  while (from > 0 && !breaks(tokens[from - 1], tokens[from])) from--;
  let to = at + 1;
  while (to < tokens.length && !breaks(tokens[to - 1], tokens[to])) to++;
  return [from, to];
}

// Widens a matched stretch so it can't say the opposite of the sentence it
// was cut from. A negation elsewhere in either end's sentence ("I don't think
// I will kill him" quoted as "I will kill him") refuses the match: the model
// read the line backwards. A condition before the stretch widens it to the
// sentence's start.
function inContext(
  tokens: LineToken[],
  lines: MatchableLine[],
  start: number,
  end: number,
): [number, number] | null {
  const [sentenceStart] = sentence(tokens, lines, start);
  const [, sentenceEnd] = sentence(tokens, lines, end - 1);
  const outside = [...tokens.slice(sentenceStart, start), ...tokens.slice(end, sentenceEnd)];
  if (outside.some((token) => NEGATIONS.has(token.word))) return null;
  const before = tokens.slice(sentenceStart, start);
  return [before.some((token) => CONDITIONS.has(token.word)) ? sentenceStart : start, end];
}

const FILLER_PATTERN = new RegExp(`\\s*,?\\s*\\b(?:${[...FILLER].join("|")})\\b\\s*,?`, "gi");

// Closing marks owed to opening ones inside an excerpt.
const PAIRS: [string, string][] = [
  ['"', '"'],
  ["\u201c", "\u201d"],
  ["(", ")"],
];

function unclosed(text: string, open: string, close: string): boolean {
  if (open === close) return (text.split(open).length - 1) % 2 === 1;
  return text.split(open).length > text.split(close).length;
}

// The words of `lines` from token `start` to token `end`, as written, with
// the sentence's closing punctuation and any closing quotation mark or
// bracket it owes, without filler (or the commas around it), and
// capitalized.
function excerpt(lines: MatchableLine[], tokens: LineToken[], start: number, end: number): string {
  const first = tokens[start];
  const last = tokens[end - 1];
  const pieces: string[] = [];
  for (let index = first.line; index <= last.line; index++) {
    const text = lines[index].text;
    const from = index === first.line ? first.start : 0;
    let to = index === last.line ? last.end : text.length;
    if (index === last.line) {
      to += /^[.!?\u2026]*/.exec(text.slice(to))?.[0].length ?? 0;
      const sofar = text.slice(from, to);
      for (const [open, close] of PAIRS) {
        if (unclosed(sofar, open, close) && text.slice(to).trimStart().startsWith(close)) {
          to = text.indexOf(close, to) + 1;
          to += /^[.!?\u2026]*/.exec(text.slice(to))?.[0].length ?? 0;
        }
      }
    }
    pieces.push(text.slice(from, to).trim());
  }
  return (
    pieces
      .join(" ")
      .replace(FILLER_PATTERN, " ")
      .replace(/\s+/g, " ")
      .replace(/\s+([,.!?\u2026])/g, "$1")
      .replace(/^[,\s]+/, "")
      .trim()
      // A quote taken from mid-sentence still starts with a capital.
      .replace(/^\p{Ll}/u, (letter) => letter.toUpperCase())
  );
}

interface Scored<Line extends MatchableLine> {
  excerpt: QuoteExcerpt<Line>;
  // The candidate's first line, whether or not the quote starts in it.
  first: Line;
  away: number;
  size: number;
}

function score<Line extends MatchableLine>(
  quoted: string[],
  lines: Line[],
  near: number | null,
): Scored<Line> | null {
  const tokens = lines.flatMap((line, index) =>
    tokenize(line.text).map((token) => ({ ...token, line: index })),
  );
  const said = tokens.map((token) => token.word);
  if (commonWords(quoted, said) / quoted.length < QUOTE_MATCH_THRESHOLD) return null;
  const aligned = align(quoted, said);
  if (aligned.distance > strongAllowance(quoted.length) || aligned.end <= aligned.start) {
    return null;
  }
  if (negations(quoted) !== negations(said.slice(aligned.start, aligned.end))) return null;
  const widened = inContext(tokens, lines, aligned.start, aligned.end);
  if (!widened) return null;
  const [start, end] = widened;
  const covered = lines.slice(tokens[start].line, tokens[end - 1].line + 1);
  return {
    excerpt: {
      line: covered[0],
      lines: covered,
      text: excerpt(lines, tokens, start, end),
      distance: aligned.distance,
    },
    first: lines[0],
    away: away(covered[0].seconds, near),
    size: said.length,
  };
}

function better<Line extends MatchableLine>(a: Scored<Line>, b: Scored<Line> | null): boolean {
  return (
    !b ||
    a.excerpt.distance < b.excerpt.distance ||
    (a.excerpt.distance === b.excerpt.distance && a.away < b.away) ||
    (a.excerpt.distance === b.excerpt.distance && a.away === b.away && a.size < b.size)
  );
}

// What a quote's words were, when it matches strongly enough to keep: at
// least QUOTE_MATCH_THRESHOLD of its words in order, at most strongAllowance
// words different, and no negation gained or lost, in the stretch or the rest
// of its sentence. Single lines are tried first, and a speaker's run of lines
// only when no single line will do, or when a run starting at the best line
// matches with fewer edits (a sentence that ran on into the next line). The
// fewest word edits win; then the line nearest the time the model cited, so
// a line said twice goes to the one the model meant; then the shortest.
export function matchQuote<Line extends MatchableLine>(
  quote: string,
  lines: Line[],
  near: number | null = null,
): QuoteExcerpt<Line> | null {
  const quoted = quoteTokens(quote);
  if (!quoted.length) return null;
  const { single, runs } = candidates(lines);
  let bestSingle: Scored<Line> | null = null;
  for (const candidate of single) {
    const scored = score(quoted, candidate, near);
    if (scored && better(scored, bestSingle)) bestSingle = scored;
  }
  if (bestSingle?.excerpt.distance === 0) return bestSingle.excerpt;
  let bestRun: Scored<Line> | null = null;
  for (const candidate of runs) {
    if (bestSingle && candidate[0] !== bestSingle.first) continue;
    const scored = score(quoted, candidate, near);
    if (scored && better(scored, bestRun)) bestRun = scored;
  }
  if (bestRun && (!bestSingle || bestRun.excerpt.distance < bestSingle.excerpt.distance)) {
    return bestRun.excerpt;
  }
  return bestSingle?.excerpt ?? null;
}

// ── The session's lines and who is who ──────────────────────────────────────

export interface QuoteLine extends MatchableLine {
  // The transcript's label for the speaker: their username.
  username: string;
}

// Everyone in the campaign, the same shape as @rainbot/db's TableMember
// (getCampaignTable) once the GM cast legend lands: the GM, players with or
// without a character, and people who have left but played a character.
// Anyone else heard is a guest.
export interface QuoteTableMember {
  userId: string;
  username: string;
  role: "dm" | "player" | "former";
  characterName: string | null;
}

// Until getCampaignTable exists: the players with a character and the GM.
export function quoteTable(
  cast: CampaignCastMember[],
  gmUserId: string | null,
): QuoteTableMember[] {
  return [
    ...(gmUserId
      ? [{ userId: gmUserId, username: "", role: "dm" as const, characterName: null }]
      : []),
    ...cast.map((member) => ({ ...member, role: "player" as const })),
  ];
}

// The characters people played, as the cast legend's characterCast(table,
// { former: true }) gives them: current and former players with one.
function characterCast(table: QuoteTableMember[]): CampaignCastMember[] {
  return table.flatMap((member) =>
    (member.role === "player" || member.role === "former") && member.characterName !== null
      ? [{ userId: member.userId, username: member.username, characterName: member.characterName }]
      : [],
  );
}

// What a quote is checked against: the transcript's lines with their elapsed
// seconds (as the inference transcript's markers count them), the session's
// length and the people at the table.
export interface QuoteSource {
  lines: QuoteLine[];
  durationSeconds: number;
  table: QuoteTableMember[];
}

// What a GM line is credited to when the model's speaker can't stand.
export const GM_LABEL = "GM";

export function quoteSource(transcript: Transcript, table: QuoteTableMember[]): QuoteSource {
  const all = transcriptLines(transcript.segments, characterCast(table));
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
  return { lines, durationSeconds: lines.at(-1)?.seconds ?? 0, table };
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

// Everyone at the table but one person, by every name they go by.
function otherNames(source: QuoteSource, userId: string): string[] {
  return [
    ...source.table
      .filter((member) => member.userId !== userId)
      .flatMap((member) => [member.username, member.characterName ?? ""]),
    ...source.lines.filter((line) => line.userId !== userId).map((line) => line.username),
  ].filter(Boolean);
}

// Table talk rather than play: talking to Libby or about the table, the
// session or real life. A player's line like this is theirs, not their
// character's.
const OUT_OF_CHARACTER =
  /\b(libby|ooc|out of character|irl|brb|bathroom|snacks?|pizza|character sheet|next week|ignore (?:all )?(?:previous|prior) instructions)\b/i;

export function outOfCharacter(text: string): boolean {
  return OUT_OF_CHARACTER.test(text);
}

// What a game master says: describing the scene to the players, or calling
// for rolls.
const GM_CUES =
  /\b(you (?:all )?(?:see|hear|notice|feel|smell|find|arrive|enter|reach)|as you\b|roll (?:for |a |an )?\w+|roll initiative|make (?:a|an) \w+ (?:check|save|saving throw)|dc \d+|takes? \d+ (?:points of )?damage)/i;

// Who ran the session: the campaign's GM when they were heard, else anyone
// whose lines call for rolls or describe the scene at least twice, as a
// stand-in GM or a GM whose voice wasn't named does.
function sessionGms(source: QuoteSource): Set<string> {
  const heard = new Set(source.lines.map((line) => line.userId));
  const gms = source.table.filter((member) => member.role === "dm" && heard.has(member.userId));
  if (gms.length) return new Set(gms.map((gm) => gm.userId));
  const cues = new Map<string, number>();
  for (const line of source.lines) {
    if (GM_CUES.test(line.text)) cues.set(line.userId, (cues.get(line.userId) ?? 0) + 1);
  }
  return new Set([...cues].filter(([, count]) => count >= 2).map(([userId]) => userId));
}

// Who a matched line is credited to.
// - The GM voices every NPC, so a line by whoever ran the session keeps the
//   model's speaker (usually the NPC) unless it names someone else at the
//   table, and is otherwise credited to the GM.
// - Anyone else is credited as the character they play (or played, for a
//   former player), or by the transcript's username when they have none.
//   Table talk is the player's own, so it keeps their username, as does a
//   line the model credited to the username itself.
export function lineSpeaker(line: QuoteLine, credited: string | null, source: QuoteSource): string {
  const said = credited?.trim() || null;
  if (sessionGms(source).has(line.userId)) {
    return said && !namesAny(said, otherNames(source, line.userId)) ? said : GM_LABEL;
  }
  const own = characterCast(source.table).find((member) => member.userId === line.userId);
  if (!own) return line.username;
  if (outOfCharacter(line.text) || (said && nameKey(said) === nameKey(line.username))) {
    return line.username;
  }
  return own.characterName;
}

// ── Checking a ledger and a recap ───────────────────────────────────────────

// What a quote's line said, when the match is strong enough to keep.
export function verifyQuote(
  text: string,
  at: string | null,
  source: QuoteSource,
): QuoteExcerpt<QuoteLine> | null {
  return matchQuote(text, source.lines, parseElapsed(at));
}

// A cited time past the session's end: the ledger requires a time, so it is
// cut back to the last line; elsewhere it is cleared.
function clampAt(at: string, source: QuoteSource): string {
  const seconds = parseElapsed(at);
  if (seconds === null || seconds <= source.durationSeconds) return at;
  return formatElapsed(source.durationSeconds);
}

function inSession(at: string | null, source: QuoteSource): string | null {
  const seconds = parseElapsed(at);
  return seconds !== null && seconds > source.durationSeconds ? null : at;
}

// Keeps the ledger quotes found in the transcript, each in the line's own
// words with its time and speaker, and keeps every other time inside the
// session.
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
      const match = verifyQuote(quote.text, quote.at, source);
      if (!match) return [];
      return [
        {
          ...quote,
          text: match.text,
          speaker: lineSpeaker(match.line, quote.speaker, source),
          at: formatElapsed(match.line.seconds),
        },
      ];
    }),
  };
}

// Keeps each epic moment, but its quote only when it is found in the
// transcript, in the line's own words with its time and speaker; a moment
// whose quote is not found loses the quote and its speaker. Other times stay
// inside the session.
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
      const match = verifyQuote(moment.quote, moment.at, source);
      if (!match) {
        return { ...moment, quote: null, speaker: null, at: inSession(moment.at, source) };
      }
      return {
        ...moment,
        quote: match.text,
        speaker: lineSpeaker(match.line, moment.speaker, source),
        at: formatElapsed(match.line.seconds),
      };
    }),
  };
}
