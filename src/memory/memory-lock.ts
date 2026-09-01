import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

/**
 * Cross-process mutual exclusion for memory files.
 *
 * Atomic rename keeps a reader from seeing half a file, and a content hash detects an edit that
 * happened before a write — but neither is compare-and-swap: two processes can read the same hash,
 * both pass the check, and rename in turn, so the later write silently wins. Every read-modify-write
 * on memory therefore runs inside this lock.
 *
 * The lock is an exclusively created directory, which is atomic on POSIX and Windows alike. A lock is
 * reclaimed only when its owning process is gone: neither age nor a lapsed heartbeat displaces a
 * live holder, since doing so would put two writers in the critical section at once. Release is
 * token-checked, so a holder that lost its lock cannot delete the next owner's.
 */

interface LockOwner {
  token: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
  heartbeatAt: string;
}

export interface MemoryLockOptions {
  /** How long to wait for a held lock before giving up. */
  timeoutMs?: number;
  /** A lock whose heartbeat stopped this long ago may be reclaimed. */
  staleAfterMs?: number;
  pollMs?: number;
  heartbeatMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_AFTER_MS = 30_000;
const DEFAULT_POLL_MS = 25;
const DEFAULT_HEARTBEAT_MS = 2_000;

export class MemoryLockTimeoutError extends Error {
  constructor(readonly lockPath: string, readonly owner?: { pid: number; hostname: string }) {
    super(`Timed out waiting for the memory lock at ${lockPath}`);
    this.name = "MemoryLockTimeoutError";
  }
}

/**
 * Whether the owning process is still running on this host.
 *
 * Returns `undefined` for a lock taken on another machine, where liveness cannot be determined.
 */
function localProcessAlive(owner: LockOwner): boolean | undefined {
  if (owner.hostname !== os.hostname()) return undefined;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Write the owner record atomically.
 *
 * A heartbeat that truncated and rewrote the file in place would leave a window where a waiter reads
 * no owner, concludes the directory is an unclaimed leftover, and deletes a live lock.
 */
async function writeOwner(ownerFile: string, owner: LockOwner): Promise<void> {
  const temporary = `${ownerFile}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(owner)}\n`, { mode: 0o600 });
  await rename(temporary, ownerFile);
}

async function readOwner(ownerFile: string): Promise<LockOwner | undefined> {
  try {
    const parsed = JSON.parse(await readFile(ownerFile, "utf8")) as LockOwner;
    return typeof parsed?.token === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether a lock may be taken from its recorded owner.
 *
 * On this host, liveness is decided by the PID alone: a live process is never displaced, however
 * long it has held the lock or how long ago it last wrote a heartbeat. A heartbeat can lapse for
 * reasons that have nothing to do with abandonment — a long synchronous computation, a blocked event
 * loop, a suspended machine, a failed write — and treating a lapse as death puts two writers in the
 * critical section at once, which is the exact failure this lock exists to prevent.
 *
 * A lock recorded by another host cannot be probed, so there the heartbeat is the only available
 * signal. That is a weaker guarantee, and memory directories are not intended to be shared across
 * machines; making that case safe would require a fencing token the writers themselves check.
 */
function reclaimable(owner: LockOwner, staleAfterMs: number): boolean {
  const alive = localProcessAlive(owner);
  if (alive === true) return false;
  if (alive === false) return true;
  const beat = Date.parse(owner.heartbeatAt);
  return !Number.isFinite(beat) || Date.now() - beat > staleAfterMs;
}

/** A lock directory that never gets an owner file belongs to a process that died mid-claim. */
async function unclaimedTooLong(lockPath: string, staleAfterMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleAfterMs;
  } catch {
    return false;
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
  const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const ownerFile = path.join(lockPath, "owner.json");
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();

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
        // hand the lock to a second writer while the first still holds it.
        if (Date.now() >= deadline) throw new MemoryLockTimeoutError(lockPath);
        if (await unclaimedTooLong(lockPath, staleAfterMs)) await rm(lockPath, { recursive: true, force: true });
        await new Promise((resolve) => setTimeout(resolve, pollMs));
        continue;
      }
      if (reclaimable(owner, staleAfterMs)) {
        await rm(lockPath, { recursive: true, force: true });
        continue;
      }
      if (Date.now() >= deadline) throw new MemoryLockTimeoutError(lockPath, { pid: owner.pid, hostname: owner.hostname });
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }

  const now = () => new Date().toISOString();
  const owner: LockOwner = { token, pid: process.pid, hostname: os.hostname(), acquiredAt: now(), heartbeatAt: now() };
  await writeOwner(ownerFile, owner);

  // Heartbeat while working so a long critical section is never mistaken for a dead one.
  const heartbeat = setInterval(() => {
    void writeOwner(ownerFile, { ...owner, heartbeatAt: now() }).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    // Only remove the lock if it is still ours: if it was reclaimed, the directory now belongs to
    // another holder and deleting it would release someone else's lock.
    const current = await readOwner(ownerFile);
    if (current?.token === token) await rm(lockPath, { recursive: true, force: true }).catch(() => {});
  }
}
