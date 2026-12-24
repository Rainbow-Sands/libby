import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { describeSessionFailure } from "$lib/server/session-failure";

// What a failed session's page says about its audio.

const url = new URL("http://localhost/campaigns/c1/sessions/s1");
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({ page: { url } }));
vi.mock("$app/navigation", () => ({ invalidateAll: vi.fn(), goto: vi.fn() }));

const { default: SessionPage } = await import("./+page.svelte");

const clips = {
  retryable: 0,
  late: 0,
  transcribed: 0,
  silent: 0,
  unsaved: 0,
  unsplit: 0,
  gone: 0,
  empty: 0,
  unread: 0,
  read: 0,
  start: "never",
} as const;

function body(
  counts: Partial<Record<keyof typeof clips, number>>,
  { error = "No clip could be transcribed", roomProgress = null as object | null } = {},
): string {
  const all = { ...clips, ...counts, start: clips.start };
  const failure = describeSessionFailure(error, { clips: all });
  const html = render(SessionPage, {
    props: {
      form: null,
      data: {
        session: {
          id: "s1",
          campaignId: "c1",
          title: null,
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
        canRegenerateTranscript: failure.recoverable,
        failedTranscriptions: all.retryable,
        finishWithGaps: false,
        failure: { ...failure, detail: null },
        failedRegeneration: null,
        transcriptGaps: null,
        roomProgress,
        billingLink: null,
        worldChangeCount: null,
        sequence: null,
        preview: { title: "t", description: "d" },
        user: null,
      } as never,
    },
  }).body;
  return html.replace(/<!--.*?-->/g, "").replace(/\s+/g, " ");
}

it("promises to keep only what is transcribed, also when every clip is saved", () => {
  for (const counts of [{ retryable: 2 }, { retryable: 1, late: 1, unsaved: 1 }]) {
    const html = body(counts);
    expect(html).toContain(
      "Once the cause is fixed. What Libby has already transcribed is kept.</span>",
    );
    expect(html).not.toContain("Nothing recorded is lost");
  }
});

it.each([
  { silent: 1, unsaved: 2 },
  { silent: 1, unsaved: 2, gone: 2 },
  { silent: 1, unsaved: 1, unread: 1, read: 1 },
])("has the button its advice names when nobody was heard (%o)", (counts) => {
  const html = body(counts);
  expect(html).toContain("then use Regenerate transcript to have");
  expect(html).toMatch(
    /action="\?\/regenerateTranscript"[^>]*> ?<button[^>]*>Regenerate transcript</,
  );
  expect(html).not.toContain(">Run again<");
});

it("says it is over when the missing audio is gone", () => {
  const html = body({ unsaved: 2, gone: 2 });
  expect(html).toContain("Libby can't find any of this session's clips");
  expect(html).not.toMatch(/looking into|keeps? trying|Run again|transcribed is kept/i);
});

describe("the steps of a recording of the table that failed", () => {
  const steps = (room: object, error: string) => {
    const roomProgress = { status: "failed", speakers: 0, turns: 0, transcribed: 0, ...room };
    const html = body({}, { error, roomProgress });
    const list = html.slice(html.indexOf('aria-label="Progress"'), html.indexOf("<section"));
    return [...list.matchAll(/<span class="k[^"]*"[^>]*>(.)<\/span>(.*?)<\/div>/g)].map(
      ([, mark, text]) => `${mark} ${text!.replace(/<[^>]*>/g, "").trim()}`,
    );
  };

  it.each([
    "Libby couldn't read the recording uploaded for this session.",
    "Libby no longer has the recording uploaded for this session.",
    "worker was killed",
  ])("ticks nothing after the upload when the voices were never found: %s", (error) => {
    expect(steps({ speakersConfirmed: false }, error)).toEqual([
      "✓ Uploaded",
      "✕ Libby couldn't tell the voices apart in this recording, so it has no transcript or recap.",
    ]);
  });

  it("says there were no voices, but not that she transcribed any", () => {
    expect(steps({ speakersConfirmed: true }, "boom")).toEqual([
      "✓ Uploaded",
      "✓ Found 0 speakers",
      "✕ No recap or world changes",
    ]);
  });

  it("ticks the transcription only once every clip has one", () => {
    const named = { speakers: 2, turns: 3, speakersConfirmed: true };
    const rest = ["✓ Speakers named · Change", "✕ No recap or world changes"];
    expect(steps({ ...named, transcribed: 3 }, "boom")).toEqual([
      "✓ Uploaded",
      "✓ Found 2 speakers",
      "✓ Transcribed",
      ...rest,
    ]);
    expect(steps({ ...named, transcribed: 1 }, "boom")).toEqual([
      "✓ Uploaded",
      "✓ Found 2 speakers",
      ...rest,
    ]);
  });
});
