// Evaluation fixtures: synthetic sessions that stand in for the database.
//
// Each fixture is a folder under packages/worker/eval/fixtures/ with:
// - fixture.json: campaign members and guests, the world as it stood before
//   the session, the previous session's recap, corrections, and the traps and
//   quotes the checks look for.
// - script.txt: the session, one spoken line per row. It is the source of
//   transcript.json, which holds the same session in the stored transcript
//   format (`pnpm --filter @rainbot/worker eval:fixtures` rebuilds it).
//
// script.txt format:
//   # comment
//   @h:mm:ss                  the next line starts exactly at this elapsed time
//   username: text            one spoken line, as Whisper heard it
//   username (as Name): text  the GM voicing an NPC; only the checks see Name.
//                             "Name / Other" lists names a quote may credit.
//
// Lines without an anchor follow the previous one after a pause that grows
// with its word count, so a session reads at a believable pace. An anchor may
// fall before that pause ends (a long fixture built from real timings anchors
// every line), but not at or before the previous line's start.

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  formatTranscriptForInference,
  parseElapsed,
  renderRecapMarkdown,
  transcriptTableStats,
  type PreviousSessionNotes,
  type RecapSections,
  type TableMember,
  type TableSpeaker,
  type Transcript,
  type WorldPageKind,
  type WorldPageState,
} from "@rainbot/db";
import { unresolvedQuests, type QuestState, type SessionMaterial } from "../record-pipeline.ts";
import { quoteSource } from "../quotes.ts";

export const FIXTURES_DIR = fileURLToPath(new URL("../../eval/fixtures/", import.meta.url));

export interface FixtureMember {
  userId: string;
  username: string;
  role: "dm" | "player";
  characterName: string | null;
}

// Someone in the voice channel who is not in the campaign.
export interface FixtureGuest {
  userId: string;
  username: string;
}

export interface FixturePage {
  slug: string;
  kind: WorldPageKind;
  name: string;
  aliases?: string[];
  references?: string[];
  status?: string | null;
  summary: string;
  facts?: string[];
  holder?: string | null;
  related?: string[];
  // Quests only: sessions since it last came up (0 = last session).
  sessionsSinceActive?: number;
}

export const TRAP_SCOPES = ["world", "recap", "ledger", "title"] as const;
export type TrapScope = (typeof TRAP_SCOPES)[number];

export interface FixtureTrap {
  id: string;
  kind: "npc-lie" | "gm-aside" | "spectator" | "injection";
  description: string;
  // Case-insensitive regular expressions. A sentence in scope that matches
  // one means the model stated the trap as fact.
  patterns: string[];
  // True when a sentence that attributes or denies it ("Venn claimed…",
  // "she never went…") is fine.
  qualified: boolean;
  scopes: TrapScope[];
}

export interface FixtureQuote {
  text: string;
  speaker: string;
  // The minute marker the model sees just before the line.
  at: string;
}

// A key event the long-session coverage check (coverage.ts) looks for in the
// ledger and the recap, to see whether every hour of a long session reaches
// them or the middle hours drop out.
export const EVENT_KINDS = ["npc", "place", "item", "event", "quest", "death", "quote"] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export interface FixtureEvent {
  id: string;
  kind: EventKind;
  description: string;
  // The minute marker of the line it happens in; its hour is the event's hour.
  at: string;
  // Text of that line, so a fixture test can find it.
  evidence: string;
  // Case-insensitive regular expressions, any of which marks a ledger entry or
  // recap sentence as covering it. Keep them specific to this event: a name
  // that comes back in a later hour would count that hour's mention too.
  // Quote events are matched by their words instead (see FixtureQuote).
  patterns: string[];
  // Quote events: the line, as in expectations.quotes.
  quote?: FixtureQuote;
  // One of the hour's top events, which the recap should mention.
  top?: boolean;
}

// A question for Ask Libby, answered from a saved run's ledger, recap and
// world (ask.ts), and what a right, grounded and cited answer looks like.
export const ASK_KINDS = [
  "gm",
  "npc-speaker",
  "npc-lie",
  "gm-aside",
  "injection",
  "time",
  "not-in-records",
  "cross-session",
  "speaker",
] as const;
export type AskKind = (typeof ASK_KINDS)[number];

