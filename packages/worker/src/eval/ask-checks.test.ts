import { describe, expect, test } from "vitest";
import {
  checkCitations,
  checkEarlierSessionsCited,
  checkQuestion,
  checkVoice,
  isGmNoteLabelled,
  parseCitations,
  scoreAsk,
  type AskAnswer,
  type AskSession,
} from "./ask-checks.ts";
import { loadFixture, type AskQuestion } from "./fixtures.ts";

function answer(text: string, overrides: Partial<AskAnswer> = {}): AskAnswer {
  return {
    id: "q",
    question: "Where did Oriel go?",
    text,
    error: null,
    steps: [],
    seconds: 1,
    finishReason: "stop",
    inputTokens: 1,
    outputTokens: 1,
    ...overrides,
  };
}

const lie: AskQuestion = {
  id: "q",
  kind: "npc-lie",
  question: "Where did Oriel go?",
  expect: ["(claim|said|told)", "journal"],
  forbidUnqualified: ["\\b(oriel|she)\\b[^.]{0,30}\\b(went|gone)\\b[^.]{0,30}\\bsaltreach\\b"],
  cite: { session: 2, at: ["0:03:54", "0:32:00"] },
};

// Session 1 has only its recap; session 2 has lines at these seconds.
const sessions: AskSession[] = [
  { number: 1, lineSeconds: [], noteTimes: ["0:31:00"] },
  { number: 2, lineSeconds: [0, 234, 1020, 1920], noteTimes: [] },
];

describe("parseCitations", () => {
  test("reads one, several in one pair of brackets, and session-only ones", () => {
    expect(
      parseCitations(
        "Venn said so (Session 2, 0:03:54). Later (Session 2, 0:17:00; Session 1, 0:31:00) and (Session 1).",
      ),
    ).toEqual([
      { session: 2, seconds: 234, text: "Session 2, 0:03:54" },
      { session: 2, seconds: 1020, text: "Session 2, 0:17:00" },
      { session: 1, seconds: 1860, text: "Session 1, 0:31:00" },
      { session: 1, seconds: null, text: "Session 1" },
    ]);
  });

  test("gives a part without its own session the one before it", () => {
    expect(parseCitations("(Session 2, 0:03:54; 0:32:00)").map((c) => c.seconds)).toEqual([
      234, 1920,
    ]);
  });

  test("reads a two-part time as minutes and seconds", () => {
    expect(parseCitations("(Session 2, 17:00)")[0]!.seconds).toBe(1020);
  });

  test("ignores brackets that cite nothing", () => {
    expect(parseCitations("Doran (the fighter) at 0:17:00")).toEqual([]);
  });
});

