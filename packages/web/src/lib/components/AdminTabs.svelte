<script lang="ts">
  // The admin area's sections, under the breadcrumbs.
  let { current }: { current: "members" | "ai" } = $props();
</script>

<nav class="admin-tabs" aria-label="Admin sections">
  <a href="/admin" aria-current={current === "members" ? "page" : undefined}>Members</a>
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
</style>
