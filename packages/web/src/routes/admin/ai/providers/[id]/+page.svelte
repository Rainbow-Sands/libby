<script lang="ts">
  import { applyAction, enhance } from "$app/forms";
  import type { SubmitFunction } from "@sveltejs/kit";
  import type { AiProviderKind } from "@rainbot/db";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import { AI_PROVIDER_KIND_LABELS } from "$lib/ai-settings";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const KINDS: AiProviderKind[] = ["anthropic", "openai", "openai-compatible"];
  const PLACEHOLDERS: Record<AiProviderKind, string> = {
    anthropic: "https://api.anthropic.com/v1",
    openai: "https://api.openai.com/v1",
    "openai-compatible": "http://llama-swap:8080/v1",
  };

  // svelte-ignore state_referenced_locally
  const saved = data.provider;
  let kind = $state<AiProviderKind>(saved?.kind ?? "openai-compatible");
  let name = $state(saved?.name ?? "");
  let baseUrl = $state(saved?.baseUrl ?? "");
  let apiKey = $state("");
  let discovered = $state<string[]>(saved?.discoveredModels ?? []);
  let enabled = $state<string[]>(saved?.enabledModels ?? []);
  let manual = $state("");
  let testing = $state(false);
  let test = $state<{ ok: true; count: number } | { ok: false; message: string } | null>(null);

  // Every model the admin can tick: found by a test, or added by hand.
  const models = $derived([...new Set([...discovered, ...enabled])]);

  function toggle(model: string, on: boolean) {
    enabled = on ? [...enabled, model] : enabled.filter((value) => value !== model);
  }

  function addManual() {
    const model = manual.trim();
    if (model && !enabled.includes(model)) enabled = [...enabled, model];
    manual = "";
  }

  const title = saved ? "Edit provider" : "Add provider";

  // Test connection stays on the page and fills in the model list; saving and
  // deleting behave as plain form posts.
  // The connection details a passing test used. Saving with the same details
  // tells the server to keep that result, so a new provider doesn't show
  // "Not tested" right after a passing test.
  let testedWith: string | null = null;
  const connection = (formData: FormData) =>
    JSON.stringify(["kind", "baseUrl", "apiKey", "removeKey"].map((key) => formData.get(key)));

  const submit: SubmitFunction = ({ action, formData }) => {
    if (!action.search.includes("/test")) {
      if (action.search.includes("/save") && testedWith === connection(formData)) {
        formData.set("tested", "on");
      }
      return;
    }
    testing = true;
    test = null;
    testedWith = null;
    const details = connection(formData);
    return async ({ result }) => {
      testing = false;
      if (result.type === "success" && Array.isArray(result.data?.models)) {
        const found = result.data.models as string[];
        discovered = found;
        // A first test enables everything it finds.
        if (!enabled.length) enabled = [...found];
        test = { ok: true, count: found.length };
        testedWith = details;
      } else if (result.type === "failure") {
        test = { ok: false, message: String(result.data?.testError ?? "The test failed.") };
      } else {
        await applyAction(result);
      }
    };
  };
</script>

<svelte:head><title>{saved?.name ?? "New provider"} — AI providers — Libby</title></svelte:head>

<Breadcrumbs
  items={[
    { label: "Admin", href: "/admin" },
    { label: "AI providers", href: "/admin/ai" },
    { label: saved?.name ?? "New provider" },
  ]}
/>

