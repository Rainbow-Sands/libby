<script lang="ts">
  import type { SessionLedger } from "@rainbot/db";
  import { worldPageHref, type WorldLinkPage, type WorldLinks } from "$lib/world";
  import GmNotes from "./GmNotes.svelte";

  // The Detailed Record tab: the session ledger the worker writes for every
  // session, shown as written. Names link to the world as of this session.
  let { ledger, world = null }: { ledger: SessionLedger; world?: WorldLinks | null } = $props();

  const KIND_LABELS = {
    character: "Character",
    npc: "NPC",
    location: "Place",
    faction: "Faction",
    item: "Item",
    other: "Other",
  } as const;

  const STATUS_LABELS = { new: "New", advanced: "Advanced", resolved: "Resolved" } as const;

  const byName = $derived.by(() => {
    const pages = new Map<string, WorldLinkPage>();
    for (const page of world?.pages ?? []) {
      for (const name of [page.name, ...page.names]) {
        const key = name.trim().toLocaleLowerCase();
        if (key && !pages.has(key)) pages.set(key, page);
      }
    }
    return pages;
  });

  // The page an entity is, by its canonical name first, then how it was heard.
  function pageFor(...names: string[]): WorldLinkPage | undefined {
    for (const name of names) {
      const page = byName.get(name.trim().toLocaleLowerCase());
      if (page) return page;
    }
    return undefined;
  }

  // "h:mm:ss" from the transcript's elapsed-time markers. The transcript tab
  // scrolls to the turn nearest this offset.
  function elapsedSeconds(at: string | null): number | null {
    const match = at ? /^(\d+):([0-5]\d):([0-5]\d)$/.exec(at) : null;
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
</script>

{#snippet cite(at: string | null)}
  {@const seconds = elapsedSeconds(at)}
  {#if seconds !== null}
    <a class="ts" href="?tab=transcript#at-{seconds}" title="Open the transcript here">{at}</a>
  {/if}
{/snippet}

{#snippet named(name: string)}
  {@const page = world ? pageFor(name) : undefined}
  {#if page && world}
    <a href={worldPageHref(world.campaignId, page.slug, world.asOf)}>{name}</a>
  {:else}
    {name}
  {/if}
{/snippet}

<div class="record with-rail">
  <div class="main">
    {#if ledger.leftOff}
      <section class="box left-off">
        <h3>Where we left off</h3>
        <p>{ledger.leftOff}</p>
      </section>
    {/if}

    {#if ledger.events.length}
      <section class="rsec">
        <h3>What happened</h3>
        <ol class="events">
          {#each ledger.events as event, index (index)}
            <li>
              <span class="when">{@render cite(event.at)}</span>
              <span>{event.summary}</span>
            </li>
          {/each}
        </ol>
      </section>
    {/if}

    {#if ledger.entities.length}
      <section class="rsec">
        <h3>People, places &amp; things</h3>
        <div class="table-wrap">
          <table class="entities">
            <thead>
              <tr><th>Name</th><th>Kind</th><th>This session</th></tr>
            </thead>
            <tbody>
              {#each ledger.entities as entity, index (index)}
                {@const page = world ? pageFor(entity.name, ...entity.heardAs) : undefined}
                {@const heard = entity.heardAs.filter(
                  (name) => name.toLocaleLowerCase() !== entity.name.toLocaleLowerCase(),
                )}
                <tr>
                  <td>
                    <strong>
                      {#if page && world}
                        <a href={worldPageHref(world.campaignId, page.slug, world.asOf)}
                          >{entity.name}</a
                        >
                      {:else}
                        {entity.name}
                      {/if}
                    </strong>
                    {#if entity.firstSeenThisSession}<span class="new">New</span>{/if}
                    {#if heard.length}
                      <span class="heard">also heard as {heard.map((n) => `“${n}”`).join(", ")}</span>
                    {/if}
                  </td>
                  <td class="kind">{KIND_LABELS[entity.kind]}</td>
                  <td>{entity.note} {@render cite(entity.at)}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      </section>
    {/if}

    {#if ledger.quotes.length}
      <section class="rsec">
        <h3>Said at the table</h3>
        <div class="quotes">
          {#each ledger.quotes as quote, index (index)}
            <blockquote>
              <p>“{quote.text}”</p>
              <cite>{quote.speaker} · {quote.context} {@render cite(quote.at)}</cite>
            </blockquote>
          {/each}
        </div>
      </section>
    {/if}
  </div>

  <aside class="rail" aria-label="Threads, loot and rulings">
    {#if ledger.threads.length}
      <section class="box">
        <h3>Threads touched</h3>
        <ul class="threads">
          {#each ledger.threads as thread, index (index)}
            <li>
              <span class="pill status-{thread.status}">{STATUS_LABELS[thread.status]}</span>
              <span><strong>{@render named(thread.title)}</strong> {@render cite(thread.at)}</span>
              <p class="why">{thread.note}</p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if ledger.loot.length}
      <section class="box">
        <h3>Loot</h3>
        <ul class="threads">
          {#each ledger.loot as item, index (index)}
            <li>
              <span
                ><strong>{@render named(item.item)}</strong>
                <span class="muted"
                  >→ {#if item.holder}{@render named(item.holder)}{:else}unclear{/if}</span
                ></span
              >
              <p class="why">{item.note} {@render cite(item.at)}</p>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    {#if ledger.rulings.length}
      <section class="box">
        <h3>Rulings</h3>
        <ul class="bullets">
          {#each ledger.rulings as ruling, index (index)}
            <li>{ruling.ruling} {@render cite(ruling.at)}</li>
          {/each}
        </ul>
      </section>
    {/if}

    <!-- Ledgers written before GM notes have none. -->
    <GmNotes notes={ledger.gmNotes ?? []} />

    {#if ledger.uncertainties.length}
      <section class="box misheard">
        <h3>Possibly misheard</h3>
        <ul class="bullets">
          {#each ledger.uncertainties as note, index (index)}
            <li>{note}</li>
          {/each}
        </ul>
      </section>
    {/if}
  </aside>
</div>

<style>
  .main {
    display: grid;
    gap: 1.25rem;
    min-width: 0;
  }
  .rsec {
    display: grid;
    gap: 0.55rem;
  }
  .rsec + .rsec {
    padding-top: 1rem;
    border-top: 1px solid var(--edge);
  }
  h3 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 1.15rem;
    color: var(--gold);
  }
  .rail h3 {
    font-size: 1rem;
  }
  p {
    margin: 0;
  }
  .left-off p {
    font-style: italic;
    line-height: 1.6;
  }
  .ts {
    padding: 0 0.35em;
    font-family: var(--font-mono);
    font-size: 0.72rem;
    font-style: normal;
    white-space: nowrap;
    color: var(--ink-soft);
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 3px;
  }
  .ts:hover {
    color: var(--link-hover);
    text-decoration: none;
  }
  .events {
    display: grid;
    margin: 0;
    padding: 0 0 0 0.9rem;
    list-style: none;
    border-left: 2px solid var(--edge);
  }
  .events li {
    display: grid;
    grid-template-columns: 4.5rem minmax(0, 1fr);
    gap: 0.6rem;
    padding: 0.35rem 0;
    line-height: 1.55;
  }
  .when {
    padding-top: 0.2em;
  }
  .table-wrap {
    overflow-x: auto;
  }
  .entities {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.98rem;
  }
  .entities th {
    padding: 0.35rem 0.6rem;
    font-family: var(--font-display);
    font-size: 0.7rem;
    font-weight: 400;
    letter-spacing: 0.08em;
    text-align: left;
    text-transform: uppercase;
    color: var(--ink-soft);
    border-bottom: 1px solid var(--edge);
  }
  .entities td {
    padding: 0.45rem 0.6rem;
    line-height: 1.45;
    vertical-align: top;
    border-bottom: 1px solid color-mix(in srgb, var(--edge) 68%, transparent);
  }
  .entities tr:last-child td {
    border-bottom: 0;
  }
  .entities strong {
    color: var(--accent);
  }
  .kind {
    white-space: nowrap;
    color: var(--ink-soft);
  }
  .heard {
    display: block;
    font-size: 0.85rem;
    color: var(--ink-soft);
  }
  .new {
    margin-left: 0.35rem;
    padding: 0.1em 0.55em;
    font-family: var(--font-display);
    font-size: 0.6rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    white-space: nowrap;
    color: var(--ok);
    background: var(--ok-soft);
    border-radius: 999px;
  }
  .quotes {
    display: grid;
    gap: 0.75rem;
  }
  blockquote {
    display: grid;
    gap: 0.2rem;
    margin: 0;
    padding-left: 0.9rem;
    border-left: 3px solid var(--gold);
  }
  blockquote p {
    font-style: italic;
  }
  cite {
    font-size: 0.92rem;
    font-style: normal;
    color: var(--ink-soft);
  }
  .threads,
  .bullets {
    display: grid;
    gap: 0.8rem;
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .threads li {
    display: grid;
    gap: 0.15rem;
    justify-items: start;
    line-height: 1.4;
  }
  .threads strong {
    color: var(--accent);
  }
  .why {
    font-size: 0.92rem;
    color: var(--ink-soft);
  }
  .muted {
    color: var(--ink-soft);
  }
  .bullets {
    gap: 0.35rem;
    padding-left: 1.2em;
    list-style: disc;
    font-size: 0.95rem;
    line-height: 1.45;
  }
  .pill {
    padding: 0.15em 0.6em;
    font-family: var(--font-display);
    font-size: 0.66rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    white-space: nowrap;
    border-radius: 999px;
  }
  .status-new {
    color: var(--warn);
    background: var(--warn-soft);
  }
  .status-advanced {
    color: var(--info);
    background: var(--info-soft);
  }
  .status-resolved {
    color: var(--ok);
    background: var(--ok-soft);
  }
  .misheard {
    background: var(--warn-soft);
  }
  .misheard h3 {
    color: var(--warn);
  }
  @container (max-width: 520px) {
    .events li {
      grid-template-columns: minmax(0, 1fr);
      gap: 0.1rem;
    }
  }
</style>
