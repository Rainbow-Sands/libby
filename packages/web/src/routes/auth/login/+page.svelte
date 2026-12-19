<script lang="ts">
  import { discordLoginHref } from "$lib/login";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import type { PageData } from "./$types";

  let { data }: { data: PageData } = $props();
</script>

<svelte:head><title>Log in — Libby</title></svelte:head>

<div class="panel login">
  <p class="eyebrow">Log in</p>
  <h1>Libby needs to know who you are</h1>
  <TaperedRule />
  <p>
    Libby needs you to log in with Discord, or log in again, to
    {data.returnTo ? "carry on where you were" : "see your campaigns"}.
  </p>
  <p class="actions">
    <a class="btn" href={discordLoginHref(data.returnTo ?? "/")}>Log in with Discord</a>
    {#if data.devLogin}
      <a
        class="btn quiet"
        href={data.returnTo ? `/auth/dev?returnTo=${encodeURIComponent(data.returnTo)}` : "/auth/dev"}
        >Dev sign-in</a
      >
    {/if}
    <a class="btn quiet" href="/">Home</a>
  </p>
</div>

<style>
  .login {
    max-width: 34rem;
    margin: 2rem auto 0;
  }
  .login h1 {
    font-size: 1.9rem;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.6rem;
    margin-top: 1.25rem;
  }
</style>
