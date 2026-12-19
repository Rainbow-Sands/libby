<script lang="ts">
  import { enhance } from "$app/forms";
  import type { AiJob } from "@rainbot/db";
  import AdminTabs from "$lib/components/AdminTabs.svelte";
  import AiModelPicker from "$lib/components/AiModelPicker.svelte";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { AI_JOB_LABELS, AI_JOB_ORDER, AI_PROVIDER_KIND_LABELS } from "$lib/ai-settings";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const missing = $derived(
    AI_JOB_ORDER.filter((job) => !data.defaults.some((assignment) => assignment.job === job)),
  );

  const MISSING_EFFECT: Record<AiJob, string> = {
    recaps: "Libby holds recaps until you pick one, then carries on; world updates fail until then.",
    chat: "Ask Libby can't answer until you pick one.",
    transcription: "Libby waits about half an hour for one, then gives up on those voice clips; retry them from the session page afterwards.",
  };

  function checked(value: Date | null): string {
    if (!value) return "never checked";
    const minutes = Math.floor((Date.now() - new Date(value).getTime()) / 60_000);
    if (minutes < 1) return "checked just now";
    if (minutes < 60) return `checked ${minutes} min ago`;
    if (minutes < 24 * 60) return `checked ${Math.floor(minutes / 60)} h ago`;
    return `checked ${new Date(value).toLocaleDateString("en-CA", { month: "short", day: "numeric" })}`;
  }

  function overrideFor(jobs: { job: AiJob; providerName: string; model: string }[], job: AiJob) {
    return jobs.find((assignment) => assignment.job === job);
  }

  let testing = $state<string | null>(null);
</script>

<svelte:head><title>AI providers — Admin — Libby</title></svelte:head>

<Breadcrumbs items={[{ label: "Admin", href: "/admin" }, { label: "AI providers" }]} />
<AdminTabs current="ai" />

