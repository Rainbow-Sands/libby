<script lang="ts">
  import { enhance } from "$app/forms";
  import type { AiJob } from "@rainbot/db";
  import AiModelPicker from "$lib/components/AiModelPicker.svelte";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { AI_JOB_LABELS, AI_JOB_ORDER, effortLabel } from "$lib/ai-settings";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  // svelte-ignore state_referenced_locally
  let overridden = $state<AiJob[]>(data.overrides.map((assignment) => assignment.job));

  function defaultLine(job: AiJob): string {
    const saved = data.defaults.find((assignment) => assignment.job === job);
    if (!saved) return "No default is set for this job.";
    const parts = [saved.providerName, saved.model];
    if (job !== "transcription") parts.push(effortLabel(saved.reasoningEffort).toLowerCase());
    return `Default is ${parts.join(" · ")}`;
  }

  function toggle(job: AiJob, on: boolean) {
    overridden = on ? [...overridden, job] : overridden.filter((value) => value !== job);
  }
</script>

<svelte:head><title>{data.campaign.name} — AI providers — Libby</title></svelte:head>

<Breadcrumbs
  items={[
    { label: "Admin", href: "/admin" },
    { label: "AI providers", href: "/admin/ai" },
    { label: data.campaign.name },
  ]}
/>

<div class="panel">
  <p class="eyebrow">Campaign override</p>
  <h1>{data.campaign.name}</h1>
  <p class="muted">
    Turn on a job to give this campaign its own model. Jobs left off follow the defaults, including
    any later change to them.
  </p>

  <form method="POST" action="?/save" use:enhance>
    <div class="jobs">
      {#each AI_JOB_ORDER as job (job)}
        {@const on = overridden.includes(job)}
        <div class="job">
          <label class="check">
            <input
              type="checkbox"
              name="override"
              value={job}
              checked={on}
              onchange={(event) => toggle(job, event.currentTarget.checked)}
            />
            {AI_JOB_LABELS[job].name}
          </label>
          <div class="indent">
            <AiModelPicker
              {job}
              providers={data.providers}
              initial={data.overrides.find((assignment) => assignment.job === job) ??
                data.defaults.find((assignment) => assignment.job === job) ??
                null}
              disabled={!on}
            />
            <p class="muted note">{on ? defaultLine(job) : "Following the default"}</p>
          </div>
        </div>
      {/each}
    </div>

    {#if form?.message}<p class="form-error" role="alert">{form.message}</p>{/if}

    <div class="footer">
      {#if data.overrides.length}
        <button type="submit" class="danger" formaction="?/remove">Remove override</button>
      {:else}<span></span>{/if}
      <div class="buttons">
        <a href="/admin/ai">Cancel</a>
        <button type="submit" class="btn">Save override</button>
      </div>
    </div>
  </form>
</div>

<style>
  .panel {
    max-width: 56rem;
  }
  h1 {
    margin-bottom: 0.25rem;
  }
  form {
    display: grid;
    gap: 1.25rem;
    margin-top: 1.25rem;
  }
  .jobs {
    border: 1px solid var(--edge);
    border-radius: 4px;
  }
  .job {
    display: grid;
    gap: 0.6rem;
    padding: 1rem 1.1rem;
  }
  .job + .job {
    border-top: 1px solid var(--edge);
  }
  .check {
    display: flex;
    gap: 0.6rem;
    align-items: center;
    font-weight: 600;
  }
  .indent {
    display: grid;
    gap: 0.4rem;
    padding-left: 1.6rem;
  }
  .note {
    margin: 0;
    font-size: 0.9rem;
  }
  .footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
  }
  .buttons {
    display: flex;
    gap: 1rem;
    align-items: center;
  }
  .danger {
    font: inherit;
    color: var(--accent-bright);
    background: none;
    border: 0;
    padding: 0;
    text-decoration: underline;
    cursor: pointer;
  }
</style>
