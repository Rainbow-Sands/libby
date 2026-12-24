<script lang="ts">
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { keepsFor } from "$lib/audio-kept";
  import { plural, startAgain, untilYou } from "$lib/billing";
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
  {:else if data.waits}
    <p class="trial">
      {#if data.audioKeepDays === null}
        Set up your campaign now and Libby will record every session and keep it safe. The recaps wait
        until you <a href="/run-a-game">{untilYou(data.waits)}</a>.
      {:else}
        Set up your campaign now and Libby will record every session and keep the audio for
        {keepsFor(data.audioKeepDays)}. <a href="/run-a-game">{startAgain(data.waits)}</a> in that time and
        she'll write the recaps too.
      {/if}
    </p>
  {/if}

  {#if form?.message}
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
