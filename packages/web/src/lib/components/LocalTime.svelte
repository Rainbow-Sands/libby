<!--
  A moment in time, written in the reader's time zone, in a <time datetime>.

  The server renders it in the reader's zone when their `tz` cookie names it,
  and otherwise in UTC in the same format (so the swap after hydration barely
  moves anything: same words, same length, give or take a digit) with a title
  saying so; after hydration it shows the reader's local time, and the title
  gives the full date, time and zone. `format` is a preset from
  `$lib/dates`, or a function for wording of a page's own ("3 days ago",
  falling back to a date) that receives the zone to format any date in.
-->
<script lang="ts">
  import { formatDate, type DateFormat } from "$lib/dates";
  import { readerTime } from "$lib/reader-time.svelte";

  let {
    value,
    format = "dateTime",
    class: className,
  }: {
    value: Date | string | number;
    format?: DateFormat | ((date: Date, timeZone: string | undefined) => string);
    // Not scoped to the parent: style it there with :global(time.<class>).
    class?: string;
  } = $props();

  const date = $derived(new Date(value));
  // Read once as the component starts: on the server it comes from context.
  const reader = readerTime();
  const timeZone = $derived(reader.timeZone);
  const text = $derived(
    typeof format === "function" ? format(date, timeZone) : formatDate(date, format, timeZone),
  );
  const title = $derived(
    !reader.local
      ? `${formatDate(date, "full", timeZone)} (your local time appears once the page loads)`
      : formatDate(date, "full", timeZone),
  );
</script>

<time class={["local-time", className]} datetime={date.toISOString()} {title}>{text}</time>

<style>
  /* Digits all the same width, so a UTC time and the local one that replaces
     it take the same room. */
  .local-time {
    font-variant-numeric: tabular-nums;
  }
</style>
