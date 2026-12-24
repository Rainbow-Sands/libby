import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import SessionPage from "./+page.svelte";

// The note about silent files on the live page, from the transcript's event stream.

let source: EventTarget | null = null;
// Called with `new`, which gives what it returns.
function FakeEventSource() {
  source = Object.assign(new EventTarget(), { close() {} });
  return source;
}

beforeEach(() => {
  source = null;
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal("fetch", async () =>
    Response.json({
      lines: [],
      hasBefore: false,
      hasAfter: false,
      firstTurn: 1,
      stats: { turns: 0, speakers: [] },
      startedAt: null,
      durationSeconds: 0,
      dmUserId: null,
      timeline: null,
      live: true,
      cursor: null,
    }),
  );
});
afterEach(() => {
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("shows a silent file as Libby finds it, and claims no result before it is loaded", async () => {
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
          status: "transcribing",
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
        roster: [],
        canViewDetails: true,
        failedTranscriptions: 0,
        hasTranscript: false,
        failure: null,
        failedRegeneration: null,
        transcriptGaps: null,
        silentRecordings: null,
        silentAdvice: null,
        roomProgress: null,
        billingLink: null,
        worldChangeCount: null,
        sequence: null,
        preview: { title: "t", description: "d" },
        user: null,
        kept: { hasTranscript: false, hasRecap: false },
      } as never,
    },
  });
  const send = (type: string, data: unknown) => {
    source!.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    flushSync();
  };
  const note = () => target.querySelector('[role="note"]')?.textContent?.trim() ?? "";
  await vi.waitFor(() => expect(source).not.toBeNull());
  expect(note()).not.toContain("couldn't hear anyone");

  const silent = {
    total: 2,
    players: [{ username: "Morgan", silent: 1, of: 1 }],
    nobody: false,
    tookTrialSlot: false,
  };
  send("silent", silent);
  const found =
    "Libby couldn't hear anyone in Morgan's recording, so nothing from it will be in the transcript or recap.";
  expect(note()).toContain(found);
  // The stream says that she is done before the page has loaded what she wrote.
  send("status", { status: "done" });
  expect(note()).toContain(found);
  void unmount(app);
});
