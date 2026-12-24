<script lang="ts">
  import type { PageData } from "./$types";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import WithNames from "$lib/components/WithNames.svelte";
  import WorldAvatar from "$lib/components/WorldAvatar.svelte";
  import WorldEmptyNote from "$lib/components/WorldEmptyNote.svelte";
  import CampaignStanding from "$lib/components/CampaignStanding.svelte";
  import { avatarHref, worldPageHref } from "$lib/world";
  import {
    STALLED_SUMMARY,
    WORLD_STALLED_SUMMARY,
    isBillingWait,
    sessionState,
    SILENT_SUMMARY,
    VOICE_LOST_SUMMARY,
    sessionTitle,
    sessionWaitSummary,
  } from "$lib/sessions";
  import { page } from "$app/state";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate } from "$lib/dates";
  import { readerTimeZone } from "$lib/reader-time.svelte";

  let { data }: { data: PageData } = $props();

  const dm = $derived(data.campaign.members.find((m) => m.role === "dm"));
  const players = $derived(data.campaign.members.filter((m) => m.role !== "dm"));
  const setupSteps = $derived([
    { done: players.length > 0, key: "invite" },
    { done: data.campaign.linked, key: "link" },
    { done: data.recorded, key: "record" },
  ]);
  const tiles = $derived(
    [
      { label: "Characters", count: data.world.counts.character ?? 0, kind: "character" },
      { label: "NPCs", count: data.world.counts.npc ?? 0, kind: "npc" },
      { label: "Places", count: data.world.counts.location ?? 0, kind: "location" },
      { label: "Open quests", count: data.world.openQuests, kind: "quest" },
      { label: "Items", count: data.world.counts.item ?? 0, kind: "item" },
      { label: "Factions", count: data.world.counts.faction ?? 0, kind: "faction" },
    ].filter((tile) => tile.count > 0),
  );

  // The newest sessions show first; the rest wait behind "Show all".
  const RECENT_SESSIONS = 12;
  let showAll = $state(false);
  const sessions = $derived(
    data.campaign.sessions.map((session, index) => ({
      ...session,
      number: data.campaign.sessions.length - index,
    })),
  );
  const shownSessions = $derived(showAll ? sessions : sessions.slice(0, RECENT_SESSIONS));
  const firstSession = $derived(data.campaign.sessions.at(-1));
  const sessionsSince = $derived(
    firstSession
      ? `${sessions.length} ${sessions.length === 1 ? "session" : "sessions"} since ${formatDate(firstSession.startedAt, "monthYear", readerTimeZone())}`
      : "",
  );

</script>

<svelte:head><title>{data.campaign.name}</title></svelte:head>

