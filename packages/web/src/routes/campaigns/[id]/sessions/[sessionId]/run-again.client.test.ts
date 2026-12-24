import { flushSync, mount, unmount } from "svelte";
import { afterEach, expect, it, vi } from "vitest";
import SessionPage from "./+page.svelte";

// What an admin is asked before a failed session runs again.

afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

function asked(
  roomProgress: object | null,
  listenAgain?: { question: string | null },
  hasTranscript = false,
): string {
  const confirm = vi.fn(() => false);
  vi.stubGlobal("confirm", confirm);
  const target = document.createElement("div");
  document.body.append(target);
  const app = mount(SessionPage, {
    target,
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
        canRegenerateTranscript: true,
        failedTranscriptions: 0,
        hasTranscript,
        finishWithGaps: false,
        failure: {
          reason: "r",
          summary: "s",
          next: null,
          fix: { text: "f", href: null, label: null },
          recoverable: true,
          listenAgain,
          detail: null,
        },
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
  });
  flushSync();
  const form = target.querySelector<HTMLFormElement>(
    'section.failure form[action="?/regenerateTranscript"]',
  )!;
  const submit = new Event("submit", { bubbles: true, cancelable: true });
  form.dispatchEvent(submit);
  void unmount(app);
  // The answer was no, so nothing is sent.
  expect(submit.defaultPrevented).toBe(true);
  expect(confirm).toHaveBeenCalledOnce();
  return (confirm.mock.calls as unknown as [string][])[0]![0];
}

it("says Libby starts over with a recording of the table that has no clips", () => {
  const room = { status: "failed", speakers: 0, turns: 0, transcribed: 0 };
  for (const speakersConfirmed of [false, true]) {
    expect(asked({ ...room, speakersConfirmed })).toBe(
      "Run this session again? Libby starts over: she listens to the whole recording, tells the voices apart and then transcribes it.",
    );
  }
});

it("asks about the saved clips when there are any", () => {
  const room = { status: "failed", speakers: 2, turns: 3, transcribed: 1, speakersConfirmed: true };
  for (const progress of [room, null]) {
    expect(asked(progress)).toMatch(/^Re-transcribe every saved audio clip/);
  }
});

it("says what listening again leaves out, when clips aren't saved yet", () => {
  expect(asked(null, { question: "1 clip isn't saved yet." })).toBe("1 clip isn't saved yet.");
  // Also beside an old transcript: it isn't the recap alone that is made again.
  for (const hasTranscript of [false, true]) {
    expect(asked(null, { question: null }, hasTranscript)).toMatch(
      /^Re-transcribe every saved audio clip/,
    );
  }
});
