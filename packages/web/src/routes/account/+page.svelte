<script lang="ts">
  import { keepsFor } from "$lib/audio-kept";
  import { SUBSCRIPTION_LABELS, TAX_NOTE, formatDay, formatPrice, plural, whyWaiting } from "$lib/billing";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
  const account = $derived(data.account);
  // How long audio is kept ("30 days"), or null without a limit.
  const kept = $derived(data.audioKeepDays === null ? null : keepsFor(data.audioKeepDays));
  // Ends "Libby still records new sessions".
  function recapsWait(again: boolean): string {
    const subscribe = again ? "ubscribe again" : "ubscribe";
    return kept === null
      ? `. Their recaps wait until you s${subscribe}.`
      : ` and keeps the audio for ${kept}. S${subscribe} within ${kept} of a session and she'll write its recap too.`;
  }
  const now = Date.now();
  const creditLive = $derived(
    !!account.dmCreditUntil && new Date(account.dmCreditUntil).getTime() > now,
  );
  const subscribed = $derived(
    account.subscriptionStatus !== "none" && account.subscriptionStatus !== "canceled",
  );
  const renews = $derived(formatDay(account.subscriptionRenewsAt));
  const price = $derived(formatPrice(data.price));
</script>

<svelte:head><title>Your account — Libby</title></svelte:head>

<p class="eyebrow">Library card</p>
<h1>Your account</h1>
<TaperedRule />

