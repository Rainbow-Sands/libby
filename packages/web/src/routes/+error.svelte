<script lang="ts">
  import { page } from "$app/state";
  import { discordLoginHref } from "$lib/login";
  import TaperedRule from "$lib/components/TaperedRule.svelte";

  const status = $derived(page.status);
  const isInvite = $derived(page.route.id === "/join/[code]");
  const signedIn = $derived(Boolean(page.data.user));

  // On a page inside a campaign, the campaign itself is the way back.
  const campaignId = $derived(
    page.route.id?.startsWith("/campaigns/[id]/") ? page.params.id : null,
  );

  const heading = $derived.by(() => {
    if (isInvite) return "This invite has run out";
    if (status === 401) return "Please log in";
    if (status === 403) return "This page isn't open to you";
    if (status === 404) return "Page not found";
    return "Something went wrong";
  });

  const message = $derived.by(() => {
    if (isInvite) return "This invite link has expired or been replaced. Ask your DM for a new one.";
    if (status === 404) return "It may have moved, or the link may be mistyped.";
    if (status >= 500) return "Libby hit a snag loading this page. Try again in a moment.";
    return page.error?.message ?? "";
  });
</script>

<svelte:head><title>{heading} — Libby</title></svelte:head>

<div class="panel error">
  <p class="eyebrow">{isInvite ? "Invitation" : `Error ${status}`}</p>
  <h1>{heading}</h1>
  <TaperedRule />
  {#if message}
    <p>{message}</p>
  {/if}
  <p class="actions">
    {#if !signedIn && (status === 401 || status === 403)}
      <a class="btn" href={discordLoginHref(page.url, { withHash: true })}>Log in with Discord</a>
    {/if}
    {#if campaignId}
      <a class="btn" href="/campaigns/{campaignId}">Back to the campaign</a>
    {/if}
    <a class="btn quiet" href="/">{signedIn ? "Your campaigns" : "Home"}</a>
  </p>
</div>

<style>
  .error {
    max-width: 34rem;
    margin: 2rem auto 0;
  }
  .error h1 {
    font-size: 1.9rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    margin-top: 1.25rem;
  }
</style>
