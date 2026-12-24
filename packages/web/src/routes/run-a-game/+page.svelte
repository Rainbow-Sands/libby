<script lang="ts">
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import { keepsFor } from "$lib/audio-kept";
  import { openCheckout } from "$lib/billing-checkout";
  import { discordLoginHref } from "$lib/login";
  import { TAX_NOTE, firstSessions, formatPrice, plural, startAgain, whyWaiting } from "$lib/billing";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
  const price = $derived(formatPrice(data.price));
  const keeps = $derived(
    data.audioKeepDays === null
      ? "keeps it safe"
      : `keeps the audio for ${keepsFor(data.audioKeepDays)}`,
  );
  // With a limit on audio, not everything she recorded has to be there still.
  const picksUp = $derived(
    data.audioKeepDays === null
      ? "and Libby picks up right where you left off; everything she recorded is still on the shelf."
      : `and Libby picks up right where you left off. ${
          data.hasShelf ? "Your recaps and world are still on the shelf, and she'll" : "She'll"
        } write up the waiting sessions she still has the audio of.`,
  );
  let opening = $state(false);
  let failed = $state(false);

  // The subscribe action hands back a checkout; Paddle's overlay takes the
  // payment, then the account page stores the subscription.
  $effect(() => {
    const checkout = form && "checkout" in form ? form.checkout : null;
    if (!checkout) return;
    opening = true;
    openCheckout(checkout, (transactionId) => {
      void goto(`/account?checkout=${encodeURIComponent(transactionId)}`);
    })
      .catch(() => (failed = true))
      .finally(() => (opening = false));
  });
</script>

<svelte:head><title>Run a game — Libby</title></svelte:head>

<div class="panel offer">
  <p class="eyebrow">Keeper of the Mirrorways</p>
  <h1>Run a game with Libby</h1>
  <TaperedRule />

  {#if failed}
    <p class="form-error" role="alert">
      Libby couldn't reach the payment desk. Check that nothing is blocking paddle.com and try again.
    </p>
  {:else if form && "message" in form}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  <p class="lede">
    Libby sits in on your sessions so you can run them. She joins your Discord voice channel,
    writes down every word, and shelves a recap and an updated world before your players have
    logged off.
  </p>

  <ul class="perks">
    <li><strong>Every session recorded</strong> and transcribed, with who said what.</li>
    <li><strong>Recaps</strong> with the epic moments, loose threads and loot.</li>
    <li><strong>A living world wiki</strong> of characters, places and quests.</li>
    <li><strong>Ask Libby</strong> anything about your campaign, mid-session or between.</li>
    <li><strong>Your players join free.</strong> Only the DM needs a subscription.</li>
  </ul>

  {#if data.hasDmAccess}
    <p>Your table is already open. Start a campaign whenever you're ready.</p>
    <div class="actions">
      <a class="btn" href="/campaigns/new">New campaign</a>
      <a class="btn quiet" href="/account">Your account</a>
    </div>
  {:else}
    <div class="price">
      {#if price}
        <p class="amount">{price}<span class="tax">, {TAX_NOTE}</span></p>
      {:else}
        <p>Libby couldn't load the price right now. Try again in a minute.</p>
      {/if}
      {#if data.refusal?.reason === "subscription_ended" || data.refusal?.reason === "credit_ended"}
        <p>
          Your Libby {data.refusal.reason === "credit_ended"
            ? "credit has run out"
            : "subscription has ended"}. {startAgain(data.refusal)} {picksUp}
        </p>
      {:else if data.refusal && data.refusal.reason !== "not_subscribed"}
        <p>
          {#if whyWaiting(data.refusal, data.trialLimit)}{whyWaiting(data.refusal, data.trialLimit)}.{/if}
          {startAgain(data.refusal)} {picksUp}
        </p>
      {:else if data.trialLimit > 0}
        {#if data.trialRemaining === data.trialLimit}
          <p>{firstSessions(data.trialLimit)} on Libby. No card needed to start.</p>
        {:else if data.trialRemaining > 0}
          <p>
            You have {plural(data.trialRemaining, "free session")} left. Subscribe any time and Libby
            won't miss a beat.
          </p>
        {:else}
          <p>
            You've used your {plural(data.trialLimit, "free session")}. Subscribe {picksUp}
          </p>
        {/if}
      {/if}
      <p class="muted small">
        {#if data.trialRemaining > 0}
          After your free sessions, Libby still records every session and {keeps}. New recaps,
          world pages and answers need a subscription.
        {:else}
          Libby records every session either way and {keeps}. The recaps, world and answers need
          a subscription.
        {/if}
      </p>
      <p class="muted small">Cancel any time from your account page. Libby never deletes your campaigns.</p>
    </div>

    {#if !data.user}
      <div class="actions">
        <a class="btn" href={discordLoginHref(page.url)}>Log in with Discord to start</a>
      </div>
    {:else}
      <div class="actions">
        {#if data.trialRemaining > 0}
          <a class="btn" href="/campaigns/new">Start a campaign free</a>
          <form method="POST" action="?/subscribe" use:enhance>
            <button type="submit" class="btn quiet" disabled={opening}>Subscribe now</button>
          </form>
        {:else}
          <form method="POST" action="?/subscribe" use:enhance>
            <button type="submit" class="btn" disabled={opening}>
              {data.refusal?.action === "renew" ? "Renew" : "Subscribe"}
            </button>
          </form>
          <a class="btn quiet" href="/campaigns/new">Set up a campaign first</a>
        {/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .offer {
    max-width: 44rem;
    margin: 0 auto;
  }
  .lede {
    font-size: 1.15rem;
  }
  .perks {
    display: grid;
    gap: 0.4rem;
    padding-left: 1.2rem;
    margin: 1rem 0 1.25rem;
  }
  .price {
    border-top: 1px solid var(--edge);
    padding-top: 1rem;
  }
  .price p {
    margin: 0.25rem 0;
  }
  .amount {
    font-family: var(--font-display);
    font-size: 1.5rem;
    line-height: 1.2;
    color: var(--accent);
  }
  .tax {
    font-family: var(--font-body);
    font-size: 1rem;
    color: var(--ink-soft);
  }
  .small {
    font-size: 0.9rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: center;
    margin-top: 1.25rem;
  }
  .actions form {
    margin: 0;
  }
</style>
