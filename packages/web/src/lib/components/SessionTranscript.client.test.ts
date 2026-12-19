import { flushSync, mount, unmount } from "svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// The transcript endpoints page and search with these; the client can't
// import @rainbot/db, so the fake server takes them from its source.
import {
  pageTranscriptLines,
  searchTranscriptLines,
  transcriptLineStats,
  type TranscriptLine,
  type TranscriptLineQuery,
} from "../../../../db/src/transcript.ts";
import type { SessionRecap } from "@rainbot/db";
import { page } from "../../test/app-state.svelte.ts";
import SessionTranscript from "./SessionTranscript.svelte";

const SESSION_URL = "http://localhost/campaigns/c1/sessions/s1?tab=transcript";
const START = Date.UTC(2026, 11, 1, 19, 0, 0);
// A finished session of 1,200 lines, one every 10 seconds (3 h 20 min),
// in turns of three lines that alternate between two players.
const LINES: TranscriptLine[] = Array.from({ length: 1200 }, (_, index) => ({
  id: `seg-${String(index).padStart(5, "0")}:0000`,
  timestamp: new Date(START + index * 10_000).toISOString(),
  userId: `user-${Math.floor(index / 3) % 2}`,
  speaker: Math.floor(index / 3) % 2 ? "Lyra Player" : "Thorin Player",
  characterName: null,
  text: index % 250 === 7 ? `line ${index} aboard the Grey Widow` : `line ${index}`,
}));
const TURNS = LINES.length / 3;

let requests: string[] = [];
// How many matches a search sends at a time (the route sends 1,000).
let matchLimit = 1000;
// Requests starting with `holding` wait until the test releases them.
let holding: string | null = null;
let held: (() => void)[] = [];
function release() {
  holding = null;
  for (const go of held.splice(0)) go();
}

async function fakeServer(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input), "http://localhost");
  const request = `${url.pathname.split("/").at(-1)}${url.search}`;
  requests.push(request);
  if (holding && request.startsWith(holding)) {
    await new Promise<void>((resolve) => held.push(resolve));
  }
  const params = url.searchParams;
  if (url.pathname.endsWith("/search")) {
    const query = params.get("q") ?? "";
    const from = params.get("from");
    const start = from !== null ? { from } : { offset: Number(params.get("offset") ?? 0) };
    return Response.json({ query, ...searchTranscriptLines(LINES, query, matchLimit, start) });
  }
  const at = params.get("at");
  const query: TranscriptLineQuery = params.get("before")
    ? { before: params.get("before")! }
    : params.get("after")
      ? { after: params.get("after")! }
      : params.get("around")
        ? { around: params.get("around")! }
        : at !== null
          ? { atSeconds: Number(at) }
          : params.has("end")
            ? { end: true }
            : {};
  return Response.json({
    ...pageTranscriptLines(LINES, query, 150),
    stats: transcriptLineStats(LINES),
    startedAt: LINES[0].timestamp,
    durationSeconds: (LINES.length - 1) * 10,
    dmUserId: null,
    timeline: null,
    live: false,
    cursor: null,
  });
}

// happy-dom lays nothing out, so rows get a fixed height and the window a
// scroll position the component's own scrolling moves.
const ROW = 100;
const LIST_TOP = 400;
let scrollY = 0;
function box(top: number, height: number): DOMRect {
  return {
    top,
    bottom: top + height,
    left: 0,
    right: 800,
    width: 800,
    height,
    x: 0,
    y: top,
  } as DOMRect;
}
function layout(this: HTMLElement): DOMRect {
  const list = document.querySelector("ol.transcript-list");
  if (!list) return box(0, 0);
  if (this.parentElement === list) {
    return box(LIST_TOP + [...list.children].indexOf(this) * ROW - scrollY, ROW);
  }
  if (this === list) return box(LIST_TOP - scrollY, list.children.length * ROW);
  // An epic moment fills the top 50px of its turn.
  if (this.matches(".moments")) return box(this.parentElement!.getBoundingClientRect().top, 50);
  return box(0, 0);
}

