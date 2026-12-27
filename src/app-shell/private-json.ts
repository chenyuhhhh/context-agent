import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";

type Document = Record<string, unknown>;

export async function readPrivateJson(file: string): Promise<Document> {
  try {
    const value: unknown = JSON.parse(await readFile(file, "utf8"));
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("expected a JSON object");
    }
    return value as Document;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    // V8 syntax errors can quote the input, including credentials.
    const detail = error instanceof SyntaxError ? "invalid JSON" : error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read ${file}: ${detail}`);
  }
}

/** Publish a complete document without truncating the previous one on failure. */
export async function writePrivateJson(file: string, value: object, signal?: AbortSignal): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
      await handle.chmod(0o600);
      await handle.sync();
    } finally {
      await handle.close();
    }
    signal?.throwIfAborted();
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => undefined);
    throw error;
  }
}

/** Use the same lock path as Pi's FileAuthStorageBackend across the entire read/modify/rename. */
export async function updatePrivateJson(file: string, edit: (current: Document) => Document | undefined): Promise<boolean> {
  const { default: lockfile } = await import("proper-lockfile");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const lock = new AbortController();
  const release = await lockfile.lock(file, {
    realpath: false,
    stale: 30_000,
    retries: { retries: 40, minTimeout: 5, maxTimeout: 800, randomize: true },
    onCompromised: error => lock.abort(error),
  });
  try {
    const next = edit(await readPrivateJson(file));
    lock.signal.throwIfAborted();
    if (next === undefined) return false;
    await writePrivateJson(file, next, lock.signal);
    return true;
  } finally {
    if (!lock.signal.aborted) await release();
  }
}
