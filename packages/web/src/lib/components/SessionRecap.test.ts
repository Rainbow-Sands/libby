import type { SessionRecap as Recap } from "@rainbot/db";
import { render } from "svelte/server";
import { describe, expect, it } from "vitest";
import SessionRecap from "./SessionRecap.svelte";

function recap(sections: Partial<Recap["sections"]> = {}): Recap {
  return {
    version: 1,
    sections: {
      recap: "The party sailed to **Saltreach**.",
      leftOff: "At the harbour.",
      openThreads: [
        { title: "Find Venn", status: "advanced", note: "His trail leads north.", at: null },
        { title: "Pay the ferryman", status: "open", note: "The ferryman waits.", at: null },
      ],
      loot: [],
      epicMoments: [],
      newFaces: [],
      rulings: [],
      ...sections,
    },
    stats: { durationSeconds: 3600, speakers: [] },
  };
}

const world = { campaignId: "camp-1", asOf: null, pages: [] };

describe("SessionRecap's open threads", () => {
  it("lists the threads, then links the open quests it doesn't name to the quest board", () => {
    const { body } = render(SessionRecap, {
      props: { recap: recap({ moreOpenThreads: 4 }), world },
    });
    expect(body).toContain("Find Venn");
    expect(body).toContain("Still open");
    expect(body).toMatch(
      /<a href="\/campaigns\/camp-1\/world\?kind=quest#quests-open"[^>]*>And 4 more open quests in the world<\/a>/,
    );
  });

  it("says one quest, and shows the count without a link when there is no world", () => {
    const { body } = render(SessionRecap, {
      props: { recap: recap({ openThreads: [], moreOpenThreads: 1 }), world: null },
    });
    expect(body).toContain("Open threads");
    expect(body).toContain("And 1 more open quest in the world");
    expect(body).not.toContain("quests-open");
  });

  it("reads recaps stored before the count", () => {
    const { body } = render(SessionRecap, { props: { recap: recap(), world } });
    expect(body).toContain("Pay the ferryman");
    expect(body).not.toContain("more open");
  });
});
