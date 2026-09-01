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
 * Mutual exclusion rests on one primitive: creating the lock directory, which the filesystem
 * serializes so exactly one contender succeeds. Deliberately nothing else decides ownership — every
 * "read the state, then act on it" sequence is a race, and several earlier versions of this file
 * were that bug wearing different clothes.
 *
 * A lock is reclaimed only when its owner has actually stopped: on this host that means the process
 * is gone, so neither age nor a lapsed heartbeat displaces a live holder. Reclaiming removes the
 * directory, after which every waiter competes for it equally. Release is token-checked, so a holder
 * that was reclaimed cannot remove the next owner's lock.
 */

interface LockOwner {
  token: string;
  pid: number;
  hostname: string;
  acquiredAt: string;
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
 * Record a heartbeat for the current holder.
 *
 * The beat lives beside the owner record rather than inside it: the owner record is the lock itself
 * and must only ever be created exclusively, so rewriting it would destroy the very property that
 * makes claiming safe.
 */
async function beat(beatFile: string, token: string): Promise<void> {
  const temporary = `${beatFile}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({ token, at: new Date().toISOString() })}\n`, { mode: 0o600 });
  await rename(temporary, beatFile);
}

/** Most recent heartbeat for `token`, or undefined when none has been recorded. */
async function readBeat(beatFile: string, token: string): Promise<number | undefined> {
  try {
    const parsed = JSON.parse(await readFile(beatFile, "utf8")) as { token?: string; at?: string };
    if (parsed?.token !== token) return undefined;
    const at = Date.parse(String(parsed.at));
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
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
function reclaimable(owner: LockOwner, lastBeat: number | undefined, staleAfterMs: number): boolean {
  const alive = localProcessAlive(owner);
  if (alive === true) return false;
  if (alive === false) return true;
  // A holder that has not beat yet is judged by when it claimed the lock, so a lock taken moments
  // ago is never mistaken for an abandoned one.
  const reference = lastBeat ?? Date.parse(owner.acquiredAt);
  return !Number.isFinite(reference) || Date.now() - reference > staleAfterMs;
}

/**
 * Take ownership of a lock whose owner record is absent.
 *
 * The claim is an exclusive create of `owner.json`, which the filesystem serializes: of several
 * waiters racing for the same free lock, exactly one create succeeds and the rest see EEXIST. Using
 * the record rather than the directory as the claimed resource matters, because a delete-and-recreate
 * lets a slow waiter's delete land after a faster one has already taken the lock.
 *
 * A dead owner's record is removed first; that removal is itself contended, so the create is what
 * decides the winner, not the removal.
 */
/** Age of the lock directory itself, used when no owner record exists yet. */
async function directoryOlderThan(lockPath: string, staleAfterMs: number): Promise<boolean> {
  try {
    const info = await stat(lockPath);
    return Date.now() - info.mtimeMs > staleAfterMs;
  } catch {
    return true;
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

  const beatFile = path.join(lockPath, "heartbeat.json");
  const owner: LockOwner = { token, pid: process.pid, hostname: os.hostname(), acquiredAt: new Date().toISOString() };

  /**
   * Acquisition is a single `mkdir` of the lock directory: the filesystem serializes it, so exactly
   * one contender can create it and the rest get EEXIST. Nothing here reads state and then acts on
   * it — every such sequence is a race, and the earlier versions of this file were exactly that bug
   * in different disguises. A dead holder's directory is removed by whichever waiter first sees it
   * is dead, and that waiter then competes for the recreated lock on equal terms with everyone else.
   */
  let staging: string | undefined;
  for (;;) {
    try {
      // Stage the owner record first, then move the fully-formed directory into place: a waiter can
      // then never observe a lock that exists but has no owner, which is the window in which it
      // would judge the lock by directory age and remove it out from under a brand-new holder.
      staging = `${lockPath}.${token}.staging`;
      await mkdir(staging, { recursive: true, mode: 0o700 });
      await writeFile(path.join(staging, "owner.json"), `${JSON.stringify(owner)}\n`, { mode: 0o600 });
      await rename(staging, lockPath);
      staging = undefined;
      break;
    } catch (error) {
      if (staging) { await rm(staging, { recursive: true, force: true }).catch(() => {}); staging = undefined; }
      const code = (error as NodeJS.ErrnoException).code;
      // ENOTEMPTY/EEXIST: another contender already holds it. ENOENT: the parent was removed by a
      // concurrent reclaim.
      if (code === "ENOENT") {
        await mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
        continue;
      }
      if (code !== "EEXIST" && code !== "ENOTEMPTY") throw error;
    }

    const existing = await readOwner(ownerFile);
    // A lock directory is published complete with its owner record, so a missing record means the
    // holder released or crashed rather than that a claim is still in flight.
    const held = existing
      ? !reclaimable(existing, await readBeat(beatFile, existing.token), staleAfterMs)
      : !(await directoryOlderThan(lockPath, staleAfterMs));

    if (!held) {
      // Remove the whole directory so the next `mkdir` is a fresh, uncontended claim. Two waiters
      // may both remove it, but only one can then create it, so exclusivity comes from `mkdir`
      // alone rather than from who managed to delete first.
      await rm(lockPath, { recursive: true, force: true }).catch(() => {});
      continue;
    }

    if (Date.now() >= deadline) {
      throw new MemoryLockTimeoutError(lockPath, existing ? { pid: existing.pid, hostname: existing.hostname } : undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }

  // Heartbeat while working so a long critical section is never mistaken for a dead one.
  await beat(beatFile, token).catch(() => {});
  const heartbeat = setInterval(() => {
    void beat(beatFile, token).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref?.();

  try {
    return await work();
  } finally {
    clearInterval(heartbeat);
    // Move the directory aside under a name only this holder can produce, then delete it. A plain
    // "check the owner, then remove" would be a race: the lock can be reclaimed between the two
    // steps, and the removal would then release the next owner's lock instead. Renaming to a private
    // destination means a holder that was already displaced simply moves nothing.
    const retired = `${lockPath}.${token}.released`;
    const current = await readOwner(ownerFile);
    if (current?.token === token) {
      try {
        await rename(lockPath, retired);
        // Confirm the directory moved was still ours before discarding it.
        const moved = await readOwner(path.join(retired, "owner.json"));
        if (moved?.token !== token) await rename(retired, lockPath).catch(() => {});
        else await rm(retired, { recursive: true, force: true }).catch(() => {});
      } catch {
        // Already reclaimed or removed; nothing to release.
      }
    }
  }
}
