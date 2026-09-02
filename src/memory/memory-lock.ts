import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Best-effort coordination for background memory consolidation.
 *
 * This is deliberately not the primitive that makes consolidation safe. Ordinary memory writes are
 * appends, which the filesystem already serializes, and the commit itself is serialized by the
 * coordination transaction in `memory-store`: exactly one revision can succeed, whatever this lock
 * decides. Duplicate model output is not assumed to be equivalent — that is precisely what the
 * transaction exists to arbitrate.
 *
 * What this lock buys is cost: it stops two processes paying for the same model call. Acquisition is
 * therefore write-then-verify, which narrows the race rather than closing it. Two callers can
 * occasionally both believe they won, and that is acceptable here only because the loser's commit is
 * refused later rather than corrupting anything.
 *
 * The lock file doubles as the record of when consolidation last ran: its mtime is the timestamp.
 */

const DEFAULT_STALE_MS = 30 * 60 * 1000;

export interface ConsolidationLockOptions {
  /** A lock older than this may be taken even if its owner is still running. */
  staleMs?: number;
}

/** What `acquire` returns, so a run that writes nothing can put the timestamp back. */
export interface ConsolidationLockHold {
  /** The lock file's previous mtime, or undefined when there was no lock file. */
  priorMtimeMs?: number;
}

/**
 * Identifies one holder, not one process.
 *
 * A pid alone cannot separate two callers inside the same process — an embedding host running
 * several runtimes hits that immediately, and both would read back their own pid and conclude they
 * won. The token makes the read-back meaningful in that case too.
 */
function ownerToken(): string {
  return `${process.pid}:${randomUUID()}`;
}

function pidOf(token: string): number {
  return Number.parseInt(token.split(":", 1)[0] ?? "", 10);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists under a different user.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export class ConsolidationLock {
  constructor(readonly file: string) {}

  /** When consolidation last ran, taken from the lock file's mtime. */
  async lastConsolidatedAt(): Promise<number | undefined> {
    try {
      return (await stat(this.file)).mtimeMs;
    } catch {
      return undefined;
    }
  }

  /**
   * Try to take the lock.
   *
   * Returns undefined when a live process holds a lock that is not yet stale. A dead owner's lock,
   * or one older than `staleMs`, is taken over.
   */
  async acquire(options: ConsolidationLockOptions = {}): Promise<ConsolidationLockHold | undefined> {
    const staleMs = options.staleMs ?? DEFAULT_STALE_MS;
    let priorMtimeMs: number | undefined;

    try {
      const info = await stat(this.file);
      priorMtimeMs = info.mtimeMs;
      const pid = pidOf((await readFile(this.file, "utf8")).trim());
      if (Number.isInteger(pid) && Date.now() - info.mtimeMs < staleMs && processAlive(pid)) {
        return undefined;
      }
    } catch {
      priorMtimeMs = undefined;
    }

    await mkdir(path.dirname(this.file), { recursive: true });
    const token = ownerToken();
    await writeFile(this.file, token, { mode: 0o600 });

    // A concurrent acquirer may have overwritten our token, so re-read to see who wrote last.
    try {
      if ((await readFile(this.file, "utf8")).trim() !== token) return undefined;
    } catch {
      return undefined;
    }
    return { priorMtimeMs };
  }

  /** Restore the lock to its pre-acquire state after a run that wrote nothing. */
  async rollback(hold: ConsolidationLockHold): Promise<void> {
    if (hold.priorMtimeMs === undefined) {
      await rm(this.file, { force: true }).catch(() => {});
      return;
    }
    try {
      // Clear the pid so a live but unrelated process id cannot block the next acquirer.
      await writeFile(this.file, "", { mode: 0o600 });
      const when = new Date(hold.priorMtimeMs);
      await utimes(this.file, when, when);
    } catch {
      // The lock is advisory; failing to restore it only risks an earlier next run.
    }
  }

  /** Stamp the lock file so its mtime records this consolidation. */
  async recordConsolidation(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await writeFile(this.file, ownerToken(), { mode: 0o600 }).catch(() => {});
  }
}
