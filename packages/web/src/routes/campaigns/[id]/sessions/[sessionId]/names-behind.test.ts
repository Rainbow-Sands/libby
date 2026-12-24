import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import { RECAP_NAMES_BEHIND_NOTE, leftOutNote } from "$lib/sessions";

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
          recapLeftOut: 0,
          recordLeftOut: 0,
          worldLeftOut: 0,
          recapRenamed: false,
          ...session,
        },
        world: { campaignId: "c1", asOf: "s1", pages: [] },
        recapLinks: [],
        canViewDetails: true,
        failedTranscriptions: 0,
        keptTexts: null,
        failedRegeneration: null,
        transcriptGaps: null,
        unusedClips: null,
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
  expect(html).toContain("here are the ones from before");
  expect(html).toContain(">Not regenerated.</strong>");
  const none = body({ recap: null }, { failedRegeneration: { kind: "inference" } });
  expect(none).toContain(">No recap.</strong>");
  expect(none).not.toContain("from before");
  expect(html).not.toContain(RECAP_NAMES_BEHIND_NOTE);
});

it("says that the world keeps what a voice left out since said, only while it does", () => {
  const plain = (worldLeftOut: number) => body({ worldLeftOut }).replace(/<[^>]+>/g, "");
  expect(plain(0)).not.toContain("stays on the world pages");
  expect(plain(1)).toContain(
    "Libby had already added this session to the world when a voice was left out in Who's who. " +
      "Anything she used from it stays on the world pages. You can ask her to correct a page, " +
      "but epic moments and later recaps may still include it.",
  );
  expect(plain(2)).toContain(
    "when some voices were left out in Who's who. Anything she used from them stays",
  );
});

const panel = (html: string) =>
  html.slice(html.indexOf("Libby couldn't finish this session"), html.indexOf("is kept."));

it("goes on from the transcribed clips when Run again needs no transcription", () => {
  const failure = { reason: "It broke.", next: "Soon.", recoverable: true };
  const failed = (data: object) =>
    body({ status: "failed" }, { failure, canRegenerate: true, hasTranscript: false, ...data });
  expect(panel(failed({ continueFromClips: true }))).toContain("?/retryFailedTranscriptions");
  expect(panel(failed({ continueFromClips: false }))).toContain("?/regenerateTranscript");
});

it("tells admins when clips kept their earlier text", () => {
  expect(body({}, { keptTexts: { failed: 2, silent: 0 } })).toContain(
    "Libby couldn't transcribe 2 clips again",
  );
  expect(body({})).not.toContain("Earlier text kept");
  const both = body({}, { keptTexts: { failed: 1, silent: 5 } });
  expect(both).toContain("Libby couldn't transcribe 1 clip again");
  expect(both).toContain("5 clips keep the text");
  expect(both.split("Earlier text kept.")).toHaveLength(2);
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

it("says why the world went on without a session, by the voices left out", () => {
  const worldChanges = {
    status: "skipped",
    report: null,
    pages: [],
    tooLate: false,
    hasNotes: true,
  };
  const out = { notesWithheld: true, recapLeftOut: 1, recordLeftOut: 2 };
  const text = (session: Record<string, unknown>) =>
    body(session, { worldChanges, kept: { hasRecap: true, hasTranscript: true } });
  const why = "Libby hasn't added this session to the world. Some voices were left out";
  expect(text(out)).toContain(why);
  const regeneration = { kind: "inference", step: "summarizing", startedAt: new Date() };
  expect(text({ ...out, regeneration })).not.toContain(why);
  expect(text({})).toContain("This session had no notes for Libby");
});

const count = (html: string, note: string | null) => html.split(note!).length - 1;

describe("a voice left out since the recap was written", () => {
  const running = { kind: "inference", step: "summarizing", startedAt: new Date() };

  it("is said over the recap while Libby rewrites it, and once she couldn't", () => {
    const out = { recapLeftOut: 1, recapRenamed: true };
    const rewriting = body({ ...out, regeneration: running });
    expect(count(rewriting, leftOutNote("recap", 1))).toBe(1);
    expect(rewriting).not.toContain("and other names changed");

    const failed = body(out);
    expect(count(failed, leftOutNote("recap", 1, { renamed: true }))).toBe(1);
    expect(failed).not.toContain(RECAP_NAMES_BEHIND_NOTE);
    expect(body({ recapLeftOut: 2 })).toContain(leftOutNote("recap", 2, { renamed: false }));
  });

  it("doesn't tell a site admin twice that the rewrite failed", () => {
    const html = body(
      { recapLeftOut: 1, notesWithheld: true },
      { failedRegeneration: { kind: "inference" } },
    );
    expect(html).toContain(leftOutNote("recap", 1));
    expect(html).toContain("The recap and world changes here are the ones from before.");
    expect(html).not.toContain("She couldn't finish rewriting it");
  });

  it("is said over the detailed record, and not once that is rewritten", () => {
    const record = { hasRecord: true, detailedRecord: "They walked far." };
    const note = leftOutNote("record", 1)!;
    expect(count(body({ recordLeftOut: 1 }, record), note)).toBe(1);
    expect(body({ recapLeftOut: 1 }, record)).not.toContain(note);
  });
});

it("promises only the recap of a session run again that the world has passed", () => {
  const running = { status: "transcribing", recap: null, recapNamesBehind: false };
  expect(body({ ...running, laterInWorld: true })).toContain(
    "The recap appears here once Libby finishes it.",
  );
  expect(body({ ...running, laterInWorld: false })).toContain(
    "The recap and world changes appear here once Libby finishes them.",
  );
});
