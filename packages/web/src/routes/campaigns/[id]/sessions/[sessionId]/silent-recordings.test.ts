import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import { silentRecordingsAdvice } from "$lib/silent-recordings";

// The note about a player's file in which Libby couldn't hear anyone.

const url = new URL("http://localhost/campaigns/c1/sessions/s1");
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({ page: { url } }));
vi.mock("$app/navigation", () => ({ invalidateAll: vi.fn(), goto: vi.fn() }));

const { default: SessionPage } = await import("./+page.svelte");

function body(status: string, data: Record<string, unknown>): string {
  const html = render(SessionPage, {
    props: {
      form: null,
      data: {
        session: {
          id: "s1",
          campaignId: "c1",
          title: "The Long Road",
          status,
          startedAt: new Date("2026-12-01T00:00:00Z"),
          endedAt: null,
          recap: null,
          recapSections: null,
          waitingFor: null,
          stalled: false,
          worldStalled: false,
          regeneration: null,
          recapNamesBehind: false,
          worldLeftOut: 0,
        },
        world: { campaignId: "c1", asOf: "s1", pages: [] },
        recapLinks: [],
        roster: [],
        canViewDetails: true,
        failedTranscriptions: 0,
        hasTranscript: true,
        failure: null,
        failedRegeneration: null,
        transcriptGaps: null,
        silentAdvice: null,
        roomProgress: null,
        billingLink: null,
        worldChangeCount: null,
        sequence: null,
        preview: { title: "t", description: "d" },
        user: null,
        kept: { hasTranscript: status === "done", hasRecap: status === "done" },
        ...data,
      } as never,
    },
  }).body;
  return html.replace(/<!--.*?-->/g, "").replace(/\s+/g, " ");
}

const silent = (username: string) => ({
  total: 2,
  players: [{ username, silent: 1, of: 1 }],
  nobody: false,
  tookTrialSlot: true,
});

it("shows it on a finished session, with what to do for those who can", () => {
  const note =
    "Libby couldn't hear anyone in <bdi>Morgan</bdi>'s recording, so nothing from it is in the transcript or recap.";
  const html = body("done", { silentRecordings: silent("Morgan"), silentAdvice: "Play the file." });
  expect(html).toContain(note);
  expect(html).toContain("too quiet for her. Play the file.");
  expect(body("done", { silentRecordings: silent("Morgan") })).not.toContain("Play the file");
  expect(body("done", { silentRecordings: null })).not.toContain("couldn't hear anyone");
});

it("shows it while Libby is still working", () => {
  expect(body("transcribing", { silentRecordings: silent("Morgan") })).toContain(
    "nothing from it will be in the transcript or recap.",
  );
});

it("shows any name as it is", () => {
  const long = "x".repeat(500);
  expect(body("done", { silentRecordings: silent(long) })).toContain(
    `<bdi>${long}</bdi>'s recording`,
  );
  const odd = body("done", { silentRecordings: silent("<b>Ünï & 🎲</b>") });
  expect(odd).toContain("<bdi>&lt;b>Ünï &amp; 🎲&lt;/b></bdi>'s recording");
  expect(odd).not.toContain("<b>Ünï");
  // One turned from right to left, that also tries to end its isolate.
  const turned = body("done", { silentRecordings: silent("\u202eMor\u2069gan") });
  expect(turned).toContain("<bdi>\u202eMorgan</bdi>'s recording");
  expect(turned).not.toMatch(/[\u2066-\u2069]/);
});

it("shows the names in what to do about it as they are, too", () => {
  const some = {
    total: 4,
    players: [
      { username: "<b>Ünï</b>", silent: 1, of: 2 },
      { username: "\u202ePip", silent: 1, of: 2 },
    ],
    nobody: false,
    tookTrialSlot: true,
  };
  const html = body("done", {
    silentRecordings: some,
    silentAdvice: silentRecordingsAdvice(some, { onTrial: false }),
  });
  expect(html).toContain(
    "Play <bdi>&lt;b>Ünï&lt;/b></bdi>'s and <bdi>\u202ePip</bdi>'s recordings to check.",
  );
});
