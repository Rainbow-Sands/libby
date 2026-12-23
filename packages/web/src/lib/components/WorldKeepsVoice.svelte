<script lang="ts">
  import { askLibby } from "$lib/ask-libby.svelte";

  // Leaving a voice out in Who's who changes no world page Libby already wrote.
  // With `voices`, how many were left out since, for the session's page;
  // without, for the voice being left out in Who's who.
  let { voices = null }: { voices?: number | null } = $props();
</script>

{#if voices === null}
  Libby has already added this session to the world, and leaving this voice out doesn't change that. Anything
  she used from it stays on the world pages.
{:else}
  Libby had already added this session to the world when {voices === 1
    ? "a voice was"
    : "some voices were"} left out in Who's who. Anything she used from {voices === 1 ? "it" : "them"} stays on
  the world pages.
{/if}
You can <button type="button" onclick={() => (askLibby.open = true)}>ask her to correct a page</button>, but epic
moments and later recaps may still include it.

<style>
  button {
    display: inline;
    padding: 0;
    font: inherit;
    text-align: inherit;
    color: var(--link);
    background: none;
    border: 0;
    cursor: pointer;
  }
  button:hover {
    color: var(--link-hover);
    text-decoration: underline;
  }
</style>
