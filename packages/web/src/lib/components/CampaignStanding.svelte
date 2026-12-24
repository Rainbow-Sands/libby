<script lang="ts">
  import { keepsFor } from "$lib/audio-kept";
  import { plural, untilYou, whyWaiting, type CampaignStanding } from "$lib/billing";

  let {
    standing,
    campaignId,
    keepDays = null,
  }: { standing: CampaignStanding; campaignId: string; keepDays?: number | null } = $props();
  // What becomes of the audio meanwhile, and what is written up once it can be.
  const audio = $derived(keepDays === null ? "keeps the audio safe" : `keeps the audio for ${keepsFor(keepDays)}`);
  const writesUp = $derived(
    keepDays === null
      ? "every session that's waiting, oldest first"
      : "the waiting sessions she still has the audio of, oldest first",
  );
  const dmName = $derived(standing.dmName ?? "the DM");
  const why = $derived(
    standing.dmPausedFor && whyWaiting(standing.dmPausedFor, standing.trialLimit),
  );
</script>

{#if standing.pausedFor}
  <section class="standing waiting" aria-label="Recaps waiting">
    <h2>Libby still records, but new recaps will wait</h2>
    {#if standing.dmPausedFor}
      <p>
        {#if why}{why}.{/if} Libby still records your sessions, takes
        uploads and {audio}. New recaps, world pages and answers wait until you {untilYou(
          standing.dmPausedFor,
        )}. Then she writes up {writesUp}.
      </p>
    {:else}
      <p>
        Libby still records your sessions, takes uploads and {audio}. New recaps, world pages
        and answers wait until {dmName}
        {standing.pausedFor.action === "renew" ? "renews their subscription" : "subscribes"}. Then she
        writes up {writesUp}.
      </p>
    {/if}
    <div class="actions">
      {#if standing.isDm && standing.billingEnabled}
        <a class="btn" href="/run-a-game">
          {standing.pausedFor.action === "renew" ? "Renew" : "Subscribe"}
        </a>
      {/if}
      {#if standing.canSponsor}
        <a class="btn" href="/campaigns/{campaignId}/sponsor">Sponsor {dmName}'s table</a>
      {/if}
    </div>
  </section>
{:else if standing.onTrial}
  <section class="standing trial" aria-label="Free trial">
    {#if standing.isDm}
      <p>
        Libby is recording on trial: <strong
          >{standing.trialRemaining} of {standing.trialLimit} free sessions left</strong
        >, across all the campaigns you run.
        {#if standing.billingEnabled}<a href="/run-a-game">Subscribe</a> any time and she won't miss a beat.{/if}
      </p>
    {:else}
      <p>
        This campaign is on Libby's trial: <strong>{plural(standing.trialRemaining, "free session")} left</strong
        >.
        {#if standing.canSponsor}
          <a href="/campaigns/{campaignId}/sponsor">Sponsor {dmName}'s table</a> to keep it going.
        {/if}
      </p>
    {/if}
  </section>
{:else if standing.canSponsor}
  <p class="chip-in">
    Enjoying the recaps? <a href="/campaigns/{campaignId}/sponsor">Chip in for {dmName}'s table</a>.
  </p>
{/if}

<style>
  /* The DM's name can be one long word. */
  .standing,
  .chip-in {
    overflow-wrap: anywhere;
  }
  .standing {
    margin: 1rem 0;
    border-radius: 6px;
    padding: 0.75rem 1rem;
    border: 1px solid var(--edge);
  }
  .standing p {
    margin: 0.25rem 0;
  }
  .waiting {
    background: var(--surface-sunken);
    border-left: 4px solid var(--accent);
  }
  .waiting h2 {
    margin: 0 0 0.25rem;
    font-size: 1.1rem;
  }
  .trial {
    background: var(--recap-soft);
    color: var(--recap);
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    margin-top: 0.6rem;
  }
  .actions:empty {
    display: none;
  }
  .chip-in {
    color: var(--ink-soft);
    font-size: 0.95rem;
  }
</style>
