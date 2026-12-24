<!-- A text with people's names marked by isolateName, each on its own as to the direction it
     is read in: a name written, or turned, from right to left doesn't turn the rest. -->
<script lang="ts">
  import { NAME_PATTERN } from "$lib/isolate-name";

  let { text }: { text: string } = $props();

  // Every second part is a name.
  const parts = $derived(text.split(NAME_PATTERN));
</script>

{#each parts as part, index (index)}{#if index % 2}<bdi>{part}</bdi>{:else}{part}{/if}{/each}
