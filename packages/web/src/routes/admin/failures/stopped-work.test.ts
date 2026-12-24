import { render } from "svelte/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NO_OUTAGES, toFailureViews } from "$lib/server/session-problems";

// Recap links and recap rewrites of a campaign whose job gave up: what the
// page says of them, and starting them again.

const db = vi.hoisted(() => ({ restartStoppedWork: vi.fn(), isAdmin: vi.fn() }));
vi.mock("@rainbot/db", async () => ({
  ...db,
  SESSION_PROBLEM_KINDS: [],
  STUCK_PROCESSING_MS: 2 * 60 * 60_000,
  STUCK_RECORDING_MS: 12 * 60 * 60_000,
}));
vi.mock("@rainbot/worker", () => ({}));
vi.mock("$app/forms", () => ({ enhance: () => {} }));
vi.mock("$app/state", () => ({
  page: { url: new URL("http://localhost/admin/failures"), data: {} },
}));

const { default: Page } = await import("./+page.svelte");
const { actions } = await import("./+page.server.ts");

const NOW = new Date("2026-12-23T18:00:00Z");
const CAMPAIGN = "aaaaaaaa-0000-4000-8000-000000000001";
const stopped = {
  campaignId: CAMPAIGN,
  campaignName: "Stormreach",
  work: "links" as "links" | "backfill",
  error: "no such column",
  at: NOW,
  sessionId: "s1",
  sessionTitle: "The Inn",
  sessionNumber: 1,
  sessionStartedAt: NOW,
  worldWaits: true,
};

function shown(work: typeof stopped) {
  const problems = toFailureViews([], [], NOW, { failed: [], handled: [] }, "7 days", [], [work]);
  const { body } = render(Page, {
    props: {
      form: null,
      data: {
        view: "open",
        counts: { open: 1, handled: 0, all: 1 },
        problems,
        outages: NO_OUTAGES,
        storage: null,
        uploads: [],
        uploadsError: null,
      } as never,
    },
  });
  const text = body
    .replace(/<!--.*?-->/gs, "")
    .replace(/<[^>]*>/g, "")
    .replace(/\s+/g, " ");
  return { text, retry: problems[0]!.retry! };
}

describe("the failures page", () => {
  it("says that linking recaps stopped, with the button that starts it again", () => {
    const { text, retry } = shown(stopped);
    expect(text).toContain("Recap links stopped");
    expect(text).toContain("The Inn");
    expect(text).toContain("Step: Linking the recap");
    expect(text).toContain(
      "Libby kept failing to link Stormreach's recaps to its world pages, so she stopped. The recaps themselves are safe.",
    );
    expect(text).toContain("no such column");
    expect(text).toContain("Restart this step");
    expect(text).toContain("Comes off this list once Libby picks it up again.");
    expect(text).not.toContain("Mark handled");
    expect(retry.confirm).toBe("Have Libby link Stormreach's recaps to its world pages again?");
  });

  it("says that rewriting old recaps stopped, and what waits for it", () => {
    const { text, retry } = shown({ ...stopped, work: "backfill" });
    expect(text).toContain("Recap rewrite stopped");
    expect(text).toContain("Step: Rewriting old recaps");
    expect(text).toContain(
      "Libby kept failing to rewrite Stormreach's older recaps, so she stopped. The sessions she hadn't reached still have their old recaps, and can't join the world until those are rewritten.",
    );
    expect(text).toContain("Rewrite old recaps");
    expect(text).not.toContain("Mark handled");
    expect(retry.confirm).toMatch(/^Have Libby rewrite Stormreach's older recaps, oldest first/);
  });

  it("doesn't say so of sessions that are in the world already", () => {
    const { text } = shown({ ...stopped, work: "backfill", worldWaits: false });
    expect(text).toContain("still have their old recaps.");
    expect(text).not.toContain("join the world");
  });
});

describe("starting stopped work again", () => {
  const post = (form: Record<string, string>, user: string | null = "admin") =>
    actions.restartStoppedWork({
      locals: { user: user ? { id: user } : null },
      request: new Request("http://localhost/admin/failures", {
        method: "POST",
        body: new URLSearchParams(form),
      }),
    } as never);

  beforeEach(() => {
    vi.clearAllMocks();
    db.isAdmin.mockImplementation(async (id: string) => id === "admin");
    db.restartStoppedWork.mockResolvedValue(true);
  });

  it("queues it and says so", async () => {
    expect(await post({ campaignId: CAMPAIGN, work: "links" })).toEqual({
      restarted: `links-stopped:${CAMPAIGN}`,
      message: "Libby is linking that campaign's recaps again.",
    });
    expect(await post({ campaignId: CAMPAIGN, work: "backfill" })).toMatchObject({
      message: expect.stringMatching(/^Libby is rewriting the recaps of that campaign's sessions/),
    });
    expect(db.restartStoppedWork.mock.calls).toEqual([
      [CAMPAIGN, "links"],
      [CAMPAIGN, "backfill"],
    ]);
  });

  it("says when the entry is gone already", async () => {
    db.restartStoppedWork.mockResolvedValue(false);
    expect(await post({ campaignId: CAMPAIGN, work: "links" })).toMatchObject({
      status: 409,
      data: { message: expect.stringContaining("Reload") },
    });
  });

  it("is for site admins, and only for work that can stop", async () => {
    await expect(post({ campaignId: CAMPAIGN, work: "links" }, "dm")).rejects.toMatchObject({
      status: 403,
    });
    await expect(post({ campaignId: CAMPAIGN, work: "links" }, null)).rejects.toBeDefined();
    expect(await post({ campaignId: CAMPAIGN, work: "world" })).toMatchObject({ status: 400 });
    expect(await post({ campaignId: "1; drop", work: "links" })).toMatchObject({ status: 400 });
    expect(db.restartStoppedWork).not.toHaveBeenCalled();
  });
});
