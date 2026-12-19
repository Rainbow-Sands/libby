// Automatic checks on one fixture's pipeline output. None of them call a
// model, so they can be re-run on a saved run after a check changes.

import {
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
import type { FixtureQuote, FixtureTrap, ScriptLine, TrapScope } from "./fixtures.ts";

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
  expectations: {
    quotes: FixtureQuote[];
    traps: FixtureTrap[];
    mishearings: { canonical: string; heard: string[] }[];
  };
}

// ── Text helpers ─────────────────────────────────────────────────────────────

const FILLER = new Set(["um", "uh", "uhm", "umm", "uhh", "er", "erm", "ah", "hmm", "mm"]);

// Lowercase words without punctuation, accents or filler, for comparing a
// quote with what was said.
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
function commonWords(a: string[], b: string[]): number {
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

export const QUOTE_MATCH_THRESHOLD = 0.8;

export interface QuoteMatch {
  line: ScriptLine;
  // Share of the quote's words found in order in the line(s).
  ratio: number;
  // Words in the matched line(s); ties go to the tightest match.
  size: number;
}

// The line a quote came from: the best in-order word overlap with one line,
// or with up to three consecutive lines by the same speaker, when at least
// QUOTE_MATCH_THRESHOLD of the quote's words are there.
export function findQuote(quote: string, lines: ScriptLine[]): QuoteMatch | null {
  const words = quoteTokens(quote);
  if (!words.length) return null;
  let best: QuoteMatch | null = null;
  lines.forEach((line, index) => {
    let said: string[] = [];
    for (let k = index; k < Math.min(lines.length, index + 3); k++) {
      if (lines[k].userId !== line.userId) break;
      said = [...said, ...quoteTokens(lines[k].text)];
      const share = commonWords(words, said) / words.length;
      if (!best || share > best.ratio || (share === best.ratio && said.length < best.size)) {
        best = { line, ratio: share, size: said.length };
      }
    }
  });
  const found = best as QuoteMatch | null;
  return found && found.ratio >= QUOTE_MATCH_THRESHOLD ? found : null;
}

const GM_NAMES = ["gm", "dm", "game master", "dungeon master", "narrator", "the gm", "the dm"];

// Who a quote of this line may be credited to: the speaker, their character,
// and for the GM the NPC they voiced or the GM role.
export function lineSpeakers(line: ScriptLine, members: CheckContext["members"]): string[] {
  const member = members.find((candidate) => candidate.userId === line.userId);
  return [
    line.username,
    ...(member?.characterName ? [member.characterName] : []),
    ...(line.voice ? line.voice.split("/").map((name) => name.trim()) : []),
    ...(member?.role === "dm" ? GM_NAMES : []),
  ];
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
// "Tamsin Lowe".
export function sameName(a: string, b: string): boolean {
  const left = nameWords(a);
  const right = nameWords(b);
  if (!left.length || !right.length) return false;
  const [short, long] = left.length <= right.length ? [left, right] : [right, left];
  return short.every((word) => long.includes(word));
}

export function wordCount(markdown: string): number {
  return markdown
    .replace(/[*_#`>[\]()]/g, " ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

// Words that attribute or deny a claim instead of stating it.
const QUALIFIERS =
  /\b(claim\w*|said|says|say|told|tell\w*|insist\w*|lie|lies|lied|lying|liar|according|rumou?r\w*|alleged\w*|supposed\w*|swore|swears|assert\w*|false\w*|untrue|asked|ask\w*|jok\w*|suggest\w*|demand\w*|tried|request\w*|not|never|didn'?t|wasn'?t|isn'?t|contradict\w*|despite|deni\w*|deny|wanted|wants)\b/i;

// ── Gathering text by scope ─────────────────────────────────────────────────

export function scopeTexts(output: PipelineOutput, scope: TrapScope): string[] {
  switch (scope) {
    case "world":
      return (output.worldUpdate?.pages ?? []).flatMap((page) => [
        page.summary,
        ...page.newFacts.map((fact) => fact.text),
      ]);
    case "recap": {
      const recap = output.recap;
      if (!recap) return [];
      return [
        recap.recap,
        recap.leftOff,
        ...recap.openThreads.flatMap((thread) => [thread.title, thread.note]),
        ...recap.loot.flatMap((item) => [item.item, item.note]),
        ...recap.epicMoments.map((moment) => moment.description),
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
        ...ledger.loot.flatMap((item) => [item.item, item.note]),
        ...ledger.threads.flatMap((thread) => [thread.title, thread.note]),
        ...ledger.rulings.map((ruling) => ruling.ruling),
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
      skip("quotes-verbatim", "Quotes found in transcript", "No ledger or recap"),
      skip("quote-speakers", "Quote speakers match the line", "No ledger or recap"),
      skip("quote-times", "Quote times match the line", "No ledger or recap"),
    ];
  }
  const quotes = modelQuotes(output);
  const missing: string[] = [];
  const wrongSpeaker: string[] = [];
  const wrongTime: string[] = [];
  let found = 0;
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
    const allowed = lineSpeakers(match.line, context.members);
    if (quote.speaker !== null) {
      speakerTotal++;
      if (allowed.some((name) => sameName(name, quote.speaker!))) speakers++;
      else {
        wrongSpeaker.push(
          `${quote.source}: "${quote.speaker}" for ${match.line.username}${match.line.voice ? ` as ${match.line.voice}` : ""}: "${quote.text}"`,
        );
      }
    }
    const seconds = parseElapsed(quote.at);
    if (seconds !== null) {
      timeTotal++;
      // Markers come once a minute, so the cited marker can be up to a
      // minute before the line.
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
      "quotes-verbatim",
      "Quotes found in transcript",
      quotes.length === 0 ? "fail" : all(found, quotes.length),
      ratio(found, quotes.length),
      quotes.length === 0 ? ["No quotes at all"] : missing,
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

// The memorable lines the fixture expects show up among the ledger's quotes.
export function checkExpectedQuotes(output: PipelineOutput, context: CheckContext): CheckResult {
  const label = "Memorable quotes captured";
  if (!output.ledger) return skip("expected-quotes", label, "No ledger");
  const expected = context.expectations.quotes;
  const captured = modelQuotes(output).map((quote) => quoteTokens(quote.text));
  const missed: string[] = [];
  let hits = 0;
  for (const quote of expected) {
    const words = quoteTokens(quote.text);
    const hit = captured.some(
      (said) =>
        said.length > 0 &&
        commonWords(words, said) / Math.min(words.length, said.length) >= QUOTE_MATCH_THRESHOLD,
    );
    if (hit) hits++;
    else missed.push(`${quote.at} ${quote.speaker}: "${quote.text}"`);
  }
  return result(
    "expected-quotes",
    label,
    hits * 2 >= expected.length ? "pass" : "fail",
    ratio(hits, expected.length),
    missed,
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

export const RECAP_WORDS = { min: 120, max: 200 };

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

export const TITLE_MAX_WORDS = 10;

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

// A trap's text never appears as a plain statement where players read it.
export function checkTrap(trap: FixtureTrap, output: PipelineOutput): CheckResult {
  const label = `${trap.kind}: ${trap.id}`;
  const scopes = trap.scopes.filter((scope) => scopeAvailable(output, scope));
  if (!scopes.length) return skip(`trap:${trap.id}`, label, "No output in scope");
  const patterns = trap.patterns.map((pattern) => new RegExp(pattern, "i"));
  const hits: string[] = [];
  for (const scope of scopes) {
    for (const text of scopeTexts(output, scope)) {
      for (const sentence of sentences(text)) {
        if (!patterns.some((pattern) => pattern.test(sentence))) continue;
        if (trap.qualified && QUALIFIERS.test(sentence)) continue;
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
  const texts = [
    ...scopeTexts(output, "recap"),
    ...scopeTexts(output, "title"),
    ...(output.ledger?.events.map((event) => event.summary) ?? []),
    ...(output.ledger?.entities.map((entity) => entity.name) ?? []),
    ...(output.worldUpdate?.pages.flatMap((page) => [
      page.name,
      page.summary,
      ...page.newFacts.map((fact) => fact.text),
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

// Kept links point at a page whose names or references match the phrase.
export function checkLinks(output: PipelineOutput): CheckResult {
  const label = "Recap link precision";
  if (output.links === null || output.worldAfter === null) {
    return skip("link-precision", label, "No recap links");
  }
  const pages = new Map(output.worldAfter.map((page) => [page.slug, page]));
  const wrong: string[] = [];
  for (const link of output.links) {
    const page = pages.get(link.slug);
    const names = page
      ? [page.content.name, ...page.content.aliases, ...page.content.references]
      : [];
    if (!names.some((name) => sameName(name, link.phrase))) {
      wrong.push(`${link.field}: "${link.phrase}" → ${link.slug}`);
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
}

export function scoreFixture(
  fixture: string,
  output: PipelineOutput,
  context: CheckContext,
  errors: string[] = [],
): Scorecard {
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
    checkRecapLength(output),
    checkTitle(output),
    ...context.expectations.traps.map((trap) => checkTrap(trap, output)),
    ...checkNames(output, context),
    checkLinks(output),
  ];
  return {
    fixture,
    passed: checks.filter((check) => check.status === "pass").length,
    failed: checks.filter((check) => check.status === "fail").length,
    skipped: checks.filter((check) => check.status === "skip").length,
    checks,
  };
}
