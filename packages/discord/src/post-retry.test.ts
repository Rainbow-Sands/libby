import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isRefusedByDiscord, postUntilSent } from "./post-retry.ts";

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const HOUR = 60 * 60_000;

describe("postUntilSent", () => {
  it("tries again until Discord takes the message, then stops", async () => {
    const post = vi
      .fn()
      .mockRejectedValueOnce(new Error("a"))
      .mockRejectedValueOnce(new Error("b"));
    const done = postUntilSent("a message", post);
    await vi.advanceTimersByTimeAsync(5_000 + 15_000);
    await done;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("stops once the message is no longer wanted", async () => {
    let wanted = true;
    const post = vi.fn().mockRejectedValue(new Error("down"));
    const done = postUntilSent("a message", post, { wanted: () => wanted });
    await vi.advanceTimersByTimeAsync(0);
    wanted = false;
    await vi.advanceTimersByTimeAsync(5_000);
    await done;
    expect(post).toHaveBeenCalledOnce();
  });

  it("stops at once when Discord refuses for good", async () => {
    const post = vi.fn().mockRejectedValue(Object.assign(new Error("no"), { status: 403 }));
    await postUntilSent("a message", post, { hopeless: isRefusedByDiscord });
    expect(post).toHaveBeenCalledOnce();
  });

  it("gives up after a day", async () => {
    const post = vi.fn().mockRejectedValue(new Error("down"));
    const done = postUntilSent("a message", post);
    await vi.advanceTimersByTimeAsync(24 * HOUR + 60_000);
    await done;
    const tries = post.mock.calls.length;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(post).toHaveBeenCalledTimes(tries);
  });
});

describe("isRefusedByDiscord", () => {
  it.each([
    [{ status: 403 }, true],
    [{ status: 404 }, true],
    [{ status: 500 }, false],
    [new Error("network"), false],
    [undefined, false],
  ])("%o: %s", (error, refused) => {
    expect(isRefusedByDiscord(error)).toBe(refused);
  });
});
