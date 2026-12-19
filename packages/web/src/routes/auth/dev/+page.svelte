<script lang="ts">
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head><title>Dev sign-in — Libby</title></svelte:head>

<div class="panel dev-login">
  <p class="eyebrow">Dev sign-in · local development only</p>
  <h1>Sign in as a local user</h1>
  <TaperedRule />
  <p class="muted">
    Libby signs you in without Discord because this server runs in development with
    <code>LIBBY_DEV_LOGIN=1</code>. The Docker image&rsquo;s build compiles this page off.
  </p>

  {#if form?.message}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  <form method="POST" class="new-user">
    <input type="hidden" name="returnTo" value={data.returnTo ?? ""} />
    <label class="field">
      Name
      <input class="input" name="username" maxlength="100" required autocomplete="off" />
    </label>
    <label class="check">
      <input type="checkbox" name="subscribed" checked />
      Can create campaigns (active subscription)
    </label>
    <label class="check">
      <input type="checkbox" name="admin" />
      Site admin
    </label>
    <div>
      <button type="submit" class="btn">Sign in</button>
    </div>
  </form>

  {#if data.users.length > 0}
    <h2>Or sign in as someone already here</h2>
    <ul class="users">
      {#each data.users as user (user.id)}
        <li>
          <form method="POST">
            <input type="hidden" name="returnTo" value={data.returnTo ?? ""} />
            <input type="hidden" name="id" value={user.id} />
            <input type="hidden" name="username" value={user.username} />
            <button type="submit" class="btn quiet">{user.username}</button>
          </form>
          <span class="muted">
            {[user.isAdmin && "site admin", user.subscriptionStatus === "active" && "subscribed"]
              .filter(Boolean)
              .join(", ")}
          </span>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .dev-login {
    max-width: 38rem;
    margin: 2rem auto 0;
  }
  .new-user {
    display: grid;
    gap: 0.9rem;
    margin-top: 1rem;
  }
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }
  h2 {
    font-size: 1.15rem;
    margin-top: 2rem;
  }
  .users {
    list-style: none;
    padding: 0;
    display: grid;
    gap: 0.5rem;
  }
  .users li {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: center;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.85em;
    background: var(--surface-sunken);
    padding: 0.05rem 0.3rem;
    border-radius: 3px;
  }
</style>
