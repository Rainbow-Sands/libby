<script lang="ts">
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { enhance } from "$app/forms";
  import { goto } from "$app/navigation";
  import { openCheckout } from "$lib/billing-checkout";
  import { TAX_NOTE, formatDay, formatMoney, formatPrice, plural } from "$lib/billing";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
  let months = $state(1);
  let opening = $state(false);
  let failed = $state(false);

  // The action hands back a checkout; Paddle's overlay takes the payment,
  // then this page credits the DM.
  $effect(() => {
    const checkout = form && "checkout" in form ? form.checkout : null;
    if (!checkout) return;
    opening = true;
    openCheckout(checkout, (transactionId) => {
      void goto(`?sponsored=${encodeURIComponent(transactionId)}`);
    })
      .catch(() => (failed = true))
      .finally(() => (opening = false));
  });

  const perMonth = $derived(
    data.monthPrice ? formatPrice({ ...data.monthPrice, interval: null }) : null,
  );
  const total = $derived(
    data.monthPrice?.amount != null
      ? formatMoney(data.monthPrice.amount * months, data.monthPrice.currency)
      : null,
  );
</script>

<svelte:head><title>Sponsor {data.dmName}'s table — Libby</title></svelte:head>

<Breadcrumbs
  items={[
    { label: "Campaigns", href: "/" },
    { label: data.campaignName, href: `/campaigns/${data.campaignId}` },
    { label: "Sponsor" },
  ]}
/>

<div class="panel sponsor">
  <p class="eyebrow">{data.campaignName}</p>
  <h1>Sponsor {data.dmName}'s table</h1>

  {#if data.thanks}
    <p class="banner ok" role="status">
      Thank you! Libby has added {plural(data.thanks, "month")} to {data.dmName}'s credit, and their account
      page shows it came from you.
    </p>
  {:else if data.pending}
    <p class="banner" role="status">
      Libby is still waiting to hear back from the payment desk. Your months will show here within a
      minute or two.
    </p>
  {/if}

  <p class="lede">
    Buy {data.dmName} months of Libby. Each month you sponsor adds to their credit, and Libby keeps
    writing recaps and tending the world while it lasts.
    {#if data.subscribed}
      They're subscribed, so Libby holds off their next charge until your months run out.
    {/if}
  </p>

  <p>
    {#if !data.canRun}
      <strong>New recaps are waiting for this campaign.</strong> Libby still records every session, and any
      months you sponsor set her writing again, oldest session first{data.audioKeepDays === null
        ? ""
        : ", for the sessions she still has the audio of"}.
    {:else if data.coveredUntil}
      Their table is covered until <strong>{formatDay(data.coveredUntil)}</strong>; your months go on
      after that.
    {/if}
  </p>

  {#if failed}
    <p class="form-error" role="alert">
      Libby couldn't reach the payment desk. Check that nothing is blocking paddle.com and try again.
    </p>
  {:else if form && "message" in form}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  <form method="POST" use:enhance>
    <label class="field">
      Months
      <select class="input" name="months" bind:value={months}>
        {#each Array.from({ length: data.maxMonths }, (_, index) => index + 1) as count (count)}
          <option value={count}>{plural(count, "month")}</option>
        {/each}
      </select>
    </label>
    {#if perMonth}<p class="muted small">{perMonth} a month, {TAX_NOTE}: the same as {data.dmName}'s subscription.</p>{/if}
    {#if total}<p class="total">{total} <span class="muted">once, {TAX_NOTE}; nothing renews</span></p>{/if}
    <div>
      <button type="submit" class="btn" disabled={opening}>Sponsor {plural(months, "month")}</button>
    </div>
    <p class="muted small">
      Split it with the rest of the table: each of you can sponsor a month or two. {data.dmName} sees
      who chipped in on their account page.
    </p>
  </form>

  {#if data.sponsorships.length > 0}
    <h2>Who's chipped in</h2>
    <ul class="sponsors">
      {#each data.sponsorships as sponsorship (sponsorship.id)}
        <li>
          <strong>{sponsorship.sponsorName ?? "A former member"}</strong>
          · {plural(sponsorship.months, "month")}
          <span class="muted">· {formatDay(sponsorship.createdAt)}</span>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .sponsor {
    max-width: 40rem;
  }
  .lede {
    font-size: 1.1rem;
  }
  form {
    display: grid;
    gap: 0.75rem;
    max-width: 24rem;
    margin: 1rem 0;
  }
  form p {
    margin: 0;
  }
  .total {
    font-family: var(--font-display);
    font-size: 1.25rem;
    color: var(--accent);
  }
  .total .muted {
    font-family: var(--font-body);
    font-size: 0.95rem;
  }
  .small {
    font-size: 0.9rem;
  }
  .banner {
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
  }
</style>
