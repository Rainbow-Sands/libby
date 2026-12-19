<script lang="ts">
  import type { EmptyWorldNote, EmptyWorldPart } from "$lib/server/world-empty";

  // What an empty world says (emptyWorldNote), on the world index and the
  // campaign page's World card, so both say the same thing.
  let { note, campaignId }: { note: EmptyWorldNote; campaignId: string } = $props();
</script>

{#snippet parts(line: EmptyWorldPart[])}
  {#each line as part, index (index)}{#if typeof part === "string"}{part}{:else if "href" in part}<a
        href={part.href}>{part.label}</a
      >{:else}<a
        href="/campaigns/{campaignId}/sessions/{part.sessionId}{part.tab ? `?tab=${part.tab}` : ''}"
        >{part.label}</a
      >{/if}{/each}
{/snippet}

{#each note.lines as line, index (index)}
  <p class="empty">{@render parts(line)}</p>
{/each}
{#if note.adminLine}
  <p class="empty admin">{@render parts(note.adminLine)}</p>
{/if}

<style>
  .empty.admin {
    font-size: 0.92rem;
    color: var(--ink-soft);
  }
</style>
