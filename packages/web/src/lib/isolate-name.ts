// Unicode's isolates, which keep a name's direction from the text around it also where the
// text is shown as it is. WithNames.svelte puts what is between them in a <bdi>.
const START = "\u2068";
const END = "\u2069";
export const NAME_PATTERN = new RegExp(`${START}([^${END}]*)${END}`, "u");

// The name's own isolates are left out, so it can't end the one around it.
export function isolateName(name: string): string {
  return `${START}${name.replace(/[\u2066-\u2069]/gu, "")}${END}`;
}
