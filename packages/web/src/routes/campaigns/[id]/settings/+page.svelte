<script lang="ts">
  import { enhance } from "$app/forms";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { AI_JOB_LABELS, AI_JOB_ORDER } from "$lib/ai-settings";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();
</script>

<svelte:head><title>Settings — {data.campaign.name}</title></svelte:head>

<Breadcrumbs
  items={[
    { label: data.campaign.name, href: `/campaigns/${data.campaign.id}` },
    { label: "Settings" },
  ]}
/>

<div class="panel">
  <p class="eyebrow">{data.campaign.name}</p>
  <h1>Campaign settings</h1>

  {#if form?.message}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  <form
    method="POST"
    action="?/details"
    use:enhance={() => async ({ update }) => update({ reset: false })}
  >
    <label class="field">
      Name
      <input class="input" name="name" value={data.campaign.name} maxlength="200" required />
    </label>
    <label class="field">
      Description
      <textarea class="input" name="description" rows="3">{data.campaign.description ?? ""}</textarea>
    </label>
    <div class="actions">
      <button type="submit" class="btn">Save</button>
      {#if form?.saved}<span role="status">Saved.</span>{/if}
    </div>
  </form>
</div>

<div class="panel discord">
  <h2>Discord</h2>
  {#if data.campaign.guildName}
    <p>
      Linked to <strong>{data.campaign.guildName}</strong>.
      {#if data.reminderChannel}
        Reminders post in <strong>#{data.reminderChannel}</strong>. To change the channel, run
        <code>/reminder</code> in the channel you want.
      {:else}
        Run <code>/reminder</code> in a channel to post session reminders there.
      {/if}
    </p>
  {:else}
    <p>
      Not linked to a Discord server. To have Libby record sessions in Discord, run
      <code>/link-campaign</code> in your server and pick this campaign.
    </p>
  {/if}
</div>

<div class="panel recording">
  <h2>Recording</h2>

  {#if form?.recordingMessage}
    <p class="form-error" role="alert">{form.recordingMessage}</p>
  {/if}

  <form
    method="POST"
    action="?/recording"
    use:enhance={() => async ({ update }) => update({ reset: false })}
  >
    <fieldset>
      <legend>Who can start and stop recording in Discord?</legend>
      <label class="choice">
        <input
          type="radio"
          name="recordingControl"
          value="members"
          checked={data.campaign.recordingControl === "members"}
        />
        <span>
          <strong>Any campaign member</strong>
          <span class="muted">The DM and every player.</span>
        </span>
      </label>
      <label class="choice">
        <input
          type="radio"
          name="recordingControl"
          value="dm"
          checked={data.campaign.recordingControl === "dm"}
        />
        <span>
          <strong>Only the DM</strong>
          <span class="muted">Players can still follow the live transcript.</span>
        </span>
      </label>
    </fieldset>
    <p class="muted">
      This covers <code>/start</code>, <code>/stop</code> and the Stop recording button on the notice
      Libby posts when a recording starts.
    </p>
    <div class="actions">
      <button type="submit" class="btn">Save</button>
      {#if form?.recordingSaved}<span role="status">Saved.</span>{/if}
    </div>
  </form>
</div>

<div class="panel ai">
  <h2>AI models</h2>
  <ul>
    {#each AI_JOB_ORDER as job (job)}
      {@const model = data.aiModels.find((entry) => entry.job === job)}
      <li>
        {AI_JOB_LABELS[job].name}:
        {#if model}
          <strong>{model.providerName} · {model.model}</strong>
          <span class="muted">{model.overridden ? "(chosen for this campaign)" : "(Libby's default)"}</span>
        {:else}
          <span class="muted">not set up yet</span>
        {/if}
      </li>
    {/each}
  </ul>
  <p class="muted">Libby chooses these models, so they can't be changed here.</p>
</div>

<style>
  .recording {
    margin-top: 1.25rem;
  }
  .recording h2 {
    margin: 0 0 0.5rem;
  }
  .recording form {
    margin-top: 0.5rem;
  }
  .recording p {
    margin: 0;
  }
  fieldset {
    display: grid;
    gap: 0.6rem;
    margin: 0;
    padding: 0;
    border: 0;
  }
  legend {
    margin-bottom: 0.6rem;
    padding: 0;
  }
  .choice {
    display: flex;
    gap: 0.7rem;
    align-items: flex-start;
    padding: 0.6rem 0.8rem;
    border: 1px solid var(--edge);
    border-radius: 6px;
    background: var(--surface);
    cursor: pointer;
  }
  .choice:has(input:checked) {
    border-color: var(--accent);
  }
  .choice input {
    flex: none;
    width: 1.1rem;
    height: 1.1rem;
    margin-top: 0.3rem;
    accent-color: var(--accent);
  }
  .choice > span {
    display: grid;
  }
  .ai {
    margin-top: 1.25rem;
  }
  .ai h2,
  .ai p {
    margin: 0 0 0.5rem;
  }
  .ai ul {
    margin: 0 0 0.5rem;
    padding-left: 1.2rem;
  }
  form {
    display: grid;
    gap: 1rem;
    max-width: 36rem;
    margin-top: 1rem;
  }
  .actions {
    display: flex;
    align-items: center;
    gap: 1rem;
  }
  .discord {
    margin-top: 1.25rem;
  }
  .discord h2,
  .discord p {
    margin: 0 0 0.5rem;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.85em;
    background: var(--surface-sunken);
    padding: 0.05rem 0.3rem;
    border-radius: 3px;
  }
</style>