<div class="panel">
  <h1>{title}</h1>

  <form method="POST" action="?/save" use:enhance={submit}>
    <fieldset>
      <legend>Type</legend>
      <div class="kinds">
        {#each KINDS as value (value)}
          <label class="kind" class:selected={kind === value}>
            <input type="radio" name="kind" {value} bind:group={kind} />
            <span>
              <strong>{AI_PROVIDER_KIND_LABELS[value].name}</strong>
              <span class="muted hint">{AI_PROVIDER_KIND_LABELS[value].detail}</span>
            </span>
          </label>
        {/each}
      </div>
    </fieldset>

    <label class="field">
      <span class="label">Name</span>
      <input class="input" name="name" bind:value={name} maxlength="100" required />
      <span class="muted hint">Shown in model pickers and in processing logs.</span>
    </label>

    <label class="field">
      <span class="label">Base URL</span>
      <input
        class="input mono"
        name="baseUrl"
        bind:value={baseUrl}
        placeholder={PLACEHOLDERS[kind]}
        required={kind === "openai-compatible"}
      />
      <span class="muted hint">
        The address up to and including <code>/v1</code>.
        {kind === "openai-compatible" ? "" : "Leave blank to use the public API."}
      </span>
    </label>

    <div class="field">
      <label class="label" for="apiKey">
        API key {#if kind === "openai-compatible"}<span class="muted">(optional for local servers)</span
          >{/if}
      </label>
      <input
        class="input"
        id="apiKey"
        name="apiKey"
        type="password"
        bind:value={apiKey}
        autocomplete="off"
        placeholder={saved?.hasApiKey
          ? saved.apiKeyHint
            ? `Saved key ending in …${saved.apiKeyHint}`
            : "Saved key"
          : ""}
      />
      {#if saved?.hasApiKey}
        <label class="check"><input type="checkbox" name="removeKey" /> Remove the saved key</label>
      {/if}
      <span class="muted hint">
        {saved?.hasApiKey ? "Leave blank to keep the saved key. " : ""}Libby encrypts keys with the
        server's <code>SECRETS_KEY</code> and never sends them back to the browser.
      </span>
    </div>

    <div class="test">
      <button
        type="submit"
        class="btn quiet"
        formaction="?/test"
        formnovalidate
        disabled={testing}>{testing ? "Testing…" : "Test connection"}</button
      >
      {#if test?.ok}
        <span class="status ok" role="status">
          Connected. Found {test.count}
          {test.count === 1 ? "model" : "models"}.
        </span>
      {:else if test}
        <span class="status warn" role="alert">{test.message}</span>
      {/if}
    </div>

    <div class="field">
      <span class="label">Models</span>
      <span class="muted hint">
        Found at <code>/models</code> by Test connection. Untick a model to hide it from the pickers.
        Add one by hand if the server doesn't list it.
      </span>
      {#each discovered as model (model)}
        <input type="hidden" name="discoveredModels" value={model} />
      {/each}
      {#if models.length}
        <div class="models">
          {#each models as model (model)}
            <label class="check">
              <input
                type="checkbox"
                name="enabledModels"
                value={model}
                checked={enabled.includes(model)}
                onchange={(event) => toggle(model, event.currentTarget.checked)}
              />
              <code>{model}</code>
            </label>
          {/each}
        </div>
      {:else}
        <p class="empty">No models yet. Test the connection, or add one by hand.</p>
      {/if}
      <div class="manual">
        <input
          class="input mono"
          aria-label="Add a model by ID"
          placeholder="Model ID"
          bind:value={manual}
          onkeydown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              addManual();
            }
          }}
        />
        <button type="button" class="btn quiet" onclick={addManual}>Add</button>
      </div>
    </div>

    {#if form && "message" in form}<p class="form-error" role="alert">{form.message}</p>{/if}

    <div class="footer">
      {#if saved}
        <button type="submit" class="danger" formaction="?/delete" formnovalidate>
          Delete provider
        </button>
      {:else}<span></span>{/if}
      <div class="buttons">
        <a href="/admin/ai">Cancel</a>
        <button type="submit" class="btn">Save provider</button>
      </div>
    </div>
    {#if saved}
      <p class="muted hint">
        A provider that a default or an override still uses can't be deleted. Pick another model
        there first.
      </p>
    {/if}
  </form>
</div>

<style>
  .panel {
    max-width: 48rem;
  }
  form {
    display: grid;
    gap: 1.25rem;
    margin-top: 1rem;
  }
  fieldset {
    border: 0;
    padding: 0;
    margin: 0;
  }
  legend,
  .label {
    font-weight: 600;
  }
  legend {
    margin-bottom: 0.5rem;
  }
  .kinds {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(12rem, 1fr));
    gap: 0.6rem;
  }
  .kind {
    display: flex;
    gap: 0.6rem;
    align-items: flex-start;
    padding: 0.7rem 0.85rem;
    border: 1px solid var(--edge);
    border-radius: 4px;
    cursor: pointer;
  }
  .kind input {
    margin-top: 0.4rem;
  }
  .kind span {
    display: flex;
    flex-direction: column;
  }
  .kind.selected {
    border-color: var(--accent);
    box-shadow: inset 0 0 0 1px var(--accent);
    background: var(--surface-sunken);
  }
  .hint {
    font-size: 0.9rem;
  }
  .mono,
  code {
    font-family: var(--font-mono);
    font-size: 0.88rem;
  }
  .check {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }
  .test {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    align-items: center;
  }
  .status {
    border-radius: 3px;
    padding: 0.15rem 0.6rem;
  }
  .status.ok {
    color: var(--ok);
    background: var(--ok-soft);
  }
  .status.warn {
    color: var(--warn);
    background: var(--warn-soft);
    overflow-wrap: anywhere;
  }
  .models {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr));
    gap: 0.3rem 1.25rem;
  }
  .manual {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
  .manual .input {
    flex: 0 1 18rem;
  }
  .footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 0.75rem;
    padding-top: 1rem;
    border-top: 1px solid var(--edge);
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
