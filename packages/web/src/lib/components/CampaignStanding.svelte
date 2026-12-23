<script lang="ts">
  import { plural, type CampaignStanding } from "$lib/billing";

  let { standing, campaignId }: { standing: CampaignStanding; campaignId: string } = $props();
  const dmName = $derived(standing.dmName ?? "the DM");
</script>

{#if standing.pausedFor}
  <section class="standing paused" aria-label="Recording paused">
    <h2>Libby has paused recording here</h2>
    {#if standing.isDm && standing.pausedFor === "trial_used"}
      <p>
        You've used your {plural(standing.trialLimit, "free session")}, so Libby is holding off on new
        recordings and uploads. Everything she wrote down stays on the shelf for you and your players.
        Subscribe and she'll be back at the table for your next session.
      </p>
    {:else if standing.isDm}
      <p>
        {#if standing.pausedFor === "subscription_ended"}
          Your subscription has ended,
        {:else if standing.pausedFor === "credit_ended"}
          Your credit has run out,
        {:else}
          You don't have a subscription,
        {/if}
        so Libby is holding off on new recordings, uploads and questions.
        Every session, recap and world page is still here for you and your players, and nothing will be
        deleted. {standing.pausedFor === "subscription_ended" ? "Renew" : "Subscribe"} and she'll pick up right where you left off.
      </p>
    {:else}
      <p>
        Libby is holding off on new recordings until {dmName}
        {standing.pausedFor === "subscription_ended" ? "renews their subscription" : "subscribes"}. Every session,
        recap and world page stays right here, and nothing will be deleted.
      </p>
    {/if}
    <div class="actions">
      {#if standing.isDm && standing.billingEnabled}
        <a class="btn" href="/run-a-game">
          {standing.pausedFor === "subscription_ended" ? "Renew" : "Subscribe"}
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
  .standing {
    margin: 1rem 0;
    border-radius: 6px;
    padding: 0.75rem 1rem;
    border: 1px solid var(--edge);
  }
  .standing p {
    margin: 0.25rem 0;
  }
  .paused {
    background: var(--warn-soft);
    border-color: var(--warn);
  }
  .paused h2 {
    margin: 0 0 0.25rem;
    font-size: 1.1rem;
    color: var(--warn);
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
