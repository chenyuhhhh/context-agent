import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/**
 * Cross-process mutual exclusion for memory files.
 *
 * Atomic rename keeps a reader from seeing half a file, and a content hash detects an edit that
 * happened before the write — but neither is compare-and-swap: two processes can read the same hash,
 * both pass the check, and rename in turn, so the later write silently wins. Every read-modify-write
 * on memory therefore runs inside this lock.
 *
 * The lock is an exclusively created directory, which is atomic on POSIX and Windows alike. Memory
 * writes are short, so waiting is cheap; a lock whose owning process is gone is reclaimed rather
 * than blocking forever.
 */

interface LockOwner {
  pid: number;
  hostname: string;
  acquiredAt: string;
}

export interface MemoryLockOptions {
  /** How long to wait for a held lock before giving up. */
  timeoutMs?: number;
  /** A lock older than this whose owner is gone may be reclaimed. */
  staleAfterMs?: number;
  pollMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_POLL_MS = 25;

export class MemoryLockTimeoutError extends Error {
  constructor(readonly lockPath: string, readonly owner?: LockOwner) {
    super(`Timed out waiting for the memory lock at ${lockPath}`);
    this.name = "MemoryLockTimeoutError";
  }
}

function processAlive(owner: LockOwner): boolean {
  // Only meaningful on this host; a lock from another machine is judged by age alone.
  if (owner.hostname !== os.hostname()) return true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether a lock directory has sat without an owner record long enough to be debris.
 *
 * A process killed between creating the directory and writing its owner file would otherwise block
 * the lock forever, so the directory's own age decides.
 */
async function unclaimedTooLong(lockPath: string, ownerFile: string, staleAfterMs: number): Promise<boolean> {
  try {
    await stat(ownerFile);
    return false;
  } catch {
    // No owner file; fall through to the directory's age.
  }
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleAfterMs;
  } catch {
    return false;
  }
}

async function readOwner(ownerFile: string): Promise<LockOwner | undefined> {
  try {
    return JSON.parse(await readFile(ownerFile, "utf8")) as LockOwner;
  } catch {
    return undefined;
  }
}

/**
 * Run `work` while holding an exclusive lock on `lockPath`.
 *
 * The lock is always released, including when `work` throws, so a failed write cannot wedge the
 * directory for later sessions.
 */
export async function withMemoryLock<T>(
  lockPath: string,
  work: () => Promise<T>,
  options: MemoryLockOptions = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const ownerFile = path.join(lockPath, "owner.json");
  const deadline = Date.now() + timeoutMs;

  await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  for (;;) {
    try {
      await mkdir(lockPath, { mode: 0o700 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = await readOwner(ownerFile);
      if (!owner) {
        // The directory exists but its owner record is not written yet. That is the normal gap
        // between creating the lock and claiming it, not an abandoned lock: deleting it here would
        // hand the lock to a second writer while the first still holds it. Only an unclaimed lock
        // that stays unclaimed well past that gap is treated as debris.
        if (Date.now() >= deadline) throw new MemoryLockTimeoutError(lockPath);
        if (await unclaimedTooLong(lockPath, ownerFile, staleAfterMs)) {
          await rm(lockPath, { recursive: true, force: true });
        }
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      const age = Date.now() - Date.parse(owner.acquiredAt);
      if (!Number.isFinite(age) || age > staleAfterMs || !processAlive(owner)) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new MemoryLockTimeoutError(lockPath, owner);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  try {
    const owner: LockOwner = { pid: process.pid, hostname: os.hostname(), acquiredAt: new Date().toISOString() };
    await writeFile(ownerFile, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
    return await work();
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}
