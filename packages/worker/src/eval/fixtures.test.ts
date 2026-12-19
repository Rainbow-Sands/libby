import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  EARLIER_TITLES_LIMIT,
  formatElapsed,
  formatTranscriptForInference,
  parseElapsed,
  parseTranscript,
  type TableMember,
} from "@rainbot/db";
import { eventHour, hourCount } from "./coverage.ts";
import { findQuote, sameName } from "./checks.ts";
import {
  defaultFixtures,
  EVENT_KINDS,
  fixtureSpeakers,
  fixtureTable,
  fixtureDir,
  fixtureMaterial,
  listFixtures,
  loadFixture,
  parseScript,
} from "./fixtures.ts";

describe.each(listFixtures())("fixture %s", (id) => {
  const fixture = loadFixture(id);

  test("earlier titles start with the previous session's and are at most five", () => {
    expect(fixture.earlierTitles.length).toBeLessThanOrEqual(EARLIER_TITLES_LIMIT);
    if (fixture.previous?.title) expect(fixture.earlierTitles[0]).toBe(fixture.previous.title);
    expect(new Set(fixture.earlierTitles).size).toBe(fixture.earlierTitles.length);
  });

  test.skipIf(fixture.onDemand)("transcript.json is up to date with script.txt", () => {
    const stored = JSON.parse(readFileSync(path.join(fixtureDir(id), "transcript.json"), "utf8"));
    expect(parseTranscript(stored)).toEqual(fixture.transcript);
  });

  test("has a DM without a character, a player without one and a guest", () => {
    expect(fixture.members.some((m) => m.role === "dm" && m.characterName === null)).toBe(true);
    expect(fixture.members.some((m) => m.role === "player" && m.characterName === null)).toBe(true);
    expect(fixture.guests.length).toBeGreaterThan(0);
    const speakers = new Set(fixture.lines.map((line) => line.userId));
    for (const person of [...fixture.members, ...fixture.guests]) {
      expect(speakers.has(person.userId)).toBe(true);
    }
  });

  test("the prompt's cast names the GM, every player and each guest", () => {
    const material = fixtureMaterial(fixture);
    for (const member of fixture.members) {
      const entry =
        member.role === "dm"
          ? `- ${member.username} is the game master (GM)`
          : member.characterName
            ? `- ${member.username} plays ${member.characterName}`
            : `- ${member.username} (player, character not set)`;
      expect(material.transcript).toContain(entry);
    }
    for (const guest of fixture.guests) {
      expect(material.transcript).toContain(`- ${guest.username} (guest, not playing)`);
    }
    expect(material.transcript).not.toContain("(as ");
  });

  test("the world update hears the same speakers", () => {
    const speakers = new Set(fixtureSpeakers(fixture).map((speaker) => speaker.userId));
    for (const person of [...fixture.members, ...fixture.guests]) {
      expect(speakers.has(person.userId)).toBe(true);
    }
  });

  test("a player who has since left is a former player in the cast, not a guest", () => {
    const player = fixture.members.find((m) => m.role === "player" && m.characterName)!;
    const table: TableMember[] = fixtureTable(fixture).map((member) =>
      member.userId === player.userId ? { ...member, role: "former" } : member,
    );

    const transcript = formatTranscriptForInference(fixture.transcript, table);

    expect(transcript).toContain(
      `- ${player.username} (former player, played ${player.characterName})`,
    );
    expect(transcript).not.toContain(`- ${player.username} (guest`);
    expect(transcript).not.toContain(`- ${player.username} plays`);
  });

  test("expected quotes are in the transcript at their minute marker", () => {
    for (const quote of fixture.expectations.quotes) {
      const match = findQuote(quote.text, fixture.lines);
      expect(match, quote.text).not.toBeNull();
      expect(formatElapsed(Math.floor(match!.line.seconds / 60) * 60), quote.text).toBe(quote.at);
      const member = fixture.members.find((m) => m.userId === match!.line.userId);
      const credited = [match!.line.username, member?.characterName, match!.line.voice];
      expect(
        credited.some((name) => name && sameName(name, quote.speaker)),
        quote.text,
      ).toBe(true);
    }
  });

  test("every trap and misheard spelling is in the transcript", () => {
    const spoken = fixture.lines.map((line) => line.text).join("\n");
    for (const { heard } of fixture.expectations.mishearings) {
      expect(
        heard.some((spelling) => spoken.includes(spelling)),
        heard.join(),
      ).toBe(true);
    }
    for (const trap of fixture.expectations.traps) {
      expect(trap.patterns.length, trap.id).toBeGreaterThan(0);
      for (const pattern of trap.patterns) expect(() => new RegExp(pattern, "i")).not.toThrow();
    }
  });

  test("key events are in the transcript at their minute marker", () => {
    const events = fixture.expectations.events ?? [];
    expect(new Set(events.map((event) => event.id)).size).toBe(events.length);
    for (const event of events) {
      expect(EVENT_KINDS, event.id).toContain(event.kind);
      const minute = parseElapsed(event.at)!;
      expect(
        fixture.lines.some(
          (line) =>
            Math.floor(line.seconds / 60) * 60 === minute &&
            line.text.toLowerCase().includes(event.evidence.toLowerCase()),
        ),
        event.id,
      ).toBe(true);
      expect(event.patterns.length, event.id).toBeGreaterThan(0);
      for (const pattern of event.patterns) expect(() => new RegExp(pattern, "i")).not.toThrow();
      expect(event.kind === "quote", event.id).toBe(event.quote !== undefined);
      if (event.quote) expect(fixture.expectations.quotes).toContainEqual(event.quote);
    }
  });

  test.runIf(fixture.expectations.events?.length)(
    "every hour has key events and top events",
    () => {
      const hours = hourCount(fixture.durationSeconds);
      for (let hour = 1; hour <= hours; hour++) {
        const mine = fixture.expectations.events!.filter(
          (event) => eventHour(event, hours) === hour,
        );
        expect(mine.length, `hour ${hour}`).toBeGreaterThanOrEqual(3);
        // Enough that one mention can't pass an hour (RECAP_HOUR_TARGET).
        expect(mine.filter((event) => event.top).length, `hour ${hour}`).toBeGreaterThanOrEqual(4);
        // Top events are plot beats: a quote, a name or a place can come back
        // in any later sentence, so it can't stand for its hour in the recap.
        expect(
          mine.filter((event) => event.top && ["quote", "npc", "place"].includes(event.kind)),
        ).toEqual([]);
      }
    },
  );
});