{#each missing as job (job)}
  <p class="notice" role="status">
    <strong>{AI_JOB_LABELS[job].name} has no model yet.</strong>
    {MISSING_EFFECT[job]}
  </p>
{/each}

<section class="panel">
  <div class="head">
    <div>
      <h1>Providers</h1>
      <p class="muted">
        Where Libby sends AI requests. Keys are encrypted in the database and never shown again
        after you save them.
      </p>
    </div>
    <a class="btn" href="/admin/ai/providers/new">Add provider</a>
  </div>

  {#if data.providers.length}
    <div class="table">
      <table>
        <thead>
          <tr>
            <th>Name</th><th>Type</th><th>Address</th><th>Key</th><th>Status</th>
            <th><span class="visually-hidden">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each data.providers as provider (provider.id)}
            <tr>
              <td>
                <strong>{provider.name}</strong>
                <div class="sub">
                  {provider.enabledModels.length}
                  {provider.enabledModels.length === 1 ? "model" : "models"}
                </div>
              </td>
              <td>{AI_PROVIDER_KIND_LABELS[provider.kind].name}</td>
              <td>
                {#if provider.baseUrl}<code>{provider.baseUrl}</code>{:else}<span class="muted"
                    >Default</span
                  >{/if}
              </td>
              <td>
                {#if provider.hasApiKey}
                  <code>{provider.apiKeyHint ? `…${provider.apiKeyHint}` : "Saved"}</code>
                {:else}<span class="muted">None</span>{/if}
              </td>
              <td>
                {#if provider.checkError}
                  <span class="status warn">Not reached</span>
                  <div class="sub" title={provider.checkError}>{provider.checkError}</div>
                {:else if provider.checkedAt}
                  <span class="status ok">Connected</span>
                  <div class="sub">{checked(provider.checkedAt)}</div>
                {:else}
                  <span class="muted">Not tested</span>
                {/if}
              </td>
              <td class="actions">
                <a href="/admin/ai/providers/{provider.id}">Edit</a>
                ·
                <form
                  method="POST"
                  action="?/test"
                  use:enhance={() => {
                    testing = provider.id;
                    return async ({ update }) => {
                      await update();
                      testing = null;
                    };
                  }}
                >
                  <input type="hidden" name="providerId" value={provider.id} />
                  <button type="submit" class="link" disabled={testing === provider.id}>
                    {testing === provider.id ? "Testing…" : "Test"}
                  </button>
                </form>
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="empty">No providers yet. Add one to start picking models.</p>
  {/if}
</section>

<section class="panel">
  <h2>Default models</h2>
  <p class="muted">
    Used by every campaign that doesn't have its own override. Changes apply to the next request;
    work already running finishes on the old model.
  </p>
  <form
    method="POST"
    action="?/defaults"
    use:enhance={() =>
      async ({ update }) =>
        update({ reset: false })}
  >
    <div class="table">
      <table>
        <thead><tr><th class="job">Used for</th><th>Provider, model and thinking</th></tr></thead>
        <tbody>
          {#each AI_JOB_ORDER as job (job)}
            {@const saved = data.defaults.find((assignment) => assignment.job === job) ?? null}
            <tr>
              <td>
                <strong>{AI_JOB_LABELS[job].name}</strong>
                <div class="sub">{AI_JOB_LABELS[job].detail}</div>
              </td>
              <td>
                {#key saved?.updatedAt}
                  <AiModelPicker {job} providers={data.providers} initial={saved} allowNone />
                {/key}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
    <div class="save">
      <button type="submit" class="btn" disabled={!data.providers.length}>Save defaults</button>
      {#if form && "defaultsSaved" in form}<span class="saved" role="status">Saved.</span>{/if}
      {#if form && "defaultsMessage" in form}
        <span class="form-error" role="alert">{form.defaultsMessage}</span>
      {/if}
    </div>
  </form>
</section>

<section class="panel">
  <div class="head">
    <div>
      <h2>Campaign overrides</h2>
      <p class="muted">
        A campaign can use a different provider or model for any job. Everything it doesn't
        override follows the defaults above.
      </p>
    </div>
    {#if data.campaigns.length && data.providers.length}
      <form method="POST" action="?/override" class="add">
        <select class="input" name="campaignId" aria-label="Campaign to override" required>
          <option value="">Choose a campaign…</option>
          {#each data.campaigns as campaign (campaign.id)}
            <option value={campaign.id}>{campaign.name}</option>
          {/each}
        </select>
        <button type="submit" class="btn quiet">Add override</button>
      </form>
    {/if}
  </div>
  {#if form && "overrideMessage" in form}
    <p class="form-error" role="alert">{form.overrideMessage}</p>
  {/if}

  {#if data.overrides.length}
    <div class="table">
      <table>
        <thead>
          <tr>
            <th>Campaign</th>
            {#each AI_JOB_ORDER as job (job)}<th>{AI_JOB_LABELS[job].name}</th>{/each}
            <th><span class="visually-hidden">Actions</span></th>
          </tr>
        </thead>
        <tbody>
          {#each data.overrides as campaign (campaign.id)}
            <tr>
              <td><strong>{campaign.name}</strong></td>
              {#each AI_JOB_ORDER as job (job)}
                {@const override = overrideFor(campaign.jobs, job)}
                <td>
                  {#if override}
                    {override.providerName} · <code>{override.model}</code>
                  {:else}<span class="muted default">Default</span>{/if}
                </td>
              {/each}
              <td class="actions"><a href="/admin/ai/campaigns/{campaign.id}">Edit</a></td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <p class="empty">Every campaign uses the defaults.</p>
  {/if}
</section>

<style>
  .panel + .panel {
    margin-top: 1.25rem;
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem 1.5rem;
    align-items: flex-end;
    justify-content: space-between;
  }
  .head p {
    margin: 0.25rem 0 0;
  }
  h2 {
    margin-bottom: 0.25rem;
  }
  .notice {
    margin: 0 0 1rem;
    padding: 0.75rem 1rem;
    color: var(--ink);
    background: var(--warn-soft);
    border: 1px solid var(--edge);
    border-radius: 4px;
  }
  .notice strong {
    color: var(--warn);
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
    min-width: 44rem;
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
  th.job {
    width: 30%;
  }
  .sub {
    font-size: 0.88rem;
    color: var(--ink-soft);
    max-width: 18rem;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.85rem;
  }
  .status {
    font-size: 0.88rem;
    border-radius: 3px;
    padding: 0.05rem 0.45rem;
  }
  .status.ok {
    color: var(--ok);
    background: var(--ok-soft);
  }
  .status.warn {
    color: var(--warn);
    background: var(--warn-soft);
  }
  .actions {
    text-align: right;
    white-space: nowrap;
  }
  .actions form {
    display: inline;
  }
  .link {
    font: inherit;
    color: var(--link);
    background: none;
    border: 0;
    padding: 0;
    cursor: pointer;
  }
  .link:hover {
    color: var(--link-hover);
    text-decoration: underline;
  }
  .default {
    font-style: italic;
  }
  .save {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 1rem;
    margin-top: 1rem;
  }
  .saved {
    color: var(--ok);
  }
  .add {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
