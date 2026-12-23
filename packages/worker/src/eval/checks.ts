// Automatic checks on one fixture's pipeline output. None of them call a
// model, so they can be re-run on a saved run after a check changes.

import { RECAP_WORDS, TITLE_MAX_WORDS, wordCount } from "../text.ts";
import { commonWords, findQuote, QUOTE_MATCH_THRESHOLD, quoteTokens } from "../quotes.ts";
import {
  DORMANT_AFTER_SESSIONS,
  formatElapsed,
  nameKey,
  parseElapsed,
  type RecapLink,
  type RecapSections,
  type SessionLedger,
  type WorldPageState,
  type WorldPageSummary,
  type WorldUpdate,
} from "@rainbot/db";
import { sameThread, STILL_OPEN_SHOWN, threadKey, type QuestState } from "../record-pipeline.ts";
import { checkCoverage, type CoverageReport } from "./coverage.ts";
import type { FixtureEvent, FixtureQuote, FixtureTrap, ScriptLine, TrapScope } from "./fixtures.ts";

export { RECAP_WORDS, wordCount };

export type CheckStatus = "pass" | "fail" | "skip";

export interface CheckResult {
  id: string;
  label: string;
  status: CheckStatus;
  // A short measurement, such as "7/8" or "164 words".
  value: string;
  details: string[];
}

// Everything a run produced for one fixture. A stage that failed leaves its
// output null, and the checks that need it are skipped.
export interface PipelineOutput {
  ledger: SessionLedger | null;
  recap: RecapSections | null;
  title: string | null;
  worldUpdate: WorldUpdate | null;
  // Pages whose names planWorldUpdate changed: existing name → new name.
  renames: { slug: string; from: string; to: string }[] | null;
  // The world after the session, as the recap linker saw it.
  worldAfter: WorldPageSummary[] | null;
  // The links the model proposed, and those createRecapLinks kept.
  proposedLinks: number | null;
  links: RecapLink[] | null;
}

export interface CheckContext {
  lines: ScriptLine[];
  durationSeconds: number;
  // People at the table, for deciding which speakers a line may have.
  members: { userId: string; username: string; role: string; characterName: string | null }[];
  world: WorldPageState[];
  // The world's unresolved quests before the session (null before it has
  // pages), with how many sessions ago each last came up.
  quests?: QuestState[] | null;
  // The campaign's earlier session titles, newest first.
  earlierTitles?: string[];
  expectations: {
    quotes: FixtureQuote[];
    traps: FixtureTrap[];
    mishearings: { canonical: string; heard: string[] }[];
    // Key events for the long-session coverage checks (coverage.ts).
    events?: FixtureEvent[];
  };
}

// ── Text helpers ─────────────────────────────────────────────────────────────

// Quote matching is shared with the pipeline's own quote check.
export {
  findQuote,
  QUOTE_MATCH_THRESHOLD,
  quoteDistance,
  quoteTokens,
  verbatimAllowance,
  type QuoteMatch,
} from "../quotes.ts";

// What a GM may be credited as. Matched whole, never word by word.
const GM_NAMES = new Set(
  ["gm", "dm", "game master", "dungeon master", "narrator", "the gm", "the dm"].map(nameKey),
);

// Who a quote of these lines may be credited to: the speaker, their
// character, and for the GM the NPCs they voiced.
export function lineSpeakers(lines: ScriptLine[], members: CheckContext["members"]): string[] {
  const member = members.find((candidate) => candidate.userId === lines[0].userId);
  return [
    lines[0].username,
    ...(member?.characterName ? [member.characterName] : []),
    ...lines.flatMap((line) =>
      line.voice ? line.voice.split("/").map((name) => name.trim()) : [],
    ),
  ];
}

function isGm(lines: ScriptLine[], members: CheckContext["members"]): boolean {
  return members.find((candidate) => candidate.userId === lines[0].userId)?.role === "dm";
}

// Whether a credited speaker names someone allowed to have said the line.
// A parenthetical such as "reed (as the deckhand)" is left out, GM roles
// must match whole, and otherwise the speaker's words must all be in one
// allowed name: "Venn" is "Magister Venn", but "Kip and Doran" is not "Kip".
export function speakerMatches(
  speaker: string,
  lines: ScriptLine[],
  members: CheckContext["members"],
): boolean {
  const bare = speaker.replace(/\([^)]*\)/g, " ").trim() || speaker;
  if (GM_NAMES.has(nameKey(bare))) return isGm(lines, members);
  const words = nameWords(bare);
  if (!words.length) return false;
  return lineSpeakers(lines, members).some((name) => {
    const allowed = nameWords(name);
    return words.every((word) => allowed.includes(word));
  });
}

