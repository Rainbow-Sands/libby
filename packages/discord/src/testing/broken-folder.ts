// For vi.mock of node:fs and node:fs/promises: a folder whose disk gives I/O errors, or
// never answers. A synchronous call to one that never answers would stop the whole
// bot, so it is counted in `heldUp`, and fails.
export const broken = {
  folder: null as string | null,
  how: "EIO" as "EIO" | "hangs",
  heldUp: 0,
  // Of the calls that wait: each holds a thread.
  waiting: [] as { path: string; answer: () => void }[],
};

export function breakFolder(folder: string | null, how: "EIO" | "hangs" = "EIO"): void {
  for (const { answer } of broken.waiting.splice(0)) answer();
  Object.assign(broken, { folder, how, heldUp: 0 });
}

const isBroken = (file: unknown): file is string =>
  broken.folder !== null &&
  typeof file === "string" &&
  (file === broken.folder || file.startsWith(`${broken.folder}/`));
const failure = (file: string) =>
  Object.assign(new Error(`EIO: i/o error, '${file}'`), { code: "EIO" });

type Call = (...args: unknown[]) => unknown;

export function breakableSync<T extends object>(actual: T): T {
  return wrap(actual, /Sync$/, (call) => (...args) => {
    if (!isBroken(args[0])) return call(...args);
    if (broken.how === "hangs") broken.heldUp++;
    throw failure(args[0]);
  });
}

export function breakableAsync<T extends object>(actual: T): T {
  return wrap(actual, /^[a-z]/, (call) => async (...args) => {
    const [file] = args;
    if (!isBroken(file)) return call(...args);
    if (broken.how === "EIO") throw failure(file);
    await new Promise<void>((answer) => broken.waiting.push({ path: file, answer }));
    return call(...args);
  });
}

function wrap<T extends object>(actual: T, names: RegExp, by: (call: Call) => Call): T {
  const entries = Object.entries(actual).map(([name, value]) => [
    name,
    typeof value === "function" && names.test(name) ? by(value as Call) : value,
  ]);
  return Object.fromEntries(entries) as T;
}
