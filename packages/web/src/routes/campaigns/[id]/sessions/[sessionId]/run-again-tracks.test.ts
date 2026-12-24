import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import { describeSessionFailure } from "$lib/server/session-failure";

// "Run again" for a per-player session whose tracks were never all cut: the
// one action, whatever else could be run.

const url = new URL("http://localhost/campaigns/c1/sessions/s1");
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({ page: { url } }));
vi.mock("$app/navigation", () => ({ invalidateAll: vi.fn(), goto: vi.fn() }));

const { default: SessionPage } = await import("./+page.svelte");

const failure = {
  ...describeSessionFailure(
    "Libby couldn't cut a player's recording into lines after several tries.",
  ),
  detail: null,
};

function body(data: Record<string, unknown>): string {
  return render(SessionPage, {
    props: {
      form: null,
      data: {
        session: {
          id: "s1",
          campaignId: "c1",
          title: "The Long Road",
          status: "failed",
          startedAt: new Date("2026-12-01T00:00:00Z"),
          endedAt: null,
          recap: null,
          recapSections: null,
          waitingFor: null,
          stalled: false,
          worldStalled: false,
          regeneration: null,
          recapNamesBehind: false,
        },
        world: { campaignId: "c1", asOf: "s1", pages: [] },
        recapLinks: [],
        canViewDetails: true,
        canRegenerate: true,
        canRegenerateTranscript: false,
        failedTranscriptions: 0,
        finishWithGaps: false,
        unsplitTracks: false,
        hasTranscript: false,
        failure,
        failedRegeneration: null,
        transcriptGaps: null,
        roomProgress: null,
        billingLink: null,
        worldChangeCount: null,
        sequence: null,
        preview: { title: "t", description: "d" },
        user: null,
        ...data,
      } as never,
    },
  }).body.replace(/\s+/g, " ");
}

it.each([0, 3])("cuts the tracks, with %i failed clips", (failedTranscriptions) => {
  const html = body({ unsplitTracks: true, failedTranscriptions });
  expect(html.match(/action="[^"]*"/g)).toEqual(['action="?/retryFailedTranscriptions"']);
  expect(html).toContain("Run again");
  expect(html).toContain("Once it's fixed, run it again.");
  expect(html).not.toMatch(/failed clips? again/);
});

it("offers the failed clips apart once every track is cut", () => {
  expect(body({ failedTranscriptions: 3 })).toMatch(/Transcribe 3 failed clips again/);
});

it("tells what to do about recordings the conversion breaks on, in two paragraphs", () => {
  const broken = describeSessionFailure("No clip could be transcribed", {
    retryableClips: 0,
    breakingTracks: [{ username: "Pip", place: 1, of: 1 }],
  });
  const html = body({ unsplitTracks: true, failure: { ...broken, detail: null } });
  expect(html).toMatch(/Use Run again to have her try once more\. (<!--.*?-->)*<\/p>/);
  expect(html).toMatch(/<p class="failure-fix[^>]*>If it keeps failing, first make sure/);
  expect(html).toContain('action="?/retryFailedTranscriptions"');
  expect(html).not.toContain("already written stays");
  expect(html).not.toContain("None of this session's audio was saved");
});
