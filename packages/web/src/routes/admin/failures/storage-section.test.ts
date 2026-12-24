import { render } from "svelte/server";
import { describe, expect, it, vi } from "vitest";
import type { StuckUpload, StuckUploads } from "$lib/server/keep-upload";
import { NO_OUTAGES, toFailureViews, toStorageOutageView } from "$lib/server/session-problems";

vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://localhost/admin/failures"), data: {} },
}));

const { default: Page } = await import("./+page.svelte");

const NOW = new Date("2026-12-23T18:00:00Z");
const wait = {
  stage: "run" as const,
  sessionId: "s1",
  sessionTitle: "The Inn",
  sessionStatus: "transcribing" as const,
  sessionStartedAt: NOW,
  sessionNumber: 1,
  campaignId: "c1",
  campaignName: "The Mirrorways",
  reason: "storage_unreachable" as const,
  cause: "storage" as "storage" | "storage-object",
  step: "transcribing" as "transcribing" | "recording",
  detail: "audio/s1/clip-1.ogg: no answer (TimeoutError)",
  since: NOW,
};
const outage = {
  bucket: "audio",
  operation: "read" as const,
  error: "connect ECONNREFUSED",
  startedAt: NOW,
  checkedAt: NOW,
  endedAt: null,
};

function shown(
  waits: (typeof wait)[],
  outages: (typeof outage)[],
  uploads: StuckUpload[] = [],
  uploadsError: StuckUploads["error"] = null,
): string {
  const { body } = render(Page, {
    props: {
      form: null,
      data: {
        view: "open",
        counts: { open: 1, handled: 0, all: 1 },
        problems: toFailureViews([], waits, NOW, { failed: [], handled: [] }, "7 days"),
        outages: NO_OUTAGES,
        storage: toStorageOutageView(outages, [], waits, NOW, [], "7 days"),
        uploads,
        uploadsError,
        audioWarnings: [],
        recordingStallMinutes: 30,
      } as never,
    },
  });
  return body
    .replace(/<!--.*?-->/gs, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");
}

describe("the failures page while the storage is away", () => {
  it("says what to check, and which sessions wait", () => {
    const text = shown([wait], [outage]);
    expect(text).toMatch(
      /Storage out of reach Libby hasn't been able to reach the object storage since [^.]*Dec 23[^']*\. Check that it's running and that Libby's settings for it are right\. The sessions below go on by themselves once it answers, but each one fails after waiting 7 days\./,
    );
    expect(text).toContain("read audio: connect ECONNREFUSED");
    expect(text).toContain("The Inn · The Mirrorways · Transcribing · waiting since");
    expect(text).not.toContain("Nothing needs a look");
  });

  it("doesn't say that a session still recording fails after a while", () => {
    const recording = {
      ...wait,
      sessionId: "s2",
      sessionTitle: "The Road",
      step: "recording" as const,
    };
    const alone = shown([recording], [outage]);
    expect(alone).toContain("The Road · The Mirrorways · Recording · waiting since");
    expect(alone).not.toContain("The sessions below");
    // Beside others it stands above the sentence, which speaks of those below.
    expect(shown([wait, recording], [outage])).toMatch(
      /The Road .* The sessions below go on .* fails after waiting 7 days\..* The Inn /,
    );
  });

  it("speaks of no sessions when it holds none", () => {
    expect(shown([], [outage])).not.toContain("The sessions below");
  });

  it("gives a session held for one file its error, and nothing to press but the session", () => {
    const text = shown([{ ...wait, cause: "storage-object" }], []);
    expect(text).not.toContain("Storage out of reach");
    expect(text).toContain("Waiting on storage Waiting since");
    expect(text).toContain("The raw error names the file");
    expect(text).toContain("audio/s1/clip-1.ogg: no answer (TimeoutError)");
    expect(text).toContain("Open session");
    expect(text).not.toMatch(
      /Fix in AI providers|Mark handled|Run again|once the AI setting is fixed/,
    );
  });
});

it("lists stored uploads that still have no session", () => {
  const campaign = { id: "c1", name: "The Drowned Index" };
  const text = shown(
    [],
    [],
    [
      { sessionId: "room-abc", since: NOW, campaign },
      { sessionId: "room-def", since: NOW, campaign: null },
    ],
  );
  expect(text).toMatch(
    /what is stopping her\. .*The Drowned Index, uploaded \S.*2026.* In the log: room-abc.*Uploaded \S.*2026.* In the log: room-def/,
  );
  expect(text).not.toContain("Nothing needs a look.");
  expect(shown([], [])).not.toContain("Uploads without a session");
});

it.each([
  ["refused", "Libby can't list the audio bucket, .* are allowed to list it\\."],
  ["slow", "Storage took too long to list .* Reload this page to check again\\. .* overloaded\\."],
  [
    "other",
    "Libby couldn't list the audio bucket, so she can't tell whether any uploads are still waiting for their session\\. Check that the web app can reach the storage and that S3_BUCKET_AUDIO names the right bucket\\.",
  ],
] as const)("says that nobody knows of waiting uploads: %s", (kind, words) => {
  const text = shown([], [], [], { kind, said: "what storage said" });
  expect(text).toMatch(new RegExp(`Uploads without a session ${words}.*what storage said`));
  expect(text).not.toContain("Nothing needs a look.");
});
