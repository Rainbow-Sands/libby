<!--
  What the root layout does with the reader's zone, for tests: sets it from
  the tz cookie's value (null without one) before anything renders, then
  renders a time and a string formatted with readerTimeZone().
-->
<script lang="ts">
  import LocalTime from "$lib/components/LocalTime.svelte";
  import { formatDate } from "$lib/dates";
  import { readerTimeZone, setReaderTimeZone } from "$lib/reader-time.svelte";

  let { timeZone, value }: { timeZone: string | null; value: string } = $props();
  // svelte-ignore state_referenced_locally
  setReaderTimeZone(timeZone);
</script>

<LocalTime {value} />
<span title={formatDate(value, "date", readerTimeZone())}>day</span>
