<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import { page } from "$app/state";
  import type { AudioKept, RecordingDoubt, SessionWaitReason, RoomProgress, SessionRecap, SessionStatus, SilentRecordings } from "@rainbot/db";
  import { findHint, transcriptNote, type SessionStep } from "$lib/sessions";
  import { speakerColour, speakerSlots } from "$lib/speakers";
  import { formatDate } from "$lib/dates";
  import { readerTimeZone } from "$lib/reader-time.svelte";
  import {
    formatDuration,
    formatElapsed,
    lastStartedBy,
    lineKey,
    parseElapsed,
    splitMatches,
    type TranscriptLine,
    type TranscriptLinesEvent,
    type TranscriptLinesResponse,
    type TranscriptSearchMatch,
    type TranscriptSearchResponse,
    type TranscriptStats,
    type TranscriptTimelineBand,
  } from "$lib/transcript";

  let {
    campaignId,
    sessionId,
    active,
    status,
    waitingFor = null,
    step = null,
    stalled = false,
    recordingDoubt = null,
    recap = null,
    roster = [],
    failureShown = false,
    everyoneLeftOut = false,
    voices = $bindable(0),
    onstatus,
    onprogress,
    onsilent,
    oncomplete,
  }: {
    campaignId: string;
    sessionId: string;
    // The transcript is showing; lines load only then.
    active: boolean;
    status: SessionStatus | null;
    // Why Libby is holding the session, if it is; the note under the lines
    // follows the same state as the page's banner.
    waitingFor?: SessionWaitReason | null;
    // The step of a regeneration of a finished session, which stays done.
    step?: SessionStep | null;
    // Libby stopped partway through the session's run (see sessionState).
    stalled?: boolean;
    // She is out of voice and records nothing.
    recordingDoubt?: RecordingDoubt | null;
    // The finished session's recap, for epic moments and timeline markers.
    recap?: SessionRecap | null;
    // The campaign's members in the order they joined, for speakers' colours.
    roster?: string[];
    // The page's failure panel already says Libby couldn't finish.
    failureShown?: boolean;
    // Every voice is left out in Who's who, so no line shows.
    everyoneLeftOut?: boolean;
    // How many people have spoken, for the live page's banner.
    voices?: number;
    // The status, why Libby is waiting for the AI settings, if it is, and
    // whether she stopped partway through or is out of voice.
    onstatus: (
      status: SessionStatus | null,
      waitingFor: SessionWaitReason | null,
      stalled: boolean,
      recordingDoubt: RecordingDoubt | null,
      audioKept: AudioKept | null,
    ) => void;
    // A single-microphone upload's steps (see getRoomProgress).
    onprogress?: (progress: RoomProgress) => void;
    // The files of a per-player upload in which she heard nobody so far.
    onsilent?: (silent: SilentRecordings) => void;
    oncomplete: (status: SessionStatus | null) => void;
  } = $props();

  interface Turn {
    id: string;
    timestamp: string;
    // Seconds since the session's first line.
    seconds: number;
    userId: string;
    speaker: string;
    characterName: string | null;
    text: string;
    // Sort keys of the lines that make up the turn.
    keys: string[];
  }

  // A turn's row carries the recap's epic moments placed just before it, so
  // the list's items are exactly the session's turns, numbered for screen
  // readers even when only some are on the page.
  type Row =
    | { kind: "turn"; id: string; turn: Turn; number: number; moments: string[] }
    | { kind: "divider"; id: string; label: string };

  interface Marker {
    kind: "Thread" | "Loot" | "Epic" | "Ruling";
    label: string;
    seconds: number;
  }

  const base = $derived(`/campaigns/${campaignId}/sessions/${sessionId}/transcript`);
  // Lines this close to the edge of the viewport load the next page.
  const PRELOAD_MARGIN = "800px 0px";
  // Within this distance of the end of the transcript counts as "at the bottom".
  const FOLLOW_SLACK = 120;
  // A divider marks each half hour of a finished session.
  const DIVIDER_SECONDS = 30 * 60;
  const SEARCH_DELAY_MS = 250;
  // A finished transcript keeps at most about this many lines on the page
  // (three pages): reading on drops whole turns far behind you, and paging
  // back loads them again, so a four-hour session never holds thousands of
  // rows. The find bar and citations ask the server, so they reach lines
  // that aren't on the page.
  const KEEP_LINES = 450;
  // Turns dropped are at least this far past the edge of the viewport, well
  // beyond PRELOAD_MARGIN, so the loading row that replaces them doesn't
  // load them straight back.
  const DROP_MARGIN = 1600;
  const SCROLL_KEYS = new Set([
    "ArrowUp",
    "ArrowDown",
    "PageUp",
    "PageDown",
    "Home",
    "End",
    " ",
  ]);

  // The loaded window of lines, sorted by when they were said.
  let lines = $state<TranscriptLine[]>([]);
  let hasBefore = $state(false);
  let hasAfter = $state(false);
  // Which turn of the whole transcript the first loaded line belongs to.
  let firstTurn = $state(1);
  let stats = $state<TranscriptStats>({ turns: 0, speakers: [] });
  let startedAt = $state<string | null>(null);
  let durationSeconds = $state(0);
  let dmUserId = $state<string | null>(null);
  let timeline = $state<TranscriptTimelineBand[] | null>(null);
  let live = $state(false);
  // Under the lines while more may come, and in place of them when none have.
  let liveNote = $derived(status ? transcriptNote({ status, waitingFor, step, stalled, recordingDoubt }, true) : null);
  let emptyNote = $derived(
    status
      ? transcriptNote({ status, waitingFor, step, stalled, everyoneLeftOut, recordingDoubt }, false, failureShown)
      : { text: "Not yet available.", listening: false },
  );
  let loaded = $state(false);
  let failed = $state(false);
  let loadingBefore = $state(false);
  let loadingAfter = $state(false);
  // At the newest lines, so new ones scroll into view.
  let following = $state(true);
  let unseen = $state(0);
  // Seconds into the session where you are reading (the turn at the
  // reading line), and when the next turn starts.
  let position = $state(0);
  let reach = $state(0);
  // The timeline item you clicked stays current until you scroll yourself.
  let pinnedMarker = $state<number | null>(null);
  // What the pointer is over on the timeline's bar.
  let tip = $state<{
    top: number;
    title: string;
    detail: string | null;
    time: string;
    parts: { text: string; match: boolean }[] | null;
  } | null>(null);
  let markerList = $state<HTMLOListElement>();
  // The turn whose link was just copied.
  let copied = $state<string | null>(null);

  // The find bar: what is typed, and the matches for what was last searched.
  // A long search comes in chunks: `matches` are matches `offset` onwards
  // of `total`, and `matchIndex` is the current one within the chunk.
  let findText = $state("");
  let search = $state<{
    query: string;
    matches: TranscriptSearchMatch[];
    total: number;
    offset: number;
  } | null>(null);
  let matchIndex = $state(-1);
  let searching = $state(false);
  let searchRun = 0;

  let list = $state<HTMLOListElement>();
  let layout = $state<HTMLElement>();
  // Where the reader last pressed a pointer, for Ctrl+F.
  let lastPointer: Node | null = null;
  let findBar = $state<HTMLElement>();
  let topSentinel = $state<HTMLElement>();
  let bottomSentinel = $state<HTMLElement>();
  // Lines the stream sent before the first page arrived.
  let early: TranscriptLine[] = [];
  let source: EventSource | null = null;
  let generation = 0;

  $effect(() => {
    voices = stats.speakers.length;
  });

  function elapsed(timestamp: string): number {
    if (!startedAt) return 0;
    const ms = new Date(timestamp).getTime() - new Date(startedAt).getTime();
    return Number.isFinite(ms) ? Math.max(0, ms / 1000) : 0;
  }

  // Consecutive lines from one person read as one turn.
  let turns = $derived.by(() => {
    const result: Turn[] = [];
    for (const line of lines) {
      const previous = result.at(-1);
      if (previous?.userId === line.userId) {
        previous.text += ` ${line.text}`;
        previous.keys.push(lineKey(line));
        continue;
      }
      result.push({ ...line, seconds: elapsed(line.timestamp), keys: [lineKey(line)] });
    }
    return result;
  });

  let turnIdByKey = $derived(
    new Map(turns.flatMap((turn) => turn.keys.map((key) => [key, turn.id] as const))),
  );

  // The last loaded turn that started by `seconds`, unless the turn that
  // really did is outside the loaded window.
  function turnAt(seconds: number): Turn | null {
    if (turns.length === 0) return null;
    const index = lastStartedBy(
      turns.map((turn) => turn.seconds),
      seconds,
    );
    if (index === -1) return null;
    if (hasAfter && index === turns.length - 1) return null;
    return turns[index];
  }

  // Recap and world citations link to "#at-<seconds>", counted from the
  // session's first line. Highlight the last turn that started by then, once
  // the loaded window reaches that far.
  let citedSeconds = $derived.by(() => {
    const match = /^#at-(\d+)$/.exec(page.url.hash);
    return match ? Number(match[1]) : null;
  });
  let citedTurn = $derived(citedSeconds === null ? null : (turnAt(citedSeconds)?.id ?? null));

  // Threads, loot, epic moments and rulings the recap placed in time.
  let markers = $derived.by(() => {
    const sections = recap?.sections;
    if (!sections) return [];
    const result: Marker[] = [];
    const add = (kind: Marker["kind"], label: string, at: string | null) => {
      const seconds = parseElapsed(at);
      if (seconds !== null) result.push({ kind, label, seconds });
    };
    for (const thread of sections.openThreads) add("Thread", thread.title, thread.at);
    for (const item of sections.loot) {
      add("Loot", item.holder ? `${item.item}, held by ${item.holder}` : item.item, item.at);
    }
    for (const moment of sections.epicMoments) add("Epic", moment.description, moment.at);
    for (const ruling of sections.rulings) add("Ruling", ruling.ruling, ruling.at);
    return result.toSorted((a, b) => a.seconds - b.seconds);
  });
  // The last item at or before the turn you are reading, or the one you
  // clicked.
  let currentMarker = $derived(
    pinnedMarker ?? markers.findLastIndex((marker) => marker.seconds < reach),
  );

  // Turns, with half-hour dividers between them and the recap's epic moments.
  let rows = $derived.by(() => {
    const momentsBefore = new Map<string, string[]>();
    if (!live) {
      for (const marker of markers) {
        if (marker.kind !== "Epic") continue;
        const turn = turnAt(marker.seconds);
        if (turn) momentsBefore.set(turn.id, [...(momentsBefore.get(turn.id) ?? []), marker.label]);
      }
    }
    const result: Row[] = [];
    turns.forEach((turn, index) => {
      const previous = turns[index - 1];
      if (!live && previous) {
        const half = Math.floor(turn.seconds / DIVIDER_SECONDS);
        if (half > Math.floor(previous.seconds / DIVIDER_SECONDS)) {
          result.push({
            kind: "divider",
            id: `divider-${half}`,
            label: formatElapsed(half * DIVIDER_SECONDS),
          });
        }
      }
      result.push({
        kind: "turn",
        id: turn.id,
        turn,
        number: firstTurn + index,
        moments: momentsBefore.get(turn.id) ?? [],
      });
    });
    return result;
  });

  let showTimeline = $derived(!live && Boolean(timeline?.length) && durationSeconds > 0);
  function percent(seconds: number): number {
    return durationSeconds > 0 ? Math.min(100, Math.max(0, (seconds / durationSeconds) * 100)) : 0;
  }
  // Search matches on the timeline, one dot per half percent at most.
  let matchDots = $derived.by(() => {
    if (!search || durationSeconds <= 0) return [];
    const dots = new Map<number, number>();
    search.matches.forEach((match, index) => {
      const top = Math.round(percent(match.seconds) * 2) / 2;
      if (!dots.has(top)) dots.set(top, index);
    });
    return [...dots].map(([top, index]) => ({ top, index }));
  });

  let matchKeys = $derived(new Set(search?.matches.map((match) => match.key) ?? []));
  let currentMatchTurn = $derived.by(() => {
    const match = search?.matches[matchIndex];
    return match ? (turnIdByKey.get(match.key) ?? null) : null;
  });

  let speakers = $derived(
    stats.speakers.toSorted((a, b) => Number(b.userId === dmUserId) - Number(a.userId === dmUserId)),
  );

  // The recap's speakers first, so they have the colours the recap tab gives
  // them.
  let slots = $derived(
    speakerSlots(
      roster,
      recap?.stats.speakers.map((speaker) => speaker.userId) ?? [],
      stats.speakers.map((speaker) => speaker.userId),
    ),
  );
  function colour(userId: string): string {
    return speakerColour(slots.get(userId) ?? 0);
  }

  // How a speaker is named on the timeline: their character, else their
  // name; the player (or the DM's name) underneath.
  function speakerLabel(userId: string): { name: string; player: string | null } {
    const speaker = stats.speakers.find((entry) => entry.userId === userId);
    if (userId === dmUserId) return { name: "DM", player: speaker?.speaker ?? null };
    if (speaker?.characterName) return { name: speaker.characterName, player: speaker.speaker };
    return { name: speaker?.speaker ?? "Someone", player: null };
  }

  function showBandTip(band: TranscriptTimelineBand) {
    const { name, player } = speakerLabel(band.userId);
    tip = {
      top: percent((band.from + band.to) / 2),
      title: name,
      detail: player ? `${player} · mostly talking` : "mostly talking",
      time: `${formatElapsed(band.from)} – ${formatElapsed(band.to)}`,
      parts: null,
    };
  }

  // A stretch of the matching line around the first match.
  function excerpt(text: string, query: string): string {
    const at = text.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
    if (at === -1 || text.length <= 140) return text;
    const from = Math.max(0, at - 60);
    const to = Math.min(text.length, at + query.length + 60);
    return `${from > 0 ? "…" : ""}${text.slice(from, to).trim()}${to < text.length ? "…" : ""}`;
  }

  function showMatchTip(index: number) {
    const match = search?.matches[index];
    if (!search || !match) return;
    tip = {
      top: percent(match.seconds),
      title: `${speakerLabel(match.userId).name} · match ${(search.offset + index + 1).toLocaleString("en-CA")} of ${search.total.toLocaleString("en-CA")}`,
      detail: null,
      time: formatElapsed(match.seconds),
      parts: splitMatches(excerpt(match.text, search.query), search.query),
    };
  }

  function showNotchTip() {
    tip = {
      top: percent(position),
      title: "You are here",
      detail: null,
      time: formatElapsed(position),
      parts: null,
    };
  }

  // Streamed lines outside the loaded window would leave a gap; the page
  // that reaches them loads them instead.
  function within(range: TranscriptLine[], before: boolean, after: boolean) {
    const first = range[0] ? lineKey(range[0]) : null;
    const last = range.at(-1) ? lineKey(range.at(-1)!) : null;
    return (line: TranscriptLine) => {
      const key = lineKey(line);
      return (!before || (first !== null && key >= first)) && (!after || (last !== null && key <= last));
    };
  }

  function merge(current: TranscriptLine[], incoming: TranscriptLine[]): TranscriptLine[] {
    const byId = new Map(current.map((line) => [line.id, line]));
    for (const line of incoming) byId.set(line.id, line);
    return [...byId.values()].toSorted((a, b) => lineKey(a).localeCompare(lineKey(b)));
  }

  async function fetchLines(query: string): Promise<TranscriptLinesResponse | null> {
    const response = await fetch(`${base}/lines${query ? `?${query}` : ""}`);
    if (!response.ok) throw new Error(`Transcript request failed: ${response.status}`);
    return (await response.json()) as TranscriptLinesResponse;
  }

  function apply(result: TranscriptLinesResponse) {
    stats = result.stats;
    startedAt = result.startedAt;
    durationSeconds = result.durationSeconds;
    dmUserId = result.dmUserId;
    timeline = result.timeline;
    live = result.live;
  }

  function turnElement(id: string): HTMLElement | null {
    return list?.querySelector<HTMLElement>(`[data-turn="${CSS.escape(id)}"]`) ?? null;
  }

  // The site header and the sticky find bar cover the top of the viewport.
  function headerOffset(): number {
    const header =
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height")) || 0;
    const bar = findBar?.getBoundingClientRect();
    return bar && bar.top <= header + 1 ? bar.bottom : header;
  }

  // Changes above the viewport would push what you are reading down; keep
  // the first visible row where it is.
  async function keepPosition(change: () => void) {
    const top = headerOffset();
    const anchor = [...(list?.children ?? [])].find(
      (element) => element.getBoundingClientRect().bottom > top,
    );
    const before = anchor?.getBoundingClientRect().top;
    change();
    await tick();
    if (anchor?.isConnected && before !== undefined) {
      window.scrollBy(0, anchor.getBoundingClientRect().top - before);
    }
  }

  // Dropping the turn that holds focus (a Copy link button you clicked or
  // tabbed to, then scrolled far from) would leave focus on nothing, so it
  // moves first to the turn at the reading line, where you are: a screen
  // reader that follows focus stays there, and Tab goes on from it.
  function keepFocus(dropping: Turn[]) {
    const focused = document.activeElement;
    if (!list || !(focused instanceof HTMLElement) || !list.contains(focused)) return;
    const turn = focused.closest<HTMLElement>("[data-turn]")?.dataset.turn;
    if (!turn || !dropping.some((candidate) => candidate.id === turn)) return;
    const gone = new Set(dropping.map((candidate) => candidate.id));
    const line = readingLine();
    const kept = [...list.querySelectorAll<HTMLElement>("[data-turn]")].filter(
      (element) => !gone.has(element.dataset.turn ?? ""),
    );
    const reading =
      kept.find((element) => element.getBoundingClientRect().bottom > line) ?? kept.at(-1);
    const target = reading?.querySelector<HTMLElement>("a.time") ?? list;
    target.focus({ preventScroll: true });
  }

  // How many lines of whole turns, from the start (or the end), lie far
  // enough outside the viewport to drop, up to what the page holds past
  // KEEP_LINES.
  function droppable(from: "start" | "end"): { lines: number; turns: number } {
    const excess = lines.length - KEEP_LINES;
    const dropped = { lines: 0, turns: 0 };
    if (live || excess <= 0) return dropped;
    for (const turn of from === "start" ? turns : turns.toReversed()) {
      if (dropped.lines + turn.keys.length > excess) break;
      const box = turnElement(turn.id)?.getBoundingClientRect();
      if (!box) break;
      const away =
        from === "start"
          ? box.bottom < -DROP_MARGIN
          : box.top > window.innerHeight + DROP_MARGIN;
      if (!away) break;
      dropped.lines += turn.keys.length;
      dropped.turns++;
    }
    return dropped;
  }

  // Read on and the turns far above go; the loading row takes their place
  // and pages them back in if you scroll up.
  async function dropAbove() {
    const dropped = droppable("start");
    if (dropped.lines === 0) return;
    keepFocus(turns.slice(0, dropped.turns));
    await keepPosition(() => {
      lines = lines.slice(dropped.lines);
      firstTurn += dropped.turns;
      hasBefore = true;
    });
  }

  function dropBelow() {
    const dropped = droppable("end");
    if (dropped.lines === 0) return;
    keepFocus(turns.slice(-dropped.turns));
    lines = lines.slice(0, lines.length - dropped.lines);
    hasAfter = true;
  }

  function scrollToEnd() {
    const last = list?.lastElementChild;
    last?.scrollIntoView({ block: "end" });
    following = true;
    unseen = 0;
  }

  // A third of the way down what the header and find bar leave visible: the
  // line you are reading at, and where jumps put their turn.
  function readingLine(): number {
    const header =
      parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height")) || 0;
    const top = header + (findBar?.offsetHeight ?? 0);
    return top + (window.innerHeight - top) / 3;
  }

  // Puts the turn's own line at the reading line; epic moments it carries
  // sit above it.
  function scrollToTurn(id: string | null | undefined) {
    const element = id ? turnElement(id) : null;
    if (!element) return;
    const moments = element.querySelector<HTMLElement>(":scope > .moments");
    const top = moments
      ? moments.getBoundingClientRect().bottom
      : element.getBoundingClientRect().top;
    window.scrollTo({ top: window.scrollY + top - readingLine() + 4 });
  }

  function updateFollowing() {
    if (!list || hasAfter) {
      following = false;
      return;
    }
    following = list.getBoundingClientRect().bottom <= window.innerHeight + FOLLOW_SLACK;
    if (following) unseen = 0;
  }

  // The turn at the reading line, for the timeline's notch and current item.
  function updatePosition() {
    if (!list) return;
    const line = readingLine();
    const elements = [...list.querySelectorAll<HTMLElement>("[data-seconds]")];
    const index = elements.findIndex((element) => element.getBoundingClientRect().bottom > line);
    const current = elements[index === -1 ? elements.length - 1 : index];
    if (!current) return;
    position = Number(current.dataset.seconds);
    const next = index === -1 ? undefined : elements[index + 1];
    reach = next ? Number(next.dataset.seconds) : hasAfter ? position + 1 : durationSeconds + 1;
  }

  // Keep the current timeline item in view in its own scrolling list,
  // without scrolling the page.
  $effect(() => {
    const index = currentMarker;
    const container = markerList;
    if (!container) return;
    if (index < 0) {
      container.scrollTop = 0;
      return;
    }
    const item = container.children[index] as HTMLElement | undefined;
    if (!item) return;
    const top = item.offsetTop;
    const bottom = top + item.offsetHeight;
    if (top >= container.scrollTop && bottom <= container.scrollTop + container.clientHeight) return;
    const smooth = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    container.scrollTo({
      top: Math.max(0, top - container.clientHeight / 3),
      behavior: smooth ? "smooth" : "auto",
    });
  });

  // Replace the loaded window: the start, the newest lines, the stretch
  // around a cited moment, or the stretch around one line.
  async function load(query: string, after: "top" | "end" | "cited" | { key: string }) {
    const run = ++generation;
    failed = false;
    try {
      const result = await fetchLines(query);
      if (!result || run !== generation) return;
      apply(result);
      firstTurn = result.firstTurn;
      lines = merge(
        result.lines,
        early.filter(within(result.lines, result.hasBefore, result.hasAfter)),
      );
      early = [];
      hasBefore = result.hasBefore;
      hasAfter = result.hasAfter;
      loaded = true;
      unseen = 0;
      if (live && !source) connect(result.cursor);
      await tick();
      if (after === "end") scrollToEnd();
      else if (after === "cited") scrollToTurn(citedTurn);
      else if (typeof after === "object") scrollToTurn(turnIdByKey.get(after.key));
      updateFollowing();
      updatePosition();
    } catch (error) {
      console.error(error);
      if (run === generation) failed = true;
    }
  }

  // Pages load one at a time: a load below drops turns above (and the other
  // way round), so a page loading above meanwhile would join onto turns
  // that are gone and leave a gap. A load asked for while another runs
  // waits for it.
  let paging = false;
  const pagesWanted = new Set<"before" | "after">();
  async function pageIn(side: "before" | "after") {
    pagesWanted.add(side);
    if (paging) return;
    paging = true;
    try {
      while (pagesWanted.size > 0) {
        const next = pagesWanted.has("before") ? "before" : "after";
        pagesWanted.delete(next);
        await (next === "before" ? loadBefore() : loadAfter());
      }
    } finally {
      paging = false;
    }
  }

  async function loadBefore() {
    const first = lines[0];
    if (!first || loadingBefore || !hasBefore) return;
    loadingBefore = true;
    const run = generation;
    const key = lineKey(first);
    try {
      const result = await fetchLines(`before=${encodeURIComponent(key)}`);
      if (!result || run !== generation) return;
      // The page must still join onto the first line.
      if (!lines[0] || lineKey(lines[0]) !== key) return;
      apply(result);
      await keepPosition(() => {
        lines = merge(lines, result.lines);
        if (result.lines.length > 0) firstTurn = result.firstTurn;
        hasBefore = result.hasBefore;
      });
      dropBelow();
    } catch (error) {
      console.error(error);
    } finally {
      loadingBefore = false;
    }
  }

  async function loadAfter() {
    const last = lines.at(-1);
    if (!last || loadingAfter || !hasAfter) return;
    loadingAfter = true;
    const run = generation;
    const key = lineKey(last);
    try {
      const result = await fetchLines(`after=${encodeURIComponent(key)}`);
      if (!result || run !== generation) return;
      // The page must still join onto the last line.
      const end = lines.at(-1);
      if (!end || lineKey(end) !== key) return;
      apply(result);
      lines = merge(lines, result.lines);
      hasAfter = result.hasAfter;
      await tick();
      await dropAbove();
      updateFollowing();
    } catch (error) {
      console.error(error);
    } finally {
      loadingAfter = false;
    }
  }

  function jumpToLatest() {
    if (hasAfter) void load("end", "end");
    else scrollToEnd();
  }

  // New lines that match the open search join its matches.
  function addLiveMatches(incoming: TranscriptLine[]) {
    if (!search) return;
    const needle = search.query.toLocaleLowerCase();
    const known = new Set(search.matches.map((match) => match.key));
    const fresh = incoming
      .filter((line) => !known.has(lineKey(line)) && line.text.toLocaleLowerCase().includes(needle))
      .map((line) => ({
        key: lineKey(line),
        seconds: Math.floor(elapsed(line.timestamp)),
        userId: line.userId,
        text: line.text,
      }));
    if (fresh.length === 0) return;
    // Only a chunk that reaches the newest match takes the new ones in.
    if (search.offset + search.matches.length < search.total) {
      search = { ...search, total: search.total + fresh.length };
      return;
    }
    const current = search.matches[matchIndex]?.key;
    const matches = [...search.matches, ...fresh].toSorted((a, b) => a.key.localeCompare(b.key));
    search = { ...search, matches, total: search.total + fresh.length };
    if (current) matchIndex = matches.findIndex((match) => match.key === current);
  }

  async function receive(event: TranscriptLinesEvent) {
    stats = event.stats;
    addLiveMatches(event.lines);
    if (!loaded) {
      early = [...early, ...event.lines];
      return;
    }
    const last = lines.at(-1);
    const fits = event.lines.filter(within(lines, hasBefore, hasAfter));
    const wasFollowing = following && !hasAfter;
    if (wasFollowing) {
      lines = merge(lines, fits);
      await tick();
      scrollToEnd();
      return;
    }
    const newest = last ? lineKey(last) : "";
    unseen += event.lines.filter((line) => lineKey(line) > newest).length;
    await keepPosition(() => {
      lines = merge(lines, fits);
    });
  }

  function connect(since: string | null) {
    if (source || status === "done" || status === "failed") return;
    const query = since ? `?since=${encodeURIComponent(since)}` : "";
    source = new EventSource(`${base}/events${query}`);
    source.addEventListener("lines", (event) => {
      void receive(JSON.parse((event as MessageEvent<string>).data) as TranscriptLinesEvent);
    });
    source.addEventListener("status", (event) => {
      const update = JSON.parse((event as MessageEvent<string>).data) as {
        status: SessionStatus | null;
        waitingFor?: SessionWaitReason | null;
        stalled?: boolean;
        recordingDoubt?: RecordingDoubt | null;
        audioKept?: AudioKept | null;
      };
      onstatus(
        update.status,
        update.waitingFor ?? null,
        update.stalled ?? false,
        update.recordingDoubt ?? null,
        update.audioKept ?? null,
      );
    });
    source.addEventListener("progress", (event) => {
      onprogress?.(JSON.parse((event as MessageEvent<string>).data) as RoomProgress);
    });
    source.addEventListener("silent", (event) => {
      onsilent?.(JSON.parse((event as MessageEvent<string>).data) as SilentRecordings);
    });
    source.addEventListener("complete", (event) => {
      const update = JSON.parse((event as MessageEvent<string>).data) as {
        status: SessionStatus | null;
      };
      source?.close();
      live = false;
      unseen = 0;
      oncomplete(update.status);
    });
  }

  // Search the whole session, then go to the first match at or after where
  // you are reading.
  async function runSearch(text: string) {
    const query = text.trim();
    const run = ++searchRun;
    if (!query) {
      search = null;
      matchIndex = -1;
      searching = false;
      return;
    }
    searching = true;
    try {
      const from = turns.find((turn) => turn.seconds >= position)?.keys[0] ?? "";
      const result = await fetchMatches(query, `from=${encodeURIComponent(from)}`);
      if (run !== searchRun) return;
      search = result;
      matchIndex = result.matches.length === 0 ? -1 : result.current - result.offset;
      if (matchIndex >= 0) await goToMatch(matchIndex);
    } catch (error) {
      console.error(error);
    } finally {
      if (run === searchRun) searching = false;
    }
  }

  async function goToMatch(index: number) {
    const match = search?.matches[index];
    if (!match) return;
    matchIndex = index;
    const loadedTurn = turnIdByKey.get(match.key);
    if (loadedTurn) scrollToTurn(loadedTurn);
    else await load(`around=${encodeURIComponent(match.key)}`, { key: match.key });
  }

  // A chunk of the matches for `query` (see transcript/search).
  async function fetchMatches(query: string, start: string): Promise<TranscriptSearchResponse> {
    const response = await fetch(`${base}/search?q=${encodeURIComponent(query)}&${start}`);
    if (!response.ok) throw new Error(`Transcript search failed: ${response.status}`);
    return (await response.json()) as TranscriptSearchResponse;
  }

  // The next or previous match of every match in the session, wrapping
  // around; past the chunk at hand, the chunk holding it loads first.
  async function stepMatch(direction: 1 | -1) {
    const current = search;
    if (!current || current.total === 0 || current.matches.length === 0) return;
    const wanted = (current.offset + matchIndex + direction + current.total) % current.total;
    const local = wanted - current.offset;
    if (local >= 0 && local < current.matches.length) {
      await goToMatch(local);
      return;
    }
    const run = searchRun;
    // Going back, the chunk ends at the wanted match.
    const offset = direction === 1 ? wanted : Math.max(0, wanted - current.matches.length + 1);
    try {
      const result = await fetchMatches(current.query, `offset=${offset}`);
      if (run !== searchRun || search !== current) return;
      search = result;
      matchIndex = Math.min(Math.max(0, wanted - result.offset), result.matches.length - 1);
      if (matchIndex >= 0) await goToMatch(matchIndex);
    } catch (error) {
      console.error(error);
    }
  }

  function onFindKey(event: KeyboardEvent) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (search?.query !== findText.trim()) void runSearch(findText);
      else void stepMatch(event.shiftKey ? -1 : 1);
    } else if (event.key === "Escape") {
      findText = "";
    }
  }

  $effect(() => {
    const text = findText;
    const timer = setTimeout(() => untrack(() => void runSearch(text)), SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  });

  let matchCount = $derived.by(() => {
    if (!findText.trim()) return "";
    if (searching && search?.query !== findText.trim()) return "Searching…";
    if (!search || search.total === 0) return "No matches";
    return `${(search.offset + matchIndex + 1).toLocaleString("en-CA")} of ${search.total.toLocaleString("en-CA")}`;
  });

  // Most of a long transcript isn't on the page, where the browser's own
  // find can't see it, so Ctrl+F (Cmd+F) opens the transcript's find bar,
  // which searches every line. That is only while you are on the transcript
  // (focus on the page or in it) and the bar can be used: pressed again in
  // the bar, with a dialog open, or from Ask Libby or another field, the
  // browser's find opens as usual.
  function onFindShortcut(event: KeyboardEvent) {
    if (!active || !findBar || !layout || event.defaultPrevented) return;
    if (event.key.toLowerCase() !== "f" || event.altKey || event.shiftKey) return;
    if (!(event.ctrlKey || event.metaKey) || (event.ctrlKey && event.metaKey)) return;
    const input = findBar.querySelector("input");
    const focused = document.activeElement;
    if (!input || focused === input) return;
    const onPage = !focused || focused === document.body || focused === document.documentElement;
    if (!onPage && !(layout.contains(focused) && focused !== input)) return;
    // Text clicked or selected in Ask Libby (or another side panel) leaves
    // focus on the page; find there is the browser's.
    if (onPage) {
      const selected = document.getSelection()?.anchorNode ?? null;
      for (const node of [lastPointer, selected]) {
        const element = node instanceof Element ? node : (node?.parentElement ?? null);
        if (!element?.isConnected || layout.contains(element)) continue;
        if (element.closest("aside, [role='dialog'], [role='complementary']")) return;
      }
    }
    if (focused instanceof HTMLElement && focused.matches("input, textarea, select")) return;
    if (document.querySelector("dialog[open]")) return;
    // Something drawn over the bar (Ask Libby full screen) hides it.
    const box = input.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    if (hit && !findBar.contains(hit)) return;
    input.focus();
    if (document.activeElement !== input) return;
    event.preventDefault();
    input.select();
  }

  async function copyLink(turn: Turn) {
    const url = new URL(page.url);
    url.searchParams.set("tab", "transcript");
    // Rounded up: a citation opens at the last turn started by then.
    url.hash = `at-${Math.ceil(turn.seconds)}`;
    try {
      await navigator.clipboard.writeText(url.href);
      copied = turn.id;
      setTimeout(() => {
        if (copied === turn.id) copied = null;
      }, 2000);
    } catch (error) {
      console.error(error);
    }
  }

  onMount(() => {
    // Status updates matter on every tab, so the stream opens right away
    // unless the transcript will open it with its first page's cursor.
    if (!active) connect(null);
    // The browser's own scroll anchoring would pin whatever sits below the
    // transcript (even the loading row) while pages are added above it, and
    // keep loading forever. keepPosition() does the anchoring instead.
    const root = document.documentElement;
    const anchoring = root.style.overflowAnchor;
    root.style.overflowAnchor = "none";
    let frame = 0;
    const onScroll = () => {
      updateFollowing();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updatePosition);
    };
    // Scrolling yourself lets go of a clicked timeline item.
    const unpin = (event: Event) => {
      if (event instanceof KeyboardEvent && !SCROLL_KEYS.has(event.key)) return;
      if (event.target instanceof Node && markerList?.contains(event.target)) return;
      pinnedMarker = null;
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    window.addEventListener("wheel", unpin, { passive: true });
    window.addEventListener("touchmove", unpin, { passive: true });
    window.addEventListener("keydown", unpin);
    window.addEventListener("keydown", onFindShortcut);
    const onPointer = (event: PointerEvent) => {
      lastPointer = event.target instanceof Node ? event.target : null;
    };
    window.addEventListener("pointerdown", onPointer, { capture: true, passive: true });
    return () => {
      window.removeEventListener("keydown", onFindShortcut);
      window.removeEventListener("pointerdown", onPointer, { capture: true });
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      window.removeEventListener("wheel", unpin);
      window.removeEventListener("touchmove", unpin);
      window.removeEventListener("keydown", unpin);
      cancelAnimationFrame(frame);
      root.style.overflowAnchor = anchoring;
      source?.close();
    };
  });

  // Open at the cited moment, the newest lines while live, or the start; a
  // new citation link reloads around its moment.
  $effect(() => {
    const seconds = citedSeconds;
    if (!active) return;
    untrack(() => {
      if (seconds !== null) void load(`at=${seconds}`, "cited");
      else if (!loaded) {
        const recording = status === "recording" || status === "closing" || status === "transcribing";
        void load(recording ? "end" : "", recording ? "end" : "top");
      }
    });
  });

  $effect(() => {
    // Rebuilt after every page, so a sentinel still in range loads the next.
    void lines.length;
    const targets = [hasBefore ? topSentinel : null, hasAfter ? bottomSentinel : null].filter(
      (target): target is HTMLElement => Boolean(target),
    );
    if (!active || targets.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          void pageIn(entry.target === topSentinel ? "before" : "after");
        }
      },
      { rootMargin: PRELOAD_MARGIN },
    );
    for (const target of targets) observer.observe(target);
    return () => observer.disconnect();
  });

