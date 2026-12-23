import { render } from "svelte/server";
import { expect, it, vi } from "vitest";
import { RECAP_NAMES_BEHIND_NOTE } from "$lib/sessions";

// The note that a finished recap lacks the names Who's who has now, and when
// a site admin can have the recap written again.

const url = new URL("http://localhost/campaigns/c1/sessions/s1");
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({ page: { url } }));
vi.mock("$app/navigation", () => ({ invalidateAll: vi.fn(), goto: vi.fn() }));

const { default: SessionPage } = await import("./+page.svelte");

function body(session: Record<string, unknown>, data: Record<string, unknown> = {}): string {
  const html = render(SessionPage, {
    props: {
      form: null,
      data: {
        session: {
          id: "s1",
          campaignId: "c1",
          title: "The Long Road",
          status: "done",
          startedAt: new Date("2026-12-01T00:00:00Z"),
          endedAt: null,
          recap: "They walked.",
          recapSections: null,
          waitingFor: null,
          stalled: false,
          worldStalled: false,
          regeneration: null,
          recapNamesBehind: true,
          ...session,
        },
        world: { campaignId: "c1", asOf: "s1", pages: [] },
        recapLinks: [],
        canViewDetails: true,
        failedTranscriptions: 0,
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
  }).body;
  return html.replace(/\s+/g, " ");
}

it("shows once nothing is rewriting the recap", () => {
  expect(body({})).toContain(RECAP_NAMES_BEHIND_NOTE);
  expect(body({ recapNamesBehind: false })).not.toContain(RECAP_NAMES_BEHIND_NOTE);
  expect(
    body({ regeneration: { kind: "retranscription", step: "summarizing", startedAt: new Date() } }),
  ).not.toContain(RECAP_NAMES_BEHIND_NOTE);
});

it("doesn't join the note site admins get about the failed rewrite", () => {
  const html = body({}, { failedRegeneration: { kind: "retranscription" } });
  expect(html).toContain("Libby couldn't finish re-transcribing this session");
  expect(html).not.toContain(RECAP_NAMES_BEHIND_NOTE);
});

it("offers no new recap for a transcript without lines", () => {
  const button = "Regenerate recap and title";
  const admin = { canRegenerate: true, hasTranscript: true };
  expect(body({}, { ...admin, nothingToRecap: false })).toContain(button);
  expect(body({}, { ...admin, nothingToRecap: true })).not.toContain(button);
});

it("says of a stalled world update only what the session has is safe", () => {
  const stalled = (kept: { hasRecap: boolean; hasTranscript: boolean }) =>
    body({ worldStalled: true }, { kept });
  expect(stalled({ hasRecap: true, hasTranscript: true })).toContain(
    "looking into it. This session's recap and transcript are safe.",
  );
  expect(stalled({ hasRecap: false, hasTranscript: false })).not.toMatch(/ safe\./);
});

it("says a finished session without notes had none, once the world went past it", () => {
  const worldChanges = { status: null, report: null, pages: [], tooLate: true, hasNotes: false };
  const kept = { hasRecap: false, hasTranscript: false };
  expect(body({ recap: null }, { worldChanges, kept })).toContain(
    "This session had no notes for Libby to update the world from.",
  );
});
