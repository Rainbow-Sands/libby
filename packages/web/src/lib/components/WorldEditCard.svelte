<script lang="ts">
  import { goto, invalidateAll } from "$app/navigation";
  import { page } from "$app/state";
  import { undoAndRefresh } from "$lib/world-history";
  import { KIND_LABELS, worldPageHref } from "$lib/world";
  import { untrack } from "svelte";
  import { spellingPageCounts, type ProposalStatus, type ProposedWorldEdit } from "$lib/world-edit";
  import { initialCardState, type CardState } from "$lib/world-edit-card";

  // status is where a card restored from a saved conversation stands; a card
  // Libby just made has none and starts open.
  let {
    proposal,
    campaignId,
    status,
  }: { proposal: ProposedWorldEdit; campaignId: string; status?: ProposalStatus } = $props();

  let card = $state<CardState>(untrack(() => initialCardState(status)));
  let failure = $state<string | null>(null);

  const pageCount = $derived(proposal.pages.length + proposal.relinked.length);
  const changeCount = $derived(proposal.changes.length);
  const recapSessions = $derived([
    ...new Set(proposal.recaps.flatMap((group) => group.sessionIds)),
  ]);
  // A name fixed across many recaps shows its first few mentions.
  const RECAP_PREVIEW = 3;
  let expanded = $state<Record<number, boolean>>({});

  function session(id: string | null): string | null {
    const number = id ? proposal.sessionNumbers[id] : undefined;
    return number ? `Session ${number}` : null;
  }

  async function post(url: string, body?: unknown): Promise<Record<string, unknown>> {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new Error(typeof result.error === "string" ? result.error : "That didn't work. Try again.");
    }
    return result;
  }

  async function apply() {
    failure = null;
    card = { kind: "working" };
    try {
      const result = await post(`/campaigns/${campaignId}/world/edits`, {
        proposalId: proposal.proposalId,
      });
      card = {
        kind: "applied",
        editId: String(result.editId),
        report: typeof result.report === "string" ? result.report : null,
      };
      await invalidateAll();
    } catch (err) {
      failure = err instanceof Error ? err.message : String(err);
      card = { kind: "proposed" };
    }
  }

  async function undo(editId: string, report: string | null) {
    failure = null;
    card = { kind: "working" };
    // Leaves a page the undo deleted (a split's new page) for the one it came
    // from, as the page's own history does.
    const refused = await undoAndRefresh(campaignId, editId, page.url, { goto, invalidateAll });
    if (refused) {
      failure = refused;
      card = { kind: "applied", editId, report };
    } else {
      card = { kind: "undone" };
    }
  }

  function cancel() {
    card = { kind: "cancelled" };
    // Best effort: the proposal also expires on its own within a day.
    if (proposal.proposalId) {
      void fetch(`/campaigns/${campaignId}/world/edits/proposals/${proposal.proposalId}`, {
        method: "DELETE",
      }).catch(() => {});
    }
  }

  // A renamed page moves to its new address once the edit is applied, and back
  // when it's undone; the old one redirects either way.
  function currentSlug(touched: ProposedWorldEdit["pages"][number]): string {
    return card.kind === "applied" && touched.newSlug ? touched.newSlug : touched.slug;
  }

  const PILLS = { new: "New page", edited: "Edit", removed: "Removed" } as const;
</script>

