<script lang="ts">
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { noAccess, plural } from "$lib/billing";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head><title>New campaign — Libby</title></svelte:head>

<Breadcrumbs items={[{ label: "Campaigns", href: "/" }, { label: "New campaign" }]} />

<div class="panel">
  <h1>New campaign</h1>

  {#if data.trial}
    <p class="trial">
      You're on Libby's trial: {plural(data.trial.remaining, "free session")} left, across all the
      campaigns you run. <a href="/run-a-game">Subscribe</a> whenever you like and she won't miss a
      beat.
    </p>
  {/if}

  {#if form?.refusal}
    <p class="form-error" role="alert">
      Libby can't start this campaign yet: {noAccess(form.refusal)} What you typed is still here.
      {#if form.refusal === "subscription_ended"}
        <a href="/account" target="_blank">Renew in a new tab</a>, then create it.
      {:else}
        <a href="/run-a-game" target="_blank">Subscribe in a new tab</a>, then create it.
      {/if}
    </p>
  {:else if form?.message}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  <form method="POST">
    <label class="field">
      Name
      <input class="input" name="name" maxlength="200" required autocomplete="off" value={form?.name ?? ""} />
    </label>
    <label class="field">
      <span>Description <span class="muted">(optional)</span></span>
      <textarea class="input" name="description" rows="3">{form?.description ?? ""}</textarea>
    </label>
    <p class="muted">
      You'll be the DM. Next you can invite your players. To have Libby record sessions in Discord, run
      <code>/link-campaign</code> in your server.
    </p>
    <div>
      <button type="submit" class="btn">Create campaign</button>
    </div>
  </form>
</div>

<style>
  form {
    display: grid;
    gap: 1rem;
    max-width: 36rem;
  }
  form p {
    margin: 0;
  }
  .form-error a {
    color: inherit;
    text-decoration: underline;
  }
  .trial {
    background: var(--recap-soft);
    color: var(--recap);
    border-radius: 4px;
    padding: 0.5rem 0.75rem;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.85em;
    background: var(--surface-sunken);
    padding: 0.05rem 0.3rem;
    border-radius: 3px;
  }
</style>