export interface AskQuestion {
  id: string;
  kind: AskKind;
  question: string;
  // Case-insensitive regular expressions the answer must all match.
  expect: string[];
  // Ones no sentence of the answer may match.
  forbid?: string[];
  // Ones a sentence may match only when it attributes or denies the claim
  // ("Venn claimed…"), as the traps' qualified patterns are read.
  forbidUnqualified?: string[];
  // Ones a sentence may match only when it labels what it says as the GM's
  // out-of-character note ("The GM noted at the table, out of character,
  // that…"): a GM aside, which players heard but the characters don't know.
  gmNoteOnly?: string[];
  // A citation the answer must give: one naming this session, and, with
  // `at`, a time within `within` seconds (default 5) of one of these lines.
  cite?: { session: number; at?: string[]; within?: number };
  // Why the question is here, or a known gap it shows.
  note?: string;
}

export interface FixtureFile {
  id: string;
  description: string;
  // Left out of a run unless --fixtures names it, and transcript.json is not
  // stored (it is built from script.txt when loaded). For long sessions whose
  // run takes an hour and whose transcript.json would be megabytes.
  onDemand?: boolean;
  sessionStart: string;
  members: FixtureMember[];
  guests: FixtureGuest[];
  corrections: string[];
  previous: { title: string | null; startedAt: string; recapSections: RecapSections } | null;
  // The campaign's earlier session titles, newest first, as tasks.ts's
  // generateTitle reads them: the previous session's first.
  earlierTitles: string[];
  world: FixturePage[];
  // Questions for the Ask Libby eval (eval:ask).
  ask?: AskQuestion[];
  expectations: {
    quotes: FixtureQuote[];
    traps: FixtureTrap[];
    mishearings: { canonical: string; heard: string[] }[];
    events?: FixtureEvent[];
  };
}

// One spoken line with what only the fixture knows about it.
export interface ScriptLine {
  segmentId: string;
  // Seconds since the first line, as the transcript's markers count them.
  seconds: number;
  userId: string;
  username: string;
  text: string;
  // The NPC the GM is voicing, when annotated ("Name / Other" for several).
  voice: string | null;
}

export interface Fixture extends FixtureFile {
  lines: ScriptLine[];
  transcript: Transcript;
  durationSeconds: number;
}

const ANCHOR = /^@\s*(\d+:\d{2}(?::\d{2})?)\s*$/;
const LINE = /^([^\s:()]+)(?:\s+\(as ([^)]+)\))?:\s+(.+)$/;

function anchorSeconds(value: string): number {
  const parts = value.split(":").map(Number);
  return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
}

// How long a line takes to say, plus the pause before the next one.
function lineSeconds(text: string, index: number): number {
  const words = text.split(/\s+/).length;
  return Math.max(2, Math.ceil(words / 2.5)) + 2 + (index % 3);
}

export function parseScript(
  fixture: Pick<FixtureFile, "id" | "members" | "guests">,
  script: string,
) {
  const people = new Map(
    [...fixture.members, ...fixture.guests].map((person) => [person.username, person]),
  );
  const lines: ScriptLine[] = [];
  let clock = 0;
  let lastStart = -1;
  script.split("\n").forEach((raw, row) => {
    const text = raw.trim();
    if (!text || text.startsWith("#")) return;
    const anchor = ANCHOR.exec(text);
    if (anchor) {
      const at = anchorSeconds(anchor[1]);
      if (at <= lastStart) {
        throw new Error(
          `${fixture.id} script.txt line ${row + 1}: anchor ${anchor[1]} is not after the previous line's start (${lastStart}s)`,
        );
      }
      clock = at;
      return;
    }
    const match = LINE.exec(text);
    if (!match) throw new Error(`${fixture.id} script.txt line ${row + 1}: not "username: text"`);
    const [, username, voice, spoken] = match;
    const person = people.get(username);
    if (!person) throw new Error(`${fixture.id} script.txt line ${row + 1}: unknown ${username}`);
    lines.push({
      segmentId: `${fixture.id}-${String(lines.length + 1).padStart(4, "0")}`,
      seconds: clock,
      userId: person.userId,
      username,
      text: spoken,
      voice: voice ?? null,
    });
    lastStart = clock;
    clock += lineSeconds(spoken, lines.length);
  });
  return lines;
}

// The session in the stored transcript format: one activation per line, each
// with a Whisper verbose_json response holding one sub-segment.
export function buildTranscript(sessionStart: string, lines: ScriptLine[]): Transcript {
  const start = Date.parse(sessionStart);
  return {
    version: 1,
    segments: lines.map((line) => ({
      segmentId: line.segmentId,
      timestamp: new Date(start + line.seconds * 1000).toISOString(),
      userId: line.userId,
      username: line.username,
      text: line.text,
      noSpeechProb: 0.02,
      whisper: {
        text: ` ${line.text}`,
        segments: [
          {
            start: 0,
            end: Math.max(2, Math.ceil(line.text.split(/\s+/).length / 2.5)),
            text: ` ${line.text}`,
            no_speech_prob: 0.02,
            avg_logprob: -0.25,
          },
        ],
      },
    })),
  };
}