{#if data.welcome}
  <p class="banner ok" role="status">
    Welcome to the reading room. Libby has your subscription on file;
    <a href="/campaigns/new">start a campaign</a> whenever you're ready.
  </p>
{:else if data.pending}
  <p class="banner" role="status">
    Libby is still waiting to hear back from the payment desk. This page catches up within a
    minute or two; refresh to check.
  </p>
{/if}

<section class="panel">
  <h2>Running games</h2>

  <p class="summary">
    {#if account.isAdmin}
      You're one of Libby's admins, so your table is always open.
    {:else if account.dmFreeAccessSince}
      Libby has given you free access to run games, with no end date.
    {:else if account.subscriptionStatus === "past_due"}
      Libby couldn't take your last payment. She'll keep trying for up to a week; update your card so
      your recaps keep coming.
    {:else if subscribed && account.subscriptionCancelsAtPeriodEnd}
      You're subscribed until {renews}. It won't renew. Libby will still record after that{kept === null
        ? ", but new recaps will wait until you subscribe again."
        : ` and keep the audio for ${kept}. Subscribe again within ${kept} of a session and she'll write its recap too.`}
    {:else if subscribed && creditLive}
      You're subscribed. Credit covers you until {formatDay(account.dmCreditUntil)}, and your next
      charge is on {renews}{price ? `: ${price}, ${TAX_NOTE}` : ""}.
    {:else if subscribed}
      You're subscribed{price ? ` at ${price}, ${TAX_NOTE}` : ""}. It renews on {renews}.
    {:else if creditLive}
      Credit covers you until {formatDay(account.dmCreditUntil)}.
    {:else if data.refusal?.reason === "subscription_ended"}
      Your subscription ended{renews ? ` on ${renews}` : ""}. Your campaigns are all still on the
      shelf, and Libby still records new sessions{recapsWait(true)}
    {:else if data.refusal?.reason === "credit_ended"}
      Your credit ran out on {formatDay(account.dmCreditUntil)}. Your campaigns are all still on the
      shelf, and Libby still records new sessions{recapsWait(data.refusal.action === "renew")}
    {:else if account.subscriptionStatus === "canceled"}
      Your subscription ended{renews ? ` on ${renews}` : ""}. You still have {plural(
        account.trial.remaining,
        "free session",
      )} left, so Libby can still write recaps. Renew any time and she won't miss a beat.
    {:else if account.trial.limit > 0 && account.trial.remaining > 0}
      You're on Libby's trial: {plural(account.trial.remaining, "free session")} left of {account
        .trial.limit}.
    {:else if account.trial.limit > 0 || data.refusal?.reason === "free_access_ended" || data.refusal?.reason === "credit_revoked"}
      {#if data.refusal && whyWaiting(data.refusal, account.trial.limit)}
        {whyWaiting(data.refusal, account.trial.limit)}.
      {/if}
      {#if kept === null}
        Libby still records new sessions; subscribe and she'll write up any that are waiting.
      {:else}
        Libby still records new sessions and keeps the audio for {kept}; subscribe and
        she'll write up the waiting ones she still has the audio of.
      {/if}
    {:else}
      You're a player here. To run a game of your own, see <a href="/run-a-game">Run a game</a>.
    {/if}
  </p>

  <dl>
    {#if data.billingEnabled || account.subscriptionStatus !== "none"}
      <dt>Subscription</dt>
      <dd>
        {SUBSCRIPTION_LABELS[account.subscriptionStatus]}
        {#if subscribed && renews}
          · {account.subscriptionStatus === "trialing"
            ? "next charge"
            : account.subscriptionCancelsAtPeriodEnd
              ? "ends"
              : "renews"}
          {renews}
        {/if}
      </dd>
    {/if}
    {#if account.dmCreditUntil}
      <dt>Credit</dt>
      <dd>
        {creditLive ? "Until" : "Ran out"}
        {formatDay(account.dmCreditUntil)}
      </dd>
    {/if}
    {#if account.dmFreeAccessSince}
      <dt>Free access</dt>
      <dd>Since {formatDay(account.dmFreeAccessSince)}</dd>
    {/if}
    {#if account.trial.limit > 0 && !account.hasDmAccess && account.subscriptionStatus === "none"}
      <dt>Free sessions</dt>
      <dd>{account.trial.remaining} of {account.trial.limit} left</dd>
    {/if}
    <dt>Campaigns you run</dt>
    <dd>{account.dmCampaignCount}</dd>
  </dl>

  {#if data.billingEnabled}
    <div class="actions">
      {#if account.billingCustomerId && account.subscriptionStatus !== "none"}
        <a class="btn" class:quiet={!subscribed} href="/account/billing-portal">
          {subscribed ? "Manage subscription" : "Receipts and billing"}
        </a>
      {/if}
      {#if !subscribed && !account.isAdmin && !account.dmFreeAccessSince}
        <form method="POST" action="/run-a-game?/subscribe">
          <button type="submit" class="btn">
            {account.subscriptionStatus === "canceled" && !creditLive ? "Renew" : "Subscribe"}
          </button>
        </form>
      {/if}
    </div>
    {#if !subscribed && creditLive && !account.isAdmin && !account.dmFreeAccessSince}
      <p class="muted small">
        Subscribe now and the month you pay for at checkout starts when your credit runs out on
        {formatDay(account.dmCreditUntil)}, so nothing is paid twice.
      </p>
    {/if}
    {#if subscribed}
      <p class="muted small">
        Change your card, see receipts or cancel in Paddle's customer portal. Cancelling keeps
        everything until the end of the period you've paid for, and Libby never deletes a campaign.
      </p>
    {/if}
  {/if}
</section>

{#if data.sponsorships.length > 0}
  <section class="panel">
    <h2>Who's covering your table</h2>
    <p class="muted">Players who bought you months of Libby. Every month adds to your credit.</p>
    <ul class="sponsors">
      {#each data.sponsorships as sponsorship (sponsorship.id)}
        <li>
          <strong>{sponsorship.sponsorName ?? "A former member"}</strong>
          sponsored {plural(sponsorship.months, "month")}
          {#if sponsorship.campaignName}
            for <a href="/campaigns/{sponsorship.campaignId}">{sponsorship.campaignName}</a>
          {/if}
          <span class="muted">· {formatDay(sponsorship.createdAt)}</span>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  section {
    margin-top: 1.25rem;
  }
  h2 {
    margin-top: 0;
  }
  .summary {
    font-size: 1.1rem;
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.4rem 1.25rem;
    margin: 1rem 0;
  }
  dt {
    font-family: var(--font-display);
    font-size: 0.72rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--ink-soft);
    align-self: center;
  }
  dd {
    margin: 0;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
  }
  .actions form {
    margin: 0;
  }
  .small {
    font-size: 0.9rem;
  }
  .banner {
    margin: 1rem 0 0;
    background: var(--info-soft);
    color: var(--info);
    border-radius: 4px;
    padding: 0.6rem 0.9rem;
  }
  .banner.ok {
    background: var(--ok-soft);
    color: var(--ok);
  }
  .sponsors {
    padding-left: 1.2rem;
    display: grid;
    gap: 0.35rem;
  }
</style>
