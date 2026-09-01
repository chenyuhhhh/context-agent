import { mkdir, readFile, writeFile } from "node:fs/promises";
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
  #loaded = false;

  constructor(readonly file: string) {}

  async #load(): Promise<void> {
    if (this.#loaded) return;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as TrustFileShape;
      if (Array.isArray(parsed.trusted)) this.#trusted = new Set(parsed.trusted);
    } catch {
      this.#trusted = new Set();
    }
    this.#loaded = true;
  }

  async isTrusted(projectId: string): Promise<boolean> {
    await this.#load();
    return this.#trusted.has(projectId);
  }

  /** Drop the cache so the next read reflects a change made by another process. */
  invalidate(): void {
    this.#loaded = false;
  }

  async setTrusted(projectId: string, trusted: boolean): Promise<void> {
    await this.#load();
    if (trusted) this.#trusted.add(projectId);
    else this.#trusted.delete(projectId);
    await mkdir(path.dirname(this.file), { recursive: true });
    const shape: TrustFileShape = { version: 1, trusted: [...this.#trusted].sort() };
    await writeFile(this.file, `${JSON.stringify(shape, null, 2)}\n`, "utf8");
  }
}