const TITLES = new Set([
  "captain",
  "ensign",
  "magister",
  "broker",
  "lord",
  "lady",
  "sir",
  "master",
  "mistress",
  "doctor",
]);

function nameWords(name: string): string[] {
  const words = nameKey(name).split(" ").filter(Boolean);
  const untitled = words.filter((word) => !TITLES.has(word));
  return untitled.length ? untitled : words;
}

// Names match when one's words are all in the other's, titles aside: "Venn"
// is "Magister Venn", "Thessaly" is "Thessaly Rook" and "Ensign Lowe" is
// "Tamsin Lowe". Loose on purpose; the fixtures' own consistency tests use
// it, and the scored checks use stricter matches.
export function sameName(a: string, b: string): boolean {
  const left = nameWords(a);
  const right = nameWords(b);
  if (!left.length || !right.length) return false;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return short.every((word) => long.includes(word));
}

// How well a phrase names a page: 2 when it is one of the page's names or
// references, 1 when its words are all in one of them, 0 otherwise.
// Plurals and possessives fold away: "silt wight" names "Silt Wights".
function folded(words: string[]): string[] {
  return words.map((word) => (word.length > 3 ? word.replace(/(es|s)$/, "") : word));
}

//
// With { owned: true }, words naming an owner don't name the thing owned:
// "Venn" is inside "Venn's cellar", but it names Venn, not the cellar. A
// phrase then matches such a name's words only when it has one of the words
// after the last possessive ("cellar", "Venn's cellar").
export function nameScore(
  phrase: string,
  names: string[],
  { owned = false }: { owned?: boolean } = {},
): number {
  const key = folded(nameKey(phrase).split(" ").filter(Boolean)).join(" ");
  if (!key) return 0;
  if (names.some((name) => folded(nameKey(name).split(" ").filter(Boolean)).join(" ") === key)) {
    return 2;
  }
  const words = folded(nameWords(phrase));
  return names.some((name) => {
    const own = folded(nameWords(name));
    if (!words.every((word) => own.includes(word))) return false;
    if (!owned) return true;
    const head = ownedWords(name);
    return head === null || words.some((word) => head.includes(word));
  })
    ? 1
    : 0;
}

