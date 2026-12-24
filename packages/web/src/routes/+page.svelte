<script lang="ts">
  import type { PageData } from "./$types";
  import { page } from "$app/state";
  import { keepsFor } from "$lib/audio-kept";
  import { discordLoginHref } from "$lib/login";
  import { ACCESS_ENDED, firstSessions, plural, startAgain } from "$lib/billing";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import LocalTime from "$lib/components/LocalTime.svelte";

  let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>Libby</title></svelte:head>

{#if data.user && data.campaigns.length === 0}
  <div class="panel hero">
    <p class="eyebrow">Keeper of the Mirrorways</p>
    <h1>No campaigns yet</h1>
    <TaperedRule />
    {#if data.hasDmAccess}
      <p class="muted">
        Start a campaign and Libby will record its sessions. To join someone else's game, open the
        invite link from their DM.
      </p>
      <p><a class="btn" href="/campaigns/new">New campaign</a></p>
    {:else if data.billingEnabled}
      <p class="muted">
        Libby hasn't shelved any campaigns for you yet. Playing in someone's game? Open the invite
        link from your DM and Libby will add it here.
      </p>
      {#if data.trial && data.trial.remaining > 0}
        <p class="muted">
          Want to run a game?
          {#if data.trial.used === 0}
            {firstSessions(data.trial.limit, " with Libby")} free, no card needed.
          {:else}
            You have {plural(data.trial.remaining, "free session")} left with Libby, no card needed.
          {/if}
          <a href="/run-a-game">See what it costs after that</a>.
        </p>
        <p><a class="btn" href="/campaigns/new">Start a campaign</a></p>
      {:else}
        <p class="muted">
          Want to run a game?
          {#if data.refusal?.reason === "subscription_ended"}
            Your Libby subscription has ended.
          {:else if data.refusal?.reason === "credit_ended"}
            Your Libby credit has run out.
          {:else if data.refusal?.reason === "free_access_ended" || data.refusal?.reason === "credit_revoked"}
            {ACCESS_ENDED[data.refusal.reason]}.
          {:else if data.refusal?.reason === "trial_used" && data.trial}
            You've used your {plural(data.trial.limit, "free session")}.
          {/if}
          {#if data.audioKeepDays === null}
            Set up a campaign and Libby will record your sessions and keep them safe.
            {data.refusal ? startAgain(data.refusal) : "Subscribe"} and she'll write the recaps too.
          {:else}
            Set up a campaign and Libby will record your sessions and keep the audio for
            {keepsFor(data.audioKeepDays)}. {data.refusal ? startAgain(data.refusal) : "Subscribe"} in that
            time and she'll write the recaps too.
          {/if}
        </p>
        {#if data.refusal?.action === "renew"}
          <p class="choices">
            <a class="btn" href="/account">Renew</a>
            <a class="btn quiet" href="/campaigns/new">New campaign</a>
          </p>
        {:else}
          <p class="choices">
            <a class="btn" href="/run-a-game">Run a game</a>
            <a class="btn quiet" href="/campaigns/new">New campaign</a>
          </p>
        {/if}
      {/if}
    {:else}
      <p class="muted">
        You are not in any campaigns yet. Ask your DM for an invite link, and Libby will shelve your
        campaigns here.
      </p>
      <p class="muted">
        Want to run a game? Libby is only taking on a few Dungeon Masters for now.
      </p>
    {/if}
  </div>
{:else if data.campaigns.length === 0}
  <div class="panel hero">
    <p class="eyebrow">Keeper of the Mirrorways</p>
    <h1>Welcome, adventurer</h1>
    <TaperedRule />
    <p class="muted">
      Log in with Discord and let Libby draw your campaigns from the mirrorways —
      their sessions, transcripts, and recaps.
    </p>
    <p><a class="btn" href={discordLoginHref(page.url, { withHash: true })}>Log in with Discord</a></p>
  </div>
{:else}
  <p class="eyebrow">From the Mirrorways</p>
  <div class="title-row">
    <h1>Campaigns</h1>
    {#if data.canCreate}
      <a class="btn quiet" href="/campaigns/new">New campaign</a>
    {/if}
  </div>
  <TaperedRule />
  <ul class="campaigns">
    {#each data.campaigns as campaign (campaign.id)}
      <li>
        <a href="/campaigns/{campaign.id}">
          <span class="head">
            <span class="title">{campaign.name}</span>
            {#if campaign.role}
              <span class="role">{campaign.role === "dm" ? "DM" : "Player"}</span>
            {:else}
              <span class="role admin" title="You see this campaign as a site admin">Admin</span>
            {/if}
          </span>
          <span class="meta">
            {campaign.sessionCount}
            {campaign.sessionCount === 1 ? "session" : "sessions"}{#if campaign.lastPlayedAt}&nbsp;· last played <LocalTime value={campaign.lastPlayedAt} format="date" />{/if}
          </span>
          {#if !campaign.linked && campaign.role !== "player"}
            <span class="unlinked">Not linked to Discord</span>
          {/if}
        </a>
      </li>
    {/each}
  </ul>
{/if}

<style>
  .choices {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    justify-content: center;
  }
  .hero {
    text-align: center;
  }
  .hero .btn {
    margin-top: 0.5rem;
  }
  .title-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .campaigns {
    list-style: none;
    padding: 0;
    margin: 1rem 0 0;
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 18rem), 1fr));
    gap: 0.9rem;
  }
  .campaigns li {
    display: grid;
  }
  .campaigns a {
    display: grid;
    gap: 0.35rem;
    align-content: start;
    padding: 1.1rem 1.25rem;
    color: var(--ink);
    background: var(--surface);
    border: 1px solid var(--edge);
    border-top: 3px solid var(--accent);
    border-radius: 8px;
    box-shadow: 0 3px 10px var(--shadow);
  }
  .campaigns a:hover {
    color: var(--ink);
    text-decoration: none;
    border-color: var(--gold);
    border-top-color: var(--accent-bright);
  }
  .head {
    display: flex;
    gap: 0.75rem;
    align-items: center;
    justify-content: space-between;
  }
  .title {
    font-family: var(--font-display);
    font-size: 1.25rem;
    font-weight: 600;
    color: var(--accent);
  }
  .meta {
    font-size: 0.95rem;
    color: var(--ink-soft);
  }
  .unlinked {
    justify-self: start;
    font-size: 0.85rem;
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: 4px;
    padding: 0.05rem 0.5rem;
  }
  .role {
    font-family: var(--font-display);
    font-size: 0.65rem;
    letter-spacing: 0.15em;
    text-transform: uppercase;
    color: var(--gold);
    border: 1px solid var(--gold);
    border-radius: 999px;
    padding: 0.15rem 0.6rem;
  }
  .role.admin {
    color: var(--ink-soft);
    border-style: dashed;
    border-color: var(--ink-soft);
  }
</style>
