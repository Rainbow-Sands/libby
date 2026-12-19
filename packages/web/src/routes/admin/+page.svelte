<script lang="ts">
  import { enhance } from "$app/forms";
  import AdminTabs from "$lib/components/AdminTabs.svelte";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate } from "$lib/dates";
  import {
    LISTED_ADMIN_ROW,
    SOURCE_LABELS,
    STILL_LISTED_BEFORE,
    STILL_LISTED_ROW,
    revokeUnavailableReason,
  } from "$lib/admin-members";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const STATUS_LABELS = { none: "None", active: "Active" } as const;

  const adminCount = $derived(data.users.filter((user) => user.isAdmin).length);

  function lastSignIn(value: Date, timeZone: string | undefined): string {
    const days = Math.floor((Date.now() - value.getTime()) / 86_400_000);
    if (days <= 0) return "Today";
    if (days === 1) return "Yesterday";
    if (days < 30) return `${days} days ago`;
    return formatDate(value, "date", timeZone);
  }
</script>

<svelte:head><title>Admin — Libby</title></svelte:head>

<Breadcrumbs items={[{ label: "Admin", href: "/admin" }, { label: "Members" }]} />
<AdminTabs current="members" />

{#if data.openFailures > 0}
  <a class="alert" href="/admin/failures">
    <span class="alert-count">{data.openFailures}</span>
    <span>
      <strong
        >{data.openFailures === 1
          ? "1 session needs a look"
          : `${data.openFailures} sessions need a look`}</strong
      >
      <span class="muted"
        >Libby couldn't finish them, left gaps in a transcript, or stopped making progress.</span
      >
    </span>
    <span class="alert-go" aria-hidden="true">Review →</span>
  </a>
{/if}

<div class="panel">
  <h1>Members</h1>
  <p class="muted">
    Everyone who has signed in or been added by the bot. An active subscription lets a member
    create campaigns. Joining a campaign through an invite doesn't need one. Admins set up AI,
    retry sessions and see every campaign; signing in makes the members listed in
    <code>ADMIN_DISCORD_IDS</code> admins, and you can remove admin here.
  </p>

  <div class="table">
    <table>
      <thead>
        <tr>
          <th>Member</th><th>Campaigns</th><th>Last sign-in</th><th>Subscription</th><th>Admin</th>
        </tr>
      </thead>
      <tbody>
        {#each data.users as user (user.id)}
          <tr>
            <td>
              <strong>{user.username}</strong>
              {#if user.isAdmin}<span class="badge">Admin</span>{/if}
            </td>
            <td class="num">DM of {user.dmCount} · player in {user.playerCount}</td>
            <td>{#if user.lastSeenAt}<LocalTime value={user.lastSeenAt} format={lastSignIn} />{:else}Never{/if}</td>
            <td>
              <form method="POST" action="?/subscription" use:enhance>
                <input type="hidden" name="userId" value={user.id} />
                <select
                  class="input"
                  name="status"
                  value={user.subscriptionStatus}
                  aria-label="{user.username}'s subscription"
                  onchange={(event) => event.currentTarget.form?.requestSubmit()}
                >
                  {#each Object.entries(STATUS_LABELS) as [value, label] (value)}
                    <option {value}>{label}</option>
                  {/each}
                </select>
                <noscript><button type="submit" class="btn quiet">Save</button></noscript>
                {#if form && "saved" in form && form.saved === user.id}
                  <span class="saved" role="status">Saved</span>
                {:else if form?.message && form.userId === user.id}
                  <span class="form-error" role="alert">{form.message}</span>
                {/if}
                {#if user.isAdmin}<span class="muted note">Admins can always create</span>{/if}
              </form>
            </td>
            <td class="admin-cell">
              {#if user.isAdmin}
                {@const reason = revokeUnavailableReason(user, data.viewerId, adminCount)}
                {#if reason}
                  <span class="muted note">{reason}</span>
                {:else}
                  <details class="revoke">
                    <summary class="btn quiet">Remove admin…</summary>
                    <div class="confirm">
                      <p>{user.username} will lose admin access right away.</p>
                      {#if user.listedInEnv}
                        <p class="warn-note" role="note">{STILL_LISTED_BEFORE}</p>
                      {/if}
                      <form method="POST" action="?/revokeAdmin" use:enhance>
                        <input type="hidden" name="userId" value={user.id} />
                        <button type="submit" class="btn">Remove {user.username}'s admin</button>
                      </form>
                    </div>
                  </details>
                {/if}
                {#if user.listedInEnv}<p class="env-note">{LISTED_ADMIN_ROW}</p>{/if}
              {:else}
                <span class="muted">—</span>
                {#if user.listedInEnv}<p class="env-note warn-note">{STILL_LISTED_ROW}</p>{/if}
              {/if}
              {#if form && "revoked" in form && form.revoked === user.id}
                <p class="saved" role="status">
                  {form.stillListed ? "Admin removed until their next sign-in." : "Admin removed."}
                </p>
              {:else if form && "revokeError" in form && form.userId === user.id}
                <p class="form-error" role="alert">{form.revokeError}</p>
              {/if}
            </td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>

  <h2>Admin changes</h2>
  {#if data.adminChanges.length === 0}
    <p class="muted">Libby hasn't recorded any admin changes yet.</p>
  {:else}
    <ul class="changes">
      {#each data.adminChanges as change (change.id)}
        <li>
          <span>
            {#if change.action === "grant"}
              <strong>{change.username}</strong> became an admin
            {:else}
              <strong>{change.actorUsername ?? "Someone"}</strong> removed
              <strong>{change.username}</strong>'s admin
            {/if}
          </span>
          <span class="muted">{SOURCE_LABELS[change.source]} · <LocalTime value={change.createdAt} /></span>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .alert {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    margin: 0 0 1.25rem;
    padding: 0.8rem 1rem;
    background: var(--surface);
    border: 1px solid var(--edge);
    border-left: 4px solid var(--accent);
    border-radius: 6px;
    color: var(--ink);
    text-decoration: none;
  }
  .alert:hover {
    border-color: var(--gold);
    border-left-color: var(--accent-bright);
    text-decoration: none;
  }
  .alert strong {
    display: block;
    font-family: var(--font-display);
    font-size: 1rem;
  }
  .alert-count {
    flex: none;
    display: grid;
    place-items: center;
    width: 2.2rem;
    height: 2.2rem;
    border-radius: 999px;
    background: var(--accent);
    color: #fbf4e3;
    font-weight: 600;
    font-size: 1.05rem;
  }
  .alert-go {
    margin-left: auto;
    flex: none;
    font-family: var(--font-display);
    font-size: 0.8rem;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: var(--link);
  }
  @container (max-width: 560px) {
    .alert-go {
      display: none;
    }
  }
  .table {
    overflow-x: auto;
    margin-top: 1rem;
    border: 1px solid var(--edge);
    border-radius: 4px;
    background: var(--surface);
  }
  table {
    border-collapse: collapse;
    width: 100%;
    min-width: 48rem;
  }
  th,
  td {
    text-align: left;
    padding: 0.6rem 0.8rem;
    border-bottom: 1px solid var(--edge);
    vertical-align: middle;
  }
  tbody tr:last-child td {
    border-bottom: 0;
  }
  th {
    font-family: var(--font-display);
    font-size: 0.7rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--ink-soft);
    background: var(--surface-sunken);
  }
  .num {
    font-variant-numeric: tabular-nums;
  }
  form {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .badge {
    font-family: var(--font-display);
    font-size: 0.62rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--info);
    background: var(--info-soft);
    border-radius: 3px;
    padding: 0.05rem 0.4rem;
    margin-left: 0.4rem;
    vertical-align: 0.15em;
  }
  .saved {
    color: var(--ok);
    font-size: 0.9rem;
  }
  .note {
    font-size: 0.85rem;
  }
  .admin-cell {
    max-width: 18rem;
  }
  .admin-cell p {
    margin: 0.35rem 0 0;
    font-size: 0.85rem;
  }
  .revoke summary {
    list-style: none;
    cursor: pointer;
    display: inline-block;
  }
  .revoke summary::-webkit-details-marker {
    display: none;
  }
  .confirm {
    margin-top: 0.5rem;
    padding: 0.6rem 0.7rem;
    border: 1px solid var(--edge);
    border-radius: 4px;
    background: var(--surface-sunken);
  }
  .confirm p:first-child {
    margin-top: 0;
  }
  .confirm form {
    margin-top: 0.5rem;
  }
  .env-note {
    color: var(--ink-soft);
  }
  .warn-note {
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: 3px;
    padding: 0.3rem 0.45rem;
  }
  h2 {
    margin-top: 2rem;
  }
  .changes {
    list-style: none;
    padding: 0;
    margin: 0.75rem 0 0;
    border: 1px solid var(--edge);
    border-radius: 4px;
    background: var(--surface);
  }
  .changes li {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1rem;
    padding: 0.5rem 0.8rem;
    border-bottom: 1px solid var(--edge);
  }
  .changes li:last-child {
    border-bottom: 0;
  }
</style>
