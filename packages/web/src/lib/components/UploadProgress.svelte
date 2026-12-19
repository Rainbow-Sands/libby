<script lang="ts">
  // How far an upload has got, for the ingest page's two forms. `progress`
  // runs from 0 to 1; at 1 the bytes are sent and the server is saving them.
  let { progress, saving }: { progress: number; saving: string } = $props();
</script>

<div
  class="progress"
  role="progressbar"
  aria-label="Upload progress"
  aria-valuenow={Math.round(progress * 100)}
  aria-valuemin="0"
  aria-valuemax="100"
>
  <i style={`width: ${progress * 100}%`}></i>
</div>
<p class="muted" role="status">
  {progress < 1 ? `Uploading · ${Math.round(progress * 100)}%` : saving}
</p>

<style>
  .progress {
    height: 0.5rem;
    background: var(--surface-sunken);
    border: 1px solid var(--edge);
    border-radius: 999px;
    overflow: hidden;
  }
  .progress i {
    display: block;
    height: 100%;
    background: var(--gold);
  }
  .progress + p {
    margin: -0.5rem 0 0;
  }
</style>
