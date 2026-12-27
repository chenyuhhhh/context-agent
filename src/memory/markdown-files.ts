import { closeSync, constants, fstatSync, openSync, readFile, readFileSync, statSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { scheduler } from "node:timers/promises";
import { promisify } from "node:util";

const readLargeFile = promisify(readFile);
const SMALL_FILE_BYTES = 64 * 1024;

/** Read metadata and content from the same handle. Never block on a pipe in the notes directory. */
export async function readMemoryFile(file: string): Promise<{ raw: string; mtimeMs: number } | undefined> {
  if (!statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) return undefined;
    const raw = info.size <= SMALL_FILE_BYTES ? readFileSync(fd, "utf8") : await readLargeFile(fd, "utf8");
    return { raw, mtimeMs: info.mtimeMs };
  } finally {
    closeSync(fd);
  }
}

interface MarkdownFile {
  stem: string;
  file: string;
  raw: string;
  mtimeMs: number;
}

/** Keep directory order for tied mtimes. Yield between short slices to service input and cancellation. */
export async function readMarkdownFiles<T>(
  directory: string,
  project: (doc: MarkdownFile) => T[] | Promise<T[]>,
): Promise<T[]> {
  const entries = await readdir(directory).catch(() => [] as string[]);
  const output: T[] = [];
  let deadline = performance.now() + 4;
  for (const name of entries) {
    if (!name.endsWith(".md")) continue;
    if (performance.now() >= deadline) {
      await scheduler.yield();
      deadline = performance.now() + 4;
    }
    const file = path.join(directory, name);
    const doc = await readMemoryFile(file).catch(() => undefined);
    if (!doc?.raw.trim()) continue;
    output.push(...await project({ ...doc, file, stem: name.slice(0, -3) }));
  }
  return output;
}