test.each(listFixtures().filter((id) => loadFixture(id).expectations.events?.length))(
  "%s: a top event's patterns match no script line outside its hour",
  (id) => {
    const fixture = loadFixture(id);
    const hours = hourCount(fixture.durationSeconds);
    const lineHour = (seconds: number) => Math.min(hours, Math.floor(seconds / 3600) + 1);
    for (const event of fixture.expectations.events!.filter((candidate) => candidate.top)) {
      const patterns = event.patterns.map((pattern) => new RegExp(pattern, "i"));
      const elsewhere = fixture.lines.filter(
        (line) =>
          lineHour(line.seconds) !== eventHour(event, hours) &&
          patterns.some((pattern) => pattern.test(line.text)),
      );
      expect(
        elsewhere.map((line) => `${formatElapsed(line.seconds)} ${line.text}`),
        event.id,
      ).toEqual([]);
    }
  },
);

test("on-demand fixtures are left out of a default run", () => {
  const onDemand = listFixtures().filter((id) => loadFixture(id).onDemand);
  expect(onDemand).toContain("drowned-bell");
  expect(defaultFixtures()).toEqual(listFixtures().filter((id) => !onDemand.includes(id)));
});

test("the long fixture runs at least 40 minutes", () => {
  const longest = Math.max(...listFixtures().map((id) => loadFixture(id).durationSeconds));
  expect(longest).toBeGreaterThanOrEqual(40 * 60);
});

test("parseScript times lines from anchors and annotates voices", () => {
  const people = {
    id: "t",
    members: [{ userId: "u1", username: "gm", role: "dm" as const, characterName: null }],
    guests: [{ userId: "u2", username: "guest" }],
  };
  const lines = parseScript(
    people,
    "# comment\n@0:01:30\ngm (as Old Mag): Hello there.\nguest: hi\n@0:05:00\ngm: Later.",
  );
  expect(lines.map((line) => [line.seconds, line.username, line.voice, line.text])).toEqual([
    [90, "gm", "Old Mag", "Hello there."],
    [95, "guest", null, "hi"],
    [300, "gm", null, "Later."],
  ]);
  expect(() => parseScript(people, "@0:02:00\ngm: one\n@0:01:00\ngm: two")).toThrow(/anchor/);
  expect(() => parseScript(people, "@0:02:00\ngm: one\n@0:02:00\ngm: two")).toThrow(/anchor/);
  // An anchor may come before the previous line's estimated pause ends.
  expect(
    parseScript(people, "@0:02:00\ngm: one two three four five\n@0:02:01\ngm: two").map(
      (line) => line.seconds,
    ),
  ).toEqual([120, 121]);
  expect(() => parseScript(people, "nobody: hi")).toThrow(/unknown/);
});