{#if proposal.errors.length}
  <p class="problem">Libby's proposal didn't fit the world: {proposal.errors.join(" ")}</p>
{:else}
  <div class="proposal" class:settled={card.kind === "cancelled" || card.kind === "undone" || card.kind === "closed"}>
    <header>
      <h4>{changeCount} {changeCount === 1 ? "change" : "changes"}</h4>
      <span class="scope">
        {#if recapSessions.length === 1}
          {session(recapSessions[0])} recap{#if pageCount}&nbsp;·{/if}
        {:else if recapSessions.length}
          {recapSessions.length} recaps{#if pageCount}&nbsp;·{/if}
        {:else if session(proposal.fromSessionId)}
          Affects {session(proposal.fromSessionId)} onwards ·
        {/if}
        {#if pageCount || !recapSessions.length}
          {pageCount}
          {pageCount === 1 ? "page" : "pages"}
        {/if}
      </span>
    </header>

    {#each proposal.spelling ?? [] as fix, index (index)}
      <section class="change">
        <div class="change-head">
          <span class="pill spelling">Spelling</span>
          <span class="name">“{fix.wrong}” → “{fix.right}”</span>
        </div>
        <ul class="counts">
          {#each fix.renamed as rename (rename.from)}
            <li>Renames {rename.from}, keeping the old spelling as another name</li>
          {/each}
          {#each fix.merged as merge (merge.from)}
            <li>Keeps {merge.from} as another name of {merge.into}, which it merges into</li>
          {/each}
          {#if fix.pages}
            <li>{spellingPageCounts(fix)}</li>
          {/if}
          {#if fix.recapMentions || fix.titles}
            <li>
              {fix.recapMentions}
              {fix.recapMentions === 1 ? "mention" : "mentions"} in {fix.recapSessions}
              {fix.recapSessions === 1 ? "recap" : "recaps"}{#if fix.titles}, {fix.titles}
                {fix.titles === 1 ? "title" : "titles"}{/if}
            </li>
          {/if}
          {#if fix.moments}
            <li>{fix.moments} {fix.moments === 1 ? "epic moment" : "epic moments"} on pages</li>
          {/if}
          <li>Detailed Records and World changes show the new spelling</li>
        </ul>
        {#if fix.left.length}
          <p class="note">
            Still “{fix.wrong}”: {fix.left
              .map((entry) => `${entry.count} in ${entry.place}`)
              .join(", ")}.
          </p>
        {/if}
      </section>
    {/each}

    {#each proposal.recaps as group, groupIndex (groupIndex)}
      {@const shown =
        group.find !== null && !expanded[groupIndex] ? group.rows.slice(0, RECAP_PREVIEW) : group.rows}
      <section class="change">
        <div class="change-head">
          {#if group.find !== null}
            <span class="pill recap">Recaps</span>
            <span class="name">“{group.find}” → “{group.replace}”</span>
            <span class="kind">
              {group.rows.length}
              {group.rows.length === 1 ? "mention" : "mentions"} in {group.sessionIds.length}
              {group.sessionIds.length === 1 ? "session" : "sessions"}
            </span>
          {:else}
            <span class="pill recap">Recap</span>
            <a class="name" href="/campaigns/{campaignId}/sessions/{group.sessionIds[0]}">
              {session(group.sessionIds[0])}
            </a>
          {/if}
        </div>
        <dl class="diff">
          {#each shown as row, index (index)}
            <dt>
              {#if group.find !== null}
                <a href="/campaigns/{campaignId}/sessions/{row.sessionId}">{session(row.sessionId)}</a>
              {:else}
                {row.label}
              {/if}
            </dt>
            <dd>
              {#if group.find !== null}{row.label}:{" "}{/if}{row.before}<del>{row.removed}</del
              >{" "}<ins>{row.added}</ins>{row.after}
            </dd>
          {/each}
        </dl>
        {#if group.find !== null && group.rows.length > RECAP_PREVIEW}
          <button
            class="more"
            type="button"
            onclick={() => (expanded = { ...expanded, [groupIndex]: !expanded[groupIndex] })}
          >
            {expanded[groupIndex] ? "Show fewer" : `Show all ${group.rows.length} mentions`}
          </button>
        {/if}
      </section>
    {/each}

    {#each proposal.pages as page (page.slug)}
      <section class="change">
        <div class="change-head">
          <span class="pill {page.change}">{PILLS[page.change]}</span>
          {#if page.change === "removed"}
            <span class="name">{page.name}</span>
          {:else}
            <a class="name" href={worldPageHref(campaignId, currentSlug(page))}>{page.name}</a>
          {/if}
          <span class="kind">
            {KIND_LABELS[page.kind]}{#if page.change === "new" && session(page.fromSessionId)}
              · from {session(page.fromSessionId)}{/if}
          </span>
        </div>
        {#if page.slugTaken && page.newSlug}
          <p class="note">
            /world/{page.slugTaken} already belongs to another page, so this one moves to
            /world/{page.newSlug}. Its old address still leads here.
          </p>
        {/if}
        {#if page.change === "removed"}
          <p class="note">Folded into {page.mergedInto}. Its facts and names move there.</p>
        {:else if page.rows.length}
          <dl class="diff">
            {#each page.rows as row (row.label)}
              <dt>{row.label}</dt>
              <dd>
                {#each row.removed as value, index (index)}<del>{value}</del>{" "}{/each}
                {#each row.added as value, index (index)}<ins>{value}</ins>{" "}{/each}
              </dd>
            {/each}
          </dl>
        {:else}
          <p class="note">Only links and history change.</p>
        {/if}
      </section>
    {/each}

    {#if proposal.relinked.length}
      <section class="change">
        <div class="change-head">
          <span class="pill links">Links</span>
          <span class="name">
            {proposal.relinked.length}
            {proposal.relinked.length === 1 ? "other page" : "other pages"}
          </span>
        </div>
        <p class="note">{proposal.relinked.join(", ")} will link to the page that's kept.</p>
      </section>
    {/if}

    {#if proposal.remember}
      <section class="remember">
        <h5>Libby will remember</h5>
        <p>“{proposal.remember}”</p>
      </section>
    {/if}

    <footer role="status">
      {#if card.kind === "proposed"}
        <button class="primary" type="button" onclick={apply}>
          Apply {changeCount}
          {changeCount === 1 ? "change" : "changes"}
        </button>
        <button type="button" onclick={cancel}>Cancel</button>
        <span class="note">Nothing changes until you apply.</span>
      {:else if card.kind === "working"}
        <span class="note">Working…</span>
      {:else if card.kind === "applied"}
        {@const { editId, report } = card}
        <span class="done">Applied.</span>
        {#if editId}
          <button type="button" onclick={() => undo(editId, report)}>Undo</button>
        {/if}
      {:else if card.kind === "undone"}
        <span class="note">Undone. The world is back as it was.</span>
      {:else if card.kind === "closed"}
        <span class="note">This proposal was cancelled or has expired. Nothing was changed. Ask me again if it's still wrong.</span>
      {:else}
        <span class="note">Cancelled. Nothing was changed.</span>
      {/if}
    </footer>
    {#if card.kind === "applied" && card.report}
      <p class="report">{card.report}</p>
    {/if}
    {#if failure}
      <p class="problem">{failure}</p>
    {/if}
  </div>
{/if}

<style>
  .proposal {
    display: grid;
    border: 1px solid var(--edge);
    border-radius: 6px;
    background: var(--surface-sunken);
    font-size: 0.95rem;
  }
  .proposal.settled {
    opacity: 0.7;
  }
  header,
  .change,
  .remember,
  footer {
    padding: 0.6rem 0.85rem;
    border-bottom: 1px solid var(--edge);
  }
  header {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem 0.75rem;
    justify-content: space-between;
    align-items: baseline;
  }
  h4,
  h5 {
    margin: 0;
    font-family: var(--font-display);
    letter-spacing: 0.06em;
    text-transform: uppercase;
  }
  h4 {
    font-size: 0.85rem;
    color: var(--ink);
  }
  h5 {
    font-size: 0.72rem;
    color: var(--ink-soft);
  }
  .scope,
  .kind,
  .note {
    color: var(--ink-soft);
  }
  .kind {
    font-style: italic;
    font-size: 0.85rem;
  }
  .change {
    display: grid;
    gap: 0.4rem;
  }
  .change-head {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .name {
    font-weight: 600;
  }
  .pill {
    font-family: var(--font-display);
    font-size: 0.62rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    padding: 0.1rem 0.5rem;
    border-radius: 999px;
  }
  .pill.new {
    background: var(--ok-soft);
    color: var(--ok);
  }
  .pill.edited {
    background: var(--info-soft);
    color: var(--info);
  }
  .pill.removed {
    background: var(--warn-soft);
    color: var(--accent-bright);
  }
  .pill.recap {
    background: var(--recap-soft);
    color: var(--recap);
  }
  .pill.spelling {
    background: var(--ok-soft);
    color: var(--ok);
  }
  .counts {
    margin: 0;
    padding-left: 1.1rem;
    display: grid;
    gap: 0.15rem;
  }
  .report {
    margin: 0;
    padding: 0.6rem 0.85rem;
  }
  .pill.links {
    background: var(--warn-soft);
    color: var(--warn);
  }
  .diff {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    gap: 0.25rem 0.75rem;
    margin: 0;
  }
  .diff dt {
    color: var(--ink-soft);
  }
  .diff dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  del,
  ins {
    padding: 0 0.2rem;
    border-radius: 3px;
    text-decoration-thickness: 1px;
  }
  del {
    color: var(--accent-bright);
    background: var(--warn-soft);
  }
  ins {
    color: var(--ok);
    background: var(--ok-soft);
    text-decoration: none;
  }
  .remember p {
    margin: 0.2rem 0 0;
    font-style: italic;
  }
  footer {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
    border-bottom: 0;
  }
  .done {
    color: var(--ok);
  }
  button {
    padding: 0.35rem 0.85rem;
    font-family: var(--font-display);
    font-size: 0.78rem;
    letter-spacing: 0.05em;
    color: var(--ink);
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 4px;
    cursor: pointer;
  }
  button.more {
    justify-self: start;
    font-family: inherit;
    font-size: 0.9rem;
    letter-spacing: 0;
    color: var(--link);
    background: none;
  }
  button.primary {
    color: var(--surface);
    background: var(--accent);
    border-color: var(--accent);
  }
  button:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
  .problem {
    margin: 0;
    padding: 0.5rem 0.85rem;
    color: var(--accent-bright);
  }
  @container (max-width: 30rem) {
    .diff {
      grid-template-columns: minmax(0, 1fr);
    }
  }
</style>