<div class="panel">
  <p class="eyebrow">Campaign</p>
  <h1>{data.campaign.name}</h1>
  {#if dm || firstSession}
    <p class="byline">
      {#if dm}Run by <span>{dm.username}</span>{/if}
      {#if dm && firstSession}·{/if}
      {#if firstSession}{sessionsSince}{/if}
    </p>
  {/if}
  <TaperedRule />
  {#if data.campaign.description}
    <p>{data.campaign.description}</p>
  {/if}

  {#if data.standing}<CampaignStanding standing={data.standing} campaignId={data.campaign.id} keepDays={data.audioKeepDays} />{/if}

  {#if data.botInviteUrl}
    <section class="get-started" aria-labelledby="get-started-heading">
      <h2 id="get-started-heading">Get started</h2>
      <ol>
        {#each setupSteps as step (step.key)}
          <li class:done={step.done}>
            <span class="check" aria-hidden="true">{step.done ? "✓" : ""}</span>
            <span>
              {#if step.done}<span class="visually-hidden">Done: </span>{/if}
              {#if step.key === "invite"}
                <strong>Invite your players.</strong>
                Share the join link from
                <a href="/campaigns/{data.campaign.id}/members">Members and invites</a>.
              {:else if step.key === "link"}
                <strong>Link a Discord server.</strong>
                Run <code>/link-campaign</code> in your server and pick {data.campaign.name}.
                Libby isn't in the server yet?
                <a href={data.botInviteUrl} target="_blank" rel="noopener">Add Libby to Discord</a>.
              {:else}
                <strong>Record a session.</strong>
                Join a voice channel and run <code>/start</code>. Libby records until you run
                <code>/stop</code> or everyone leaves, then writes the recap.
              {/if}
            </span>
          </li>
        {/each}
      </ol>
    </section>
  {/if}

  <div class="with-rail">
    <section class="sessions" aria-labelledby="sessions-heading">
      <div class="sessions-head">
        <h2 id="sessions-heading">
          Sessions{#if sessions.length}&nbsp;<span>{sessions.length}</span>{/if}
        </h2>
        {#if data.canIngest}
          <a class="btn quiet" href="/campaigns/{data.campaign.id}/ingest"
            ><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" /></svg>Upload a
            session</a
          >
        {/if}
      </div>
      {#if page.url.searchParams.has("deleted")}
        <p class="notice" role="status">
          {page.url.searchParams.get("deleted") === "world"
            ? "Libby deleted that session and put the world pages back as they were before it. Later sessions have each moved up one number."
            : "Libby deleted that session and its recording. Later sessions have each moved up one number."}
        </p>
      {/if}
      {#if sessions.length === 0}
        <p class="empty">No sessions recorded yet.</p>
      {:else}
        <ol>
          {#each shownSessions as session (session.id)}
            <!-- The same state the session page's pill and banner read. -->
            {@const state = sessionState(session)}
            <li>
              <a href="/campaigns/{data.campaign.id}/sessions/{session.id}">
                <span class="number">{session.number}</span>
                <span class="session-main">
                  <span class="session-title">{sessionTitle(session, readerTimeZone())}</span>
                  {#if state.phase === "failed"}
                    <!-- Why, in place of the "Libby couldn't finish" status word. -->
                    <span class="failure">{data.failures[session.id] ?? state.label}</span>
                  {:else if state.phase === "stalled"}
                    <!-- Libby stopped partway, as the session page says. -->
                    <span class="on-hold">{STALLED_SUMMARY}</span>
                  {:else if state.phase === "not_recording"}
                    <!-- Out of voice, as the session page says. -->
                    <span class="on-hold">{VOICE_LOST_SUMMARY}</span>
                  {:else if state.phase === "maybe_recording"}
                    <!-- Not heard from for a few minutes, as the session page says. -->
                    <span class="on-hold">{SILENT_SUMMARY}</span>
                  {:else if state.worldStallNotice}
                    <!-- Its world update stopped, as the session page says. -->
                    <span class="on-hold">{WORLD_STALLED_SUMMARY}</span>
                  {:else if session.waitingFor && (state.phase === "on_hold" || state.phase === "waiting" || state.holdNotice)}
                    <!-- On hold or waiting for a subscription, like the session page says. -->
                    <span class="on-hold" class:waiting={isBillingWait(session.waitingFor)}>{sessionWaitSummary(session.waitingFor, session.status, session.audioKept)}</span>
                  {/if}
                  {#if state.phase !== "failed" && data.silentRecordings[session.id]}
                    <span class="silent-files"><WithNames text={data.silentRecordings[session.id]!} /></span>
                  {/if}
                </span>
                <span class="session-meta">
                  {#if state.phase !== "done" && state.phase !== "failed"}
                    <span class="status" class:waiting={state.phase === "waiting"}>{state.label}</span>
                  {/if}
                  <span class="session-date"><LocalTime value={session.startedAt} format="date" /></span>
                </span>
              </a>
            </li>
          {/each}
        </ol>
        {#if !showAll && sessions.length > RECENT_SESSIONS}
          <button class="btn quiet show-all" type="button" onclick={() => (showAll = true)}
            >Show all {sessions.length} sessions</button
          >
        {/if}
      {/if}
    </section>

    <aside class="rail" aria-label="Campaign details">
      <section class="box">
        <h2>Party</h2>
        {#if players.length === 0}
          <p class="empty">No players yet.</p>
        {:else}
          <ul class="party">
            {#each players as player (player.id)}
              {@const page = data.characterPages[player.id]}
              <li>
                <WorldAvatar
                  src={avatarHref(data.campaign.id, page?.avatarId ?? null)}
                  name={player.characterName ?? player.username}
                  kind="character"
                  size="md"
                />
                <span class="who">
                  {#if page && player.characterName}
                    <a class="character" href={worldPageHref(data.campaign.id, page.slug)}
                      >{player.characterName}</a
                    >
                  {:else}
                    <span class="character">{player.characterName ?? player.username}</span>
                  {/if}
                  {#if player.characterName}<span class="muted">{player.username}</span>{/if}
                </span>
              </li>
            {/each}
          </ul>
        {/if}
      </section>

      <section class="box">
        <div class="box-head">
          <h2>World</h2>
          {#if data.world.total > 0}
            <a href="/campaigns/{data.campaign.id}/world">Explore →</a>
          {/if}
        </div>
        {#if data.world.empty}
          <div class="world-empty">
            <WorldEmptyNote note={data.world.empty} campaignId={data.campaign.id} />
          </div>
        {:else}
          <div class="world">
            {#each tiles as tile (tile.label)}
              <a class="tile" href="/campaigns/{data.campaign.id}/world?kind={tile.kind}">
                <b>{tile.count}</b><span>{tile.label}</span>
              </a>
            {/each}
          </div>
        {/if}
      </section>

      {#if data.canManage}
        <section class="box">
          <h2>Manage</h2>
          <ul class="manage">
            <li>
              <a href="/campaigns/{data.campaign.id}/members">Members and invites</a>
              <span class="muted">{data.campaign.members.length}</span>
            </li>
            <li><a href="/campaigns/{data.campaign.id}/schedule">Schedule and recaps</a></li>
            <li><a href="/campaigns/{data.campaign.id}/settings">Campaign settings</a></li>
          </ul>
        </section>
      {/if}
    </aside>
  </div>
</div>

<style>
  /* Names can be one long word, so they break rather than widen the page. */
  h1,
  .byline,
  .get-started li,
  .who {
    overflow-wrap: anywhere;
  }
  .get-started {
    margin: 1.25rem 0 1.5rem;
    padding: 1rem 1.25rem;
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-left: 4px solid var(--accent);
    border-radius: 6px;
  }
  .get-started h2 {
    margin-top: 0;
  }
  .get-started ol {
    display: grid;
    gap: 0.75rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .get-started li {
    display: grid;
    grid-template-columns: 1.6rem minmax(0, 1fr);
    gap: 0.6rem;
    align-items: start;
  }
  .get-started .check {
    display: grid;
    place-items: center;
    width: 1.6rem;
    height: 1.6rem;
    margin-top: 0.1rem;
    font-size: 0.9rem;
    color: var(--surface);
    border: 2px solid var(--field-edge);
    border-radius: 50%;
  }
  .get-started li.done .check {
    background: var(--ok);
    border-color: var(--ok);
  }
  .get-started li.done strong {
    text-decoration: line-through;
    color: var(--ink-soft);
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  .byline {
    margin: 0.2rem 0 0;
    color: var(--ink-soft);
  }
  .byline span {
    color: var(--ink);
  }
  h2 {
    margin: 0;
    font-size: 1rem;
  }
  h2 span {
    font-weight: 400;
    color: var(--ink-soft);
  }
  .sessions-head {
    display: flex;
    gap: 0.75rem;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 0.5rem;
  }
  .btn.quiet svg {
    width: 0.9rem;
    height: 0.9rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
  }
  .sessions ol {
    display: grid;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .sessions li a {
    display: grid;
    grid-template-columns: 2.5rem minmax(0, 1fr) auto auto;
    gap: 0.9rem;
    align-items: center;
    padding: 0.55rem 0.8rem;
    color: var(--ink);
    border: 1px solid transparent;
    border-radius: 6px;
  }
  .sessions li a:hover {
    color: var(--ink);
    text-decoration: none;
    background: var(--surface-sunken);
    border-color: var(--edge);
  }
  .notice {
    margin: 0 0 0.9rem;
    padding: 0.6rem 0.9rem;
    color: var(--ink);
    background: var(--ok-soft);
    border-radius: 8px;
  }
  .number {
    font-family: var(--font-display);
    font-variant-numeric: tabular-nums;
    text-align: right;
    color: var(--gold);
  }
  .session-main {
    display: grid;
    min-width: 0;
  }
  .session-title {
    overflow: hidden;
    font-family: var(--font-display);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .on-hold {
    font-size: 0.88rem;
    line-height: 1.35;
    color: var(--warn);
  }
  .on-hold.waiting,
  .status.waiting {
    color: var(--ink-soft);
  }
  .silent-files {
    font-size: 0.88rem;
    line-height: 1.35;
    overflow-wrap: anywhere;
    color: var(--ink-soft);
  }
  .failure {
    font-size: 0.88rem;
    line-height: 1.35;
    color: var(--accent-bright);
  }
  .session-meta {
    display: contents;
  }
  .session-date {
    grid-column: 4;
    font-size: 0.92rem;
    white-space: nowrap;
    color: var(--ink-soft);
  }
  .status {
    font-family: var(--font-display);
    font-size: 0.62rem;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    color: var(--warn);
    background: var(--warn-soft);
    white-space: nowrap;
    border-radius: 999px;
    padding: 0.12rem 0.55rem;
  }
  .show-all {
    margin-top: 0.6rem;
  }
  .party {
    display: grid;
    gap: 0.7rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .party li {
    display: flex;
    gap: 0.75rem;
    align-items: center;
  }
  .who {
    display: grid;
    min-width: 0;
    line-height: 1.3;
  }
  .who .muted {
    font-size: 0.92rem;
  }
  .character {
    font-weight: 600;
  }
  .box-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
  }
  .box-head a {
    font-size: 0.95rem;
  }
  .box .empty {
    margin: 0;
    font-size: 0.95rem;
  }
  .world-empty {
    display: grid;
    gap: 0.5rem;
  }
  .world-empty :global(.empty) {
    margin: 0;
    font-size: 0.95rem;
  }
  .manage {
    list-style: none;
    margin: 0;
    padding: 0;
    border: 1px solid var(--edge);
    border-radius: 4px;
    background: var(--surface);
  }
  .manage li {
    display: flex;
    justify-content: space-between;
    gap: 0.5rem;
    padding: 0.45rem 0.75rem;
    border-bottom: 1px solid var(--edge);
  }
  .manage li:last-child {
    border-bottom: 0;
  }
  .world {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.5rem;
  }
  .tile {
    display: grid;
    padding: 0.45rem 0.75rem;
    color: var(--ink);
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 6px;
  }
  .tile:hover {
    color: var(--ink);
    text-decoration: none;
    border-color: var(--gold);
  }
  .tile b {
    font-family: var(--font-display);
    font-size: 1.25rem;
    line-height: 1.3;
    color: var(--accent);
  }
  .tile span {
    font-size: 0.88rem;
    color: var(--ink-soft);
  }
  @container (max-width: 560px) {
    /* A long word may run into the panel's padding before it breaks. */
    h1 {
      margin-right: -0.9rem;
    }
    .sessions li a {
      grid-template-columns: 2rem minmax(0, 1fr);
      gap: 0.2rem 0.7rem;
      align-items: baseline;
    }
    .session-main {
      grid-column: 2 / -1;
    }
    .session-title {
      white-space: normal;
    }
    /* The status shares the date's line so it never squeezes the title. A long
       one gets a line of its own. */
    .session-meta {
      grid-column: 2;
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.2rem 0.7rem;
    }
    .status {
      order: 1;
    }
  }
</style>
