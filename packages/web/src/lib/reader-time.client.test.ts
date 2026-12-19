import { flushSync, hydrate, unmount } from "svelte";
import { afterEach, describe, expect, it, vi } from "vitest";
import ReaderTimeRoot from "../test/ReaderTimeRoot.svelte";
import { formatDate } from "./dates.ts";
import * as readerTime from "./reader-time.svelte.ts";

// The reader is in St. John's.
process.env.TZ = "America/St_Johns";

const value = "2026-12-20T02:12:00Z"; // Dec 19, 10:42 p.m. in St. John's

// What the server sends for ReaderTimeRoot (see reader-time.test.ts): the
// time and the day in the zone from the tz cookie, or in UTC without one.
function serverHtml(cookieZone: string | null): string {
  const zone = cookieZone ?? "UTC";
  const title = `${formatDate(value, "full", zone)}${cookieZone ? "" : " (your local time appears once the page loads)"}`;
  return `<!--[--><time class="local-time" datetime="2026-12-20T02:12:00.000Z" title="${title}">${formatDate(value, "dateTime", zone)}</time><!----> <span title="${formatDate(value, "date", zone)}">day</span><!--]-->`;
}

function clearCookie() {
  document.cookie = "tz=; path=/; max-age=0";
}

// Hydrates what the server rendered for a reader whose tz cookie is
// `cookieZone`, as the root layout would, and collects hydration warnings.
// ReaderTimeRoot seeds the zone again each time, as a new page load would.
function load(cookieZone: string | null) {
  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  const target = document.createElement("div");
  target.innerHTML = serverHtml(cookieZone);
  document.body.append(target);
  const app = hydrate(ReaderTimeRoot, { target, props: { timeZone: cookieZone, value } });
  flushSync();
  const time = target.querySelector("time")!;
  const hydrated = time.textContent;
  const messages = () => [...warn.mock.calls, ...error.mock.calls].flat().join("\n");
  return { target, time, hydrated, messages, app };
}

describe("the reader's zone in the browser", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    clearCookie();
    vi.restoreAllMocks();
  });

  it("hydrates the server's local time without a mismatch and keeps it", () => {
    document.cookie = "tz=America%2FSt_Johns; path=/";
    const { time, hydrated, messages, app } = load("America/St_Johns");
    expect(hydrated).toBe("Dec 19, 2026, 10:42 p.m.");
    readerTime.useReaderTimeZone();
    flushSync();
    expect(time.textContent).toBe("Dec 19, 2026, 10:42 p.m.");
    expect(time.title).not.toMatch(/page loads/);
    expect(messages()).not.toMatch(/hydrat|mismatch/i);
    unmount(app);
  });

  it("hydrates UTC without the cookie, then switches and saves the zone", () => {
    const { target, time, hydrated, messages, app } = load(null);
    expect(hydrated).toBe("Dec 20, 2026, 2:12 a.m.");
    expect(document.cookie).not.toMatch(/tz=/);
    readerTime.useReaderTimeZone();
    flushSync();
    expect(time.textContent).toBe("Dec 19, 2026, 10:42 p.m.");
    expect(target.querySelector("span")!.title).toBe("Dec 19, 2026");
    expect(document.cookie).toContain("tz=America%2FSt_Johns");
    expect(messages()).not.toMatch(/hydrat|mismatch/i);
    unmount(app);
  });

  it("follows a reader who travelled, and updates the cookie", () => {
    document.cookie = "tz=Asia%2FTokyo; path=/";
    const { time, hydrated, messages, app } = load("Asia/Tokyo");
    expect(hydrated).toBe("Dec 20, 2026, 11:12 a.m.");
    readerTime.useReaderTimeZone();
    flushSync();
    expect(time.textContent).toBe("Dec 19, 2026, 10:42 p.m.");
    expect(document.cookie).toContain("tz=America%2FSt_Johns");
    expect(messages()).not.toMatch(/hydrat|mismatch/i);
    unmount(app);
  });
});