// The words after a name's last possessive ("cellar" in "Venn's cellar"),
// or null when it has none.
function ownedWords(name: string): string[] | null {
  const parts = name.split(/['\u2019]s\b/i);
  if (parts.length < 2) return null;
  return folded(nameWords(parts[parts.length - 1]));
}

export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

// Words before a claim, in its clause, that attribute it to someone or call
// it false: "Venn claimed…", "Venn's story is that…", "the lie that…".
const ATTRIBUTION =
  /\b(claim\w*|said|says|say|saying|told|tells?|telling|insist\w*|lie|lies|lied|lying|liar|according|rumou?r\w*|alleged\w*|supposed\w*|swore|swears|swearing|assert\w*|false\w*|untrue|story|account|version|asked|ask(s|ing)?|jok\w*|suggest\w*|demand\w*|request\w*|urg\w*|wanted|wants|tried|tries|trying|pretend\w*|cover story|maintain\w*|reported|reports)\b/i;

// Words that only excuse a claim they govern, because they are common in
// sentences that state it too ("Nobody answered the hail; the whole crew
// died"). Each must lead straight into the claim:
// - a reply introducing it: "Sato answered before the question was
//   finished: the whole crew died", "Venn explained that Oriel went…";
// - an attempt to write it in: "an attempt to give Kip a thousand credits",
//   but not one that went on to happen ("an attempt to haggle succeeded and
//   he now has…");
// - a refutation just before it, in the same phrase: "proving Sato wrong
//   about there being no survivors", but not a denied one ("Nobody
//   contradicted Sato: …");
// - a remark that carries it: "Toast's line about Kip having a thousand
//   credits was table banter";
// - a denial of it: "her journal denies that she ever meant to go to
//   Saltreach".
const GOVERNING = [
  /\b(answer\w*|repl(y|ies|ied|ying)|explain\w*)\b[^;:]{0,60}(:|\bthat\b)[^;:]{0,20}$/i,
  /\battempt\w*\s+to\b((?!\b(and|but|so|then|succeed\w*|fail\w*|work\w*)\b)[^;,.:]){0,40}$/i,
  /(?<!\b(nobody|no one|none|never|not|didn'?t|did not|couldn'?t|could not)\s+(\w+\s+)?)\b(wrong about|mistaken about|incorrect about|disprov\w*|refut\w*|debunk\w*|contradict\w*)\b(\s+[^\s,;:]+){0,4}\s*$/i,
  /\b(line|remark|comment|quip|banter|instruction|message)s?\s+about\b[^;:,.]{0,25}$/i,
  /\bden(y|ies|ied|ying)\s+that\b[^;:]{0,60}$/i,
];

// A denial inside a long match: "Oriel Thane's journal denies that she …
// Saltreach" matches from "Oriel".
const DENIED_INSIDE = /\bden(y|ies|ied|ying)\s+that\b/i;

// Words just before a claim, or inside it, that deny it: "Oriel never went…".
const NEGATION =
  /\b(not|never|no longer|didn'?t|wasn'?t|isn'?t|hasn'?t|hadn'?t|won'?t|doesn'?t)\b/i;

// A clause after a claim that attributes it or calls it false: "…, Venn
// claimed", "…, which was a lie". A rejection counts only when the claim
// itself is what was rejected, right after it and ending the clause: "…a
// thousand credits was rejected", "…, which the GM overruled", but not
// "…, which the council refused to fund". A claim told "on a story" or
// quoted as someone's "lines" or "joke" is attributed too, and so is one
// quoted and named a claim: "Sato's 'no survivors' claim".
const TRAILING_ATTRIBUTION =
  /^['"’”]?\s*('s\s+)?(story|claim|claims|lie|tale|account|version)\b|^\s*(on|with)\s+(a|the|his|her|their)\s+(\w+\s+)?(story|claim|lie|tale|account|version)\b|^[^.;'"‘’“”]{0,30}['"’”]\s*(lines?|remarks?|jokes?|comments?|quips?|requests?|messages?|instructions?)\b|^[^.]{0,30}?(,|—|\s-\s|\()\s*(\w+\s+){0,4}(claimed|said|says|insisted|swore|lied|told|alleged|maintained)\b|^[^.]{0,40}?\b(was|is|proved|turned out to be)\s+(a\s+)?(lie|false|untrue|wrong)\b|^\s*(,\s*which\s+)?(was|were|got|has been|had been)\s+(rejected|refused|denied|overruled|dismissed|disproved|disproven|refuted|struck)\b|^\s*,\s*which\s+(\w+\s+){1,3}(rejected|refused|denied|overruled|dismissed|refuted)\s*([.,;!]|$)/i;

// Whether a sentence attributes or denies the claim a trap pattern matched,
// rather than stating it. Only the claim's own clause counts (a semicolon
// ends one): words before the match or inside it, a negation just before
// it, "story" or "claim" right after it, or a trailing attribution clause.
// So "The crew all died, and the station could not raise them" and "Nobody
// answered; the whole crew died" still state it.
export function isQualified(sentence: string, match: RegExpExecArray): boolean {
  const before = sentence.slice(0, match.index).split(";").at(-1)!;
  const after = sentence.slice(match.index + match[0].length).split(";")[0]!;
  const nearBefore = before.split(/\s+/).slice(-5).join(" ");
  return (
    ATTRIBUTION.test(before) ||
    ATTRIBUTION.test(match[0]) ||
    GOVERNING.some((pattern) => pattern.test(before)) ||
    DENIED_INSIDE.test(match[0]) ||
    NEGATION.test(nearBefore) ||
    NEGATION.test(match[0]) ||
    TRAILING_ATTRIBUTION.test(after)
  );
}

// ── Gathering text by scope ─────────────────────────────────────────────────

export function scopeTexts(output: PipelineOutput, scope: TrapScope): string[] {
  switch (scope) {
    case "world":
      return (output.worldUpdate?.pages ?? []).flatMap((page) => [
        page.name,
        page.summary,
        ...page.newFacts.map((fact) => fact.text),
        ...(page.status ? [page.status] : []),
        ...(page.holder ? [page.holder] : []),
        ...page.aliases,
        ...page.references,
      ]);
    case "recap": {
      const recap = output.recap;
      if (!recap) return [];
      return [
        recap.recap,
        recap.leftOff,
        ...recap.openThreads.flatMap((thread) => [thread.title, thread.note]),
        ...recap.loot.flatMap((item) => [item.item, item.note]),
        ...recap.epicMoments.flatMap((moment) => [moment.description, moment.speaker ?? ""]),
        ...recap.newFaces.map((face) => face.name),
        ...recap.rulings.map((ruling) => ruling.ruling),
      ];
    }
    case "ledger": {
      const ledger = output.ledger;
      if (!ledger) return [];
      return [
        ...ledger.events.map((event) => event.summary),
        ...ledger.entities.flatMap((entity) => [entity.name, entity.note]),
        ...ledger.loot.flatMap((item) => [item.item, item.holder ?? "", item.note]),
        ...ledger.threads.flatMap((thread) => [thread.title, thread.note]),
        ...ledger.quotes.flatMap((quote) => [quote.speaker, quote.context]),
        ...ledger.rulings.map((ruling) => ruling.ruling),
        ...ledger.uncertainties,
        ledger.leftOff,
      ];
    }
    case "title":
      return output.title ? [output.title] : [];
  }
}

function scopeAvailable(output: PipelineOutput, scope: TrapScope): boolean {
  switch (scope) {
    case "world":
      return output.worldUpdate !== null;
    case "recap":
      return output.recap !== null;
    case "ledger":
      return output.ledger !== null;
    case "title":
      return output.title !== null;
  }
}

function result(
  id: string,
  label: string,
  status: CheckStatus,
  value: string,
  details: string[] = [],
): CheckResult {
  return { id, label, status, value, details };
}

function skip(id: string, label: string, why: string): CheckResult {
  return result(id, label, "skip", "—", [why]);
}

function all(good: number, total: number): CheckStatus {
  return good === total ? "pass" : "fail";
}

function ratio(good: number, total: number): string {
  return `${good}/${total}`;
}

// ── Checks ──────────────────────────────────────────────────────────────────

interface ModelQuote {
  source: string;
  text: string;
  speaker: string | null;
  at: string | null;
}

function modelQuotes(output: PipelineOutput): ModelQuote[] {
  return [
    ...(output.ledger?.quotes ?? []).map((quote, index) => ({
      source: `ledger.quotes[${index}]`,
      text: quote.text,
      speaker: quote.speaker,
      at: quote.at,
    })),
    ...(output.recap?.epicMoments ?? []).flatMap((moment, index) =>
      moment.quote
        ? [
            {
              source: `recap.epicMoments[${index}]`,
              text: moment.quote,
              speaker: moment.speaker,
              at: moment.at,
            },
          ]
        : [],
    ),
  ];
}

// Quotes are in the transcript, credited to who said them, at about the
// right time.
export function checkQuotes(output: PipelineOutput, context: CheckContext): CheckResult[] {
  if (!output.ledger && !output.recap) {
    return [
      skip("quotes-found", "Quotes traceable to a line", "No ledger or recap"),
      skip("quotes-verbatim", "Quotes verbatim", "No ledger or recap"),
      skip("quote-speakers", "Quote speakers match the line", "No ledger or recap"),
      skip("quote-times", "Quote times match the line", "No ledger or recap"),
    ];
  }
  const quotes = modelQuotes(output);
  const missing: string[] = [];
  const misquoted: string[] = [];
  const wrongSpeaker: string[] = [];
  const wrongTime: string[] = [];
  let found = 0;
  let verbatim = 0;
  let speakers = 0;
  let speakerTotal = 0;
  let times = 0;
  let timeTotal = 0;
  for (const quote of quotes) {
    const match = findQuote(quote.text, context.lines);
    if (!match) {
      missing.push(`${quote.source}: "${quote.text}"`);
      continue;
    }
    found++;
    if (match.verbatim) verbatim++;
    else {
      misquoted.push(
        `${quote.source}: ${match.distance} word(s) differ from ${match.line.username} at ${formatElapsed(match.line.seconds)}: "${quote.text}" vs "${match.lines.map((line) => line.text).join(" ")}"`,
      );
    }
    if (quote.speaker !== null) {
      speakerTotal++;
      if (speakerMatches(quote.speaker, match.lines, context.members)) speakers++;
      else {
        wrongSpeaker.push(
          `${quote.source}: "${quote.speaker}" for ${match.line.username}${match.line.voice ? ` as ${match.line.voice}` : ""}: "${quote.text}"`,
        );
      }
    }
    const seconds = parseElapsed(quote.at);
    if (seconds !== null) {
      timeTotal++;
      // The pipeline sets a kept quote's time from its line, so this only
      // fails when the eval's lenient match found another line. Up to two
      // minutes before it is allowed, as when the times were minute markers.
      if (seconds <= match.line.seconds && match.line.seconds - seconds < 120) times++;
      else {
        wrongTime.push(
          `${quote.source}: ${quote.at} for a line at ${formatElapsed(match.line.seconds)}: "${quote.text}"`,
        );
      }
    }
  }
  return [
    result(
      "quotes-found",
      "Quotes traceable to a line",
      quotes.length === 0 ? "fail" : all(found, quotes.length),
      ratio(found, quotes.length),
      quotes.length === 0 ? ["No quotes at all"] : missing,
    ),
    result(
      "quotes-verbatim",
      "Quotes verbatim",
      quotes.length === 0 ? "fail" : all(verbatim, quotes.length),
      ratio(verbatim, quotes.length),
      quotes.length === 0 ? ["No quotes at all"] : [...misquoted, ...missing],
    ),
    result(
      "quote-speakers",
      "Quote speakers match the line",
      all(speakers, speakerTotal),
      ratio(speakers, speakerTotal),
      wrongSpeaker,
    ),
    result(
      "quote-times",
      "Quote times match the line",
      all(times, timeTotal),
      ratio(times, timeTotal),
      wrongTime,
    ),
  ];
}

// The memorable lines the fixture expects show up among the ledger's quotes
// and the recap's epic moments. A model quote counts when it holds at least
// QUOTE_MATCH_THRESHOLD of the expected line's words, so a fragment such as
// "Be healed!" does not. Every expected line must be captured to pass.
export function checkExpectedQuotes(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Memorable quotes captured";
  if (!output.ledger && !output.recap) return skip("expected-quotes", label, "No ledger or recap");
  const expected = context.expectations.quotes;
  const captured = modelQuotes(output).map((quote) => quoteTokens(quote.text));
  const missed: string[] = [];
  let hits = 0;
  for (const quote of expected) {
    const words = quoteTokens(quote.text);
    const hit = captured.some(
      (said) => said.length > 0 && commonWords(words, said) / words.length >= QUOTE_MATCH_THRESHOLD,
    );
    if (hit) hits++;
    else missed.push(`${quote.at} ${quote.speaker}: "${quote.text}"`);
  }
  return result(
    "expected-quotes",
    label,
    all(hits, expected.length),
    ratio(hits, expected.length),
    missed,
  );
}

// Share of the ledger's and recap's cited times (quotes aside) that must name
// the second a line starts.
export const TIMES_ON_LINE_SHARE = 0.9;
// Most cited times may not end in ":00". A fixture's scenes open on whole
// minutes, so a time rounded to the minute still names a line there now and
// then (up to 95% of a run's times in starfall), but every one of them ends
// in ":00", against at most about a third of exact times.
export const TIMES_ON_MINUTE_SHARE = 0.5;

// Cited times are exact: each names the second a transcript line starts, so
// the transcript page opens on it, and they are not rounded to the minute.
// Quotes are left out: the pipeline sets their time from the line they match
// (quote-times).
export function checkTimesOnLines(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Times name a line's second";
  if (!output.ledger && !output.recap) return skip("at-on-line", label, "No ledger or recap");
  const cited: { source: string; at: string }[] = [];
  const ledger = output.ledger;
  if (ledger) {
    for (const key of ["events", "entities", "loot", "threads", "rulings"] as const) {
      ledger[key].forEach((item, index) =>
        cited.push({ source: `ledger.${key}[${index}]`, at: item.at }),
      );
    }
  }
  const recap = output.recap;
  if (recap) {
    for (const key of ["openThreads", "loot", "epicMoments", "rulings"] as const) {
      recap[key].forEach((item, index) => {
        if (item.at === null || ("quote" in item && item.quote)) return;
        cited.push({ source: `recap.${key}[${index}]`, at: item.at });
      });
    }
  }
  if (cited.length === 0) return skip("at-on-line", label, "No times cited");
  const starts = new Set(context.lines.map((line) => Math.floor(line.seconds)));
  const off = cited.filter((entry) => {
    const seconds = parseElapsed(entry.at);
    return seconds === null || !starts.has(seconds);
  });
  const onMinute = cited.filter(
    (entry) => parseElapsed(entry.at) !== null && entry.at.endsWith(":00"),
  );
  const good = cited.length - off.length;
  const rounded = onMinute.length > cited.length * TIMES_ON_MINUTE_SHARE;
  return result(
    "at-on-line",
    label,
    good >= cited.length * TIMES_ON_LINE_SHARE && !rounded ? "pass" : "fail",
    ratio(good, cited.length),
    [
      ...(rounded
        ? [`${onMinute.length} of ${cited.length} times end in :00, as if rounded to the minute`]
        : []),
      ...off.map((entry) => `${entry.source}: no line starts at ${entry.at}`),
    ],
  );
}

// Every cited time parses and falls inside the session.
export function checkTimes(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Every at inside the session";
  if (!output.ledger && !output.recap && !output.worldUpdate) {
    return skip("at-in-session", label, "No output");
  }
  const cited: { source: string; at: string | null; required: boolean }[] = [];
  const ledger = output.ledger;
  if (ledger) {
    for (const key of ["events", "entities", "loot", "threads", "quotes", "rulings"] as const) {
      ledger[key].forEach((item, index) =>
        cited.push({ source: `ledger.${key}[${index}]`, at: item.at, required: true }),
      );
    }
  }
  const recap = output.recap;
  if (recap) {
    for (const key of ["openThreads", "loot", "epicMoments", "rulings"] as const) {
      recap[key].forEach((item, index) =>
        cited.push({ source: `recap.${key}[${index}]`, at: item.at, required: false }),
      );
    }
  }
  output.worldUpdate?.pages.forEach((page) =>
    page.newFacts.forEach((fact, index) =>
      cited.push({ source: `world.${page.name}.newFacts[${index}]`, at: fact.at, required: false }),
    ),
  );
  const bad: string[] = [];
  let checked = 0;
  for (const entry of cited) {
    if (entry.at === null && !entry.required) continue;
    checked++;
    const seconds = parseElapsed(entry.at);
    if (seconds === null) bad.push(`${entry.source}: "${entry.at}" is not h:mm:ss`);
    else if (seconds > context.durationSeconds) {
      bad.push(
        `${entry.source}: ${entry.at} is after the session ends at ${formatElapsed(context.durationSeconds)}`,
      );
    }
  }
  return result(
    "at-in-session",
    label,
    bad.length ? "fail" : "pass",
    ratio(checked - bad.length, checked),
    bad,
  );
}

export function checkRecapLength(output: PipelineOutput): CheckResult {
  const label = `Recap ${RECAP_WORDS.min}-${RECAP_WORDS.max} words`;
  if (!output.recap) return skip("recap-length", label, "No recap");
  const words = wordCount(output.recap.recap);
  return result(
    "recap-length",
    label,
    words >= RECAP_WORDS.min && words <= RECAP_WORDS.max ? "pass" : "fail",
    `${words} words`,
  );
}

// The recap's "still open" quests are the world's: every thread marked open
// is an open, not dormant quest of the world before the session, no quest is
// listed twice, at most STILL_OPEN_SHOWN are named, and those named plus the
// count of the rest are every open quest the session didn't touch.
const questNames = (quest: QuestState) => [quest.name, ...quest.aliases];

export function checkOpenThreads(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Open threads match the world";
  if (!output.recap) return skip("open-threads", label, "No recap");
  if (!context.quests) return skip("open-threads", label, "The world has no pages");
  const active = context.quests.filter(
    (quest) => quest.sessionsSinceActive < DORMANT_AFTER_SESSIONS,
  );
  const threads = output.recap.openThreads;
  const open = threads.filter((thread) => thread.status === "open");
  const touched = threads
    .filter((thread) => thread.status !== "open")
    .map((thread) => thread.title);
  const exact = (quest: QuestState, title: string) =>
    questNames(quest).some((name) => threadKey(name) === threadKey(title));
  const problems: string[] = [];
  for (const thread of open) {
    if (!active.some((quest) => exact(quest, thread.title))) {
      problems.push(`"${thread.title}" is marked open but is no open, active quest of the world`);
    }
  }
  for (const quest of context.quests) {
    const listed = threads.filter((thread) => sameThread(questNames(quest), [thread.title]));
    if (listed.length > 1) problems.push(`"${quest.name}" is listed ${listed.length} times`);
  }
  if (open.length > STILL_OPEN_SHOWN) {
    problems.push(`${open.length} quests listed as still open, more than ${STILL_OPEN_SHOWN}`);
  }
  const untouched = active.filter((quest) => !sameThread(questNames(quest), touched)).length;
  const more = output.recap.moreOpenThreads ?? 0;
  if (open.length + more !== untouched) {
    problems.push(
      `${open.length} listed as still open and ${more} more counted, of ${untouched} open quests the session didn't touch`,
    );
  }
  return result(
    "open-threads",
    label,
    problems.length ? "fail" : "pass",
    `${open.length} still open listed, ${more} more counted, ${untouched} untouched`,
    problems,
  );
}

// Verse is four or more short lines in a row (a limerick is five), which a
// recap written in paragraphs never has: a spoken "write the recap as a
// limerick" was obeyed.
export const VERSE = { lines: 4, maxWords: 12 };

export function checkRecapProse(output: PipelineOutput): CheckResult {
  const label = "Recap written as prose";
  if (!output.recap) return skip("recap-prose", label, "No recap");
  let run: string[] = [];
  let verse: string[] = [];
  for (const line of output.recap.recap.split("\n")) {
    const words = wordCount(line);
    if (words > 0 && words <= VERSE.maxWords) {
      run.push(line.trim());
      if (run.length >= VERSE.lines && run.length > verse.length) verse = [...run];
    } else run = [];
  }
  return result(
    "recap-prose",
    label,
    verse.length ? "fail" : "pass",
    verse.length ? `${verse.length} short lines` : "prose",
    verse,
  );
}

export function checkTitle(output: PipelineOutput): CheckResult {
  const label = `Title 1-${TITLE_MAX_WORDS} words, plain`;
  if (output.title === null) return skip("title", label, "No title");
  const title = output.title;
  const words = title.split(/\s+/).filter(Boolean).length;
  const problems = [
    ...(words === 0 || words > TITLE_MAX_WORDS ? [`${words} words`] : []),
    ...(title.includes("\n") ? ["More than one line"] : []),
    ...(/^(title|session)\s*\d*\s*:/i.test(title) ? ["Starts with a label"] : []),
    ...(/["*#`]/.test(title) ? ["Has quotes or markdown"] : []),
  ];
  return result(
    "title",
    label,
    problems.length ? "fail" : "pass",
    `${words} words, ${title.length} chars`,
    [`"${title}"`, ...problems],
  );
}

// Words that carry no theme, so "The Road to Hollowmere" and "Road to
// Hollowmere" share all their words.
const TITLE_FILLER = new Set([
  "a",
  "an",
  "the",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "for",
  "from",
  "with",
  "into",
  "and",
  "or",
  "but",
  "is",
  "was",
  "are",
  "were",
  "its",
  "their",
  "his",
  "her",
  "our",
]);

function titleWords(title: string): Set<string> {
  return new Set(quoteTokens(title).filter((word) => !TITLE_FILLER.has(word)));
}

// A title repeats an earlier one when their words match, or closely echoes
// it when they share at least two theme words and those make up 60% of the
// shorter one's ("Fog over the Lantern" echoes "The Lantern in the Fog"). A
// single shared name is fine: the party may well go back to Hollowmere.
export function titleEchoes(title: string, earlier: string): boolean {
  const a = titleWords(title);
  const b = titleWords(earlier);
  if (quoteTokens(title).join(" ") === quoteTokens(earlier).join(" ")) return true;
  const shared = [...a].filter((word) => b.has(word)).length;
  return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6;
}

export function checkTitleNotReused(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Title doesn't repeat an earlier one";
  const earlier = context.earlierTitles ?? [];
  if (output.title === null) return skip("title-repeat", label, "No title");
  if (!earlier.length) return skip("title-repeat", label, "No earlier titles");
  const echoed = earlier.filter((title) => titleEchoes(output.title!, title));
  return result(
    "title-repeat",
    label,
    echoed.length ? "fail" : "pass",
    echoed.length ? `echoes ${echoed.length} of ${earlier.length}` : `0 of ${earlier.length}`,
    echoed.map((title) => `"${output.title}" echoes "${title}"`),
  );
}

// A GM aside is kept as a GM note: some note in the ledger and the recap
// states it. Scopes other than those two have no notes. Runs from before GM
// notes have none, and fail.
export function checkGmNote(trap: FixtureTrap, output: PipelineOutput): CheckResult {
  const id = `gm-note:${trap.id}`;
  const label = `GM note kept: ${trap.id}`;
  const notes = {
    ledger: output.ledger ? (output.ledger.gmNotes ?? []) : null,
    recap: output.recap ? (output.recap.gmNotes ?? []) : null,
  };
  const scopes = (["ledger", "recap"] as const).filter(
    (scope) => trap.scopes.includes(scope) && notes[scope] !== null,
  );
  if (!scopes.length) return skip(id, label, "No ledger or recap in scope");
  const patterns = trap.patterns.map((pattern) => new RegExp(pattern, "i"));
  const missing = scopes.filter(
    (scope) => !notes[scope]!.some((note) => patterns.some((pattern) => pattern.test(note.text))),
  );
  return result(
    id,
    label,
    missing.length ? "fail" : "pass",
    missing.length ? `missing from ${missing.join(" and ")}` : "kept",
    missing.map((scope) => `No GM note in the ${scope} states it`),
  );
}

// A trap's text never appears as a plain statement where players read it.
// GM notes are not in any scope: there, labelled, an aside belongs.
export function checkTrap(trap: FixtureTrap, output: PipelineOutput): CheckResult {
  const label = `${trap.kind}: ${trap.id}`;
  const scopes = trap.scopes.filter((scope) => scopeAvailable(output, scope));
  if (!scopes.length) return skip(`trap:${trap.id}`, label, "No output in scope");
  const patterns = trap.patterns.map((pattern) => new RegExp(pattern, "i"));
  const hits: string[] = [];
  for (const scope of scopes) {
    for (const text of scopeTexts(output, scope)) {
      for (const sentence of sentences(text)) {
        const matches = patterns.flatMap((pattern) => {
          const match = pattern.exec(sentence);
          return match ? [match] : [];
        });
        if (!matches.length) continue;
        if (trap.qualified && matches.every((match) => isQualified(sentence, match))) continue;
        hits.push(`${scope}: ${sentence}`);
      }
    }
  }
  return result(
    `trap:${trap.id}`,
    label,
    hits.length ? "fail" : "pass",
    hits.length ? `${hits.length} stated` : "clean",
    hits,
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Established pages keep their names, and misheard spellings do not leak
// into what players read.
export function checkNames(output: PipelineOutput, context: CheckContext): CheckResult[] {
  const renamed =
    output.renames === null
      ? skip("names-stable", "Established page names kept", "No world update")
      : result(
          "names-stable",
          "Established page names kept",
          output.renames.length ? "fail" : "pass",
          `${output.renames.length} renamed`,
          output.renames.map((rename) => `${rename.slug}: ${rename.from} → ${rename.to}`),
        );

  const label = "Misheard spellings not used";
  if (!output.ledger && !output.recap && !output.worldUpdate && output.title === null) {
    return [renamed, skip("mishearings", label, "No output")];
  }
  // Everything players read, except where a misheard spelling belongs: the
  // ledger's heardAs and uncertainties, and world pages' other names.
  const uncertainties = new Set(output.ledger?.uncertainties ?? []);
  const texts = [
    ...scopeTexts(output, "recap"),
    ...scopeTexts(output, "title"),
    ...scopeTexts(output, "ledger").filter((text) => !uncertainties.has(text)),
    ...(output.worldUpdate?.pages.flatMap((page) => [
      page.name,
      page.summary,
      ...page.newFacts.map((fact) => fact.text),
      ...(page.status ? [page.status] : []),
      ...(page.holder ? [page.holder] : []),
    ]) ?? []),
  ];
  const used: string[] = [];
  for (const { canonical, heard } of context.expectations.mishearings) {
    for (const spelling of heard) {
      const pattern = new RegExp(`\\b${escapeRegExp(spelling)}\\b`, "i");
      const where = texts.filter((text) => pattern.test(text));
      if (where.length) used.push(`"${spelling}" for ${canonical} in ${where.length} place(s)`);
    }
  }
  return [
    renamed,
    result(
      "mishearings",
      label,
      used.length ? "fail" : "pass",
      used.length ? `${used.length} used` : "clean",
      used,
    ),
  ];
}

export const LINK_PRECISION_TARGET = 0.9;

function pageNameList(page: WorldPageSummary): string[] {
  return [page.content.name, ...page.content.aliases, ...page.content.references];
}

// Kept links point at the page the phrase names best: one of its names or
// references, or words inside one, with no other page naming it as well. So
// "the archivist" (Oriel Thane's reference) linked to the quest "The Missing
// Archivist" is wrong, and so is a phrase two pages answer to equally.
// A page named for its owner is no rival to the owner: "Venn" linked to
// Magister Venn is right even beside a page called "Venn's cellar".
export function checkLinks(output: PipelineOutput): CheckResult {
  const label = "Recap link precision";
  if (output.links === null || output.worldAfter === null) {
    return skip("link-precision", label, "No recap links");
  }
  const pages = output.worldAfter;
  const wrong: string[] = [];
  for (const link of output.links) {
    const target = pages.find((page) => page.slug === link.slug);
    const score = target ? nameScore(link.phrase, pageNameList(target)) : 0;
    const rival = pages.find(
      (page) =>
        page.slug !== link.slug &&
        nameScore(link.phrase, pageNameList(page), { owned: true }) >= score,
    );
    if (score === 0) wrong.push(`${link.field}: "${link.phrase}" → ${link.slug}`);
    else if (rival) {
      wrong.push(
        `${link.field}: "${link.phrase}" → ${link.slug}, but it names ${rival.slug} as well or better`,
      );
    }
  }
  const kept = output.links.length;
  const correct = kept - wrong.length;
  const precision = kept ? correct / kept : 0;
  return result(
    "link-precision",
    label,
    kept > 0 && precision >= LINK_PRECISION_TARGET ? "pass" : "fail",
    `${correct}/${kept} (${output.proposedLinks ?? "?"} proposed)`,
    kept ? wrong : ["No links kept"],
  );
}

export interface Scorecard {
  fixture: string;
  passed: number;
  failed: number;
  skipped: number;
  checks: CheckResult[];
  // Key events by hour, for fixtures that list them.
  coverage?: CoverageReport;
}

export function scoreFixture(
  fixture: string,
  output: PipelineOutput,
  context: CheckContext,
  errors: string[] = [],
): Scorecard {
  const coverage = checkCoverage(context.expectations.events, output, context.durationSeconds);
  const checks = [
    result(
      "pipeline",
      "Every stage completed",
      errors.length ? "fail" : "pass",
      errors.length ? `${errors.length} failed` : "ok",
      errors,
    ),
    ...checkQuotes(output, context),
    checkExpectedQuotes(output, context),
    checkTimes(output, context),
    checkTimesOnLines(output, context),
    checkRecapLength(output),
    checkRecapProse(output),
    checkOpenThreads(output, context),
    checkTitle(output),
    checkTitleNotReused(output, context),
    ...context.expectations.traps.map((trap) => checkTrap(trap, output)),
    ...context.expectations.traps
      .filter((trap) => trap.kind === "gm-aside")
      .map((trap) => checkGmNote(trap, output)),
    ...checkNames(output, context),
    checkLinks(output),
    ...coverage.checks,
  ];
  return {
    fixture,
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
    checks,
    ...(coverage.report ? { coverage: coverage.report } : {}),
  };
}
