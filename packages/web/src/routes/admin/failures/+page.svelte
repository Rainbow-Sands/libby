<script lang="ts">
  import { enhance } from "$app/forms";
  import AdminTabs from "$lib/components/AdminTabs.svelte";
  import Breadcrumbs from "$lib/components/Breadcrumbs.svelte";
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate } from "$lib/dates";
  import { readerTimeZone } from "$lib/reader-time.svelte";
  import { sessionTitle } from "$lib/sessions";
  import type { ActionData, PageData } from "./$types";

  let { data, form }: { data: PageData; form: ActionData } = $props();

  const KIND_LABELS = {
    failed: "Failed",
    partial: "Gaps",
    stuck: "Stuck",
    names: "Old names in recap",
    "on-hold": "Waiting on AI settings",
    "storage-hold": "Waiting on storage",
    world: "World update failed",
    "world-stuck": "World update stuck",
    unused: "Unused clips",
    undeleted: "Clip not deleted",
    "links-stopped": "Recap links stopped",
    "backfill-stopped": "Recap rewrite stopped",
  } as const;
  // Each outage, busy or slow period is one job's: "Home GPU · Transcription".
  const JOB_TITLES = {
    transcription: "Transcription",
    recaps: "Recaps",
    diarization: "Speaker detection",
  } as const;
  // What each held job is called in "Holding 1 session for …".
  const HELD_JOB_LABELS = {
    transcription: "transcription",
    recaps: "recaps",
    diarization: "speaker detection",
  } as const;
  const VIEW_LABELS = { open: "Needs a look", handled: "Handled", all: "All" } as const;

  // "3 h ago", or the date once it's a month old; LocalTime gives the zone.
  function ago(value: Date, timeZone: string | undefined): string {
    const minutes = Math.floor((Date.now() - value.getTime()) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    if (days === 1) return "yesterday";
    if (days < 30) return `${days} days ago`;
    return formatDate(value, "dateTime", timeZone);
  }

  // A confirmed retry posted with enhance, so the list updates in place.
  function confirmEnhanced(message: string) {
    return ({ cancel }: { cancel: () => void }) => {
      if (!window.confirm(message)) cancel();
    };
  }

  function confirmRetry(message: string) {
    return (event: SubmitEvent) => {
      if (!window.confirm(message)) event.preventDefault();
    };
  }
</script>

{#snippet heldSessions(sessions: PageData["outages"]["held"])}
  <ul class="held">
    {#each sessions as hold (hold.key)}
      <li>
        <a href={hold.sessionHref}>{sessionTitle(hold.session, readerTimeZone())}</a>
        <span class="muted">· {hold.campaignName} · {hold.step} · waiting since <LocalTime value={hold.since} format={ago} /></span>
      </li>
    {/each}
  </ul>
{/snippet}

<svelte:head><title>Failures — Admin — Libby</title></svelte:head>

<Breadcrumbs items={[{ label: "Admin", href: "/admin" }, { label: "Failures" }]} />
<AdminTabs current="failures" />

<div class="panel">
  <h1>Failures</h1>
  <p class="muted">
    Everything in Libby's campaigns that needs a site admin's attention, such as sessions she couldn't
    finish, gaps in a transcript, or a service or setting that holds her up. Each entry says what
    happened and what to check.
  </p>
  <p class="muted">
    Some entries clear themselves once the cause is gone. Mark the others handled once you've dealt
    with them. They come back if something new goes wrong.
  </p>

  <nav class="views" aria-label="Filter failures">
    {#each Object.entries(VIEW_LABELS) as [value, label] (value)}
      <a
        href={value === "open" ? "?" : `?show=${value}`}
        aria-current={data.view === value ? "page" : undefined}
        >{label} <span class="num">{data.counts[value as keyof typeof data.counts]}</span></a
      >
    {/each}
  </nav>

  {#if form && (("restarted" in form && form.restarted) || ("worldRetried" in form && form.worldRetried))}
    <p class="form-ok" role="status">{form.message}</p>
  {:else if form?.message}
    <p class="form-error" role="alert">{form.message}</p>
  {/if}

  {#if data.sharedBucket}
    <section class="outages problem kind-outage" aria-labelledby="shared-bucket-heading">
      <h2 id="shared-bucket-heading">One bucket for everything</h2>
      <p class="reason">
        Libby keeps recordings and transcripts in the same bucket, "{data.sharedBucket}". A rule
        there that deletes old files would delete transcripts, session notes, world pictures and
        voice samples too, and Libby can't bring them back.
      </p>
      <ol class="steps">
        <li>Remove any such rule now, or limit it to <code class="url">sessions/</code>, where the audio is.</li>
        <li>Make a second bucket for the audio.</li>
        <li>When nobody is recording or uploading, copy everything under <code class="url">sessions/</code> and <code class="url">uploads/</code> into it.</li>
        <li>Set <code class="url">S3_BUCKET_AUDIO</code> to the new bucket and restart Libby's services. This warning goes away then, but steps 5 and 6 are still needed.</li>
        <li>Copy <code class="url">sessions/</code> and <code class="url">uploads/</code> once more, for anything saved in between.</li>
        <li>Check that the copy to the new bucket finished without errors, then delete <code class="url">sessions/</code> and <code class="url">uploads/</code> from the old one, and nothing else there. Libby no longer uses that copy, so she won't delete its audio when a session is deleted.</li>
      </ol>
    </section>
  {/if}

  {#each data.audioWarnings as warning (warning.key)}
    <section class="outages problem kind-outage" aria-labelledby="audio-{warning.key}-heading">
      <h2 id="audio-{warning.key}-heading">{warning.title}</h2>
      <p class="reason">{warning.text}</p>
    </section>
  {/each}

  {#if data.recordingsFolder}
    <section class="outages problem kind-outage" aria-labelledby="recordings-folder-heading">
      <h2 id="recordings-folder-heading">Recordings folder</h2>
      <p class="reason">
        {#if data.recordingsFolder.state === "none"}
          Libby can't save audio, so no campaign can record. Neither <code class="url">RECORDINGS_DIR</code>
          nor her fallback folder can take files. Check that the disk is mounted, writable and not full.
        {:else if data.recordingsFolder.state === "none-waiting"}
          Libby can't save audio for new recordings: neither <code class="url">RECORDINGS_DIR</code>
          nor her fallback folder can take more. Don't replace her container while this entry is here:
          audio in her fallback folder that isn't uploaded yet would be lost. Check that the disk is
          mounted, writable and not full.
        {:else if data.recordingsFolder.state === "unread"}
          Libby can save audio in <code class="url">RECORDINGS_DIR</code> again, but she can't read
          her fallback folder, so she can't tell if any audio there still needs uploading. Don't
          replace her container while this entry is here, or any audio there could be lost. Check that
          the folder is there and readable.
        {:else if data.recordingsFolder.state === "fallback"}
          Libby can't save every new recording in <code class="url">RECORDINGS_DIR</code> right now, so she's using her fallback folder. Don't replace her container while this entry is here: audio in that folder that isn't uploaded yet would be lost. Check that the disk is mounted and has at least 200 MB free, and that Libby can write to <code class="url">RECORDINGS_DIR</code> and every folder in it. She'll go back to <code class="url">RECORDINGS_DIR</code> by herself once that's fixed.
        {:else}
          Libby can save audio in <code class="url">RECORDINGS_DIR</code> again, but some audio in her
          fallback folder isn't uploaded yet. Don't replace her container while this entry is here, or
          that audio would be lost. She'll keep trying to upload it, and this entry goes away once she has.
        {/if}
      </p>
      <p class="muted">
        Since <LocalTime value={data.recordingsFolder.since} />. Last checked <LocalTime value={data.recordingsFolder.checkedAt} />.
      </p>
    </section>
  {/if}

  {#if data.storage}
    <section class="outages" aria-labelledby="storage-heading">
      <h2 id="storage-heading">Storage out of reach</h2>
      <div class="problem kind-outage">
        <p class="reason first">
          Libby hasn't been able to reach the object storage since <LocalTime value={data.storage.since} />.
          Check that it's running and that Libby's settings for it are right.
        </p>
        {#if data.storage.recording.length > 0}
          {@render heldSessions(data.storage.recording)}
        {/if}
        {#if data.storage.held.length > 0}
          <p class="reason">
            The sessions below go on by themselves once it answers, but each one fails after waiting {data.storage.maxHold}.
          </p>
        {/if}
        <details class="raw">
          <summary>Raw error</summary>
          <code>{data.storage.errors.join("\n")}</code>
        </details>
      </div>
      {#if data.storage.held.length > 0}
        {@render heldSessions(data.storage.held)}
      {/if}
    </section>
  {/if}

  {#if data.uploadsError}
    <section class="outages" aria-labelledby="unlisted-heading">
      <h2 id="unlisted-heading">Uploads without a session</h2>
      <div class="problem kind-outage">
        <p class="reason first">
          {#if data.uploadsError.kind === "slow"}
            Storage took too long to list the audio bucket, so Libby can't tell whether any uploads
            are still waiting for their session. Reload this page to check again. If it keeps
            happening, check that storage isn't overloaded.
          {:else if data.uploadsError.kind === "refused"}
            Libby can't list the audio bucket, so she can't tell whether any uploads are still
            waiting for their session. Check that the web app and the worker are allowed to list it.
          {:else}
            Libby couldn't list the audio bucket, so she can't tell whether any uploads are still
            waiting for their session. Check that the web app can reach the storage and that
            <code class="url">S3_BUCKET_AUDIO</code> names the right bucket.
          {/if}
        </p>
        <details class="raw">
          <summary>Raw error</summary>
          <code>{data.uploadsError.said}</code>
        </details>
      </div>
    </section>
  {/if}

  {#if data.uploads.length > 0}
    <section class="outages" aria-labelledby="uploads-heading">
      <h2 id="uploads-heading">Uploads without a session</h2>
      <div class="problem kind-outage">
        <p class="reason first">
          Libby saved these uploads, but hasn't been able to add their sessions. She tries again
          every minute, and the worker's log says what is stopping her.
        </p>
        <ul class="uploads">
          {#each data.uploads as upload (upload.sessionId)}
            <li>
              {#if upload.campaign}<a href={`/campaigns/${upload.campaign.id}`}>{upload.campaign.name}</a>, uploaded{:else}Uploaded{/if}
              <LocalTime value={upload.since} />
              <small class="muted">In the log: {upload.sessionId}</small>
            </li>
          {/each}
        </ul>
      </div>
    </section>
  {/if}

  {#if data.outages.outages.length > 0}
    <section class="outages" aria-labelledby="outages-heading">
      <h2 id="outages-heading">AI service outage</h2>
      <ul class="problems">
        {#each data.outages.outages as outage (outage.key)}
          <li class="problem kind-outage">
            <div class="head">
              <span class="pill kind">Can't reach</span>
              <span class="when">Went down <LocalTime value={outage.startedAt} format={ago} /></span>
            </div>
            <h3>{outage.providerName} · {JOB_TITLES[outage.job]}</h3>
            <p class="where muted">
              <code class="url">{outage.baseUrl}</code> · since <LocalTime value={outage.startedAt} />
            </p>
            <p class="reason">{outage.reason}</p>
            <p class="muted next-check">
              {#if outage.nextCheck.kind === "answered"}
                A check got an answer. Held work is trying again.
              {:else if outage.nextCheck.kind === "at"}
                Next check <LocalTime value={outage.nextCheck.at} /> · {outage.probes}
                {outage.probes === 1 ? "check" : "checks"} so far
              {:else}
                Nothing is waiting on it; Libby checks when work next needs it.
              {/if}
            </p>
            {#if outage.held.some((entry) => entry.sessions > 0)}
              <p class="muted next-check">
                Holding {outage.held
                  .filter((entry) => entry.sessions > 0)
                  .map(
                    (entry) =>
                      `${entry.sessions} ${entry.sessions === 1 ? "session" : "sessions"} for ${HELD_JOB_LABELS[entry.job]}`,
                  )
                  .join(" and ")}
              </p>
            {/if}
            <details class="raw">
              <summary>Raw error</summary>
              <code>{outage.error}</code>
            </details>
          </li>
        {/each}
      </ul>
      {#if data.outages.held.length > 0}
        <h3 class="held-heading">
          {data.outages.held.length === 1
            ? "1 session waiting for a provider to answer"
            : `${data.outages.held.length} sessions waiting for a provider to answer`}
        </h3>
        <ul class="held">
          {#each data.outages.held as hold (hold.key)}
            <li>
              <a href={hold.sessionHref}>{sessionTitle(hold.session, readerTimeZone())}</a>
              <span class="muted">· {hold.campaignName} · {hold.step} · waiting since <LocalTime value={hold.since} format={ago} /></span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}

  {#if data.outages.busy.length > 0 || data.outages.busyHeld.length > 0}
    <section class="outages" aria-labelledby="busy-heading">
      <h2 id="busy-heading">Busy AI service</h2>
      {#if data.outages.busy.length > 0}
        <ul class="problems">
          {#each data.outages.busy as busy (busy.key)}
            <li class="problem kind-outage">
              <div class="head">
                <span class="pill kind">Busy</span>
                <span class="when">Busy since <LocalTime value={busy.since} format={ago} /></span>
              </div>
              <h3>{busy.providerName} · {JOB_TITLES[busy.job]}</h3>
              <p class="where muted">
                <code class="url">{busy.baseUrl}</code> · since <LocalTime value={busy.since} />
              </p>
              <p class="reason">{busy.reason}</p>
              <p class="muted next-check">
                {#if busy.nextRequestAt}
                  Next request goes <LocalTime value={busy.nextRequestAt} format="time" />
                {:else}
                  Letting requests through one at a time.
                {/if}
              </p>
              {#if busy.held.some((entry) => entry.sessions > 0)}
                <p class="muted next-check">
                  Holding {busy.held
                    .filter((entry) => entry.sessions > 0)
                    .map(
                      (entry) =>
                        `${entry.sessions} ${entry.sessions === 1 ? "session" : "sessions"} for ${HELD_JOB_LABELS[entry.job]}`,
                    )
                    .join(" and ")}
                </p>
              {/if}
              <details class="raw">
                <summary>Raw error</summary>
                <code>{busy.error}</code>
              </details>
            </li>
          {/each}
        </ul>
      {/if}
      {#if data.outages.busyHeld.length > 0}
        <h3 class="held-heading">
          {data.outages.busyHeld.length === 1
            ? "1 session waiting for a provider to have room"
            : `${data.outages.busyHeld.length} sessions waiting for a provider to have room`}
        </h3>
        <ul class="held">
          {#each data.outages.busyHeld as hold (hold.key)}
            <li>
              <a href={hold.sessionHref}>{sessionTitle(hold.session, readerTimeZone())}</a>
              <span class="muted">· {hold.campaignName} · {hold.step} · waiting since <LocalTime value={hold.since} format={ago} /></span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}

  {#if data.outages.slow.length > 0 || data.outages.slowHeld.length > 0}
    <section class="outages" aria-labelledby="slow-heading">
      <h2 id="slow-heading">Slow AI service</h2>
      {#if data.outages.slow.length > 0}
        <ul class="problems">
          {#each data.outages.slow as slow (slow.key)}
            <li class="problem kind-outage">
              <div class="head">
                <span class="pill kind">Slow</span>
                <span class="when">Held since <LocalTime value={slow.since} format={ago} /></span>
              </div>
              <h3>{slow.providerName ?? "No provider set now"} · {JOB_TITLES[slow.job]}</h3>
              <p class="where muted">Held since <LocalTime value={slow.since} /></p>
              <p class="reason">{slow.reason}</p>
              <p class="muted next-check">
                {#if slow.resendAt && slow.resendAt.getTime() > Date.now()}
                  Next resend <LocalTime value={slow.resendAt} format="time" />
                {:else}
                  Sending held work again now.
                {/if}
              </p>
              <p class="muted next-check">
                Holding {slow.sessions} {slow.sessions === 1 ? "session" : "sessions"} for {HELD_JOB_LABELS[slow.job]}
              </p>
              {#if slow.error}
                <details class="raw">
                  <summary>Raw error</summary>
                  <code>{slow.error}</code>
                </details>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if data.outages.slowHeld.length > 0}
        <h3 class="held-heading">
          {data.outages.slowHeld.length === 1
            ? "1 session waiting for a slow provider to answer"
            : `${data.outages.slowHeld.length} sessions waiting for a slow provider to answer`}
        </h3>
        <ul class="held">
          {#each data.outages.slowHeld as hold (hold.key)}
            <li>
              <a href={hold.sessionHref}>{sessionTitle(hold.session, readerTimeZone())}</a>
              <span class="muted">· {hold.campaignName} · {hold.step} · waiting since <LocalTime value={hold.since} format={ago} /></span>
            </li>
          {/each}
        </ul>
      {/if}
    </section>
  {/if}

  {#if data.problems.length === 0 && (data.sharedBucket || data.audioWarnings.length > 0 || data.storage || data.recordingsFolder || data.uploads.length > 0 || data.uploadsError || data.outages.outages.length > 0 || data.outages.busy.length > 0 || data.outages.slow.length > 0)}
    <!-- The warnings, the recordings folder, the storage, the uploads, or the outage, busy or slow service above, is everything that needs a look. -->
  {:else if data.problems.length === 0}
    <p class="empty">
      {data.view === "handled"
        ? "Nothing has been marked handled yet."
        : "Nothing needs a look right now."}
    </p>
  {:else}
    <ul class="problems">
      {#each data.problems as problem (problem.key)}
        <li class="problem kind-{problem.kind}" class:handled={problem.handledAt}>
          <div class="head">
            <span class="pill kind">{problem.label ?? KIND_LABELS[problem.kind]}</span>
            {#if problem.handledAt}<span class="pill done">Handled</span>{/if}
            <span class="when"
              >{problem.kind === "stuck" || problem.kind === "world-stuck"
                ? "Last progress"
                : problem.kind === "on-hold" || problem.kind === "storage-hold"
                  ? "Waiting since"
                  : problem.kind === "partial"
                    ? "Finished"
                    : problem.kind === "unused" || problem.kind === "undeleted"
                      ? "Found"
                      : "Failed"}
              <LocalTime value={problem.at} format={ago} /></span
            >
          </div>
          <h2>
            <a href={problem.sessionHref}>{sessionTitle(problem.session, readerTimeZone())}</a>
          </h2>
          <p class="where muted">
            {problem.campaignName} · started <LocalTime value={problem.sessionStartedAt} />
            {#if problem.step}· <span class="step">Step: {problem.step}</span>{/if}
          </p>
          <p class="reason">{problem.reason}</p>
          {#if problem.audio && !problem.handledAt}<p class="muted audio">{problem.audio}</p>{/if}
          {#if problem.fix && !problem.handledAt}
            <p class="fix">
              <strong>{problem.kind === "unused" ? "What you can do:" : "To fix:"}</strong>
              {problem.fix.text}
              {#if problem.fix.href}<a href={problem.fix.href}>{problem.fix.label}</a>{/if}
            </p>
            {#each problem.fix.also?.split("\n\n") ?? [] as paragraph}<p class="fix">{paragraph}</p>{/each}
            {#if problem.clipIds}
              <ul class="clip-ids">
                {#each problem.clipIds as id (id)}<li><code class="url">{id}</code></li>{/each}
              </ul>
            {/if}
          {/if}
          {#if problem.folder && !problem.handledAt}
            <p class="fix"><strong>Folder:</strong> <code class="url">{problem.folder}</code></p>
          {/if}
          {#if problem.error}
            <details class="raw">
              <summary>Raw error</summary>
              <code>{problem.error}</code>
            </details>
          {/if}
          <div class="actions">
            {#if problem.fixHref && !problem.handledAt}
              <a class="btn primary" href={problem.fixHref}>Fix in AI providers</a>
            {/if}
            {#if problem.worldRetry && !problem.handledAt}
              <form
                class="primary"
                method="POST"
                action="?/retryWorldUpdate"
                use:enhance={confirmEnhanced(
                  `Add "${sessionTitle(problem.session, readerTimeZone())}" to ${problem.campaignName}'s world again?`,
                )}
              >
                <input type="hidden" name="sessionId" value={problem.sessionId} />
                <button class="btn" type="submit">Run again</button>
              </form>
            {/if}
            {#if problem.retry && !problem.handledAt}
              <form
                class="primary"
                method="POST"
                action={problem.retry.formAction}
                onsubmit={confirmRetry(problem.retry.confirm)}
              >
                {#each Object.entries(problem.retry.fields) as [name, value] (name)}
                  <input type="hidden" {name} {value} />
                {/each}
                <button class="btn" class:quiet={problem.retry.quiet} type="submit"
                  >{problem.retry.label}</button
                >
              </form>
            {/if}
            <a class="btn quiet" href={problem.sessionHref}>Open session</a>
            {#if problem.kind === "on-hold"}
              <span class="muted handled-by">Clears itself once the AI setting is fixed.</span>
            {:else if problem.kind === "storage-hold"}
              <!-- It clears itself; its reason says what happens. -->
            {:else if (problem.kind === "world-stuck" && !problem.markable) || problem.kind === "links-stopped" || problem.kind === "backfill-stopped"}
              <span class="muted handled-by">Comes off this list once Libby picks it up again.</span>
            {:else if problem.handledAt}
              <form method="POST" action="?/reopen" use:enhance>
                <input type="hidden" name="runId" value={problem.runId} />
                <input type="hidden" name="sessionId" value={problem.sessionId} />
                <input type="hidden" name="kind" value={problem.kind} />
                <button class="btn quiet" type="submit">Reopen</button>
              </form>
              <span class="muted handled-by"
                >Handled{problem.handledBy ? ` by ${problem.handledBy}` : ""}
                <LocalTime value={problem.handledAt} format={ago} /></span
              >
            {:else}
              <form method="POST" action="?/handle" use:enhance>
                <input type="hidden" name="runId" value={problem.runId} />
                <input type="hidden" name="sessionId" value={problem.sessionId} />
                <input type="hidden" name="kind" value={problem.kind} />
                <button class="btn quiet" type="submit">Mark handled</button>
              </form>
            {/if}
          </div>
        </li>
      {/each}
    </ul>
  {/if}
</div>

<style>
  .form-ok {
    color: var(--ok);
  }
  .views {
    display: flex;
    flex-wrap: wrap;
    gap: 0.4rem;
    margin: 1rem 0 1.25rem;
  }
  .views a {
    padding: 0.3rem 0.8rem;
    border: 1px solid var(--edge);
    border-radius: 999px;
    color: var(--ink-soft);
    text-decoration: none;
    font-size: 0.95rem;
  }
  .views a[aria-current="page"] {
    color: var(--ink);
    border-color: var(--gold);
    background: var(--surface-sunken);
  }
  .num {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
  }
  .problems {
    list-style: none;
    margin: 0;
    padding: 0;
    display: grid;
    gap: 0.9rem;
  }
  .problem {
    padding: 0.9rem 1.1rem 1rem;
    border: 1px solid var(--edge);
    border-left: 4px solid var(--accent);
    border-radius: 6px;
    background: var(--surface);
    min-width: 0;
  }
  .problem.kind-names,
  .problem.kind-unused,
  .problem.kind-undeleted,
  .problem.kind-partial {
    border-left-color: var(--warn);
  }
  .problem.kind-stuck,
  .problem.kind-world-stuck,
  .problem.kind-links-stopped,
  .problem.kind-backfill-stopped {
    border-left-color: var(--info);
  }
  .outages {
    margin-bottom: 1.5rem;
  }
  .outages > h2 {
    margin: 0 0 0.6rem;
    font-size: 1.2rem;
  }
  .problem.kind-outage {
    border-left-color: var(--warn);
  }
  .kind-outage .kind {
    color: var(--warn);
    background: var(--warn-soft);
  }
  h3 {
    margin: 0.45rem 0 0.1rem;
    font-size: 1.15rem;
  }
  .url {
    font-family: var(--font-mono);
    font-size: 0.85rem;
    overflow-wrap: anywhere;
  }
  .clip-ids {
    margin: 0.25rem 0 0;
    padding: 0;
    list-style: none;
  }
  .next-check {
    margin: 0.4rem 0 0;
    font-size: 0.9rem;
  }
  .steps {
    margin: 0.55rem 0 0;
    padding-left: 1.4rem;
    display: grid;
    gap: 0.3rem;
  }
  .held-heading {
    margin-top: 1rem;
    font-size: 1rem;
  }
  .held {
    margin: 0.4rem 0 0;
    padding-left: 1.2rem;
    display: grid;
    gap: 0.3rem;
  }
  .problem.kind-storage-hold,
  .problem.kind-on-hold {
    border-left-color: var(--warn);
  }
  .problem.kind-world {
    border-left-color: var(--accent);
  }
  .kind-world .kind {
    color: var(--accent-bright);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .problem.handled {
    border-left-color: var(--edge);
    background: var(--surface-sunken);
  }
  .head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .pill {
    font-family: var(--font-display);
    font-size: 0.62rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    border-radius: 3px;
    padding: 0.1rem 0.45rem;
  }
  .kind-failed .kind {
    color: var(--accent-bright);
    background: color-mix(in srgb, var(--accent) 14%, transparent);
  }
  .kind-names .kind,
  .kind-unused .kind,
  .kind-undeleted .kind,
  .kind-partial .kind {
    color: var(--warn);
    background: var(--warn-soft);
  }
  .kind-stuck .kind,
  .kind-world-stuck .kind,
  .kind-links-stopped .kind,
  .kind-backfill-stopped .kind {
    color: var(--info);
    background: var(--info-soft);
  }
  .kind-storage-hold .kind,
  .kind-on-hold .kind {
    color: var(--warn);
    background: var(--warn-soft);
  }
  .pill.done {
    color: var(--ok);
    background: var(--ok-soft);
  }
  .when {
    margin-left: auto;
    color: var(--ink-soft);
    font-size: 0.9rem;
  }
  h2 {
    margin: 0.45rem 0 0.1rem;
    font-size: 1.15rem;
  }
  .where {
    margin: 0;
    font-size: 0.95rem;
  }
  .step {
    white-space: nowrap;
  }
  .reason {
    margin: 0.55rem 0 0;
  }
  .reason.first {
    margin-top: 0;
  }
  .fix {
    margin: 0.4rem 0 0;
  }
  .uploads small {
    display: block;
    overflow-wrap: anywhere;
  }
  .raw {
    margin-top: 0.5rem;
    font-size: 0.9rem;
  }
  .raw summary {
    cursor: pointer;
    color: var(--ink-soft);
  }
  .raw code {
    display: block;
    margin-top: 0.35rem;
    padding: 0.5rem 0.65rem;
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 4px;
    font-family: var(--font-mono);
    font-size: 0.8rem;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-top: 0.85rem;
  }
  .handled-by {
    font-size: 0.9rem;
  }
  /* Phones: the retry spans the row, the other two share one. */
  @container (max-width: 560px) {
    .actions {
      display: grid;
      grid-template-columns: 1fr 1fr;
    }
    .actions .primary,
    .handled-by {
      grid-column: 1 / -1;
    }
    .actions .btn {
      box-sizing: border-box;
      width: 100%;
      justify-content: center;
      text-align: center;
      white-space: nowrap;
      font-size: 0.78rem;
      padding-inline: 0.4rem;
    }
  }
</style>