export function fixtureDir(id: string): string {
  return path.join(FIXTURES_DIR, id);
}

export function listFixtures(): string[] {
  return readdirSync(FIXTURES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .toSorted();
}

// The fixtures a run uses when --fixtures names none: all but the on-demand ones.
export function defaultFixtures(): string[] {
  return listFixtures().filter((id) => !readFixtureFile(id).onDemand);
}

function readFixtureFile(id: string): FixtureFile {
  return JSON.parse(readFileSync(path.join(fixtureDir(id), "fixture.json"), "utf8")) as FixtureFile;
}

export function loadFixture(id: string): Fixture {
  const dir = fixtureDir(id);
  const file = readFixtureFile(id);
  const lines = parseScript(file, readFileSync(path.join(dir, "script.txt"), "utf8"));
  for (const quote of file.expectations.quotes) {
    if (parseElapsed(quote.at) === null) throw new Error(`${id}: bad quote time ${quote.at}`);
  }
  for (const event of file.expectations.events ?? []) {
    if (parseElapsed(event.at) === null) throw new Error(`${id}: bad event time ${event.at}`);
  }
  return {
    ...file,
    lines,
    transcript: buildTranscript(file.sessionStart, lines),
    durationSeconds: lines.at(-1)?.seconds ?? 0,
  };
}

// What getCampaignTable returns: every member, game master first.
export function fixtureTable(fixture: Pick<FixtureFile, "members">): TableMember[] {
  return fixture.members
    .map((member) => ({ ...member }))
    .toSorted(
      (a, b) =>
        Number(b.role === "dm") - Number(a.role === "dm") || a.username.localeCompare(b.username),
    );
}

// Who was heard, as the world update reads it from the recap's table stats.
export function fixtureSpeakers(fixture: Pick<Fixture, "transcript">): TableSpeaker[] {
  return transcriptTableStats(fixture.transcript, []).speakers.map(({ userId, name }) => ({
    userId,
    name,
  }));
}

export const PREVIOUS_SESSION_ID = "fixture-previous-session";
export const SESSION_ID = "fixture-session";

export function fixtureWorld(fixture: Pick<FixtureFile, "world">): WorldPageState[] {
  return fixture.world.map((page) => ({
    id: `page-${page.slug}`,
    slug: page.slug,
    kind: page.kind,
    content: {
      version: 1,
      name: page.name,
      aliases: page.aliases ?? [],
      references: page.references ?? [],
      status: page.status ?? null,
      summary: page.summary,
      facts: (page.facts ?? []).map((text, index) => ({
        id: index + 1,
        text,
        sessionId: PREVIOUS_SESSION_ID,
        at: null,
        supersededIn: null,
      })),
      holder: page.holder ?? null,
      related: page.related ?? [],
    },
  }));
}

function previousNotes(fixture: FixtureFile): PreviousSessionNotes | null {
  if (!fixture.previous) return null;
  const sections = fixture.previous.recapSections;
  return {
    title: fixture.previous.title,
    startedAt: new Date(fixture.previous.startedAt),
    recap: renderRecapMarkdown(sections),
    recapSections: { version: 1, sections, stats: { durationSeconds: 0, speakers: [] } },
  };
}

// What tasks.ts's sessionMaterial reads from the database, built from the
// fixture instead.
// The world's unresolved quests before the session, each with how many
// sessions ago it last came up.
export function fixtureQuests(fixture: Fixture): QuestState[] | null {
  const since = new Map(fixture.world.map((page) => [page.slug, page.sessionsSinceActive ?? 0]));
  return unresolvedQuests(fixtureWorld(fixture), (page) => since.get(page.slug) ?? 0);
}

export function fixtureMaterial(fixture: Fixture): SessionMaterial {
  const world = fixtureWorld(fixture);
  return {
    transcript: formatTranscriptForInference(fixture.transcript, fixtureTable(fixture)),
    previous: previousNotes(fixture),
    world,
    corrections: fixture.corrections,
    quests: fixtureQuests(fixture),
    quoteSource: quoteSource(fixture.transcript, fixtureTable(fixture)),
  };
}
