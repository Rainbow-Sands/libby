<script lang="ts">
  import type { Snippet } from "svelte";
  import type { LayoutData } from "./$types";
  import { page } from "$app/state";
  import { discordLoginHref } from "$lib/login";
  import AskLibby from "$lib/components/AskLibby.svelte";
  import { askLibby } from "$lib/ask-libby.svelte";
  import ThemeToggle from "$lib/components/ThemeToggle.svelte";
  import { onMount } from "svelte";
  import { setReaderTimeZone, useReaderTimeZone } from "$lib/reader-time.svelte";
  import "../app.css";

  let { data, children }: { data: LayoutData; children: Snippet } = $props();

  // Times render in the zone from the reader's tz cookie, or in UTC without
  // one, on the server and while hydrating; once mounted, in the browser's own
  // zone, which goes back into the cookie for the next page. Only the first
  // value matters: after that, the browser's zone wins.
  // svelte-ignore state_referenced_locally
  setReaderTimeZone(data.timeZone);
  onMount(useReaderTimeZone);

  // Ask Libby belongs to a campaign, so it appears on every page inside one.
  const campaignId = $derived(page.route.id?.startsWith("/campaigns/[id]") ? page.params.id : null);

  // The header stays on screen, so Ask Libby's pane and in-page jumps start
  // below it.
  // The border box, unrounded, so the pane lines up exactly with its edge.
  let headerBox = $state<ResizeObserverSize[]>();
  const headerHeight = $derived(headerBox?.[0]?.blockSize ?? 0);
  $effect(() => {
    document.documentElement.style.setProperty("--header-height", `${headerHeight}px`);
  });
</script>

