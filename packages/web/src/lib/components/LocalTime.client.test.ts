import { flushSync, hydrate, mount, unmount } from "svelte";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import LocalTime from "./LocalTime.svelte";

// The reader is in St. John's; the server rendered in UTC.
process.env.TZ = "America/St_Johns";

const value = "2026-12-20T02:12:00Z";
const serverHtml = `<time class="local-time" datetime="2026-12-20T02:12:00.000Z" title="x">Dec 20, 2026, 2:12 a.m.</time>`;

describe("LocalTime in the browser", () => {
  let readerTime: typeof import("$lib/reader-time.svelte");
  beforeAll(async () => {
    readerTime = await import("$lib/reader-time.svelte");
  });
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("hydrates the server's UTC text without a mismatch, then shows the reader's time", () => {
    const warn = vi.spyOn(console, "warn");
    const error = vi.spyOn(console, "error");
    const target = document.createElement("div");
    // Svelte's hydration markers around a component's server output.
    target.innerHTML = `<!--[-->${serverHtml}<!--]-->`;
    document.body.append(target);

    const app = hydrate(LocalTime, { target, props: { value } });
    flushSync();
    const time = target.querySelector("time")!;
    expect(time.textContent).toBe("Dec 20, 2026, 2:12 a.m.");

    // What the root layout does once the app has mounted.
    readerTime.useReaderTimeZone();
    flushSync();
    expect(time.textContent).toBe("Dec 19, 2026, 10:42 p.m.");
    expect(time.getAttribute("datetime")).toBe("2026-12-20T02:12:00.000Z");
    expect(time.title).toMatch(/Newfoundland/);
    expect(time.title).not.toMatch(/Universal|page loads/);
    expect(target.querySelectorAll("time")).toHaveLength(1);
    const messages = [...warn.mock.calls, ...error.mock.calls].flat().join("\n");
    expect(messages).not.toMatch(/hydrat/i);
    unmount(app);
  });

  it("renders in the reader's zone straight away on pages built in the browser", () => {
    const target = document.createElement("div");
    document.body.append(target);
    const app = mount(LocalTime, { target, props: { value, format: "dayMonth" } });
    flushSync();
    expect(target.querySelector("time")!.textContent).toBe("Dec 19");
    unmount(app);
  });
});
