import { mkdir, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

interface TrustFileShape {
  version: 1;
  trusted: string[];
}

/**
 * Explicit, per-project trust for repository instruction files.
 *
 * Trust is never inferred: an untrusted project's AGENTS.md/CLAUDE.md still reaches the model, but
 * only as attributed data without instruction authority.
 */
export class TrustStore {
  #trusted = new Set<string>();
  #loadedMtimeMs?: number;
  #loaded = false;

  constructor(readonly file: string) {}

  /**
   * Load the trust file, re-reading it when it has changed on disk.
   *
   * Trust decides whether repository text may instruct the agent, and it is granted and revoked
   * while sessions are running — including by another process. A cache that never revalidated would
   * keep applying a decision the user has already reversed.
   */
  async #load(): Promise<void> {
    let mtimeMs: number | undefined;
    try {
      mtimeMs = (await stat(this.file)).mtimeMs;
    } catch {
      mtimeMs = undefined;
    }
    if (this.#loaded && mtimeMs === this.#loadedMtimeMs) return;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as TrustFileShape;
      this.#trusted = Array.isArray(parsed.trusted) ? new Set(parsed.trusted) : new Set();
    } catch {
      this.#trusted = new Set();
    }
    this.#loadedMtimeMs = mtimeMs;
    this.#loaded = true;
  }

  async isTrusted(projectId: string): Promise<boolean> {
    await this.#load();
    return this.#trusted.has(projectId);
  }

  /** Drop the cache so the next read re-reads the file unconditionally. */
  invalidate(): void {
    this.#loaded = false;
    this.#loadedMtimeMs = undefined;
  }

  /**
   * Grant or revoke trust for one project.
   *
   * Serialized with an exclusively created lock file. Unlike memory documents, this cannot be an
   * append: the file is a whole-set snapshot, so two runtimes changing different projects would each
   * write their own stale view and the later write would restore whatever the earlier one revoked.
   * The critical section is a single small read and write with no model call in it, so a plain
   * spin-with-timeout is enough; a stale lock is taken over on age alone because the worst case is a
   * lost trust edit the user can simply repeat, not corrupted memory.
   */
  async setTrusted(projectId: string, trusted: boolean): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const lockFile = `${this.file}.lock`;
    const deadline = Date.now() + 5_000;

    for (;;) {
      const handle = await open(lockFile, "wx", 0o600).catch(() => undefined);
      if (handle) {
        await handle.close();
        break;
      }
      let age = Number.POSITIVE_INFINITY;
      try {
        age = Date.now() - (await stat(lockFile)).mtimeMs;
      } catch {
        continue;
      }
      if (age > 5_000) {
        await rm(lockFile, { force: true }).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    try {
      this.invalidate();
      await this.#load();
      if (trusted) this.#trusted.add(projectId);
      else this.#trusted.delete(projectId);
      const shape: TrustFileShape = { version: 1, trusted: [...this.#trusted].sort() };
      await writeFile(this.file, `${JSON.stringify(shape, null, 2)}\n`, "utf8");
      try {
        this.#loadedMtimeMs = (await stat(this.file)).mtimeMs;
      } catch {
        this.#loadedMtimeMs = undefined;
      }
    } finally {
      await rm(lockFile, { force: true }).catch(() => {});
    }
  }
}