</script>

{#snippet text(turn: Turn)}
  {#if search && turn.keys.some((key) => matchKeys.has(key))}
    {#each splitMatches(turn.text, search.query) as part, index (index)}
      {#if part.match}<mark>{part.text}</mark>{:else}{part.text}{/if}
    {/each}
  {:else}
    {turn.text}
  {/if}
{/snippet}

{#snippet when(turn: Turn)}
  <div class="when">
    <a
      class="time"
      href="#at-{Math.ceil(turn.seconds)}"
      title={formatDate(turn.timestamp, "longDateTime", readerTimeZone())}
      aria-label="{formatElapsed(turn.seconds)} into the session">{formatElapsed(turn.seconds)}</a
    >
    <button
      type="button"
      class="copy"
      onclick={() => copyLink(turn)}
      aria-label={copied === turn.id ? "Link copied" : "Copy link to this line"}
      title={copied === turn.id ? "Link copied" : "Copy link"}
    >
      {#if copied === turn.id}
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12l5 5L20 7" /></svg>
      {:else}
        <svg viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1" /><path
            d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"
          /></svg
        >
      {/if}
    </button>
  </div>
{/snippet}

{#if turns.length}
  <div class="transcript-layout" class:with-timeline={showTimeline} bind:this={layout}>
    <section class="transcript-view" aria-label="Session transcript">
      {#if !live}
        <header class="transcript-header">
          <h2>Table Transcript</h2>
          <span class="transcript-note"
            >{formatDuration(durationSeconds)} · {stats.turns.toLocaleString("en-CA")} turns ·
            machine-generated, may contain errors</span
          >
        </header>
        <!-- A finished transcript has a note only while a regeneration runs. -->
        {#if liveNote}
          <p class="regenerating" role="status">{liveNote.text}</p>
        {/if}
      {/if}

      <div class="speaker-key" class:live aria-label="Speakers in this transcript">
        {#each speakers as speaker (speaker.userId)}
          <span class="speaker-chip" style={`--speaker: ${colour(speaker.userId)}`}>
            <span class="speaker-dot" aria-hidden="true"></span>
            {#if speaker.userId === dmUserId}
              <strong>DM</strong>
              <span>{speaker.speaker}</span>
            {:else if speaker.characterName}
              <strong>{speaker.characterName}</strong>
              <span>{speaker.speaker}</span>
            {:else}
              <strong>{speaker.speaker}</strong>
            {/if}
          </span>
        {/each}
      </div>

      <div class="find" role="search" bind:this={findBar}>
        <label for="transcript-find" class="visually-hidden">Find in transcript</label>
        <div class="find-box">
          <svg class="find-icon" viewBox="0 0 24 24" aria-hidden="true"
            ><circle cx="11" cy="11" r="7" /><path d="M20 20l-4-4" /></svg
          >
          <input
            id="transcript-find"
            type="search"
            autocomplete="off"
            placeholder="Find in transcript"
            aria-keyshortcuts="Control+F Meta+F"
            bind:value={findText}
            onkeydown={onFindKey}
          />
          <span class="find-count" aria-live="polite">{matchCount}</span>
          <button
            type="button"
            aria-label="Previous match"
            disabled={!search?.matches.length}
            onclick={() => stepMatch(-1)}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg></button
          >
          <button
            type="button"
            aria-label="Next match"
            disabled={!search?.matches.length}
            onclick={() => stepMatch(1)}
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg></button
          >
        </div>
        <span class="find-hint">{findHint({ live, stopped: stalled || recordingDoubt !== null, timeline: showTimeline })}</span>
      </div>

      {#if hasBefore}
        <p class="loading" bind:this={topSentinel} aria-live="polite">
          <span class="spinner" aria-hidden="true"></span>
          Loading earlier dialogue…
        </p>
      {/if}
      <!-- Focusable from script only, to take focus from a turn being dropped. -->
      <ol class="transcript-list" bind:this={list} tabindex="-1">
        {#each rows as row (row.id)}
          {#if row.kind === "divider"}
            <li class="divider" aria-hidden="true"><span>{row.label}</span></li>
          {:else}
            {@const turn = row.turn}
            <li
              data-turn={turn.id}
              data-seconds={Math.floor(turn.seconds)}
              class="turn"
              class:dm={turn.userId === dmUserId}
              class:with-moment={row.moments.length > 0}
              class:cited={citedTurn === turn.id}
              class:current={currentMatchTurn === turn.id}
              style={`--speaker: ${colour(turn.userId)}`}
              aria-posinset={live ? undefined : row.number}
              aria-setsize={live ? undefined : stats.turns}
            >
              {#if row.moments.length}
                <div class="moments">
                  {#each row.moments as moment, index (index)}
                    <p class="moment">
                      <svg viewBox="0 0 24 24" aria-hidden="true"
                        ><path
                          d="M12 3l2.6 5.5 6 .7-4.4 4.1 1.2 6-5.4-3-5.4 3 1.2-6L3.4 9.2l6-.7z"
                        /></svg
                      >
                      <span><strong>Epic moment:</strong> {moment}</span>
                    </p>
                  {/each}
                </div>
              {/if}
              {@render when(turn)}
              {#if turn.userId === dmUserId}
                <div class="narration">
                  <span class="dm-label">DM · {turn.speaker}</span>
                  <p class="turn-text">{@render text(turn)}</p>
                </div>
              {:else}
                <div class="who">
                  <strong>{turn.characterName ?? turn.speaker}</strong>
                  {#if turn.characterName}<span>{turn.speaker}</span>{/if}
                </div>
                <p class="turn-text">{@render text(turn)}</p>
              {/if}
            </li>
          {/if}
        {/each}
      </ol>
      {#if hasAfter}
        <p class="loading after" bind:this={bottomSentinel} aria-live="polite">
          <span class="spinner" aria-hidden="true"></span>
          Loading more dialogue…
        </p>
      {/if}
      {#if live && liveNote}
        <p class="listening">
          {#if liveNote.listening}<span class="dots" aria-hidden="true"
              ><span></span><span></span><span></span></span
            >{/if}
          {liveNote.text}
        </p>
      {/if}
      {#if live && !following && (unseen > 0 || hasAfter)}
        <div class="jump">
          <button type="button" onclick={jumpToLatest}>
            {unseen > 0 ? `${unseen} new ${unseen === 1 ? "line" : "lines"} · ` : ""}Jump to latest
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M6 13l6 6 6-6" /></svg>
          </button>
        </div>
      {/if}
    </section>

    {#if showTimeline}
      <aside class="timeline" aria-label="Session timeline">
        <div class="timeline-head">
          <h3>Session timeline</h3>
          <span>{formatElapsed(durationSeconds)}</span>
        </div>
        <div class="timeline-body">
          <!-- The marker list is the accessible way through; the bar is for pointers. -->
          <div class="track" aria-hidden="true" onpointerleave={() => (tip = null)}>
            {#each timeline ?? [] as band (band.from)}
              <a
                class="band"
                href="#at-{band.from}"
                aria-label="{speakerLabel(band.userId).name} from {formatElapsed(band.from)}"
                tabindex="-1"
                style={`top: ${percent(band.from)}%; height: ${percent(band.to) - percent(band.from)}%; background: ${colour(band.userId)}`}
                onpointerenter={() => showBandTip(band)}
                onclick={() => (pinnedMarker = null)}
              ></a>
            {/each}
            {#each markers as marker, index (index)}
              <span
                class="tick"
                class:here={index === currentMarker}
                style={`top: ${percent(marker.seconds)}%`}
              ></span>
            {/each}
            {#each matchDots as dot (dot.top)}
              <button
                type="button"
                class="match-dot"
                aria-label="Search match at {formatElapsed(search?.matches[dot.index]?.seconds ?? 0)}"
                class:current={dot.index === matchIndex}
                tabindex="-1"
                style={`top: ${dot.top}%`}
                onpointerenter={() => showMatchTip(dot.index)}
                onclick={() => {
                  pinnedMarker = null;
                  void goToMatch(dot.index);
                }}
              ></button>
            {/each}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <span
              class="notch"
              style={`top: ${percent(position)}%`}
              onpointerenter={showNotchTip}
            ></span>
            {#if tip}
              <div class="tip" style={`top: ${tip.top}%`}>
                <span class="tip-head"><span>{tip.title}</span><span>{tip.time}</span></span>
                {#if tip.detail}<span class="tip-detail">{tip.detail}</span>{/if}
                {#if tip.parts}
                  <span class="tip-text"
                    >“{#each tip.parts as part, index (index)}{#if part.match}<mark>{part.text}</mark
                        >{:else}{part.text}{/if}{/each}”</span
                  >
                {/if}
              </div>
            {/if}
          </div>
          {#if markers.length}
            <ol class="markers" bind:this={markerList}>
              {#each markers as marker, index (index)}
                <li>
                  <a
                    href="#at-{marker.seconds}"
                    class:here={index === currentMarker}
                    aria-current={index === currentMarker ? "location" : undefined}
                    onclick={() => (pinnedMarker = index)}
                  >
                    <span class="marker-meta"
                      ><span class="marker-kind">{marker.kind}</span><span
                        >{formatElapsed(marker.seconds)}</span
                      ></span
                    >
                    <span class="marker-label">{marker.label}</span>
                  </a>
                </li>
              {/each}
            </ol>
          {:else}
            <p class="timeline-empty">The recap has no moments placed in time.</p>
          {/if}
        </div>
      </aside>
    {/if}
  </div>
{:else if failed}
  <p class="empty">
    The transcript could not be loaded.
    <button type="button" class="retry" onclick={() => location.reload()}>Try again</button>
  </p>
{:else if !loaded || emptyNote}
  <p class="empty">
    {#if !loaded}
      Loading the transcript…
    {:else}
      {emptyNote?.text}
    {/if}
  </p>
{/if}

<style>
  .transcript-layout {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 1.25rem;
    align-items: start;
    margin-top: 0.75rem;
  }
  .transcript-layout.with-timeline {
    grid-template-columns: minmax(0, 1fr) 15.5rem;
  }
  @container (max-width: 860px) {
    .transcript-layout.with-timeline {
      grid-template-columns: minmax(0, 1fr);
    }
    .timeline {
      display: none;
    }
  }
  .transcript-view {
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 4px;
    /* clip, not hidden: hidden would trap the sticky find bar and jump button. */
    overflow: clip;
  }
  .transcript-header {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 0.35rem 0.9rem;
    padding: 1rem 1.4rem 0.6rem;
  }
  .transcript-header h2 {
    margin: 0;
    font-size: 1.25rem;
  }
  .transcript-note {
    color: var(--ink-soft);
    font-size: 0.95rem;
  }
  .speaker-key {
    display: flex;
    flex-wrap: wrap;
    gap: 0.45rem;
    padding: 0 1.4rem 0.8rem;
  }
  .speaker-key.live {
    padding-top: 0.85rem;
  }
  .speaker-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.35rem;
    padding: 0.22rem 0.6rem;
    font-size: 0.86rem;
    color: var(--ink-soft);
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 999px;
  }
  .speaker-chip strong {
    color: var(--ink);
    font-weight: 600;
  }
  .speaker-dot {
    width: 0.55rem;
    height: 0.55rem;
    background: var(--speaker);
    border-radius: 50%;
  }
  .find {
    position: sticky;
    top: var(--header-height, 0px);
    z-index: 4;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.9rem;
    padding: 0.6rem 1.4rem;
    background: var(--surface-sunken);
    border-top: 1px solid var(--edge);
    border-bottom: 1px solid var(--edge);
    box-shadow: 0 2px 6px var(--shadow);
  }
  .find-box {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    flex: 0 1 22rem;
    min-width: 0;
    min-height: 44px;
    box-sizing: border-box;
    padding: 0 0.3rem 0 0.75rem;
    background: var(--surface);
    border: 1px solid var(--field-edge);
    border-radius: 4px;
  }
  .find-box:focus-within {
    outline: 2px solid var(--focus-ring);
    outline-offset: 1px;
  }
  .find-icon {
    flex: 0 0 auto;
    width: 1rem;
    height: 1rem;
    fill: none;
    stroke: var(--ink-soft);
    stroke-width: 2;
    stroke-linecap: round;
  }
  .find-box input {
    flex: 1;
    min-width: 0;
    font: inherit;
    font-size: 1rem;
    color: var(--ink);
    background: transparent;
    border: 0;
    outline: none;
  }
  .find-box input::-webkit-search-cancel-button {
    display: none;
  }
  .find-count {
    font-size: 0.88rem;
    color: var(--ink-soft);
    white-space: nowrap;
  }
  .find-box button {
    display: grid;
    place-items: center;
    width: 2rem;
    height: 2rem;
    padding: 0;
    color: var(--ink);
    background: transparent;
    border: 0;
    border-radius: 4px;
    cursor: pointer;
  }
  .find-box button:hover:not(:disabled) {
    background: var(--surface-sunken);
  }
  .find-box button:disabled {
    cursor: default;
    opacity: 0.4;
  }
  .find-box button svg {
    width: 1rem;
    height: 1rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
  }
  .find-hint {
    flex: 1 1 12rem;
    font-size: 0.88rem;
    color: var(--ink-soft);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip: rect(0 0 0 0);
    white-space: nowrap;
  }
  .loading {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 0.5rem;
    margin: 0 1.4rem;
    padding: 0.8rem 0;
    color: var(--ink-soft);
    font-style: italic;
    border-bottom: 1px dashed var(--edge);
  }
  .loading.after {
    border-top: 1px dashed var(--edge);
    border-bottom: 0;
  }
  .spinner {
    width: 0.9rem;
    height: 0.9rem;
    border: 2px solid var(--edge);
    border-top-color: var(--gold);
    border-radius: 50%;
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .spinner {
      animation: none;
    }
  }
  .transcript-list:focus {
    outline: none;
  }
  .transcript-list {
    margin: 0;
    padding: 0.35rem 1.4rem 1rem;
    list-style: none;
  }
  .turn {
    display: grid;
    grid-template-columns: 5.25rem 8.5rem minmax(0, 1fr);
    grid-template-areas: "when who text";
    gap: 0 1rem;
    align-items: start;
    padding: 0.5rem 0;
    scroll-margin-top: calc(var(--header-height, 0px) + 5rem);
  }
  .turn.dm {
    grid-template-columns: 5.25rem minmax(0, 1fr);
    grid-template-areas: "when text";
  }
  .turn.with-moment {
    grid-template-areas:
      ". moment moment"
      "when who text";
  }
  .turn.dm.with-moment {
    grid-template-areas:
      ". moment"
      "when text";
  }
  .moments {
    grid-area: moment;
  }
  .turn.cited,
  .turn.current {
    margin: 0 -0.6rem;
    padding: 0.5rem 0.6rem;
    border-radius: 4px;
  }
  .turn.cited {
    background: color-mix(in srgb, var(--gold) 14%, transparent);
  }
  .turn.current {
    box-shadow: inset 3px 0 0 var(--gold);
  }
  .when {
    grid-area: when;
    display: flex;
    align-items: center;
    gap: 0.25rem;
    height: 1.6rem;
    padding-top: 0.05rem;
  }
  .turn.dm .when {
    padding-top: 0.5rem;
  }
  .time {
    font-family: var(--font-mono);
    font-size: 0.75rem;
    color: var(--ink-soft);
    text-decoration: none;
  }
  .time:hover {
    color: var(--ink);
    text-decoration: underline;
  }
  .copy {
    display: grid;
    place-items: center;
    flex: 0 0 auto;
    width: 1.6rem;
    height: 1.6rem;
    padding: 0;
    color: var(--ink-soft);
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 4px;
    cursor: pointer;
    opacity: 0;
  }
  .turn:hover .copy,
  .turn:focus-within .copy,
  .copy:focus-visible {
    opacity: 1;
  }
  @media (hover: none) {
    .copy {
      opacity: 1;
      background: transparent;
      border-color: transparent;
    }
  }
  .copy:hover {
    color: var(--ink);
    background: var(--surface-sunken);
  }
  .copy svg {
    width: 0.9rem;
    height: 0.9rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .who {
    grid-area: who;
    display: flex;
    flex-direction: column;
    gap: 0.1rem;
    min-width: 0;
    padding-top: 0.15rem;
    line-height: 1.2;
    overflow-wrap: anywhere;
  }
  .who strong {
    font-family: var(--font-display);
    font-size: 0.86rem;
    font-weight: 600;
    color: color-mix(in srgb, var(--speaker) 60%, var(--ink));
  }
  .who span {
    font-size: 0.82rem;
    color: var(--ink-soft);
  }
  .narration {
    grid-area: text;
    min-width: 0;
    padding: 0.6rem 1rem;
    background: var(--surface-sunken);
    border-radius: 4px;
  }
  .dm-label {
    display: block;
    margin-bottom: 0.2rem;
    font-family: var(--font-display);
    font-size: 0.7rem;
    letter-spacing: 0.1em;
    color: color-mix(in srgb, var(--speaker) 60%, var(--ink));
  }
  .turn-text {
    grid-area: text;
    max-width: 66ch;
    margin: 0;
    color: var(--ink);
    font-size: 1.05rem;
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .turn-text mark {
    padding: 0 1px;
    color: inherit;
    background: color-mix(in srgb, var(--gold) 38%, transparent);
    border-radius: 2px;
  }
  .turn.current .turn-text mark {
    background: color-mix(in srgb, var(--gold) 70%, transparent);
  }
  .divider {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    margin: 0.75rem 0 0.35rem;
    font-family: var(--font-display);
    font-size: 0.72rem;
    letter-spacing: 0.1em;
    color: var(--ink-soft);
  }
  .divider::before,
  .divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: var(--edge);
  }
  .moment {
    display: flex;
    align-items: flex-start;
    gap: 0.6rem;
    margin: 0.1rem 0 0.75rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.95rem;
    color: var(--recap);
    background: var(--recap-soft);
    border-radius: 4px;
  }
  .moment svg {
    flex: 0 0 auto;
    width: 1rem;
    height: 1rem;
    margin-top: 0.15rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linejoin: round;
  }
  .moment strong {
    font-weight: 600;
  }
  .regenerating {
    margin: 0 0 0.75rem;
    font-size: 0.9rem;
    color: var(--ink-soft);
  }
  .listening {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    margin: 0;
    padding: 0.25rem 1.4rem 1rem 7.65rem;
    font-style: italic;
    color: var(--ink-soft);
  }
  .dots {
    display: inline-flex;
    gap: 0.25rem;
  }
  .dots span {
    width: 0.4rem;
    height: 0.4rem;
    background: var(--gold);
    border-radius: 50%;
    animation: pulse 1.4s ease-in-out infinite;
  }
  .dots span:nth-child(2) {
    animation-delay: 0.2s;
  }
  .dots span:nth-child(3) {
    animation-delay: 0.4s;
  }
  @keyframes pulse {
    0%,
    100% {
      opacity: 0.3;
    }
    50% {
      opacity: 1;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .dots span {
      animation: none;
    }
  }
  /* Zero height, so showing it never moves the transcript. */
  .jump {
    position: sticky;
    bottom: 1rem;
    height: 0;
    display: flex;
    justify-content: center;
  }
  .jump button {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    min-height: 44px;
    padding: 0 1.1rem;
    transform: translateY(-100%);
    font-family: var(--font-display);
    font-size: 0.82rem;
    letter-spacing: 0.04em;
    color: var(--surface);
    background: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 999px;
    box-shadow: 0 3px 10px var(--shadow);
    cursor: pointer;
  }
  .jump button:hover {
    background: var(--accent-bright);
  }
  .jump button:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
  .jump svg {
    width: 1rem;
    height: 1rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  /* One screen tall and still: the bar always shows the whole session and
     only the item list scrolls. */
  .timeline {
    position: sticky;
    top: calc(var(--header-height, 0px) + 1rem);
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    height: calc(100vh - var(--header-height, 0px) - 2rem);
    height: calc(100dvh - var(--header-height, 0px) - 2rem);
    max-height: 60rem;
    min-height: 20rem;
    box-sizing: border-box;
    padding: 1rem 0.9rem 0.6rem 1.1rem;
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 4px;
  }
  .timeline-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    padding-right: 0.2rem;
  }
  .timeline-head h3 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 0.88rem;
    letter-spacing: 0.08em;
  }
  .timeline-head span,
  .marker-meta span:last-child {
    font-family: var(--font-mono);
    font-size: 0.75rem;
    color: var(--ink-soft);
  }
  .timeline-body {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: 1.9rem minmax(0, 1fr);
    gap: 0 0.5rem;
  }
  .track {
    position: relative;
    margin: 0.35rem 0;
  }
  .band {
    position: absolute;
    left: 0.6rem;
    width: 6px;
    min-height: 1px;
    cursor: pointer;
  }
  .band:first-child {
    border-radius: 3px 3px 0 0;
  }
  .band:hover {
    left: calc(0.6rem - 2px);
    width: 10px;
    border-radius: 2px;
  }
  .tick {
    position: absolute;
    left: calc(0.6rem + 9px);
    width: 6px;
    height: 2px;
    margin-top: -1px;
    background: var(--ink-soft);
    border-radius: 1px;
    pointer-events: none;
  }
  .tick.here {
    width: 9px;
    background: var(--gold);
  }
  .match-dot {
    position: absolute;
    left: 0;
    width: 7px;
    height: 7px;
    margin-top: -3.5px;
    padding: 0;
    background: var(--gold);
    border: 0;
    border-radius: 50%;
    cursor: pointer;
  }
  .match-dot.current,
  .match-dot:hover {
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--gold) 35%, transparent);
  }
  .notch {
    position: absolute;
    left: calc(0.6rem - 7px);
    width: 20px;
    height: 3px;
    margin-top: -1.5px;
    background: var(--ink);
    border-radius: 2px;
    /* A wider invisible edge makes the thin notch easy to point at. */
    border: 4px solid transparent;
    border-width: 4px 0;
    background-clip: padding-box;
    box-sizing: content-box;
    transform: translateY(-4px);
  }
  .tip {
    position: absolute;
    right: calc(100% + 0.5rem);
    z-index: 5;
    display: grid;
    gap: 0.15rem;
    width: 15rem;
    padding: 0.5rem 0.65rem;
    transform: translateY(-50%);
    font-size: 0.88rem;
    line-height: 1.35;
    color: var(--surface);
    background: var(--ink);
    border-radius: 4px;
    box-shadow: 0 4px 12px var(--shadow);
    pointer-events: none;
  }
  .tip-head {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    font-family: var(--font-display);
    font-size: 0.78rem;
    font-weight: 600;
    letter-spacing: 0.04em;
  }
  .tip-head span:last-child {
    font-family: var(--font-mono);
    font-weight: 400;
    opacity: 0.8;
  }
  .tip-detail {
    opacity: 0.85;
  }
  .tip-text mark {
    padding: 0 1px;
    color: var(--ink);
    background: var(--gold);
    border-radius: 2px;
  }
  .markers {
    position: relative;
    min-height: 0;
    margin: 0;
    padding: 0 0.2rem 0 0;
    overflow-y: auto;
    list-style: none;
    overscroll-behavior: contain;
    mask-image: linear-gradient(#000 calc(100% - 2.5rem), transparent);
  }
  .markers li:last-child {
    padding-bottom: 2rem;
  }
  .markers a {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin-bottom: 0.2rem;
    padding: 0.35rem 0.5rem;
    color: var(--ink);
    text-decoration: none;
    border-radius: 4px;
  }
  .markers a:hover {
    background: var(--surface-sunken);
  }
  .markers a.here {
    background: color-mix(in srgb, var(--gold) 18%, transparent);
    box-shadow: inset 3px 0 0 var(--gold);
  }
  .marker-meta {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
  }
  .marker-kind {
    font-family: var(--font-display);
    font-size: 0.72rem;
    letter-spacing: 0.06em;
    color: var(--ink-soft);
  }
  .marker-label {
    display: -webkit-box;
    overflow: hidden;
    font-size: 0.95rem;
    line-height: 1.3;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
  }
  .timeline-empty {
    margin: 0;
    font-size: 0.82rem;
    line-height: 1.4;
    color: var(--ink-soft);
  }
  .retry {
    margin-left: 0.4rem;
    font: inherit;
    color: var(--link);
    background: none;
    border: 0;
    text-decoration: underline;
    cursor: pointer;
  }
  @container (max-width: 640px) {
    .transcript-header {
      padding: 0.9rem 1rem 0.5rem;
    }
    .speaker-key {
      padding: 0 1rem 0.7rem;
    }
    .find {
      padding: 0.5rem 1rem;
    }
    .find-hint {
      display: none;
    }
    .loading {
      margin: 0 0.9rem;
    }
    .transcript-list {
      padding: 0.25rem 0.9rem 0.9rem;
    }
    .turn {
      grid-template-columns: 4.6rem minmax(0, 1fr);
      grid-template-areas:
        "when who"
        "when text";
      gap: 0.15rem 0.6rem;
    }
    .turn.dm {
      grid-template-columns: 4.6rem minmax(0, 1fr);
      grid-template-areas: "when text";
    }
    .turn.with-moment {
      grid-template-areas:
        "moment moment"
        "when who"
        "when text";
    }
    .turn.dm.with-moment {
      grid-template-areas:
        "moment moment"
        "when text";
    }
    .who {
      flex-direction: row;
      flex-wrap: wrap;
      align-items: baseline;
      gap: 0.4rem;
    }
    .listening {
      padding-left: 1rem;
    }
  }
</style>
