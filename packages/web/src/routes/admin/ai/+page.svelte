<script lang="ts">
  import { enhance } from "$app/forms";
  import type { AiHeldJob, AiJob } from "@rainbot/db";
  import AdminTabs from "$lib/components/AdminTabs.svelte";
  import AiModelPicker from "$lib/components/AiModelPicker.svelte";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate } from "$lib/dates";
  import { AI_JOB_LABELS, AI_JOB_ORDER, AI_PROVIDER_KIND_LABELS } from "$lib/ai-settings";
  import type { ActionData, PageData } from "./$types";

  // Each outage is one job's, worded to finish "Libby can't reach X for …".
  const OUTAGE_JOBS: Record<AiHeldJob, string> = {
    transcription: "transcription",
    recaps: "recaps and world updates",
    diarization: "speaker detection",
  };

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const missing = $derived(
    AI_JOB_ORDER.filter((job) => !data.defaults.some((assignment) => assignment.job === job)),
  );

  const MISSING_EFFECT: Record<AiJob, string> = {
    recaps: "Libby holds recaps and world updates until you pick one, then carries on.",
    chat: "Ask Libby can't answer until you pick one.",
    transcription: "Libby keeps every voice clip and transcribes them once you pick one.",
    diarization:
      "Libby holds one-microphone uploads until you pick one, then works out who is speaking.",
    speaker_embedding:
      "This one is optional: without it, members name every voice in Who's who themselves.",
  };

  function checked(value: Date, timeZone: string | undefined): string {
    const minutes = Math.floor((Date.now() - value.getTime()) / 60_000);
    if (minutes < 1) return "checked just now";
    if (minutes < 60) return `checked ${minutes} min ago`;
    if (minutes < 24 * 60) return `checked ${Math.floor(minutes / 60)} h ago`;
    return `checked ${formatDate(value, "dayMonth", timeZone)}`;
  }

  function ago(value: Date): string {
    const minutes = Math.floor((Date.now() - new Date(value).getTime()) / 60_000);
    if (minutes < 1) return "under a minute";
    const days = Math.floor(minutes / 1440);
    const hours = Math.floor((minutes % 1440) / 60);
    const rest = minutes % 60;
    return [days && `${days} d`, hours && `${hours} h`, !days && rest && `${rest} min`]
      .filter(Boolean)
      .join(" ");
  }

  function until(value: Date): string {
    const seconds = Math.ceil((new Date(value).getTime() - Date.now()) / 1000);
    if (seconds <= 0) return "Due now";
    if (seconds < 60) return `In ${seconds} s`;
    return `In ${Math.ceil(seconds / 60)} min`;
  }

  function overrideFor(jobs: { job: AiJob; providerName: string; model: string }[], job: AiJob) {
    return jobs.find((assignment) => assignment.job === job);
  }

  let testing = $state<string | null>(null);
</script>

<svelte:head><title>AI providers — Admin — Libby</title></svelte:head>

<Breadcrumbs items={[{ label: "Admin", href: "/admin" }, { label: "AI providers" }]} />
<AdminTabs current="ai" />

{#each data.outages as outage (`${outage.providerId}:${outage.job}`)}
  <p class="notice" role="status">
    <strong>Libby can't reach {outage.providerName} for {OUTAGE_JOBS[outage.job]}.</strong>
    <a href="#outages">See the outage</a>
  </p>
{/each}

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
                {#if data.outages.some((outage) => outage.providerId === provider.id)}
                  <span class="status warn">Unreachable</span>
                  <div class="sub"><a href="#outages">See the outage</a></div>
                {:else if provider.checkError}
                  <span class="status warn">Not reached</span>
                  <div class="sub" title={provider.checkError}>{provider.checkError}</div>
                {:else if provider.checkedAt}
                  <span class="status ok">Connected</span>
                  <div class="sub"><LocalTime value={provider.checkedAt} format={checked} /></div>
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

<section class="panel outages" id="outages" aria-labelledby="outages-heading">
  <h2 id="outages-heading">Outages</h2>
  {#if data.outages.length}
    <p class="muted">
      Libby can't reach these providers. Work that uses them is held, not failed, until a check
      gets an answer or the hold runs out.
    </p>
    {#each data.outages as outage (`${outage.providerId}:${outage.job}`)}
      <article class="outage">
        <h3>
          <span class="status warn">Unreachable</span>
          <a href="/admin/ai/providers/{outage.providerId}">{outage.providerName}</a>
          <span>for {OUTAGE_JOBS[outage.job]}</span>
          {#if outage.baseUrl}<code>{outage.baseUrl}</code>{/if}
        </h3>
        <dl>
          <dt>Since</dt>
          <dd>
            <LocalTime value={outage.startedAt} format="dayMonthTime" />
            <span class="muted">({ago(outage.startedAt)})</span>
          </dd>
          <dt>Next check</dt>
          <dd>
            {#if outage.nextCheck.kind === "answered"}
              A check got an answer. Held work is trying again.
            {:else if outage.nextCheck.kind === "at"}
              {until(outage.nextCheck.at)}
              <span class="muted">
                (<LocalTime value={outage.nextCheck.at} format="dayMonthTime" />, {outage.probes}
                {outage.probes === 1 ? "check" : "checks"} so far)
              </span>
            {:else}
              When work next needs it
            {/if}
          </dd>
          <dt>Held</dt>
          <dd>
            {#if outage.held.length}
              <ul>
                {#each outage.held as entry (entry.job)}
                  <li>
                    {AI_JOB_LABELS[entry.job].name}:
                    {#if entry.sessions}
                      {entry.sessions} {entry.sessions === 1 ? "session" : "sessions"}
                    {:else}<span class="muted">nothing waiting</span>{/if}
                  </li>
                {/each}
              </ul>
            {:else}
              <span class="muted">
                Nothing. No campaign sends its {OUTAGE_JOBS[outage.job]} to this provider.
              </span>
            {/if}
          </dd>
          <dt>Last error</dt>
          <dd class="error">{outage.error}</dd>
        </dl>
      </article>
    {/each}
  {:else}
    <p class="muted" role="status">No outages right now.</p>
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
  .outages > p {
    margin: 0.25rem 0 0;
  }
  .outage {
    margin-top: 1rem;
    padding: 0.75rem 1rem;
    background: var(--surface);
    border: 1px solid var(--edge);
    border-left: 3px solid var(--warn);
    border-radius: 4px;
  }
  .outage h3 {
    display: flex;
    flex-wrap: wrap;
    gap: 0.25rem 0.6rem;
    align-items: baseline;
    margin: 0;
    font-size: 1rem;
  }
  .outage h3 code {
    color: var(--ink-soft);
    overflow-wrap: anywhere;
  }
  .outage dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.35rem 1rem;
    margin: 0.75rem 0 0;
  }
  .outage dt {
    color: var(--ink-soft);
  }
  .outage dd {
    margin: 0;
    min-width: 0;
  }
  .outage ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .outage .error {
    font-family: var(--font-mono);
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }
  @media (max-width: 30rem) {
    .outage dl {
      grid-template-columns: 1fr;
      gap: 0.1rem;
    }
    .outage dd + dt {
      margin-top: 0.5rem;
    }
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
