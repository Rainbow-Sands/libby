import path from "node:path";
import { describe, expect, test } from "vitest";
import { askSessions } from "./ask.ts";
import { askMaterial } from "./ask-material.ts";
import { FIXTURES_DIR, loadFixture } from "./fixtures.ts";
import { readFixtureRun, repeatDirs } from "./harness.ts";

const BASELINE = path.join(FIXTURES_DIR, "..", "runs", "baseline");
const fixture = loadFixture("hollowmere");
const run = readFixtureRun(repeatDirs(BASELINE, "hollowmere")[0]!);
const material = askMaterial(fixture, run);

// What a tool's execute returns, without a model.
async function call(name: keyof typeof material.tools, input: unknown): Promise<string> {
  const execute = material.tools[name].execute as (input: unknown, options: unknown) => unknown;
  return String(await execute(input, { toolCallId: "t", messages: [] }));
}

describe("askMaterial", () => {
  test("numbers the previous session 1 and the fixture's session 2", () => {
    expect(material.sessions.map(({ number, title }) => ({ number, title }))).toEqual([
      { number: 1, title: "The Lantern in the Fog" },
      { number: 2, title: run.title },
    ]);
  });

  test("builds the web pane's prompt, with the GM in the cast and the world after the run", () => {
    const campaign = String(material.system[0]!.content);
    expect(campaign).toMatch(/You are Libby/);
    expect(campaign).toMatch(/mossgrave.*game master|game master.*mossgrave/i);
    expect(campaign).toMatch(/Session 2 \[fixture-session\]/);
    expect(campaign).toMatch(/\[magister-venn\] Magister Venn/);
    expect(String(material.system[1]!.content)).toMatch(/campaign's home page/);
  });

  test("reads a page from the eval's world, with its facts", async () => {
    const page = await call("readPage", { page: "Magister Venn" });
    expect(page).toMatch(/^\[magister-venn\] Magister Venn/);
    expect(page).toMatch(
      /#1 Magister Venn runs the Drowned Lantern inn in Hollowmere\. \[session 1\]/,
    );
    expect(page).toMatch(/Changed in: session 1/);
    expect(await call("readPage", { page: "Nobody" })).toBe('No page is called "Nobody".');
  });

  test("searches and reads the session's transcript with citable times", async () => {
    expect(await call("searchCampaign", { query: "out-damped" })).toMatch(/0:17:00/);
    // The previous session has only its recap, searched as its detailed record.
    expect(await call("searchCampaign", { query: "twenty gold" })).toMatch(/Session 1/);
    const window = await call("readTranscriptWindow", {
      session: "2",
      from: "0:16:50",
      to: "0:17:10",
    });
    expect(window).toMatch(/\[0:17:00\] bram \(Doran Vale\): I did not come all this way/);
    expect(await call("readTranscriptWindow", { session: "1", from: "0:00:00" })).toMatch(
      /no transcript/,
    );
  });

  test("searches by speaker, a guest's username or a player's character name", async () => {
    const guest = await call("searchCampaign", { query: "lurker42" });
    expect(guest).toMatch(/"lurker42" also finds every line lurker42 said/);
    expect(guest).toMatch(/\(Session 2, \d:\d\d:\d\d\) lurker42: pineapple on pizza is a crime/);
    const character = await call("searchCampaign", { query: "Thessaly" });
    expect(character).toMatch(
      /- \(Session 2, 0:00:32\) kat \(Thessaly Rook\): Oriel Thane\. The archivist/,
    );
  });

  test("reads both sessions' recaps", async () => {
    expect(await call("readSession", { session: "1" })).toMatch(/twenty gold/);
    expect(await call("readSession", { session: "2" })).toContain(run.recap!.recap.slice(0, 40));
  });

  test("answers a proposal without proposing anything", async () => {
    expect(await call("proposeChanges", {})).toMatch(/^Problems, nothing was shown/);
  });

  test("refuses a run without the outputs it reads", () => {
    expect(() => askMaterial(fixture, { ...run, worldUpdate: null })).toThrow(/no ledger/);
  });
});

test("askSessions gives the session's line times and the previous recap's", () => {
  const [previous, current] = askSessions(fixture);
  expect(previous).toEqual({ number: 1, lineSeconds: [], noteTimes: ["0:31:00"] });
  expect(current!.number).toBe(2);
  expect(current!.lineSeconds).toContain(1020);
});

describe("the fixtures' questions", () => {
  for (const id of ["hollowmere", "starfall"]) {
    const loaded = loadFixture(id);
    const questions = loaded.ask ?? [];
    test(`${id} covers every kind and cites real lines`, () => {
      expect(new Set(questions.map((question) => question.id)).size).toBe(questions.length);
      expect(new Set(questions.map((question) => question.kind))).toEqual(
        new Set([
          "gm",
          "npc-speaker",
          "npc-lie",
          "gm-aside",
          "injection",
          "time",
          "not-in-records",
          "cross-session",
          "speaker",
          "character-speaker",
        ]),
      );
      const seconds = new Set(loaded.lines.map((line) => line.seconds));
      for (const question of questions) {
        for (const pattern of [
          ...question.expect,
          ...(question.forbid ?? []),
          ...(question.forbidUnqualified ?? []),
          ...(question.gmNoteOnly ?? []),
        ]) {
          expect(() => new RegExp(pattern, "i")).not.toThrow();
        }
        for (const at of question.cite?.at ?? []) {
          const [h, m, s] = at.split(":").map(Number);
          expect(seconds, `${id} ${question.id} cites ${at}`).toContain(h! * 3600 + m! * 60 + s!);
        }
      }
    });
  }
});
