import { describe, expect, it } from "vitest";
import { citationSessions, linkCitations } from "./citations";

const CAMPAIGN = "c1";
const SESSIONS = { "1": "s-one", "3": "s-three" };

describe("linkCitations", () => {
  it("links a citation to the transcript at that moment", () => {
    expect(linkCitations("They met Venn (Session 1, 0:09:10).", CAMPAIGN, SESSIONS)).toBe(
      "They met Venn ([Session 1, 0:09:10](/campaigns/c1/sessions/s-one?tab=transcript#at-550)).",
    );
  });

  it("links each place in a citation of several", () => {
    expect(
      linkCitations("Venn lied (Session 1, 0:12:00; Session 3, 1:02:03).", CAMPAIGN, SESSIONS),
    ).toBe(
      "Venn lied ([Session 1, 0:12:00](/campaigns/c1/sessions/s-one?tab=transcript#at-720); [Session 3, 1:02:03](/campaigns/c1/sessions/s-three?tab=transcript#at-3723)).",
    );
  });

  it("links a session-only citation to the transcript's start and reads m:ss", () => {
    expect(linkCitations("(Session 3) and (session 1, 9:10)", CAMPAIGN, SESSIONS)).toBe(
      "([Session 3](/campaigns/c1/sessions/s-three?tab=transcript)) and ([session 1, 9:10](/campaigns/c1/sessions/s-one?tab=transcript#at-550))",
    );
  });

  it("links a range to where it starts", () => {
    expect(linkCitations("He greeted you (Session 1, 0:09:10–0:09:30).", CAMPAIGN, SESSIONS)).toBe(
      "He greeted you ([Session 1, 0:09:10–0:09:30](/campaigns/c1/sessions/s-one?tab=transcript#at-550)).",
    );
  });

  it("leaves citations in code and in links the answer already has as written", () => {
    const linked = "([Session 1, 0:09:10](/campaigns/c1/sessions/s-one?tab=transcript#at-550))";
    expect(
      linkCitations("Type `(Session 1, 0:09:10)` and (Session 1, 0:09:10).", CAMPAIGN, SESSIONS),
    ).toBe(`Type \`(Session 1, 0:09:10)\` and ${linked}.`);
    const fenced = "```\nVenn (Session 1, 0:09:10)\n```\nThen (Session 1, 0:09:10).";
    expect(linkCitations(fenced, CAMPAIGN, SESSIONS)).toBe(
      `\`\`\`\nVenn (Session 1, 0:09:10)\n\`\`\`\nThen ${linked}.`,
    );
    expect(linkCitations("```\nstill streaming (Session 1, 0:09:10)", CAMPAIGN, SESSIONS)).toBe(
      "```\nstill streaming (Session 1, 0:09:10)",
    );
    expect(
      linkCitations(
        "See [Venn (Session 1, 0:09:10)](/campaigns/c1/world/venn).",
        CAMPAIGN,
        SESSIONS,
      ),
    ).toBe("See [Venn (Session 1, 0:09:10)](/campaigns/c1/world/venn).");
  });

  it("leaves unknown sessions and ordinary parentheses alone", () => {
    const text = "A sealed door (Session 9, 0:01:00), (see above), (Session one).";
    expect(linkCitations(text, CAMPAIGN, SESSIONS)).toBe(text);
    expect(linkCitations("(Session 1, 0:00:05)", CAMPAIGN, {})).toBe("(Session 1, 0:00:05)");
  });
});

describe("citationSessions", () => {
  it("links a restored answer's citations from its saved metadata", () => {
    const restored = JSON.parse(
      JSON.stringify({
        metadata: { sessions: { 1: "s-one" } },
        text: "Venn (Session 1, 0:09:10).",
      }),
    ) as { metadata: unknown; text: string };
    expect(linkCitations(restored.text, CAMPAIGN, citationSessions(restored.metadata))).toBe(
      "Venn ([Session 1, 0:09:10](/campaigns/c1/sessions/s-one?tab=transcript#at-550)).",
    );
  });

  it("reads the endpoint's metadata and ignores anything else", () => {
    expect(citationSessions({ sessions: { "1": "s-one", "2": 5 } })).toEqual({ "1": "s-one" });
    expect(citationSessions(undefined)).toEqual({});
    expect(citationSessions({ sessions: "nope" })).toEqual({});
  });
});
