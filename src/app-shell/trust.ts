import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Explicit, per-project trust for repository instruction files.
 *
 * Trust is never inferred: an untrusted project's AGENTS.md/CLAUDE.md still reaches the model, but
 * only as attributed data without instruction authority.
 *
 * Each project's decision is its own file, rather than one document listing every trusted project.
 * A shared list is a whole-set snapshot, so two runtimes changing different projects each write
 * their own stale view and the later write restores what the earlier revoked — and guarding that
 * with a lock puts a security boundary behind a lock whose failure modes then have to be right.
 * Independent files have no such interaction: granting one project cannot resurrect another.
 */

interface TrustRecord {
  version: 1;
  projectId: string;
  trustedAt: string;
}

/** Filesystem-safe name that still identifies the project on inspection. */
function markerName(projectId: string): string {
  const digest = createHash("sha256").update(projectId).digest("hex").slice(0, 16);
  const readable = path.basename(projectId).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 32) || "project";
  return `${readable}-${digest}.json`;
}

export class TrustStore {
  readonly #directory: string;

  /**
   * @param file Historical path of the trust document; its directory now holds one marker per
   * trusted project. Accepting the old path keeps callers and `ProductPaths` unchanged.
   */
  constructor(readonly file: string) {
    this.#directory = `${file.replace(/\.json$/, "")}.d`;
  }

  #markerPath(projectId: string): string {
    return path.join(this.#directory, markerName(projectId));
  }

  /**
   * Whether this project may direct the agent.
   *
   * Read straight from disk every time. Trust is a security boundary that the user changes while
   * sessions run, including from another process, so a cached answer could keep applying a decision
   * they have already reversed.
   */
  async isTrusted(projectId: string): Promise<boolean> {
    try {
      const parsed = JSON.parse(await readFile(this.#markerPath(projectId), "utf8")) as TrustRecord;
      return parsed?.projectId === projectId;
    } catch {
      return false;
    }
  }

  /**
   * Grant or revoke trust for one project.
   *
   * Creating or removing that project's own marker is a single filesystem operation, so there is no
   * read-modify-write to lose and no lock to acquire.
   */
  async setTrusted(projectId: string, trusted: boolean): Promise<void> {
    const marker = this.#markerPath(projectId);
    if (!trusted) {
      await rm(marker, { force: true });
      return;
    }
    await mkdir(this.#directory, { recursive: true, mode: 0o700 });
    const record: TrustRecord = { version: 1, projectId, trustedAt: new Date().toISOString() };
    await writeFile(marker, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  }

  /** Every project currently trusted, for inspection and export. */
  async list(): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(this.#directory);
    } catch {
      return [];
    }
    const projects: string[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const parsed = JSON.parse(await readFile(path.join(this.#directory, entry), "utf8")) as TrustRecord;
        if (typeof parsed?.projectId === "string") projects.push(parsed.projectId);
      } catch {
        continue;
      }
    }
    return projects.sort();
  }

  /** Retained for callers that previously dropped a cached snapshot; reads are now uncached. */
  invalidate(): void {}
}
