<script lang="ts">
  import type { RecordingDoubt } from "@rainbot/db";
  import { renderMarkdown } from "$lib/markdown";
  import type { ActionData, PageData } from "./$types";
  import { page } from "$app/state";
  import { discordLoginHref } from "$lib/login";
  import {
    failedRegenerationNote,
    leftOutNote,
    RECAP_NAMES_BEHIND_NOTE,
    isBillingWait,
    recapEmptyText,
    regenerationBanner,
    roomStepRow,
    sessionState,
    WAITING_STEPS,
    deletionWarning,
    sessionTitle,
    WORLD_STALLED_LABEL,
  } from "$lib/sessions";
  import { goto, invalidateAll } from "$app/navigation";
  import { enhance } from "$app/forms";
  import type { SubmitFunction } from "@sveltejs/kit";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import TaperedRule from "$lib/components/TaperedRule.svelte";
  import SessionRecap from "$lib/components/SessionRecap.svelte";
  import SessionLedger from "$lib/components/SessionLedger.svelte";
  import WorldChanges from "$lib/components/WorldChanges.svelte";
  import WorldKeepsVoice from "$lib/components/WorldKeepsVoice.svelte";
  import SessionTranscript from "$lib/components/SessionTranscript.svelte";
  import WithNames from "$lib/components/WithNames.svelte";
  import { silentRecordingsNote } from "$lib/silent-recordings";
  import { keptTextNotes, missingAudioNote } from "$lib/transcript-gaps";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate, sameDay } from "$lib/dates";
  import { readerTimeZone } from "$lib/reader-time.svelte";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  type SessionTab = "recap" | "record" | "world" | "transcript";
  type Neighbour = NonNullable<NonNullable<PageData["sequence"]>["previous"]>;
  type SessionStatus = PageData["session"]["status"];

  type RoomProgress = NonNullable<PageData["roomProgress"]>;

  let streamedStatus = $state<SessionStatus | null>(null);
  let streamedProgress = $state<RoomProgress | null>(null);
  let roomProgress = $derived(streamedProgress ?? data.roomProgress);
  let speakersUrl = $derived(
    `/campaigns/${data.session.campaignId}/sessions/${data.session.id}/speakers`,
  );
  let sessionStatus = $derived(streamedStatus ?? data.session.status);
  // Why Libby is waiting for the AI settings; the live page streams changes.
  type WaitingFor = PageData["session"]["waitingFor"];
  let streamedWaitingFor = $state<{ value: WaitingFor } | null>(null);
  let waitingFor = $derived(
    streamedWaitingFor ? streamedWaitingFor.value : (data.session.waitingFor ?? null),
  );
  // Libby stopped partway through the session's run (or its regeneration):
  // the failures page lists it stuck. The live page streams changes.
  let streamedStalled = $state<boolean | null>(null);
  let stalled = $derived(streamedStalled ?? data.session.stalled);
  // She is out of voice and records nothing until she is back.
  let streamedDoubt = $state<RecordingDoubt | null | undefined>(undefined);
  let recordingDoubt = $derived(
    streamedDoubt === undefined ? data.session.recordingDoubt : streamedDoubt,
  );
  // How long the audio Libby still needs is kept, while there is a limit.
  type AudioKept = PageData["session"]["audioKept"];
  let streamedAudioKept = $state<{ value: AudioKept } | null>(null);
  let audioKept = $derived(streamedAudioKept ? streamedAudioKept.value : data.session.audioKept);
  // Libby stopped partway through its world update, by the same rule.
  let streamedWorldStalled = $state<boolean | null>(null);
  let worldStalled = $derived(streamedWorldStalled ?? data.session.worldStalled);
  // A regeneration of a finished session: the session stays done, with its
  // recap and transcript, and the run's step and hold show as notices. The
  // page follows the run over the transcript event stream and reloads once
  // it publishes or fails.
  type Regeneration = PageData["session"]["regeneration"];
  let streamedRegeneration = $state<{ value: Regeneration } | null>(null);
  let regeneration = $derived(
    streamedRegeneration ? streamedRegeneration.value : data.session.regeneration,
  );
  $effect(() => {
    if (!data.canViewDetails || !data.session.regeneration) return;
    const source = new EventSource(
      `/campaigns/${data.session.campaignId}/sessions/${data.session.id}/transcript/events`,
    );
    source.addEventListener("status", (event) => {
      const update = JSON.parse((event as MessageEvent<string>).data) as {
        waitingFor?: WaitingFor;
        regeneration?: Regeneration;
        stalled?: boolean;
        worldStalled?: boolean;
      };
      streamedWaitingFor = { value: update.waitingFor ?? null };
      streamedRegeneration = { value: update.regeneration ?? null };
      streamedStalled = update.stalled ?? false;
      streamedWorldStalled = update.worldStalled ?? false;
    });
    source.addEventListener("complete", () => {
      source.close();
      void invalidateAll().then(() => {
        streamedWaitingFor = null;
        streamedRegeneration = null;
        streamedStalled = null;
        streamedWorldStalled = null;
      });
    });
    return () => source.close();
  });
  // The pill and live banner both read this, so they never disagree.
  // A finished session's world update that stopped (the failures page lists
  // it stuck) reads as stalled, not on hold.
  let progress = $derived(
    sessionState({
      status: sessionStatus,
      waitingFor,
      step: regeneration?.step ?? null,
      stalled,
      worldStalled,
      kept: data.kept,
      laterInWorld: data.session.laterInWorld,
      recordingDoubt,
      audioKept,
    }),
  );
  // Voices left out since the recap and the notes were written. With nothing
  // rewriting them any more the note says so, unless an admin reads that in
  // failedRegenerationNote already.
  let recapNote = $derived(
    leftOutNote(
      "recap",
      data.session.recapLeftOut,
      data.session.recapNamesBehind && !regeneration && !data.failedRegeneration
        ? { renamed: data.session.recapRenamed }
        : null,
    ),
  );
  // The public page has no notes about its transcript.
  let hasLines = $derived("transcriptHasLines" in data.session && data.session.transcriptHasLines);
  let missingAudio = $derived(
    data.kept && missingAudioNote(data.transcriptGaps, data.unusedClips, data.kept),
  );
  // The files of a per-player upload in which Libby couldn't hear anyone, also as she finds
  // them.
  let streamedSilent = $state<{ session: string; value: PageData["silentRecordings"] } | null>(null);
  let silentRecordings = $derived(
    streamedSilent?.session === data.session.id ? streamedSilent.value : data.silentRecordings,
  );
  let silentNote = $derived(
    silentRecordings?.players.length
      ? silentRecordingsNote(silentRecordings, {
          // As loaded with what is kept: the streamed status is ahead of it when she finishes.
          status: data.session.status,
          kept: data.kept,
        })
      : null,
  );
  let recordNote = $derived(leftOutNote("record", data.session.recordLeftOut));
  let regenerationNotice = $derived(regenerationBanner(regeneration, waitingFor, stalled));

  function sessionTab(value: string | null): SessionTab {
    // "summary" is the Detailed Record tab's name before the session ledger.
    if (value === "record" || value === "summary") return "record";
    return value === "transcript" || value === "world" ? value : "recap";
  }

  let activeTab = $derived(sessionTab(page.url.searchParams.get("tab")));

  // The ⋯ menu is a <details>; close it on Escape (focus returns to its
  // button) and on a click anywhere outside it.
  let manageMenu = $state<HTMLDetailsElement>();
  let manageOpen = $state(false);
  $effect(() => {
    if (!manageOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      manageOpen = false;
      manageMenu?.querySelector("summary")?.focus();
    };
    const onPointer = (event: PointerEvent) => {
      if (!manageMenu?.contains(event.target as Node)) manageOpen = false;
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  });
  // Regenerating waits until the session is no longer being processed.
  let busy = $derived(
    Boolean(regeneration) ||
      ["recording", "detecting", "closing", "transcribing", "summarizing"].includes(data.session.status),
  );
  // Until the session is done there is no recap or world to show, so the
  // page is just the live transcript, without tabs.
  let inProgress = $derived(
    data.canViewDetails &&
      ["recording", "detecting", "closing", "transcribing", "summarizing"].includes(
        data.session.status,
      ),
  );
  let voices = $state(0);
  let now = $state(Date.now());

  $effect(() => {
    if (!inProgress) return;
    const timer = setInterval(() => (now = Date.now()), 30_000);
    return () => clearInterval(timer);
  });

  // A run held for days started on another day; say which.
  function formatStarted(date: Date, timeZone: string | undefined): string {
    return formatDate(date, sameDay(date, now, timeZone) ? "time" : "dayMonthTime", timeZone);
  }

  function formatSoFar(from: Date | string): string {
    const minutes = Math.max(0, Math.floor((now - new Date(from).getTime()) / 60_000));
    const hours = Math.floor(minutes / 60);
    return hours > 0 ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
  }

  const title = $derived(
    sessionTitle({
      title: data.session.title,
      number: data.sequence?.number,
      startedAt: data.session.startedAt,
    }, readerTimeZone()),
  );

  function confirmRegeneration(event: SubmitEvent) {
    if (!window.confirm("Regenerate the recap and title from this transcript?")) {
      event.preventDefault();
    }
  }

  function confirmTranscriptRegeneration(event: SubmitEvent) {
    if (
      !window.confirm(
        data.failure?.listenAgain?.question ??
        // A recording of the table whose voices were never found has no clips.
        (sessionStatus === "failed" && roomProgress?.turns === 0
          ? "Run this session again? Libby starts over: she listens to the whole recording, tells the voices apart and then transcribes it."
          : "Re-transcribe every saved audio clip and regenerate the recap and title? A clip Libby can't transcribe again keeps the text it has."),
      )
    ) {
      event.preventDefault();
    }
  }

  function confirmFailedTranscriptionRetry(event: SubmitEvent) {
    if (
      !window.confirm(
        data.failedTranscriptions === 0
          ? "Libby has already transcribed this session. Write its recap and title from that?"
          : "Re-transcribe only the failed audio clips and regenerate the recap and title?",
      )
    ) {
      event.preventDefault();
    }
  }

  function confirmUnsplitTracks(event: SubmitEvent) {
    if (!window.confirm(`Run this session again? ${data.unsplitTracksConfirm}`)) {
      event.preventDefault();
    }
  }

  function confirmFinishWithGaps(event: SubmitEvent) {
    if (
      !window.confirm(
        "Some of this session's audio isn't saved. Write the recap and title without it?",
      )
    ) {
      event.preventDefault();
    }
  }

  let deleteDialog = $state<HTMLDialogElement>();
  const deletion = $derived(data.deletionPlan);
  type Rollback = NonNullable<NonNullable<PageData["deletionPlan"]>["rollback"]>;

  function count(n: number, one: string, many: string): string {
    return `${n} ${n === 1 ? one : many}`;
  }

  // "…Libby will remove 2 pages it added and put 3 pages back as they were."
  function describeRollback(rollback: Rollback): string {
    const parts = [
      rollback.pagesCreated ? `remove ${count(rollback.pagesCreated, "page", "pages")} it added` : "",
      rollback.pagesRevised
        ? `put ${count(rollback.pagesRevised, "page", "pages")} back as ${rollback.pagesRevised === 1 ? "it was" : "they were"}`
        : "",
    ].filter(Boolean);
    return parts.length
      ? `The world pages go back to exactly how they were before it: Libby will ${parts.join(" and ")}.`
      : "Its mentions on the world pages go with it; no page changes otherwise.";
  }

  async function openDeleteDialog() {
    manageOpen = false;
    deleteError = null;
    // The status streams in while a session is in progress, but the plan
    // doesn't: read it again, so the dialog is true to where the session is.
    if (inProgress) await invalidateAll();
    deleteDialog?.showModal();
  }

  let deleting = $state(false);
  let deleteError = $state<string | null>(null);

  // One delete at a time. A refusal stays in the dialog, and the plan is read
  // again, since it usually means the world changed while the dialog was open.
  const submitDelete: SubmitFunction = () => {
    deleting = true;
    deleteError = null;
    return async ({ result, update }) => {
      if (result.type === "failure") {
        deleteError =
          typeof result.data?.message === "string"
            ? result.data.message
            : "Libby couldn't delete this session. Try again.";
        await invalidateAll();
        deleting = false;
        return;
      }
      await update();
      // A redirect leaves the page; anything else lets the person try again.
      if (result.type !== "redirect") deleting = false;
    };
  };

  async function onTranscriptComplete(status: SessionStatus | null) {
    streamedStatus = status;
    // Leaving the live page, stay on the transcript you were reading.
    if (inProgress) {
      await goto("?tab=transcript", { replaceState: true, noScroll: true, invalidateAll: true });
    } else if (status === "done") await invalidateAll();
    else return;
    // What was just loaded is newer.
    streamedSilent = null;
  }
</script>

<svelte:head>
  <title>{title} — Session</title>
  <meta property="og:title" content={data.preview.title}>
  <meta property="og:description" content={data.preview.description}>
  <meta property="og:type" content="article">
  <meta name="twitter:card" content="summary">
  <meta name="twitter:title" content={data.preview.title}>
  <meta name="twitter:description" content={data.preview.description}>
</svelte:head>

{#if data.sequence}
  <Breadcrumbs
    items={[
      { label: data.sequence.campaignName, href: `/campaigns/${data.session.campaignId}` },
      { label: `Session ${data.sequence.number}` },
    ]}
  />
{/if}

{#snippet stepper(target: Neighbour | null, label: string, forward: boolean)}
  {#if target}
    <a
      class="btn quiet step"
      href="/campaigns/{data.session.campaignId}/sessions/{target.id}"
      aria-label="{label}: Session {target.number}"
      title={sessionTitle(target, readerTimeZone())}
      >{#if !forward}<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 6l-6 6 6 6" /></svg
        >{/if}S{target.number}{#if forward}<svg viewBox="0 0 24 24" aria-hidden="true"
          ><path d="M9 6l6 6-6 6" /></svg
        >{/if}</a
    >
  {/if}
{/snippet}

<!-- For a per-player upload: the files in which Libby couldn't hear anyone. -->
{#snippet silentFiles()}
  {#if silentNote}
    <p class="partial" role="note">
      <WithNames text={silentNote} />
      {#if data.silentAdvice}<WithNames text={data.silentAdvice} />{/if}
    </p>
  {/if}
{/snippet}

<!-- Ends a sentence about a wait for billing: subscribe, renew or sponsor. -->
{#snippet billingAction()}
  {#if waitingFor === "billing" && data.billingLink}
    <a href={data.billingLink.href}>{data.billingLink.label}</a>
  {/if}
  {#if waitingFor === "billing" && data.billingAdmin}
    <span class="billing-admin">
      {data.billingAdmin.why}
      Give {data.billingAdmin.why ? "them" : (data.billingAdmin.dmName ?? "the DM")} credit or free access on the <a href="/admin">Members page</a>, and Libby will get to this session when its turn comes.
    </span>
  {/if}
{/snippet}

<div class="panel">
  <div class="title-row">
    <div class="title">
      <p class="eyebrow">
        {#if data.sequence}Session {data.sequence.number} ·{/if}
        <LocalTime value={data.session.startedAt} format="longDateTime" />
      </p>
      <h1>
        {title}
      </h1>
    </div>
    <div class="actions">
      {#if data.sequence}
        {@render stepper(data.sequence.previous, "Previous", false)}
        {@render stepper(data.sequence.next, "Next", true)}
      {/if}
      {#if data.canViewDetails && (data.canRegenerate || data.canDelete)}
        <details class="manage" bind:this={manageMenu} bind:open={manageOpen}>
          <summary class="btn quiet step" aria-label="Manage session" title="Manage session"
            ><svg viewBox="0 0 24 24" aria-hidden="true"
              ><circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle
                cx="19"
                cy="12"
                r="1.6"
              /></svg
            ></summary
          >
          <div class="menu">
            {#if data.canRegenerate && data.hasTranscript && !data.nothingToRecap}
              <form method="POST" action="?/regenerate" onsubmit={confirmRegeneration}>
                <button type="submit" disabled={busy}>Regenerate recap and title</button>
              </form>
            {/if}
            {#if data.canRegenerateTranscript}
              <form method="POST" action="?/regenerateTranscript" onsubmit={confirmTranscriptRegeneration}>
                <button type="submit" disabled={busy}>Regenerate transcript</button>
              </form>
            {/if}
            {#if data.canRetryWorldUpdate}
              <form method="POST" action="?/retryWorldUpdate">
                <!-- "Run again", as on the admin failures page; the hint says what runs. -->
                <button type="submit" disabled={busy} aria-label="Run again: world update"
                  >Run again<span class="hint">World update</span></button
                >
              </form>
            {/if}
            {#if data.canRegenerate && data.failedTranscriptions > 0 && !data.unsplitTracks}
              <form
                method="POST"
                action="?/retryFailedTranscriptions"
                onsubmit={confirmFailedTranscriptionRetry}
              >
                <button type="submit"
                  >Transcribe {data.failedTranscriptions} failed {data.failedTranscriptions === 1
                    ? "clip"
                    : "clips"} again</button
                >
              </form>
            {:else if data.canRegenerate && data.finishWithGaps}
              <form
                method="POST"
                action="?/retryFailedTranscriptions"
                onsubmit={confirmFinishWithGaps}
              >
                <button type="submit">Finish without lost clips</button>
              </form>
            {/if}
            {#if data.canDelete}
              <button type="button" class="danger" onclick={openDeleteDialog}>Delete session…</button>
            {/if}
          </div>
        </details>
      {/if}
    </div>
  </div>
  {#if data.canDelete}
    <dialog class="confirm-delete" bind:this={deleteDialog} aria-labelledby="delete-title">
      <h2 id="delete-title">
        {deletion?.refusal ? "Libby can't delete this session" : `Delete ${title}?`}
      </h2>
      {#if deletion?.refusal}
        <p>{deletion.refusal}</p>
        <div class="dialog-actions">
          <button type="button" class="btn" onclick={() => deleteDialog?.close()}>Close</button>
        </div>
      {:else}
        <p>{deletionWarning(deletion?.unrecapped ?? null)}</p>
        {#if deletion?.rollback}
          <div class="rollback" role="note">
            <p>
              <strong>Libby will also take this session out of the world.</strong>
              {describeRollback(deletion.rollback)}
            </p>
            {#if deletion.rollback.edits.length}
              <p>
                {deletion.rollback.edits.length === 1
                  ? "This Ask Libby change was made since, and Libby will undo it too:"
                  : `These ${deletion.rollback.edits.length} Ask Libby changes were made since, and Libby will undo them too:`}
              </p>
              <ul>
                {#each deletion.rollback.edits as edit (edit.id)}
                  <li>
                    {edit.summary}
                    <span class="muted">— {edit.appliedBy}, <LocalTime value={edit.appliedAt} format="dayMonth" /></span>
                  </li>
                {/each}
              </ul>
            {/if}
            {#if deletion.rollback.kindsKept}
              <p>
                Libby wrote this session into the world before she kept track of what she changed on
                a page beyond the text, so any page she moved from "other" to a person, place or
                thing keeps its new kind{deletion.rollback.playersKept
                  ? ", and a character page keeps the player Libby linked it to"
                  : ""}. Ask Libby to change a kind back if that's wrong.
              </p>
            {/if}
          </div>
        {/if}
        {#if data.sequence?.next}
          <p>
            Later sessions each move up one number, so Session {data.sequence.next.number} becomes
            Session {data.sequence.number}.
          </p>
        {/if}
        {#if deleteError}
          <p class="error" role="alert">{deleteError}</p>
        {/if}
        <form method="POST" action="?/delete" class="dialog-actions" use:enhance={submitDelete}>
          <input type="hidden" name="confirm" value="delete">
          {#each deletion?.rollback?.edits ?? [] as edit (edit.id)}
            <input type="hidden" name="edit" value={edit.id}>
          {/each}
          <button type="button" class="btn quiet" onclick={() => deleteDialog?.close()}
            >Keep session</button
          >
          <button type="submit" class="btn" disabled={deleting}>
            {deleting ? "Deleting…" : "Delete session"}
          </button>
        </form>
      {/if}
    </dialog>
  {/if}
  <TaperedRule />
  {#if roomProgress && sessionStatus !== "done"}
    {@const detecting = roomProgress.status === "detecting"}
    {@const transcribing = !detecting && roomProgress.transcribed < roomProgress.turns}
    {@const writing = sessionStatus === "summarizing"}
    {@const failed = sessionStatus === "failed"}
    <!-- Also when there turned out to be none. -->
    {@const foundVoices = roomProgress.speakers > 0 || roomProgress.speakersConfirmed}
    <!-- The step Libby is on; stopped once the session has stalled. -->
    {@const stopped = progress.phase === "stalled"}
    {@const waits = progress.phase === "waiting"}
    <div class="room-steps" aria-label="Progress">
      <div class="done"><span class="k">✓</span>Uploaded</div>
      {#if detecting}
        {@const row = roomStepRow("detecting", stopped, undefined, waits)}
        <div class={row.stopped ? "stopped" : waits ? "todo" : "now"}><span class="k" aria-hidden="true">{row.marker}</span>{row.text}</div>
      {:else if foundVoices || !failed}
        <div class="done">
          <span class="k">✓</span>Found {roomProgress.speakers}
          {roomProgress.speakers === 1 ? "speaker" : "speakers"}
        </div>
      {/if}
      <!-- A failed session shows only the steps that were done. -->
      {#if transcribing && !failed}
        {@const row = roomStepRow("transcribing", stopped, roomProgress, waits)}
        <div class={row.stopped ? "stopped" : waits ? "todo" : "now"}>
          <span class="k" aria-hidden="true">{row.marker}</span><span class="grow"
            >{row.text}{#if row.bar !== null}<span class="bar"
                ><i style={`width: ${row.bar * 100}%`}></i></span
              >{/if}</span
          >
        </div>
      {:else if !detecting && !(failed && (transcribing || roomProgress.turns === 0))}
        <div class="done"><span class="k">✓</span>Transcribed</div>
      {:else if !failed}
        <div class="todo"><span class="k">○</span>Transcribe</div>
      {/if}
      {#if roomProgress.speakers > 0 && !detecting}
        {#if roomProgress.speakersConfirmed}
          <div class="done">
            <span class="k">✓</span><span>Speakers named · <a href={speakersUrl}>Change</a></span>
          </div>
        {:else}
          <div class="now">
            <span class="k">!</span><span
              >Who's who is ready for you · <a href={speakersUrl}>Match speakers</a></span
            >
          </div>
        {/if}
      {/if}
      {#if failed}
        <!-- The failure panel below says why; this only marks the step. -->
        <div class="failed">
          <span class="k">✕</span>{!foundVoices
            ? "Libby couldn't tell the voices apart in this recording, so it has no transcript or recap."
            : "No recap or world changes"}
        </div>
      {:else if writing}
        {@const row = roomStepRow("summarizing", stopped, undefined, waits)}
        <div class={row.stopped ? "stopped" : waits ? "todo" : "now"}><span class="k" aria-hidden="true">{row.marker}</span>{row.text}</div>
      {:else}
        <div class="todo">
          <span class="k">○</span>{#if waits}{WAITING_STEPS.summarizing}{:else}Recap and world updates{roomProgress.speakersConfirmed
            ? ", after transcription"
            : ", after Who's who"}{/if}
        </div>
      {/if}
    </div>
  {:else if progress.phase !== "done" && !inProgress && !regeneration && !data.failure}
    <!-- Visitors who aren't logged in see only the state. -->
    <p class="status"><span class="pill status-{progress.phase}">{progress.label}</span></p>
  {:else if roomProgress && roomProgress.speakers > 0}
    <p class="muted room-note">Recorded at the table · <a href={speakersUrl}>Who's who</a></p>
  {/if}
  {#if data.failure}
    <!-- Only a failed session has a failure, and sessionState never puts a
         failed session on hold, so this panel and an On hold notice never
         show together. -->
    <section class="failure" aria-labelledby="failure-heading">
      <h2 id="failure-heading">Libby couldn't finish this session</h2>
      <p class="failure-reason">{data.failure.reason}</p>
      <!-- What happens next: the same for the DM and players. -->
      {#if data.failure.next}<p class="muted">{data.failure.next}</p>{/if}
      {#if data.failure.fix}
        <!-- Site admins only. A failed run's retries are used up, or retrying
             can't fix it, and Libby doesn't restart it: the admin fixes the
             cause, then runs it again once. -->
        <p class="failure-fix">
          <strong>To fix:</strong>
          {data.failure.fix.text}
          {#if data.failure.fix.href}<a href={data.failure.fix.href}>{data.failure.fix.label}</a>{/if}
        </p>
        {#each data.failure.fix.also?.split("\n\n") ?? [] as paragraph}<p class="failure-fix">{paragraph}</p>{/each}
      {/if}
      {#if data.canRegenerate && data.failure.recoverable}
        <!-- Checked again by each action. -->
        <div class="failure-actions">
          {#if data.failedTranscriptions === 0 && data.finishWithGaps}
            <form
              method="POST"
              action="?/retryFailedTranscriptions"
              onsubmit={confirmFinishWithGaps}
            >
              <button class="btn" type="submit">Finish without lost clips</button>
            </form>
            <span class="muted">The lost clips stay as gaps in the transcript.</span>
          {:else}
            <form
              method="POST"
              action={data.unsplitTracks || data.failedTranscriptions > 0 || data.continueFromClips
                ? "?/retryFailedTranscriptions"
                : data.hasTranscript && !data.failure.listenAgain
                  ? "?/regenerate"
                  : "?/regenerateTranscript"}
              onsubmit={data.unsplitTracks
                ? confirmUnsplitTracks
                : data.failedTranscriptions > 0 || data.continueFromClips
                  ? confirmFailedTranscriptionRetry
                  : data.hasTranscript && !data.failure.listenAgain
                    ? confirmRegeneration
                    : confirmTranscriptRegeneration}
            >
              <button class="btn" type="submit"
                >{data.failure.listenAgain ? "Regenerate transcript" : "Run again"}</button
              >
            </form>
            <span class="muted">Once the cause is fixed. What Libby has already transcribed is kept.</span>
          {/if}
        </div>
      {/if}
      {#if data.failure.detail}
        <details class="failure-detail">
          <summary>Technical details</summary>
          <code>{data.failure.detail}</code>
        </details>
      {/if}
    </section>
  {/if}

  {#if inProgress}
    {#if form?.message}
      <p class="error" role="alert">{form.message}</p>
    {/if}
    {#if progress.holdNotice}
      <p class="partial" class:waiting={isBillingWait(waitingFor)} role="status">
        <!-- A recording isn't waiting, only its recap. -->
        {#if !isBillingWait(waitingFor)}<strong>On hold.</strong>{/if}
        {progress.holdNotice}
        {@render billingAction()}
      </p>
    {/if}
    <div
      class="live-banner"
      class:recording={progress.phase === "recording"}
      class:held={["on_hold", "stalled", "not_recording", "maybe_recording"].includes(progress.phase)}
      class:waiting={progress.phase === "waiting"}
      role={["on_hold", "waiting", "stalled", "not_recording", "maybe_recording"].includes(progress.phase) ? "status" : undefined}
    >
      <span class="live-state"
        ><span class="live-dot" aria-hidden="true"></span>{progress.label}</span
      >
      <span class="live-facts">
        Started <LocalTime value={data.session.startedAt} format="time" />
        {#if progress.phase === "recording"}· {formatSoFar(data.session.startedAt)} so far{/if}
        {#if voices > 0}· {voices} {voices === 1 ? "voice" : "voices"}{/if}
      </span>
      {#if progress.note}
        <span class="live-note">
          {roomProgress && !roomProgress.speakersConfirmed && progress.phase === "processing" && sessionStatus !== "detecting"
            ? "The session has ended. Libby writes the recap once the voices are named in Who's who."
            : progress.note}
          {#if progress.phase === "waiting"}{@render billingAction()}{/if}
        </span>
      {/if}
    </div>
    {@render silentFiles()}
    <SessionTranscript
      campaignId={data.session.campaignId}
      sessionId={data.session.id}
      active
      status={sessionStatus}
      {waitingFor}
      {stalled}
      {recordingDoubt}
      roster={data.roster}
      bind:voices
      onstatus={(status, waiting, nowStalled, nowDoubt, nowKept) => {
        streamedStatus = status;
        streamedWaitingFor = { value: waiting };
        streamedStalled = nowStalled;
        streamedDoubt = nowDoubt;
        streamedAudioKept = { value: nowKept };
      }}
      onprogress={(progress) => (streamedProgress = progress)}
      onsilent={(silent) => (streamedSilent = { session: data.session.id, value: silent })}
      oncomplete={onTranscriptComplete}
    />
  {:else if data.canViewDetails}
    {#if form?.message}
      <p class="error" role="alert">{form.message}</p>
    {/if}
    {#if regeneration && regenerationNotice}
      <!-- A regeneration of a finished session: the recap and tabs stay. -->
      <div class="live-banner regenerating" class:held={regenerationNotice.held} class:waiting={isBillingWait(waitingFor)} role="status">
        <span class="live-state"
          ><span class="live-dot" aria-hidden="true"></span>{regenerationNotice.label}</span
        >
        <span class="live-facts">Started <LocalTime value={regeneration.startedAt} format={formatStarted} /></span>
        <span class="live-note">{regenerationNotice.note} {@render billingAction()}</span>
      </div>
    {:else if data.failedRegeneration && sessionStatus === "done"}
      {@const note = failedRegenerationNote(data.failedRegeneration.kind, {
        leftOut: data.session.notesWithheld,
        hasRecap: Boolean(data.session.recap ?? data.session.recapSections),
      })}
      <p class="partial" role="status">
        <strong>{note.title}</strong>
        {note.text}
      </p>
    {:else if data.session.recapNamesBehind && !data.session.recapLeftOut && sessionStatus === "done"}
      <p class="partial" role="status">{RECAP_NAMES_BEHIND_NOTE}</p>
    {/if}

    {#if !regeneration && (progress.phase === "on_hold" || progress.holdNotice)}
      <p class="partial" class:waiting={isBillingWait(waitingFor)} role="status">
        <strong>{isBillingWait(waitingFor) ? "Waiting" : "On hold"}.</strong>
        {progress.holdNotice ?? progress.note}
        {@render billingAction()}
      </p>
    {:else if !regeneration && progress.worldStallNotice}
      <!-- Its world update stopped, as /admin/failures lists it: Stalled, in
        the On hold amber with a still dot, like a stalled run. -->
      <div class="live-banner regenerating held" role="status">
        <span class="live-state"><span class="live-dot" aria-hidden="true"></span>{WORLD_STALLED_LABEL}</span>
        <span class="live-note">{progress.worldStallNotice}</span>
      </div>
    {/if}

    {#if missingAudio}
      <p class="partial" role="note">
        {#if hasLines}<strong>Partial transcript.</strong>{/if}
        {missingAudio}
      </p>
    {/if}

    {@render silentFiles()}

    {#if data.session.worldLeftOut > 0}
      <p class="partial" role="note"><WorldKeepsVoice voices={data.session.worldLeftOut} /></p>
    {/if}

    <!-- Site admins only. -->
    {#each data.keptTexts ? keptTextNotes(data.keptTexts) : [] as note, index (note)}
      <p class="partial" role="note">
        {#if index === 0}<strong>Earlier text kept.</strong>{/if}
        {note}
      </p>
    {/each}

    <nav class="tabs" aria-label="Session views">
      <a
        href="?tab=recap"
        aria-current={activeTab === "recap" ? "page" : undefined}
        class:active={activeTab === "recap"}>Recap</a
      >
      {#if data.hasRecord}
        <a
          href="?tab=record"
          aria-current={activeTab === "record" ? "page" : undefined}
          class:active={activeTab === "record"}>Detailed Record</a
        >
      {/if}
      {#if data.worldChangeCount !== null}
        <a
          href="?tab=world"
          aria-current={activeTab === "world" ? "page" : undefined}
          class:active={activeTab === "world"}
          >World changes{#if data.worldChangeCount}<span class="count"
              >{data.worldChangeCount}</span
            >{/if}</a
        >
      {/if}
      <a
        href="?tab=transcript"
        aria-current={activeTab === "transcript" ? "page" : undefined}
        class:active={activeTab === "transcript"}>Transcript</a
      >
    </nav>

    <div hidden={activeTab !== "recap"}>
      {#if recapNote}<p class="partial" role="note">{recapNote}</p>{/if}
      {#if activeTab !== "recap"}
        <!-- Rendered only while open; another tab's load has no world to link. -->
      {:else if data.session.recapSections}
        <SessionRecap
          recap={data.session.recapSections}
          world={data.world}
          links={data.recapLinks}
          roster={data.roster}
        />
      {:else if data.session.recap}
        <div class="prose">{@html renderMarkdown(data.session.recap)}</div>
      {:else}
        <!-- The failure panel above already says Libby couldn't finish. -->
        <p class="empty">{recapEmptyText(sessionStatus, Boolean(data.failure))}</p>
      {/if}
    </div>

    {#if data.hasRecord}
      <div hidden={activeTab !== "record"}>
        {#if recordNote}<p class="partial" role="note">{recordNote}</p>{/if}
        {#if data.ledger}
          <SessionLedger ledger={data.ledger} world={data.world} />
        {:else if data.detailedRecord}
          <div class="prose">{@html renderMarkdown(data.detailedRecord)}</div>
        {/if}
      </div>
    {/if}

    {#if data.worldChanges}
      <div hidden={activeTab !== "world"}>
        <WorldChanges
          changes={data.worldChanges}
          campaignId={data.session.campaignId}
          sessionId={data.session.id}
          kept={data.kept}
          sessionDone={sessionStatus === "done"}
          sessionFailed={sessionStatus === "failed"}
          {worldStalled}
          worldStallShown={!regeneration && Boolean(progress.worldStallNotice)}
          failedNote={data.failedWorldNote}
          adminNote={data.worldRetryNote}
          failureShown={Boolean(data.failure)}
          withheld={data.session.notesWithheld
            ? {
                voices: Math.max(data.session.recapLeftOut, data.session.recordLeftOut),
                rewriting: Boolean(regeneration),
              }
            : null}
        />
      </div>
    {/if}

    <div hidden={activeTab !== "transcript"}>
      <SessionTranscript
        campaignId={data.session.campaignId}
        sessionId={data.session.id}
        active={activeTab === "transcript"}
        status={sessionStatus}
        {waitingFor}
        step={regeneration?.step ?? null}
        recap={data.session.recapSections}
        roster={data.roster}
        failureShown={Boolean(data.failure)}
        everyoneLeftOut={data.session.everyoneLeftOut}
        {stalled}
        onstatus={(status, waiting, nowStalled, nowDoubt, nowKept) => {
          streamedStatus = status;
          streamedWaitingFor = { value: waiting };
          streamedStalled = nowStalled;
          streamedDoubt = nowDoubt;
        streamedAudioKept = { value: nowKept };
        }}
        oncomplete={onTranscriptComplete}
      />
    </div>
  {:else}
    <p class="preview-description">{data.preview.description}</p>
    <p class="empty">Log in with Discord to view the complete session.</p>
    <p><a class="btn" href={discordLoginHref(page.url, { withHash: true })}>Log in with Discord</a></p>
  {/if}

  {#if data.sequence && (data.sequence.previous || data.sequence.next)}
    <nav class="neighbours" aria-label="Neighbouring sessions">
      {#if data.sequence.previous}
        {@const previous = data.sequence.previous}
        <a href="/campaigns/{data.session.campaignId}/sessions/{previous.id}">
          <span class="eyebrow">← Session {previous.number}</span>
          <span class="neighbour-title">{sessionTitle(previous, readerTimeZone())}</span>
        </a>
      {/if}
      {#if data.sequence.next}
        {@const next = data.sequence.next}
        <a class="next" href="/campaigns/{data.session.campaignId}/sessions/{next.id}">
          <span class="eyebrow">Session {next.number} →</span>
          <span class="neighbour-title">{sessionTitle(next, readerTimeZone())}</span>
        </a>
      {/if}
    </nav>
  {/if}
</div>

<style>
  .title-row {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
    align-items: flex-start;
    justify-content: space-between;
  }
  .title {
    flex: 1 1 28rem;
    min-width: 0;
  }
  .title .eyebrow {
    margin: 0;
  }
  .title h1 {
    margin: 0.25rem 0 0;
  }
  .actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }
  .step {
    gap: 0.3rem;
    padding: 0.4rem 0.7rem;
    font-size: 0.78rem;
  }
  .step svg {
    width: 1rem;
    height: 1rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .step svg circle {
    fill: currentColor;
    stroke: none;
  }
  .manage {
    position: relative;
  }
  .manage summary {
    list-style: none;
  }
  .manage summary::-webkit-details-marker {
    display: none;
  }
  .menu {
    position: absolute;
    top: calc(100% + 0.35rem);
    right: 0;
    z-index: 20;
    display: grid;
    min-width: 15rem;
    padding: 0.35rem;
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 8px;
    box-shadow: 0 8px 24px var(--shadow);
  }
  .menu form {
    margin: 0;
  }
  /* Once the buttons wrap under the title they sit at the left edge. */
  @container (max-width: 720px) {
    .menu {
      right: auto;
      left: 0;
    }
  }
  .menu button {
    width: 100%;
    padding: 0.5rem 0.7rem;
    font: inherit;
    font-size: 0.98rem;
    text-align: left;
    color: var(--ink);
    cursor: pointer;
    background: none;
    border: 0;
    border-radius: 6px;
  }
  .menu button:hover:not(:disabled) {
    background: var(--surface-sunken);
  }
  .menu button:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
  .menu button .hint {
    display: block;
    font-size: 0.82rem;
    color: var(--ink-soft);
  }
  .menu button.danger {
    color: var(--accent-bright);
  }
  .confirm-delete {
    max-width: min(30rem, calc(100vw - 2rem));
    padding: 1.4rem 1.5rem 1.2rem;
    color: var(--ink);
    background: var(--surface);
    border: 1px solid var(--edge);
    border-radius: 10px;
    box-shadow: 0 16px 40px var(--shadow);
  }
  .confirm-delete::backdrop {
    background: color-mix(in srgb, black 45%, transparent);
  }
  .confirm-delete h2 {
    margin: 0 0 0.75rem;
    font-size: 1.25rem;
  }
  .rollback {
    margin: 0 0 0.75rem;
    padding: 0.7rem 0.9rem 0.2rem;
    background: var(--warn-soft);
    border-radius: 8px;
  }
  .rollback ul {
    margin: 0 0 0.75rem;
    padding-left: 1.2rem;
  }
  .rollback li {
    margin: 0.2rem 0;
  }
  .confirm-delete p {
    margin: 0 0 0.75rem;
  }
  .dialog-actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 0.6rem;
    margin: 1.1rem 0 0;
  }
  .status {
    margin: 0 0 0.75rem;
  }
  .room-steps {
    display: grid;
    gap: 0.45rem;
    margin: 0 0 1rem;
  }
  .room-steps div {
    display: flex;
    gap: 0.6rem;
    align-items: baseline;
  }
  .room-steps .k {
    flex: none;
    width: 1rem;
    text-align: center;
  }
  .room-steps .grow {
    flex: 1;
    min-width: 0;
  }
  .room-steps .done {
    color: var(--ok);
  }
  .room-steps .now {
    color: var(--warn);
  }
  /* Libby stopped partway: amber like the Stalled banner, but still. */
  .room-steps .stopped {
    color: var(--warn);
  }
  .room-steps .todo {
    color: var(--ink-soft);
  }
  .room-steps .failed {
    color: var(--accent-bright);
  }
  .room-steps .bar {
    display: block;
    max-width: 24rem;
    height: 0.4rem;
    margin-top: 0.3rem;
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 999px;
    overflow: hidden;
  }
  .room-steps .bar i {
    display: block;
    height: 100%;
    background: var(--gold);
  }
  .room-note {
    margin: 0 0 0.75rem;
  }
  .pill {
    padding: 0.12rem 0.6rem;
    font-family: var(--font-display);
    font-size: 0.66rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: var(--warn);
    background: var(--warn-soft);
    border-radius: 999px;
  }
  .pill.status-failed {
    color: var(--accent-bright);
    background: color-mix(in srgb, var(--accent-bright) 14%, transparent);
  }
  .live-banner.regenerating {
    margin-bottom: 1rem;
  }
  .failure {
    margin: 0 0 1.25rem;
    padding: 1rem 1.1rem;
    background: color-mix(in srgb, var(--accent-bright) 8%, var(--surface));
    border: 1px solid color-mix(in srgb, var(--accent-bright) 35%, transparent);
    border-left-width: 4px;
    border-radius: 4px;
  }
  .failure h2 {
    margin: 0 0 0.35rem;
    font-size: 1.15rem;
    color: var(--accent-bright);
  }
  .failure p {
    margin: 0.35rem 0 0;
  }
  .failure-reason {
    color: var(--ink);
  }
  .failure-fix {
    color: var(--ink);
  }
  .failure-actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem 1rem;
    align-items: center;
    margin-top: 0.85rem;
  }
  .failure-actions form {
    margin: 0;
  }
  .failure-detail {
    margin-top: 0.85rem;
    font-size: 0.92rem;
    color: var(--ink-soft);
  }
  .failure-detail summary {
    cursor: pointer;
  }
  .failure-detail code {
    display: block;
    margin-top: 0.4rem;
    padding: 0.5rem 0.7rem;
    overflow-wrap: anywhere;
    white-space: pre-wrap;
    background: var(--surface-sunken);
    border-radius: 4px;
  }
  .live-banner {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.4rem 0.9rem;
    margin: 0 0 0.5rem;
    padding: 0.7rem 1rem;
    background: var(--ok-soft);
    border: 1px solid color-mix(in srgb, var(--ok) 30%, transparent);
    border-radius: 4px;
  }
  .live-state {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
    font-family: var(--font-display);
    font-size: 0.8rem;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--ok);
  }
  /* Waiting, not working: amber, like the other "On hold" notices. */
  .live-banner.held {
    background: var(--warn-soft);
    border-color: color-mix(in srgb, var(--warn) 30%, transparent);
  }
  .live-banner.held .live-state {
    color: var(--warn);
  }
  /* The hold's reason is a sentence; read it from the left, under the label. */
  .live-banner.held .live-note,
  .live-banner.regenerating .live-note {
    flex-basis: 100%;
    margin-left: 0;
  }
  /* Waiting for billing: nothing is wrong, so none of the amber. */
  .live-banner.waiting {
    background: var(--surface-sunken);
    border-color: var(--edge);
  }
  .live-banner.waiting .live-state {
    color: var(--ink-soft);
  }
  .live-banner.waiting .live-note {
    flex-basis: 100%;
    margin-left: 0;
    color: var(--ink);
  }
  .partial.waiting {
    border-left-color: var(--field-edge);
  }
  .live-dot {
    width: 0.6rem;
    height: 0.6rem;
    background: currentColor;
    border-radius: 50%;
    box-shadow: 0 0 0 4px color-mix(in srgb, currentColor 22%, transparent);
  }
  .live-banner.recording .live-dot {
    animation: breathe 2s ease-in-out infinite;
  }
  @keyframes breathe {
    50% {
      box-shadow: 0 0 0 7px color-mix(in srgb, currentColor 10%, transparent);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .live-banner.recording .live-dot {
      animation: none;
    }
  }
  .live-facts {
    color: var(--ink);
  }
  .billing-admin {
    display: block;
    margin-top: 0.4rem;
  }
  .live-note {
    margin-left: auto;
    font-size: 0.95rem;
    color: var(--ink-soft);
  }
  .preview-description {
    line-height: 1.7;
  }
  .neighbours {
    display: flex;
    flex-wrap: wrap;
    gap: 1rem;
    justify-content: space-between;
    margin-top: 2rem;
    padding-top: 1.25rem;
    border-top: 1px solid var(--edge);
  }
  .neighbours a {
    display: grid;
    gap: 0.1rem;
    max-width: 22rem;
    line-height: 1.3;
  }
  .neighbours a:hover {
    text-decoration: none;
  }
  .neighbours .next {
    margin-left: auto;
    text-align: right;
  }
  .neighbour-title {
    font-family: var(--font-display);
  }
  .error {
    color: var(--accent-bright);
  }
  .partial {
    margin: 0 0 1rem;
    padding: 0.5rem 0.75rem;
    font-size: 0.9rem;
    /* Players' names can be one long word. */
    overflow-wrap: anywhere;
    color: var(--ink-soft);
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-left: 3px solid var(--accent-bright);
    border-radius: 4px;
  }
  .partial strong {
    color: var(--ink);
  }
  .tabs {
    display: flex;
    gap: 0.5rem;
    flex-wrap: wrap;
    margin: 0.5rem 0 1.5rem;
    border-bottom: 1px solid var(--edge);
  }
  .tabs a {
    padding: 0.5rem 1rem;
    font-family: var(--font-display);
    font-size: 1rem;
    color: var(--ink-soft);
    border-bottom: 2px solid transparent;
    margin-bottom: -1px;
    text-decoration: none;
  }
  .tabs a:hover {
    color: var(--ink);
  }
  .tabs a.active {
    color: var(--gold);
    border-bottom-color: var(--gold);
  }
  @container (max-width: 520px) {
    .tabs {
      gap: 0;
    }
    .tabs a {
      padding: 0.5rem 0.5rem;
      font-size: 0.88rem;
      white-space: nowrap;
    }
  }
  .count {
    margin-left: 0.4rem;
    padding: 0 0.45em;
    font-family: var(--font-body);
    font-size: 0.8rem;
    color: var(--ink-soft);
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 999px;
  }
  .prose {
    max-width: 44rem;
    line-height: 1.7;
  }
  .prose :global(p) {
    margin: 0.75em 0;
  }
  .prose :global(h1),
  .prose :global(h2),
  .prose :global(h3) {
    font-family: var(--font-display);
    color: var(--gold);
    margin: 1.25em 0 0.5em;
  }
  .prose :global(ul),
  .prose :global(ol) {
    padding-left: 1.5em;
    margin: 0.75em 0;
  }
  .prose :global(li) {
    margin: 0.25em 0;
  }
  .prose :global(strong) {
    color: var(--text-emphasis, var(--gold));
  }
  .prose :global(em) {
    font-style: italic;
  }
</style>
