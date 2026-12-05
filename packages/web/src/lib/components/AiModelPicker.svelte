<script lang="ts">
  import type { AiJob, AiProviderKind, AiReasoningEffort } from "@rainbot/db";
  import { AI_JOB_LABELS, effortLabel, effortsFor, providerFitsJob } from "$lib/ai-settings";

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
  // svelte-ignore state_referenced_locally
  let providerId = $state(initial?.providerId ?? (allowNone ? "" : (choices[0]?.id ?? "")));
  // svelte-ignore state_referenced_locally
  let model = $state(initial?.model ?? choices.find((p) => p.id === providerId)?.enabledModels[0] ?? "");
  // svelte-ignore state_referenced_locally
  let effort = $state(initial?.reasoningEffort ?? "");

  const provider = $derived(choices.find((choice) => choice.id === providerId));
  // The saved model stays pickable even if it is no longer listed.
  const models = $derived.by(() => {
    const listed = provider?.enabledModels ?? [];
    return model && !listed.includes(model) ? [model, ...listed] : listed;
  });
  const efforts = $derived(provider ? effortsFor(provider.kind) : []);

  function pickProvider(id: string) {
    providerId = id;
    const next = choices.find((choice) => choice.id === id);
    model = next?.enabledModels[0] ?? "";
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
      >
        {#each models as id (id)}<option value={id}>{id}</option>{/each}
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
</style>