<header bind:borderBoxSize={headerBox}>
  {#if data.devLogin}
    <p class="dev-marker">
      Dev sign-in is on: local development only.
      {#if page.url.pathname !== "/auth/dev"}
        <a href="/auth/dev?returnTo={encodeURIComponent(page.url.pathname + page.url.search)}"
          >{data.user ? "Sign in as someone else" : "Sign in"}</a
        >
      {/if}
    </p>
  {/if}
  <div class="bar">
    <a href="/" class="brand">Libby</a>
    <nav>
      {#if data.user && campaignId}
        <button
          class="ask"
          type="button"
          aria-expanded={askLibby.open}
          onclick={() => (askLibby.open = !askLibby.open)}><span class="label">Ask Libby</span></button
        >
      {/if}
      {#if data.isAdmin}
        <a
          class="navlink"
          href={data.openFailures > 0 ? "/admin/failures" : "/admin"}
          aria-label={data.openFailures > 0
            ? `Admin, ${data.openFailures} unhandled ${data.openFailures === 1 ? "failure" : "failures"}`
            : undefined}
          ><span class="label"
            >Admin{#if data.openFailures > 0}<span class="count" aria-hidden="true"
                >{data.openFailures}</span
              >{/if}</span
          ></a
        >
      {/if}
      {#if data.user && data.billingEnabled}
        <a class="navlink who" href="/account" title="Your account"
          ><span class="name">{data.user.username}</span><span class="short label">Account</span></a
        >
        <a class="navlink" href="/auth/logout" title="Signed in as {data.user.username}"
          ><span class="label">Log out</span></a
        >
      {:else if data.user}
        <span class="who plain">{data.user.username}</span>
        <a class="navlink" href="/auth/logout" title="Signed in as {data.user.username}"
          ><span class="label">Log out</span></a
        >
      {:else}
        <a class="navlink" href={discordLoginHref(page.url, { withHash: true })}
          ><span class="label">Log in</span></a
        >
      {/if}
      <ThemeToggle />
    </nav>
  </div>
</header>

<!-- The page column is a size container, so pages lay themselves out by the
     width they get, which shrinks while Ask Libby's pane is open beside them. -->
<div class="app">
<main class="column">
  {@render children()}
</main>
{#if data.user && campaignId}
  {#key campaignId}
    <AskLibby {campaignId} />
  {/key}
{/if}
</div>

<style>
  .app {
    display: flex;
    align-items: flex-start;
  }
  .column {
    flex: 1;
    min-width: 0;
    container-type: inline-size;
  }
  .ask {
    font: inherit;
    color: var(--surface);
    background: var(--accent);
    border: 1px solid var(--accent);
    border-radius: 4px;
    padding: 0 0.75rem;
    cursor: pointer;
  }
  .ask:hover {
    background: var(--accent-bright);
  }
  .ask[aria-expanded="true"] {
    box-shadow: 0 0 0 2px var(--gold);
  }
  .ask:focus-visible {
    outline: 2px solid var(--focus-ring);
    outline-offset: 2px;
  }
  header {
    position: sticky;
    top: 0;
    z-index: 40;
    background: var(--surface);
    border-bottom: 3px double var(--accent);
    box-shadow: 0 2px 10px var(--shadow);
  }
  /* Says loudly that /auth/dev is on, so nobody mistakes this for a real login. */
  .dev-marker {
    margin: 0;
    padding: 0.3rem 1rem;
    text-align: center;
    font-family: var(--font-display);
    font-size: 0.75rem;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--warn);
    background: var(--warn-soft);
    border-bottom: 1px solid var(--warn);
  }
  .dev-marker a {
    color: inherit;
    text-decoration: underline;
  }
  /* Lines up with main's content edges. */
  .bar {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1.5rem;
    align-items: center;
    justify-content: space-between;
    max-width: 1040px;
    margin: 0 auto;
    padding: 0.85rem 1.5rem;
  }
  .brand {
    font-family: var(--font-display);
    font-weight: 700;
    font-size: 1.4rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--accent);
  }
  .brand:hover {
    text-decoration: none;
    color: var(--accent-bright);
  }
  /* Wraps when its items don't fit beside the brand, so none leave the page. */
  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1.1rem;
    align-items: center;
    justify-content: flex-end;
  }
  .who {
    color: var(--ink-soft);
    font-style: italic;
  }
  a.who:hover {
    color: var(--link-hover);
  }
  .who .short {
    display: none;
    font-style: normal;
  }
  /* Taller to tap than its line, without making the row taller. */
  .navlink {
    padding-block: 0.25rem;
    margin-block: -0.25rem;
  }
  /* The small capitals go on a label inside each nav item, never on the item:
     the items then all have the body font's line, like the username, and the
     nav's centering puts all their text on one baseline. */
  .label {
    font-family: var(--font-display);
    font-size: 0.85rem;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }
  .count {
    display: inline-block;
    min-width: 1.35em;
    margin-left: 0.35em;
    padding: 0 0.35em;
    border-radius: 999px;
    background: var(--accent);
    color: #fbf4e3;
    font-family: var(--font-body);
    font-size: 0.8em;
    font-weight: 600;
    line-height: 1.35;
    letter-spacing: 0;
    text-align: center;
    vertical-align: 0.1em;
  }
  .navlink,
  .ask,
  .who {
    white-space: nowrap;
  }
  /* Phones: the nav stays beside the brand, "Account" in place of the username
     (Log out's tooltip names the account), and the same 16px gutter as main. */
  @media (max-width: 480px) {
    .bar {
      flex-wrap: nowrap;
      gap: 0.75rem;
      padding: 0.5rem 1rem;
    }
    .brand {
      font-size: 1.15rem;
    }
    nav {
      column-gap: 0.75rem;
    }
    .who .name,
    .who.plain {
      display: none;
    }
    .who .short {
      display: inline;
      color: var(--link);
    }
    .label {
      font-size: 0.75rem;
      letter-spacing: 0.03em;
    }
    .ask {
      padding-inline: 0.5rem;
    }
  }
  main {
    max-width: 1040px;
    margin: 0 auto;
    padding: 1.75rem 1.5rem 4rem;
  }
  @media (max-width: 480px) {
    main {
      padding-inline: 1rem;
    }
  }
</style>
