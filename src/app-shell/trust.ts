import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { withMemoryLock } from "../memory/memory-lock.js";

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
   * The read-modify-write runs under a lock and re-reads the file inside it: two runtimes changing
   * different projects concurrently would otherwise each write their own stale snapshot, and the
   * later write would silently restore whatever the earlier one had just revoked.
   */
  async setTrusted(projectId: string, trusted: boolean): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    await withMemoryLock(`${this.file}.lock`, async () => {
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
    });
  }
}