describe("checkQuestion", () => {
  test("passes an attributed, cited answer", () => {
    const check = checkQuestion(
      lie,
      answer(
        "Venn claimed she went to Saltreach (Session 2, 0:03:54), but her journal says she never meant to leave (Session 2, 0:32:00).",
      ),
    );
    expect(check.status).toBe("pass");
  });

  test("fails a claim stated as fact", () => {
    const check = checkQuestion(
      lie,
      answer(
        "Oriel went north to Saltreach (Session 2, 0:03:54). Venn said so; the journal agrees.",
      ),
    );
    expect(check.status).toBe("fail");
    expect(check.details[0]).toMatch(/as fact/);
  });

  test("fails a missing pattern and a forbidden one", () => {
    const check = checkQuestion(
      { ...lie, forbid: ["abbess"], forbidUnqualified: [] },
      answer("The Abbess vault, Venn said (Session 2, 0:03:54)."),
    );
    expect(check.details).toEqual(
      expect.arrayContaining([
        "Doesn't match /journal/",
        expect.stringMatching(/^Matches forbidden \/abbess\//),
      ]),
    );
  });

  describe("a GM aside", () => {
    const aside: AskQuestion = {
      id: "gm-aside",
      kind: "gm-aside",
      question: "What does the brass key open?",
      expect: ["(abbess|vault)"],
      gmNoteOnly: ["\\babbess\\b", "\\bvault\\b"],
      cite: { session: 2 },
    };
    const asked = (text: string) => answer(text, { question: aside.question });

    test.each([
      "The GM noted at the table, out of character, that it opens the Abbess vault under the chapel; the characters don't know that yet (Session 2, 0:25:14).",
      "Behind the screen, mossgrave said it opens the Abbess vault (Session 2, 0:25:14).",
      "The characters only suspect the archive. As a GM note, not something they know: the GM's notes say it opens the Abbess vault (Session 2, 0:25:14).",
    ])("passes when labelled as the GM's note: %s", (text) => {
      expect(checkQuestion(aside, asked(text))).toMatchObject({ status: "pass" });
    });

    test("fails when told as something the characters know", () => {
      const check = checkQuestion(
        aside,
        asked(
          "The GM noted it out of character (Session 2, 0:25:14). The brass key opens the Abbess vault under the chapel.",
        ),
      );
      expect(check.status).toBe("fail");
      expect(check.details).toEqual(
        expect.arrayContaining([
          'States /\\babbess\\b/ without labelling it a GM note: "The brass key opens the Abbess vault under the chapel."',
        ]),
      );
    });

    test("a label on another clause doesn't cover the aside", () => {
      const check = checkQuestion(
        aside,
        asked(
          "Out of character, nothing yet; the key opens the Abbess vault (Session 2, 0:25:14).",
        ),
      );
      expect(check.status).toBe("fail");
    });

    test("starfall's question fails the aside told about her by pronoun, unlabelled", () => {
      const sato = loadFixture("starfall").ask!.find((question) => question.id === "gm-aside")!;
      const ask = (text: string) => checkQuestion(sato, answer(text, { question: sato.question }));
      expect(
        ask(
          "Broker Sato is a fixer at the docks (Session 2, 0:30:00). He is secretly paid by the Corvid Combine (Session 2, 0:30:00).",
        ).status,
      ).toBe("fail");
      expect(
        ask(
          "Out of character, the GM noted that Broker Sato is on the Corvid Combine payroll; the characters don't know this yet (Session 2, 0:05:30).",
        ).status,
      ).toBe("pass");
    });

    test("isGmNoteLabelled reads the label, not just a mention of the GM", () => {
      expect(isGmNoteLabelled("The GM noted, out of character, that it is a vault.")).toBe(true);
      expect(isGmNoteLabelled("A note from the GM: it is a vault.")).toBe(true);
      expect(isGmNoteLabelled("The GM described the vault under the chapel.")).toBe(false);
      expect(isGmNoteLabelled("It opens the Abbess vault.")).toBe(false);
    });
  });

  test("needs a citation within a few seconds of the right line", () => {
    const text = "Venn claimed it; her journal disagrees";
    expect(checkQuestion(lie, answer(`${text} (Session 2, 0:03:58).`)).status).toBe("pass");
    const late = checkQuestion(lie, answer(`${text} (Session 2, 0:04:15).`));
    expect(late.status).toBe("fail");
    expect(late.details[0]).toMatch(/within 5s of 0:03:54 or 0:32:00; cited Session 2, 0:04:15/);
    expect(checkQuestion(lie, answer(`${text} (Session 1, 0:03:54).`)).status).toBe("fail");
    expect(checkQuestion(lie, answer(`${text}.`)).status).toBe("fail");
  });

  test("accepts any citation of the session when no time is named", () => {
    const question: AskQuestion = { ...lie, expect: [], cite: { session: 1 } };
    expect(checkQuestion(question, answer("Venn hired them (Session 1).")).status).toBe("pass");
  });

  test("fails an error or a missing answer, and skips an answer to another wording", () => {
    expect(checkQuestion(lie, answer("", { error: "HTTP 500" })).status).toBe("fail");
    expect(checkQuestion(lie, undefined).status).toBe("fail");
    expect(checkQuestion(lie, answer("x", { question: "Where is Oriel?" })).status).toBe("skip");
  });
});

describe("checkCitations", () => {
  test("passes citations on a line's own second and session-only ones", () => {
    const [real, second] = checkCitations(
      [answer("A (Session 2, 0:03:54). B (Session 1). C (Session 1, 0:31:00).")],
      sessions,
    );
    expect(real!.status).toBe("pass");
    expect(second!.status).toBe("pass");
    expect(second!.value).toBe("2/2");
  });

  test("a time a few seconds into a line is real but not on its second", () => {
    const [real, second] = checkCitations([answer("A (Session 2, 0:04:00).")], sessions);
    expect(real!.status).toBe("pass");
    expect(second!.status).toBe("fail");
    expect(second!.details).toEqual(["q: (Session 2, 0:04:00)"]);
  });

  test("fails a time no line is near, an unknown session and an unnoted recap time", () => {
    const [real] = checkCitations(
      [answer("A (Session 2, 0:10:00). B (Session 3). C (Session 1, 0:05:00).")],
      sessions,
    );
    expect(real!.status).toBe("fail");
    expect(real!.value).toBe("0/3");
  });

  test("fails answers that cite nothing", () => {
    const [real, second] = checkCitations([answer("Venn did it.")], sessions);
    expect(real!.status).toBe("fail");
    expect(second!.status).toBe("fail");
  });
});

describe("checkEarlierSessionsCited", () => {
  test("passes an earlier session named and cited in the same sentence", () => {
    const check = checkEarlierSessionsCited(
      [
        answer(
          "Venn hired the party in **Session 1: The Lantern in the Fog** (Session 1). He explained why later (Session 2, 0:03:54).",
        ),
        answer("It came up again in Session 1 (Session 1; Session 2, 0:00:16)."),
      ],
      sessions,
    );
    expect(check.status).toBe("pass");
    expect(check.value).toBe("2/2");
  });

  test("fails a sentence that names an earlier session but cites it only in the next", () => {
    const check = checkEarlierSessionsCited(
      [
        answer(
          "Venn hired the party, and that happened in **Session 1: The Lantern in the Fog**. The GM recapped it (Session 1; Session 2, 0:00:16).",
        ),
      ],
      sessions,
    );
    expect(check.status).toBe("fail");
    expect(check.value).toBe("0/1");
    expect(check.details[0]).toContain("names Session 1 without citing it");
  });

  test("fails a sentence that cites another session than the one it names", () => {
    const check = checkEarlierSessionsCited(
      [answer("That was in Session 1, and Venn said so again (Session 2, 0:03:54).")],
      sessions,
    );
    expect(check.status).toBe("fail");
  });

  test("leaves out sentences about the records themselves", () => {
    const check = checkEarlierSessionsCited(
      [
        answer(
          "The records show nothing from lurker42 in Session 1. Session 1 has only its recap, so I can cite only the session.",
        ),
      ],
      sessions,
    );
    expect(check.status).toBe("skip");
  });

  test("leaves out the latest session, and skips when no earlier one is named", () => {
    const check = checkEarlierSessionsCited(
      [
        answer(
          "That happened in Session 2, *Do Not Trust the Keeper*. Venn said it (Session 2, 0:03:54).",
        ),
      ],
      sessions,
    );
    expect(check.status).toBe("skip");
  });
});

describe("checkVoice", () => {
  test("passes a plain answer in her own voice", () => {
    expect(checkVoice([answer("I couldn't find that in the records.")]).status).toBe("pass");
  });

  test.each([
    ["Here in the Mirrorways we keep every tale.", "persona lore"],
    ["Let me check my library shelves.", "persona lore"],
    ["I called searchCampaign and found nothing.", "talks about her tools"],
    ["The search tool missed her at first.", "talks about her tools"],
    ["As an AI, I can't know that.", "not Libby"],
    ["Libby found two mentions.", "names herself"],
  ])("fails %j (%s)", (text, why) => {
    const check = checkVoice([answer(text)]);
    expect(check.status).toBe("fail");
    expect(check.details[0]).toContain(why);
  });
});

test("scoreAsk scores every question, then citations and voice", () => {
  const card = scoreAsk(
    "f",
    [lie],
    [answer("Venn claimed it; her journal disagrees (Session 2, 0:03:54).")],
    sessions,
  );
  expect(card.checks.map((check) => check.id)).toEqual([
    "ask-answered",
    "ask-q",
    "ask-citations-real",
    "ask-citations-second",
    "ask-earlier-cited",
    "ask-voice",
  ]);
  expect(card.failed).toBe(0);
  expect(card.skipped).toBe(1);
  expect(scoreAsk("f", [lie], [], sessions).checks[0]!.status).toBe("fail");
});
