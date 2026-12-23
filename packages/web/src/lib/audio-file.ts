// Which files Libby takes as a recording, by their first bytes. The worker's
// ffmpeg goes by content too, not by name, and reads far more than a list of
// endings would hold, so only what surely holds no sound is turned down here;
// for anything else ffmpeg has the last word. The page asks before it sends a
// file that may take hours, and the server asks again.

// How much of a file fileProblem needs.
export const FILE_HEAD_BYTES = 4096;

export type FileProblem = "empty" | "archive" | "unreadable";

const ARCHIVES = ["PK\x03\x04", "PK\x05\x06", "Rar!\x1a\x07", "7z\xbc\xaf\x27\x1c", "\x1f\x8b\x08"];
// Pictures, documents, programs, MIDI (notes without sound) and Audacity
// projects, which are SQLite databases.
const NOT_RECORDINGS = [
  "\x89PNG",
  "\xff\xd8\xff",
  "GIF8",
  "II*\x00",
  "MM\x00*",
  "%PDF",
  "\xd0\xcf\x11\xe0",
  "\x7fELF",
  "MThd",
  "SQLite format 3\x00",
];
// Pictures that share a container with MP4.
const PICTURE_BRANDS = ["heic", "heix", "mif1", "msf1", "avif"];

export function fileProblem(head: Uint8Array): FileProblem | null {
  if (head.length === 0) return "empty";
  const start = String.fromCharCode(...head.subarray(0, 16));
  if (ARCHIVES.some((signature) => start.startsWith(signature))) return "archive";
  if (NOT_RECORDINGS.some((signature) => start.startsWith(signature))) return "unreadable";
  if (start.startsWith("RIFF") && start.slice(8, 12) === "WEBP") return "unreadable";
  if (start.slice(4, 8) === "ftyp" && PICTURE_BRANDS.includes(start.slice(8, 12))) {
    return "unreadable";
  }
  return isText(head) ? "unreadable" : null;
}

// Notes, web pages and playlists. Sound has bytes that no text has.
function isText(head: Uint8Array): boolean {
  // oxlint-disable-next-line no-control-regex
  const control = /[\x00-\x08\x0b\x0e-\x1f]/;
  try {
    // `stream`, since the last character may be cut in half.
    return !control.test(new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true }));
  } catch {
    return false;
  }
}

// `advise`: whether the person can still do something about it.
export function describeFileProblem(name: string, problem: FileProblem, advise = true): string {
  if (problem === "empty") return `${name} is empty.`;
  if (problem === "archive") {
    return `${name} is an archive, such as a ZIP. Unpack it and choose the recordings inside.`;
  }
  const unreadable = `${name} isn't a recording Libby can read.`;
  return advise ? `${unreadable} Try exporting it as MP3 or WAV.` : unreadable;
}

// What is wrong with files chosen on the page, in words, one line for each.
export async function describeUnusable(files: readonly File[]): Promise<string[]> {
  const problems = await Promise.all(
    files.map(async (file) => {
      const head = new Uint8Array(await file.slice(0, FILE_HEAD_BYTES).arrayBuffer());
      const problem = fileProblem(head);
      return problem && describeFileProblem(file.name, problem);
    }),
  );
  return problems.filter((problem) => problem !== null);
}

// For the file picker, which hides the rest at first. The endings are ones that
// systems don't all count as audio.
export const RECORDING_ACCEPT =
  "audio/*,video/*,.aac,.aif,.aiff,.amr,.au,.caf,.flac,.m4a,.m4b,.mka,.mkv,.oga,.ogg,.opus,.spx,.w64,.wma,.wv";
