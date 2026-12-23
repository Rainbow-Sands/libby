<script lang="ts">
  import type { GmNote } from "@rainbot/db";

  // What the GM said out of character that the characters don't know, kept
  // apart from the story under a label, in the recap and the Detailed Record.
  // The players heard it in the call, so every member sees it. The wording
  // matches GM_NOTES_HEADING and GM_NOTES_LABEL in @rainbot/db.
  let { notes }: { notes: GmNote[] } = $props();

  function elapsedSeconds(at: string | null): number | null {
    const match = at ? /^(\d+):([0-5]\d):([0-5]\d)$/.exec(at) : null;
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
</script>

{#if notes.length}
  <section class="box gm-notes" aria-label="GM's notes, out of character">
    <h3>GM's notes</h3>
    <p class="label">Said out of character at the table. The characters don't know this yet.</p>
    <ul>
      {#each notes as note, index (index)}
        {@const seconds = elapsedSeconds(note.at)}
        <li>
          <span class="tag">GM's note</span>
          {note.text}
          {#if seconds !== null}
            <a class="ts" href="?tab=transcript#at-{seconds}" title="Open the transcript here"
              >{note.at}</a
            >
          {/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  .gm-notes {
    background: var(--info-soft);
    border-style: dashed;
  }
  h3 {
    margin: 0;
    font-family: var(--font-display);
    font-size: 1rem;
    color: var(--info);
  }
  .label {
    margin: 0;
    font-size: 0.9rem;
    font-style: italic;
    color: var(--ink-soft);
  }
  ul {
    display: grid;
    gap: 0.45rem;
    margin: 0;
    padding: 0;
    list-style: none;
    line-height: 1.5;
  }
  .tag {
    margin-right: 0.3rem;
    padding: 0.05rem 0.45rem;
    font-size: 0.72rem;
    font-weight: 700;
    letter-spacing: 0.03em;
    text-transform: uppercase;
    color: var(--info);
    border: 1px solid var(--info);
    border-radius: 999px;
  }
  .ts {
    padding: 0 0.35em;
    font-family: var(--font-mono);
    font-size: 0.72rem;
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
</style>
