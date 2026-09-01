import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Best-effort coordination for background memory consolidation.
 *
 * This is deliberately not a mutual-exclusion primitive. Ordinary memory writes are appends, which
 * the filesystem already serializes, so nothing about them needs a lock. Only consolidation rewrites
 * a whole document, and it is idempotent: two processes folding the same session notes produce
 * equivalent output, and the commit re-checks content hashes anyway. The lock exists to stop two
 * processes paying for the same model call, not to make a rare double run unsafe.
 *
 * Acquisition is therefore write-then-verify. It narrows the race rather than closing it: two
 * callers can occasionally both believe they won, and callers must tolerate that. Chasing true
 * exclusivity here means a heartbeat protocol, atomic claim files and token-checked release, and
 * every read-then-act step in that machinery is another chance to get exclusion subtly wrong — a
 * worse failure than an occasional duplicate consolidation.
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