// The sentinels load pages when they come near the viewport; tests say when.
const observers = new Set<{ callback: IntersectionObserverCallback; targets: Element[] }>();
class FakeIntersectionObserver {
  entry: { callback: IntersectionObserverCallback; targets: Element[] };
  constructor(callback: IntersectionObserverCallback) {
    this.entry = { callback, targets: [] };
    observers.add(this.entry);
  }
  observe(target: Element) {
    this.entry.targets.push(target);
  }
  disconnect() {
    observers.delete(this.entry);
  }
}
function reach(target: Element) {
  // A copy: loading a page replaces the observers while this runs.
  for (const { callback, targets } of Array.from(observers)) {
    if (targets.includes(target)) {
      callback(
        [{ target, isIntersecting: true } as unknown as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    }
  }
}

async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

let target: HTMLElement;
let app: ReturnType<typeof mount> | null = null;
async function open(url = SESSION_URL, recap: SessionRecap | null = null) {
  page.url = new URL(url);
  target = document.createElement("div");
  document.body.append(target);
  app = mount(SessionTranscript, {
    target,
    props: {
      campaignId: "c1",
      sessionId: "s1",
      active: true,
      status: "done",
      recap,
      onstatus: () => {},
      oncomplete: () => {},
    },
  });
  await settle();
}

// A key press wherever focus is.
function press(init: KeyboardEventInit): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "f",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  (document.activeElement ?? document.body).dispatchEvent(event);
  return event;
}

const rows = () => [...target.querySelectorAll<HTMLElement>("li.turn")];
const numbers = () => rows().map((row) => Number(row.getAttribute("aria-posinset")));
const firstLine = (row: HTMLElement) => Number(/line (\d+)/.exec(row.textContent ?? "")![1]);
const cited = () => target.querySelector<HTMLElement>("li.turn.cited");
// Where scrollToTurn puts a turn: a third of the way down the viewport.
const readingTop = () => window.innerHeight / 3 - 4;

beforeEach(() => {
  requests = [];
  scrollY = 0;
  matchLimit = 1000;
  holding = null;
  held = [];
  vi.stubGlobal("fetch", vi.fn(fakeServer));
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(layout);
  Object.defineProperty(window, "scrollY", { configurable: true, get: () => scrollY });
  vi.spyOn(window, "scrollTo").mockImplementation(((options: ScrollToOptions) => {
    scrollY = options.top ?? scrollY;
  }) as typeof window.scrollTo);
  vi.spyOn(window, "scrollBy").mockImplementation(((x: number, y: number) => {
    scrollY += y;
  }) as typeof window.scrollBy);
  vi.spyOn(console, "error");
});

afterEach(() => {
  if (app) unmount(app);
  app = null;
  document.body.innerHTML = "";
  observers.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("SessionTranscript citations", () => {
  it("opens a citation at its line, highlighted, though that part was never on the page", async () => {
    await open(`${SESSION_URL}#at-9005`);
    expect(requests).toEqual(["lines?at=9005"]);
    // The last turn started by 2:30:05 is the one at 2:30:00, turn 301.
    const turn = cited()!;
    expect(turn.dataset.seconds).toBe("9000");
    expect(turn.querySelector(".time")!.textContent).toBe("2:30:00");
    expect(turn.getAttribute("aria-posinset")).toBe("301");
    expect(turn.getAttribute("aria-setsize")).toBe(String(TURNS));
    expect(turn.getBoundingClientRect().top).toBe(readingTop());
    expect(target.querySelectorAll("li.turn.cited")).toHaveLength(1);
  });

  it("puts a cited line with an epic moment at the reading line, the moment above it", async () => {
    const recap = {
      sections: {
        openThreads: [],
        loot: [],
        rulings: [],
        epicMoments: [{ description: "The bell rings.", quote: "", speaker: "", at: "0:50:00" }],
      },
    } as unknown as SessionRecap;
    await open(`${SESSION_URL}#at-3000`, recap);
    const turn = cited()!;
    expect(turn.querySelector(".moments")!.textContent).toContain("The bell rings.");
    expect(turn.getBoundingClientRect().top + 50).toBe(readingTop());
  });

  it("moves to a new citation in another part of the session", async () => {
    await open(`${SESSION_URL}#at-9005`);
    page.url = new URL(`${SESSION_URL}#at-61`);
    await settle();
    expect(requests.at(-1)).toBe("lines?at=61");
    const turn = cited()!;
    expect(turn.dataset.seconds).toBe("60");
    expect(turn.getAttribute("aria-posinset")).toBe("3");
    expect(turn.getBoundingClientRect().top).toBe(readingTop());
  });

  it("keeps the cited line highlighted when paging back to it after it was dropped", async () => {
    await open(`${SESSION_URL}#at-600`);
    const turn = cited()!;
    expect(turn.dataset.seconds).toBe("600");
    // Read on far enough that the cited turn is dropped from the page.
    for (let i = 0; i < 6; i++) {
      scrollY = rows().at(-1)!.getBoundingClientRect().bottom + scrollY - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
    }
    expect(cited()).toBeNull();
    while (target.querySelector(".loading:not(.after)") && !cited()) {
      scrollY = 0;
      reach(target.querySelector(".loading:not(.after)")!);
      await settle();
    }
    expect(cited()?.dataset.seconds).toBe("600");
  });
});

describe("SessionTranscript windowing", () => {
  it("keeps a window of turns while reading to the end and back, numbering each", async () => {
    await open();
    expect(numbers()).toEqual(Array.from({ length: 50 }, (_, index) => index + 1));
    let most = 0;
    while (target.querySelector(".loading.after")) {
      // The last row is on screen, and the loading row just below it.
      scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
      most = Math.max(most, rows().length);
    }
    // At most KEEP_LINES (450) lines and a page more: 200 turns of three.
    expect(most).toBeLessThanOrEqual(200);
    expect(target.querySelector(".loading:not(.after)")).not.toBeNull();
    expect(numbers().at(-1)).toBe(TURNS);
    expect(firstLine(rows().at(-1)!)).toBe(1197);
    // Turns are numbered in order, each from the line it starts with.
    expect(numbers()).toEqual(numbers().map((_, index) => numbers()[0] + index));
    for (const row of rows()) {
      expect(firstLine(row)).toBe((Number(row.getAttribute("aria-posinset")) - 1) * 3);
    }

    while (target.querySelector(".loading:not(.after)")) {
      scrollY = 0;
      reach(target.querySelector(".loading:not(.after)")!);
      await settle();
      most = Math.max(most, rows().length);
    }
    expect(most).toBeLessThanOrEqual(200);
    expect(numbers()[0]).toBe(1);
    expect(firstLine(rows()[0])).toBe(0);
    expect(target.querySelector(".loading.after")).not.toBeNull();
  });

  it("keeps the row you are reading in place when it drops turns above it", async () => {
    await open();
    for (let i = 0; i < 3; i++) {
      scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
    }
    const before = numbers()[0];
    scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
    const anchor = rows().find((row) => row.getBoundingClientRect().bottom > 0)!;
    const anchorTop = anchor.getBoundingClientRect().top;
    reach(target.querySelector(".loading.after")!);
    await settle();
    expect(numbers()[0]).toBeGreaterThan(before);
    expect(anchor.isConnected).toBe(true);
    expect(anchor.getBoundingClientRect().top).toBe(anchorTop);
  });

  it("keeps the window bounded when a turn far behind holds focus, and keeps focus on the list", async () => {
    await open();
    const copy = rows()[1].querySelector<HTMLButtonElement>("button.copy")!;
    // Clicking Copy link focuses it, then the reader scrolls on.
    copy.focus();
    let most = 0;
    while (target.querySelector(".loading.after")) {
      scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
      most = Math.max(most, rows().length);
    }
    expect(most).toBeLessThanOrEqual(200);
    expect(copy.isConnected).toBe(false);
    // Focus is on the list, not lost to the page.
    expect(document.activeElement).toBe(target.querySelector("ol.transcript-list"));
  });

  it("keeps a turn that holds focus while it is near the viewport", async () => {
    await open();
    for (let i = 0; i < 3; i++) {
      scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
    }
    const near = rows().find((row) => row.getBoundingClientRect().bottom > 0)!;
    const copy = near.querySelector<HTMLButtonElement>("button.copy")!;
    copy.focus();
    reach(target.querySelector(".loading.after")!);
    await settle();
    expect(copy.isConnected).toBe(true);
    expect(document.activeElement).toBe(copy);
  });

  // Every turn on the page is numbered from its first line, with no gaps.
  function expectWhole() {
    expect(numbers()).toEqual(numbers().map((_, index) => numbers()[0] + index));
    for (const row of rows()) {
      expect(firstLine(row)).toBe((Number(row.getAttribute("aria-posinset")) - 1) * 3);
    }
  }
  async function readOn(pages: number) {
    for (let i = 0; i < pages; i++) {
      scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
      reach(target.querySelector(".loading.after")!);
      await settle();
    }
  }

  it("leaves no gap when a page above is loading while you page down", async () => {
    await open();
    await readOn(4);
    expect(target.querySelector(".loading:not(.after)")).not.toBeNull();
    // A slow page above, then the reader jumps down and pages on.
    holding = "lines?before=";
    scrollY = 0;
    reach(target.querySelector(".loading:not(.after)")!);
    await settle();
    scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
    reach(target.querySelector(".loading.after")!);
    await settle();
    release();
    await settle();
    await settle();
    expectWhole();
  });

  it("leaves no gap when a page below is loading while you page up", async () => {
    await open();
    await readOn(6);
    // Back up until the end was dropped, so there are pages either side.
    while (!target.querySelector(".loading.after")) {
      scrollY = 0;
      reach(target.querySelector(".loading:not(.after)")!);
      await settle();
    }
    holding = "lines?after=";
    scrollY = LIST_TOP + rows().length * ROW - window.innerHeight;
    reach(target.querySelector(".loading.after")!);
    await settle();
    for (let i = 0; i < 3; i++) {
      scrollY = 0;
      reach(target.querySelector(".loading:not(.after)")!);
      await settle();
    }
    release();
    await settle();
    await settle();
    expectWhole();
  });
});

describe("SessionTranscript find", () => {
  async function find(text: string) {
    const input = target.querySelector<HTMLInputElement>("#transcript-find")!;
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    await settle();
    return input;
  }
  const current = () => target.querySelector<HTMLElement>("li.turn.current");
  const count = () => target.querySelector(".find-count")!.textContent;

  it("searches every line and goes to matches that aren't on the page", async () => {
    await open();
    const input = await find("grey widow");
    expect(requests.some((request) => request.startsWith("search?q=grey%20widow&from="))).toBe(
      true,
    );
    expect(count()).toBe("1 of 5");
    expect(firstLine(current()!)).toBe(6);
    expect(current()!.querySelector("mark")!.textContent).toBe("Grey Widow");

    // Line 257 is outside the first page; Enter loads the stretch around it.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await settle();
    expect(requests.at(-1)).toMatch(/^lines\?around=/);
    expect(count()).toBe("2 of 5");
    expect(current()!.textContent).toContain("line 257 aboard the Grey Widow");
    expect(current()!.getBoundingClientRect().top).toBe(readingTop());

    // Shift+Enter goes back.
    input.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }),
    );
    await settle();
    expect(count()).toBe("1 of 5");
    expect(current()!.textContent).toContain("line 7 aboard the Grey Widow");
  });

  it("steps through every match when there are more than one chunk", async () => {
    matchLimit = 2;
    await open();
    const input = await find("grey widow");
    const enter = async (shiftKey = false) => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey, bubbles: true }));
      await settle();
    };
    expect(count()).toBe("1 of 5");
    await enter();
    expect(count()).toBe("2 of 5");
    // Matches 3 to 5 come in later chunks.
    await enter();
    expect(requests).toContain("search?q=grey%20widow&offset=2");
    expect(count()).toBe("3 of 5");
    expect(current()!.textContent).toContain("line 507 aboard");
    await enter();
    await enter();
    expect(count()).toBe("5 of 5");
    expect(current()!.textContent).toContain("line 1007 aboard");
    // Then round to the first, and back to the last.
    await enter();
    expect(count()).toBe("1 of 5");
    expect(current()!.textContent).toContain("line 7 aboard");
    await enter(true);
    expect(count()).toBe("5 of 5");
    expect(current()!.textContent).toContain("line 1007 aboard");
  });

  it("says when nothing matches", async () => {
    await open();
    await find("kraken");
    expect(count()).toBe("No matches");
    expect(current()).toBeNull();
  });

  it("opens the find bar on Ctrl+F or Cmd+F, and leaves a second press to the browser", async () => {
    await open();
    const input = target.querySelector<HTMLInputElement>("#transcript-find")!;
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);

    input.blur();
    expect(press({ metaKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(input);

    // Typing somewhere else, the browser's own find opens.
    const other = document.createElement("textarea");
    document.body.append(other);
    other.focus();
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(other);

    other.blur();
    expect(press({ ctrlKey: true, shiftKey: true }).defaultPrevented).toBe(false);
    expect(press({}).defaultPrevented).toBe(false);
  });

  it("leaves Ctrl+F to the browser while a dialog is open", async () => {
    await open();
    const dialog = document.createElement("dialog");
    dialog.innerHTML = "<button>Delete session</button>";
    document.body.append(dialog);
    dialog.setAttribute("open", "");
    dialog.querySelector("button")!.focus();
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);
    dialog.querySelector("button")!.blur();
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(target.querySelector("#transcript-find"));
  });

  it("leaves Ctrl+F to the browser from Ask Libby, or with it drawn over the find bar", async () => {
    await open();
    const pane = document.createElement("aside");
    pane.innerHTML = "<button>Send</button>";
    document.body.append(pane);
    pane.querySelector("button")!.focus();
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(pane.querySelector("button"));

    pane.querySelector("button")!.blur();
    vi.spyOn(document, "elementFromPoint").mockReturnValue(pane);
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(target.querySelector("#transcript-find"));
  });

  it("opens the find bar on Ctrl+F from a line of the transcript", async () => {
    await open();
    rows()[0].querySelector<HTMLButtonElement>("button.copy")!.focus();
    expect(press({ ctrlKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(target.querySelector("#transcript-find"));
    expect(press({}).defaultPrevented).toBe(false);
  });
});
