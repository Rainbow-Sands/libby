<script lang="ts">
  import type { AiJob, AiProviderKind, AiReasoningEffort } from "@rainbot/db";
  import {
    AI_JOB_LABELS,
    MODEL_KIND_LABELS,
    effortLabel,
    effortsFor,
    modelFitsJob,
    modelKind,
    providerFitsJob,
  } from "$lib/ai-settings";

  // Provider, model and thinking for one job. Field names are prefixed with
  // the job ("recaps.provider", "recaps.model", "recaps.effort").

  interface ProviderChoice {
    id: string;
    name: string;
    kind: AiProviderKind;
    enabledModels: string[];
  }

  let {
    job,
    providers,
    initial,
    disabled = false,
    allowNone = false,
  }: {
    job: AiJob;
    providers: ProviderChoice[];
    initial: { providerId: string; model: string; reasoningEffort: AiReasoningEffort | null } | null;
    disabled?: boolean;
    // Defaults may be left unset; an override always names a model.
    allowNone?: boolean;
  } = $props();

  const choices = $derived(providers.filter((provider) => providerFitsJob(provider.kind, job)));

  // A new pick only fills in the model when exactly one listed model suits
  // the job; otherwise the admin chooses. Never fall back to whatever sorts
  // first, which is often an embedding or speech model.
  function suggestedModel(choice: ProviderChoice | undefined): string {
    const suited = choice?.enabledModels.filter((id) => modelFitsJob(id, job)) ?? [];
    return suited.length === 1 ? suited[0]! : "";
  }

  // svelte-ignore state_referenced_locally
  let providerId = $state(initial?.providerId ?? (allowNone ? "" : (choices[0]?.id ?? "")));
  // svelte-ignore state_referenced_locally
  let model = $state(
    initial?.model ?? suggestedModel(choices.find((choice) => choice.id === providerId)),
  );
  // svelte-ignore state_referenced_locally
  let effort = $state(initial?.reasoningEffort ?? "");

  const provider = $derived(choices.find((choice) => choice.id === providerId));
  // The saved model stays pickable even if it is no longer listed.
  const models = $derived.by(() => {
    const listed = provider?.enabledModels ?? [];
    return model && !listed.includes(model) ? [model, ...listed] : listed;
  });
  const suited = $derived(models.filter((id) => modelFitsJob(id, job)));
  const unsuited = $derived(models.filter((id) => !modelFitsJob(id, job)));
  const efforts = $derived(provider ? effortsFor(provider.kind) : []);
  const needs = $derived(MODEL_KIND_LABELS[job === "transcription" ? "speech-to-text" : "text"]);

  function pickProvider(id: string) {
    providerId = id;
    const next = choices.find((choice) => choice.id === id);
    model = suggestedModel(next);
    if (next && effort && !effortsFor(next.kind).includes(effort as AiReasoningEffort)) {
      effort = "";
    }
  }

  const label = $derived(AI_JOB_LABELS[job].name);
</script>

<div class="picker">
  <select
    class="input"
    name="{job}.provider"
    aria-label="Provider for {label}"
    value={providerId}
    {disabled}
    onchange={(event) => pickProvider(event.currentTarget.value)}
  >
    {#if allowNone || !providerId}<option value="">Not set</option>{/if}
    {#each choices as choice (choice.id)}
      <option value={choice.id}>{choice.name}</option>
    {/each}
  </select>

  {#if provider}
    {#if models.length}
      <select
        class="input"
        name="{job}.model"
        aria-label="Model for {label}"
        bind:value={model}
        {disabled}
        required={!disabled}
      >
        <option value="">Choose a model…</option>
        {#each suited as id (id)}<option value={id}>{id}</option>{/each}
        {#if unsuited.length}
          <optgroup label="Probably won't work here">
            {#each unsuited as id (id)}
              <option value={id}>{id}</option>
            {/each}
          </optgroup>
        {/if}
      </select>
    {:else}
      <input
        class="input mono"
        name="{job}.model"
        aria-label="Model for {label}"
        placeholder="Model ID"
        bind:value={model}
        {disabled}
        required={!disabled}
      />
    {/if}

    {#if job !== "transcription"}
      <select
        class="input"
        name="{job}.effort"
        aria-label="Thinking for {label}"
        bind:value={effort}
        {disabled}
      >
        <option value="">{effortLabel(null)}</option>
        {#each efforts as value (value)}<option {value}>{effortLabel(value)}</option>{/each}
      </select>
    {/if}
    {#if model && !modelFitsJob(model, job)}
      <span class="warn note" role="status">
        <code>{model}</code> looks like {MODEL_KIND_LABELS[modelKind(model)]}. {label} needs
        {needs}.
      </span>
    {/if}
  {:else if !choices.length}
    <span class="muted note">
      {job === "transcription" ? "Add an OpenAI-compatible provider first." : "Add a provider first."}
    </span>
  {/if}
</div>

<style>
  .picker {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    align-items: center;
  }
  .picker .input {
    max-width: 100%;
  }
  .mono {
    font-family: var(--font-mono);
    font-size: 0.9rem;
  }
  .note {
    font-size: 0.9rem;
  }
  .warn {
    flex-basis: 100%;
    color: var(--warn);
  }
</style>
