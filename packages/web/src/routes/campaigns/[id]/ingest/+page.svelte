<script lang="ts">
  import { plural } from "$lib/billing";
  import { deserialize } from "$app/forms";
  import type { ActionResult } from "@sveltejs/kit";
  import { keepsFor } from "$lib/audio-kept";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import UploadProgress from "$lib/components/UploadProgress.svelte";
  import { initialPlayedAt } from "$lib/played-at";
  import { describeUnusable, RECORDING_ACCEPT } from "$lib/audio-file";
  import {
    CHOOSE_ANOTHER_SPEAKER,
    describeGoneSpeaker,
    EARLIER_DETAILS_KEPT,
    EARLIER_DETAILS_WRONG,
    EARLIER_DETAILS_WRONG_ASK,
    UPLOAD_INTERRUPTED,
    UPLOAD_NOT_SAVED,
    UPLOAD_PENDING,
    UPLOAD_TOO_LARGE,
    UPLOAD_UNCERTAIN,
    UPLOAD_UNCERTAIN_HERE,
    uploadOutcome,
    type SavedUpload,
  } from "$lib/upload-result";
  import { uploadFate, uploadTicket, type UploadFate, type UploadTicket } from "$lib/upload-ticket";
  import type { ActionData, PageData } from "./$types";

  type Mode = "room" | "tracks";

  let { data, form }: { data: PageData; form: ActionData } = $props();
  // Who can be chosen as a speaker, asked again before each upload.
  // svelte-ignore state_referenced_locally
  let members = $state(data.campaign.members);
  const newRow = (id: number) => ({ id, userId: members[0]?.id ?? "" });
  let rows = $state([newRow(0)]);
  let nextId = 1;

  // A failed per-player upload comes back to this page, so it reopens on that
  // form.
  // svelte-ignore state_referenced_locally
  let mode = $state<Mode>(form?.message ? "tracks" : "room");

  let recording = $state<File | null>(null);
  let dragging = $state(false);
  // A per-player upload the action turned down, sent without JavaScript,
  // comes back as a new page: it keeps the date that was entered. One sent
  // from this page (XHR, either form) leaves the field as it is.
  // svelte-ignore state_referenced_locally
  let playedAt = $state(initialPlayedAt(form?.playedAt, new Date()));
  // Everyone in the campaign is a fair first guess for who talks.
  // svelte-ignore state_referenced_locally
  let speakers = $state(String(Math.max(2, data.campaign.members.length)));
  // The date played, as an ISO time from the browser's own time zone, for
  // the per-player form (the single recording sends it in its query).
  let playedAtIso = $derived.by(() => {
    const started = new Date(playedAt);
    return Number.isNaN(started.getTime()) ? "" : started.toISOString();
  });
  let progress = $state<number | null>(null);
  let uploadError = $state<string | null>(null);
  // Libby takes this many files in one upload (MULTIPART_LIMITS).
  const MAX_RECORDINGS = 50;
  // Set once a session was saved without some of the files.
  // svelte-ignore state_referenced_locally
  let saved = $state<SavedUpload | null>(form?.saved ?? null);
  // Set once the upload is safe and its session still to come.
  // svelte-ignore state_referenced_locally
  let pending = $state<{ unused: string[] } | null>(form?.pending ?? null);
  // Set when an earlier try had arrived, with other details than the form has now:
  // the page of its session, or null while that is still to come.
  let earlier = $state<{ url: string | null } | null>(null);

  // Reads who is in the campaign now. A row whose speaker left asks for another
  // one, rather than quietly showing the first in the list. Says why this
  // person can't upload here any more, if so. When the server doesn't answer,
  // nothing is known, and sending the upload tells. When it fails, it would take
  // no upload either (`serverAway`).
  let serverAway = false;
  async function refreshSpeakers(): Promise<string | null> {
    serverAway = false;
    try {
      const response = await fetch(`/campaigns/${data.campaign.id}/ingest/speakers`, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (response.status === 401 || response.status === 403) {
        return (await response.json()).message ?? null;
      }
      serverAway = response.status >= 500;
      if (!response.ok) return null;
      members = (await response.json()).members;
      rows = rows.map((row) =>
        members.some(({ id }) => id === row.userId) ? row : { ...row, userId: "" },
      );
    } catch {
      // Not known.
    }
    return null;
  }

  // Whether Libby can use the files, asked before hours of sending them.
  // `chosen` has the speaker of each one.
  async function usable(files: File[], chosen: string[] = []): Promise<boolean> {
    progress = 0;
    uploadError = null;
    const [refusal, problems] = await Promise.all([
      refreshSpeakers(),
      // A file the browser can't read fails to send too, which says so.
      describeUnusable(files).catch((): string[] => []),
    ]);
    const gone = files.filter((_, index) => {
      const speaker = chosen[index];
      return speaker !== undefined && !members.some(({ id }) => id === speaker);
    });
    if (gone.length > 0) {
      problems.push(...gone.map(({ name }) => describeGoneSpeaker(name)), CHOOSE_ANOTHER_SPEAKER);
    }
    if (refusal) problems.splice(0, problems.length, refusal);
    if (problems.length === 0) return true;
    progress = null;
    uploadError = problems.join(" ");
    return false;
  }

  function speakerOption(count: number): string {
    return count === 1 ? "Just 1" : `About ${count} (DM + ${plural(count - 1, "player")})`;
  }

  function chooseFile(file: File | undefined) {
    uploadError = null;
    recording = file ?? null;
  }

  function onDrop(event: DragEvent) {
    event.preventDefault();
    dragging = false;
    chooseFile(event.dataTransfer?.files[0]);
  }

  function fileSize(bytes: number): string {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
    return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
  }

  // XMLHttpRequest, because fetch cannot report upload progress. Null when the
  // connection fails.
  function send(
    url: string,
    headers: Record<string, string>,
    body: File | FormData,
  ): Promise<XMLHttpRequest | null> {
    return new Promise((resolve) => {
      const request = new XMLHttpRequest();
      request.open("POST", url);
      for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) progress = event.loaded / event.total;
      });
      request.addEventListener("load", () => resolve(request));
      request.addEventListener("error", () => resolve(null));
      request.send(body);
    });
  }

  // The name to send an upload under, or null when it is not to be sent: it was
  // sent before and is safe, or Libby can't take it now, which this then shows.
  // While nobody knows whether an earlier try arrived, one with other details isn't
  // sent: which of the two became the session couldn't be told any more.
  let earlierTryUnknown = false;
  async function ticketToSend(
    kind: Mode,
    ...upload: Parameters<typeof uploadTicket>
  ): Promise<UploadTicket | null> {
    const ticket = uploadTicket(...upload);
    earlierTryUnknown = false;
    if (!ticket.sentBefore) {
      if (serverAway) return refuse(UPLOAD_NOT_SAVED, ticket);
      ticket.sending();
      return ticket;
    }
    const fate = await uploadFate(data.campaign.id, kind, ticket.id, 0);
    earlierTryUnknown = fate.state === "unknown";
    if (fate.state === "saved" || fate.state === "pending") {
      if (ticket.changed) earlier = { url: fate.state === "saved" ? fate.url : null };
      show(fate, ticket);
      return null;
    }
    if (serverAway) return refuse(UPLOAD_NOT_SAVED, ticket);
    if (earlierTryUnknown && ticket.changed) {
      show(fate, ticket);
      return null;
    }
    // One whose session was deleted is meant to be there again.
    if (fate.state === "deleted") ticket.forget();
    const next = fate.state === "deleted" ? uploadTicket(...upload) : ticket;
    next.sending();
    return next;
  }

  // No answer of Libby's came. `answered` when something else did, such as a
  // proxy's page or an error she didn't expect.
  async function findOut(kind: Mode, ticket: UploadTicket, answered: boolean) {
    progress = 1;
    const fate = await uploadFate(data.campaign.id, kind, ticket.id);
    show(fate, ticket);
    if (fate.state === "none" || fate.state === "deleted") {
      uploadError = answered ? UPLOAD_NOT_SAVED : UPLOAD_INTERRUPTED;
    }
  }

  function show(fate: UploadFate, ticket: UploadTicket) {
    if (fate.state === "saved") {
      ticket.forget();
      // The page says first what is different about it.
      if (earlier) progress = null;
      else window.location.assign(fate.url);
      return;
    }
    progress = null;
    if (fate.state === "pending") pending = { unused: [] };
    if (fate.state === "unknown") {
      uploadError = uncertain(ticket);
    }
    if (fate.state === "pending") ticket.forget();
  }

  async function uploadRecording(event: SubmitEvent) {
    event.preventDefault();
    if (!recording || progress !== null) return;
    const file = recording;
    const started = new Date(playedAt);
    if (Number.isNaN(started.getTime())) {
      uploadError = "Choose when the session was played.";
      return;
    }
    const query = new URLSearchParams({ name: file.name, playedAt: started.toISOString() });
    if (speakers) query.set("speakers", speakers);
    if (!(await usable([file]))) return;
    const ticket = await ticketToSend("room", data.campaign.id, [file], [
      started.toISOString(),
      speakers,
    ]);
    if (!ticket) return;
    query.set("upload", ticket.id);

    const request = await send(
      `/campaigns/${data.campaign.id}/ingest/recording?${query}`,
      { "content-type": file.type || "application/octet-stream", accept: "application/json" },
      file,
    );
    const answer = request && parse(request.responseText);
    if (answer?.url) return show({ state: "saved", url: answer.url }, ticket);
    if (answer?.pending) return show({ state: "pending" }, ticket);
    if (request?.status === 413) return refuse(UPLOAD_TOO_LARGE, ticket);
    // An error she didn't expect says nothing of the upload.
    if (request && answer?.message && request.status !== 500) return refuse(answer.message, ticket);
    await findOut("room", ticket, request !== null);
  }

  // That this try added nothing says nothing of an earlier one.
  function refuse(message: string, ticket: UploadTicket): null {
    progress = null;
    uploadError =
      message === UPLOAD_NOT_SAVED && earlierTryUnknown ? uncertain(ticket) : message;
    return null;
  }

  function uncertain(ticket: UploadTicket): string {
    return ticket.lasts() ? UPLOAD_UNCERTAIN : UPLOAD_UNCERTAIN_HERE;
  }

  function parse(text: string): { url?: string; pending?: true; message?: string } | null {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // The per-player form goes to its action the same way, for the same
  // progress bar. `x-sveltekit-action` makes the action answer in JSON
  // (redirect or failure) instead of a page.
  async function uploadTracks(event: SubmitEvent) {
    event.preventDefault();
    if (progress !== null) return;
    const formElement = event.currentTarget as HTMLFormElement;
    const body = new FormData(formElement);
    const files = body.getAll("audio").filter((entry) => entry instanceof File);
    const chosen = body.getAll("userId").map(String);
    if (!(await usable(files, chosen))) return;
    const ticket = await ticketToSend("tracks", data.campaign.id, files, [
      playedAtIso,
      ...chosen,
    ]);
    if (!ticket) return;

    const request = await send(
      `${formElement.action.split("?")[0]}?upload=${ticket.id}`,
      { accept: "application/json", "x-sveltekit-action": "true" },
      body,
    );
    if (!request) return findOut("tracks", ticket, false);
    let result: ActionResult | null = null;
    try {
      result = deserialize(request.responseText);
    } catch {
      // Not the action's answer; uploadOutcome falls back.
    }
    const outcome = uploadOutcome(request.status, result);
    if (outcome.kind === "redirect") {
      return show({ state: "saved", url: outcome.location }, ticket);
    }
    if (outcome.kind === "lost") return findOut("tracks", ticket, true);
    if (outcome.kind === "error") {
      refuse(outcome.message, ticket);
      // Someone may have left while it was being sent.
      void refreshSpeakers();
      return;
    }
    ticket.forget();
    progress = null;
    if (outcome.kind === "saved") saved = outcome.saved;
    else pending = { unused: outcome.unused };
  }

  // An error belongs to the form it came from.
  function chooseMode(next: Mode) {
    if (next !== mode) uploadError = null;
    mode = next;
  }

  function addRecording() {
    rows = [...rows, newRow(nextId++)];
  }

  function removeRecording(id: number) {
    if (rows.length > 1) rows = rows.filter((row) => row.id !== id);
  }

  function memberLabel(member: PageData["campaign"]["members"][number]): string {
    return member.characterName ? `${member.username} — ${member.characterName}` : member.username;
  }
</script>

<svelte:head><title>Upload a session — {data.campaign.name}</title></svelte:head>

<Breadcrumbs
  items={[
    { label: data.campaign.name, href: `/campaigns/${data.campaign.id}` },
    { label: "Upload a session" },
  ]}
/>

<div class="panel">
  <h1>Upload a session</h1>
  {#if saved}
    <div role="alert">
      <p>Libby saved the session without these files:</p>
      <ul>
        {#each saved.unused as reason, index (index)}<li>{reason}</li>{/each}
      </ul>
      <p><a href={saved.url}>Open the session</a></p>
    </div>
  {:else if earlier?.url}
    <div role="alert">
      <p>{EARLIER_DETAILS_KEPT}</p>
      <p>{data.canDelete ? EARLIER_DETAILS_WRONG : EARLIER_DETAILS_WRONG_ASK}</p>
      <p><a href={earlier.url}>Open the session</a></p>
    </div>
  {:else if pending}
    <div role="alert">
      <p>{UPLOAD_PENDING}</p>
      {#if earlier}<p>{EARLIER_DETAILS_KEPT}</p>{/if}
      {#if pending.unused.length > 0}
        <ul>
          {#each pending.unused as reason, index (index)}<li>{reason}</li>{/each}
        </ul>
      {/if}
      <p><a href={`/campaigns/${data.campaign.id}`}>Back to {data.campaign.name}</a></p>
    </div>
  {:else}
  {#if data.waits}
    <p class="trial" role="note">
      {#if data.audioKeepDays === null}
        Upload as usual and Libby will keep the recording safe. She'll write it up once a subscription
        is active for this campaign.
      {:else}
        Upload as usual and Libby will keep the audio for {keepsFor(data.audioKeepDays)}. If a
        subscription is active for this campaign by then, she'll write it up.
      {/if}
    </p>
  {/if}
  {#if data.trialRemaining !== null}
    <p class="trial">
      The DM has {plural(data.trialRemaining, "free trial session")} left. This upload uses {data.trialRemaining === 1 ? "it" : "one"}
      when Libby starts working on it. If the session fails, it doesn't count.
    </p>
  {/if}
  <div class="seg" role="group" aria-label="Recording type">
    <!-- Both forms share the upload's progress, so the mode stays put while
         an upload runs. -->
    <button
      type="button"
      aria-pressed={mode === "room"}
      disabled={progress !== null}
      onclick={() => chooseMode("room")}
      >One recording of the table</button
    >
    <button
      type="button"
      aria-pressed={mode === "tracks"}
      disabled={progress !== null}
      onclick={() => chooseMode("tracks")}
      >A file per player</button
    >
  </div>

  {#if mode === "room"}
  <p class="muted">
    One file from a phone or microphone in the middle of the table. Libby works out who is speaking
    and asks you to confirm.
  </p>

  <form class="room" onsubmit={uploadRecording}>
    <label
      class="drop"
      class:dragging
      ondragover={(event) => {
        event.preventDefault();
        dragging = true;
      }}
      ondragleave={() => (dragging = false)}
      ondrop={onDrop}
    >
      {#if recording}
        <b>{recording.name}</b>
        <span class="muted">{fileSize(recording.size)} · <span class="link">choose another file</span></span>
      {:else}
        <b>Drop the recording here</b>
        <span class="muted"
          >or <span class="link">choose a file</span> · m4a, mp3, wav, ogg, flac and most others</span
        >
      {/if}
      <input
        class="visually-hidden"
        type="file"
        accept={RECORDING_ACCEPT}
        onchange={(event) => chooseFile(event.currentTarget.files?.[0])}
      />
    </label>

    <div class="details">
      <label class="field">
        Played on
        <input class="input" type="datetime-local" bind:value={playedAt} required />
      </label>
      <label class="field">
        People talking
        <select class="input" bind:value={speakers}>
          {#each Array.from({ length: 12 }, (_, index) => index + 1) as count (count)}
            <option value={String(count)}>{speakerOption(count)}</option>
          {/each}
          <option value="">Not sure</option>
        </select>
      </label>
    </div>

    {#if uploadError}
      <p class="form-error" role="alert">{uploadError}</p>
    {/if}
    {#if progress !== null}
      <UploadProgress {progress} saving="Saving the recording…" />
    {/if}
    <button type="submit" class="btn" disabled={!recording || progress !== null}
      >{data.waits ? "Upload" : "Upload and transcribe"}</button
    >
  </form>
  {:else}
  <p class="muted">
    Add one recording per player, such as a Craig export. Libby treats them all as starting at the
    same time, so the transcript stays in order.
  </p>

  <form method="POST" enctype="multipart/form-data" onsubmit={uploadTracks}>
    <!-- First, so the action has the date before any recording arrives. -->
    <input type="hidden" name="playedAt" value={playedAtIso} />
    <div class="details tracks-details">
      <label class="field">
        Played on
        <input class="input" type="datetime-local" bind:value={playedAt} required />
      </label>
    </div>
    <div class="recordings">
      {#each rows as row (row.id)}
        <fieldset>
          <legend>Recording {row.id + 1}</legend>
          <label>
            Speaker
            <select name="userId" bind:value={row.userId} required>
              {#if !row.userId}<option value="" disabled>Choose a speaker</option>{/if}
              {#each members as member (member.id)}
                <option value={member.id}>{memberLabel(member)}</option>
              {/each}
            </select>
          </label>
          <label>
            Audio file
            <input name="audio" type="file" accept={RECORDING_ACCEPT} required />
          </label>
          {#if rows.length > 1}
            <button type="button" class="remove" onclick={() => removeRecording(row.id)}>Remove</button>
          {/if}
        </fieldset>
      {/each}
    </div>

    {#if uploadError ?? form?.message}
      <p class="error" role="alert">{uploadError ?? form?.message}</p>
    {/if}
    {#if progress !== null}
      <div class="uploading">
        <UploadProgress {progress} saving="Saving the recordings…" />
      </div>
    {/if}
    <div class="actions">
      <button type="button" class="secondary" onclick={addRecording} disabled={progress !== null || rows.length >= MAX_RECORDINGS}
        >Add another recording</button
      >
      <button type="submit" disabled={progress !== null}
        >{data.waits ? "Upload" : "Upload and transcribe"}</button
      >
    </div>
  </form>
  {/if}
  {/if}
</div>

<style>
  h1 {
    margin-bottom: 0.75rem;
  }
  .seg {
    display: inline-grid;
    grid-template-columns: 1fr 1fr;
    max-width: 100%;
    margin-bottom: 0.75rem;
    border: 1px solid var(--edge);
    border-radius: 4px;
    overflow: hidden;
  }
  .seg button {
    background: var(--surface);
    color: var(--ink);
    border-radius: 0;
    padding: 0.4rem 0.8rem;
    line-height: 1.25;
  }
  .seg button[aria-pressed="true"] {
    background: var(--accent);
    color: var(--surface);
  }
  .room {
    display: grid;
    gap: 1rem;
  }
  .drop {
    display: grid;
    gap: 0.35rem;
    justify-items: center;
    padding: 1.6rem 1rem;
    text-align: center;
    background: var(--surface-sunken);
    border: 2px dashed var(--edge);
    border-radius: 6px;
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .drop.dragging,
  .drop:focus-within {
    border-color: var(--gold);
  }
  .link {
    color: var(--link);
    text-decoration: underline;
  }
  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
  }
  .details {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr));
    gap: 0.75rem;
  }
  .tracks-details {
    margin-bottom: 1rem;
  }
  .room .btn {
    justify-self: start;
  }
  .uploading {
    display: grid;
    gap: 1rem;
    margin-top: 1rem;
  }
  .trial {
    background: var(--recap-soft);
    color: var(--recap);
    border-radius: 4px;
    padding: 0.5rem 0.75rem;
  }
  .recordings {
    display: grid;
    gap: 1rem;
  }
  .error {
    margin-top: 1rem;
  }
  fieldset {
    min-width: 0;
    display: grid;
    gap: 0.75rem;
    border: 1px solid var(--edge);
    border-radius: 4px;
    padding: 1rem;
  }
  label {
    display: grid;
    gap: 0.35rem;
    min-width: 0;
  }
  select, input {
    font: inherit;
    max-width: 100%;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.75rem;
    margin-top: 1rem;
  }
  button {
    background: var(--accent);
    color: var(--surface);
    border: 0;
    border-radius: 4px;
    cursor: pointer;
    font: inherit;
    padding: 0.5rem 0.8rem;
  }
  button:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
  .secondary, .remove {
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    color: var(--ink);
  }
  .remove {
    justify-self: start;
  }
  .error {
    color: var(--accent-bright);
  }
</style>
