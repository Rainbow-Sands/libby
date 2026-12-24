<script lang="ts">
  import { keepsFor } from "$lib/audio-kept";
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
  import { SUBSCRIPTION_LABELS, formatDay, plural } from "$lib/billing";
  import type { AdminUserSummary, DmGrantEntry } from "@rainbot/db";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const now = Date.now();
  const creditLive = (user: AdminUserSummary) =>
    !!user.dmCreditUntil && new Date(user.dmCreditUntil).getTime() > now;

  const LIVE_STATUSES = ["active", "trialing", "past_due"];

  // What a member has to run games with, one line each.
  function standingLines(user: AdminUserSummary) {
    const lines: { text: string; muted?: boolean; expired?: boolean }[] = [];
    if (user.isAdmin) lines.push({ text: "Admin: can always run games" });
    if (user.dmFreeAccessSince) {
      lines.push({ text: `Free access since ${formatDay(user.dmFreeAccessSince)}` });
    }
    if (user.dmCreditUntil) {
      const live = creditLive(user);
      lines.push({
        text: `Credit ${live ? "until" : "ran out"} ${formatDay(user.dmCreditUntil)}`,
        expired: !live,
      });
    }
    if (user.subscriptionStatus !== "none") {
      const renewal = user.subscriptionRenewsAt ? formatDay(user.subscriptionRenewsAt) : null;
      const verb =
        user.subscriptionStatus === "canceled"
          ? "ended"
          : user.subscriptionStatus === "trialing"
            ? "next charge"
            : user.subscriptionCancelsAtPeriodEnd
              ? "ends"
              : "renews";
      lines.push({
        text: `Subscription ${SUBSCRIPTION_LABELS[user.subscriptionStatus].toLowerCase()}${renewal ? ` · ${verb} ${renewal}` : ""}`,
      });
    }
    const hasAccess =
      user.isAdmin ||
      !!user.dmFreeAccessSince ||
      creditLive(user) ||
      LIVE_STATUSES.includes(user.subscriptionStatus);
    // The trial only matters to someone who has run (or is running) a game.
    if (!hasAccess && data.trialLimit > 0 && (user.dmCount > 0 || user.trialUsed > 0)) {
      const left = Math.max(0, data.trialLimit - user.trialUsed);
      lines.push({ text: `Trial: ${left} of ${data.trialLimit} sessions left`, muted: true });
    }
    if (lines.length === 0) lines.push({ text: "Player only", muted: true });
    return lines;
  }

  const GRANT_LABELS: Record<DmGrantEntry["action"], string> = {
    credit: "gave",
    revoke_credit: "took back the credit of",
    free_access: "gave free access to",
    revoke_free_access: "ended free access for",
  };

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
    Everyone who has signed in or been added by the bot.
    {#if data.billingEnabled}
      Anyone can create a campaign, record and upload. Recaps, the world and Ask Libby take a
      subscription, credit, free access or admin{#if data.trialLimit > 0}, or one of the {data.trialLimit} free trial
        sessions{/if}. {data.audioKeepDays === null
        ? "Without one, sessions are saved and wait."
        : `Without one, sessions are recorded and wait, but Libby keeps their audio for only ${keepsFor(data.audioKeepDays)}.`} Players join through invites free. Months you give stack on top of what a DM
      has paid for, and Libby moves their next charge to match.
    {:else}
      Billing is off, so only admins and members you give free access can open campaigns, and no
      session waits for billing. Players join through invites free.
    {/if} Admins set up AI, retry sessions and see every campaign;
    signing in makes the members listed in <code>ADMIN_DISCORD_IDS</code> admins, and you can remove
    admin here.
  </p>

  <div class="table">
    <table>
      <thead>
        <tr>
          <th>Member</th><th>Campaigns</th><th>Last sign-in</th><th>Running games</th><th>Admin</th>
        </tr>
      </thead>
      <tbody>
        {#each data.users as user (user.id)}
          <tr>
            <td>
              <strong>{user.username}</strong>
              {#if user.isAdmin}<span class="badge">Admin</span>{/if}
            </td>
            <td class="num" data-label="Campaigns">DM of {user.dmCount} · player in {user.playerCount}</td>
            <td data-label="Last sign-in">{#if user.lastSeenAt}<LocalTime value={user.lastSeenAt} format={lastSignIn} />{:else}Never{/if}</td>
            <td class="access" data-label="Running games">
              <ul class="standing">
                {#each standingLines(user) as line (line.text)}
                  <li class:muted={line.muted} class:expired={line.expired}>{line.text}</li>
                {/each}
              </ul>
              {#if !user.isAdmin}
              <div class="controls">
                <form method="POST" action="?/credit" use:enhance class="give">
                  <input type="hidden" name="userId" value={user.id} />
                  <input
                    class="input months"
                    type="number"
                    name="months"
                    min="1"
                    max="36"
                    value="1"
                    aria-label="Months to give {user.username}"
                  />
                  <button type="submit" class="btn quiet">Give months</button>
                </form>
                {#if user.dmCreditUntil && creditLive(user)}
                  <form method="POST" action="?/revokeCredit" use:enhance>
                    <input type="hidden" name="userId" value={user.id} />
                    <button type="submit" class="btn quiet">Take back credit</button>
                  </form>
                {/if}
                <form method="POST" action="?/freeAccess" use:enhance>
                  <input type="hidden" name="userId" value={user.id} />
                  <input type="hidden" name="on" value={user.dmFreeAccessSince ? "false" : "true"} />
                  <button type="submit" class="btn quiet">
                    {user.dmFreeAccessSince ? "End free access" : "Give free access"}
                  </button>
                </form>
              </div>
              {/if}
              {#if form && "saved" in form && form.saved === user.id}
                <span class="saved" role="status">{("note" in form && form.note) || "Saved"}</span>
              {:else if form?.message && form.userId === user.id}
                <span class="form-error" role="alert">{form.message}</span>
              {/if}
            </td>
            <td class="admin-cell" data-label="Admin">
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

<div class="panel audit">
  <h2>Grants and sponsorships</h2>
  {#if data.grants.length === 0}
    <p class="muted">Nobody has given or sponsored any access yet.</p>
  {:else}
    <ul>
      {#each data.grants as grant (grant.id)}
        <li>
          <span class="when">{formatDay(grant.createdAt)}</span>
          {#if grant.source === "sponsor"}
            <strong>{grant.actorUsername ?? "A former member"}</strong> sponsored
            {plural(grant.months ?? 0, "month")} for <strong>{grant.username}</strong>
            {#if grant.campaignName}<span>({grant.campaignName})</span>{/if}
          {:else if grant.source === "grandfathered"}
            <strong>{grant.username}</strong> keeps free access for good (grandfathered from before subscriptions)
          {:else}
            <strong>{grant.actorUsername ?? "An admin"}</strong>
            {GRANT_LABELS[grant.action]} <strong>{grant.username}</strong>{#if grant.action === "credit"}
              {" "}{plural(grant.months ?? 0, "month")}{/if}
          {/if}
          {#if grant.action === "credit" && grant.creditUntil}
            <span class="muted">· credit until {formatDay(grant.creditUntil)}</span>
          {/if}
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
    margin: 0;
  }
  .standing {
    list-style: none;
    padding: 0;
    margin: 0 0 0.4rem;
  }
  .expired {
    color: var(--ink-soft);
    text-decoration: line-through;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    align-items: center;
  }
  .months {
    width: 4.5rem;
  }
  .audit {
    margin-top: 1.25rem;
  }
  /* Narrow columns: one card per member, so the grant controls stay in reach. */
  @container (max-width: 40rem) {
    table,
    tbody,
    tr,
    td {
      display: block;
      min-width: 0;
    }
    thead {
      display: none;
    }
    tr {
      border-bottom: 1px solid var(--edge);
      padding: 0.5rem 0;
    }
    tbody tr:last-child {
      border-bottom: 0;
    }
    td {
      border-bottom: 0;
      padding: 0.25rem 0.8rem;
    }
    td[data-label]::before {
      content: attr(data-label);
      display: block;
      font-family: var(--font-display);
      font-size: 0.65rem;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      color: var(--ink-soft);
    }
  }
  .audit ul {
    list-style: none;
    padding: 0;
    display: grid;
    gap: 0.4rem;
  }
  .when {
    font-variant-numeric: tabular-nums;
    color: var(--ink-soft);
    margin-right: 0.5rem;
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
