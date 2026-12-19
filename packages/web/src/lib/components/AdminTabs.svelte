<script lang="ts">
  import { page } from "$app/state";

  // The admin area's sections, under the breadcrumbs. Failures carries the
  // count of failures no admin has handled yet, from the root layout.
  let { current }: { current: "members" | "failures" | "ai" } = $props();
  const openFailures = $derived((page.data.openFailures as number | undefined) ?? 0);
</script>

<nav class="admin-tabs" aria-label="Admin sections">
  <a href="/admin" aria-current={current === "members" ? "page" : undefined}>Members</a>
  <a href="/admin/failures" aria-current={current === "failures" ? "page" : undefined}
    >Failures{#if openFailures > 0}<span class="count"
        ><span class="visually-hidden">, </span>{openFailures}<span class="visually-hidden">
          unhandled</span
        ></span
      >{/if}</a
  >
  <a href="/admin/ai" aria-current={current === "ai" ? "page" : undefined}>AI providers</a>
</nav>

<style>
  .admin-tabs {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin: 0 0 1.25rem;
    border-bottom: 1px solid var(--edge);
  }
  a {
    padding: 0.5rem 1rem;
    font-family: var(--font-display);
    font-size: 1rem;
    color: var(--ink-soft);
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    text-decoration: none;
  }
  a:hover {
    color: var(--ink);
  }
  a[aria-current="page"] {
    color: var(--gold);
    border-bottom-color: var(--gold);
  }
  .count {
    display: inline-block;
    min-width: 1.4em;
    margin-left: 0.45em;
    padding: 0 0.4em;
    border-radius: 999px;
    background: var(--accent);
    color: #fbf4e3;
    font-family: var(--font-body);
    font-size: 0.8rem;
    font-weight: 600;
    line-height: 1.45;
    text-align: center;
    vertical-align: 0.12em;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
