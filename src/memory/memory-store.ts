import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export type MemoryScope = "global" | "workspace";

/** Scaffold files exist so users can find and edit memory; they are not fed back as prior knowledge. */
const SCAFFOLD_MAX_LENGTH = 500;
const SCAFFOLD_MARKERS = [
  "Auto-populated by memory consolidation",
  "Add project-specific knowledge here",
  "Add any cross-project preferences here",
];

const GLOBAL_SCAFFOLD = `# Global Memory

Cross-project preferences and stable facts about how you work.
Add any cross-project preferences here.
`;

const WORKSPACE_SCAFFOLD = `# Project Memory

Durable knowledge about this project.
Auto-populated by memory consolidation; edit freely.
Add project-specific knowledge here.
`;

export function isScaffold(content: string): boolean {
  const trimmed = content.trim();
  return trimmed.length < SCAFFOLD_MAX_LENGTH && SCAFFOLD_MARKERS.some((marker) => trimmed.includes(marker));
}

function workspaceKey(projectId: string): string {
  const digest = createHash("sha256").update(projectId).digest("hex").slice(0, 16);
  const base = path.basename(projectId).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 32) || "project";
  return `${base}-${digest}`;
}

function sessionSlug(sessionId: string): string {
  const date = new Date().toISOString().slice(0, 10);
  return `${date}-${sessionId.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 24)}`;
}

export interface SessionNote {
  stem: string;
  content: string;
  mtimeMs: number;
}

/**
 * Markdown-backed memory storage.
 *
 * Curated knowledge lives in `MEMORY.md` per scope; flush output accumulates as per-session files
 * that consolidation later folds into the workspace document. Files are the source of truth so users
 * can read, edit, and delete memory with ordinary tools.
 */
export class MemoryStore {
  readonly #root: string;

  constructor(root: string, readonly projectId: string) {
    this.#root = root;
  }

  get globalDir(): string { return this.#root; }
  get workspaceDir(): string { return path.join(this.#root, workspaceKey(this.projectId)); }
  get sessionsDir(): string { return path.join(this.workspaceDir, "sessions"); }

  memoryFile(scope: MemoryScope): string {
    return path.join(scope === "global" ? this.globalDir : this.workspaceDir, "MEMORY.md");
  }

  async ensureScaffold(): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    for (const [scope, body] of [["global", GLOBAL_SCAFFOLD], ["workspace", WORKSPACE_SCAFFOLD]] as const) {
      const file = this.memoryFile(scope);
      try {
        await stat(file);
      } catch {
        await writeFile(file, body, "utf8");
      }
    }
  }

  async readMemory(scope: MemoryScope): Promise<string> {
    try {
      return await readFile(this.memoryFile(scope), "utf8");
    } catch {
      return "";
    }
  }

  /** Returns curated memory, or an empty string when the file is still untouched scaffold. */
  async readCurated(scope: MemoryScope): Promise<string> {
    const content = await this.readMemory(scope);
    return isScaffold(content) ? "" : content.trim();
  }

  async writeMemory(scope: MemoryScope, content: string): Promise<void> {
    const file = this.memoryFile(scope);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${content.trim()}\n`, "utf8");
  }

  async appendMemory(scope: MemoryScope, content: string): Promise<void> {
    const existing = await this.readCurated(scope);
    const merged = existing ? `${existing}\n\n${content.trim()}` : content.trim();
    await this.writeMemory(scope, merged);
  }

  async writeSessionNote(sessionId: string, content: string): Promise<string> {
    await mkdir(this.sessionsDir, { recursive: true });
    const stem = sessionSlug(sessionId);
    const file = path.join(this.sessionsDir, `${stem}.md`);
    let existing = "";
    try {
      existing = await readFile(file, "utf8");
    } catch {
      existing = "";
    }
    const merged = existing.trim() ? `${existing.trim()}\n\n${content.trim()}` : content.trim();
    await writeFile(file, `${merged}\n`, "utf8");
    return stem;
  }

  async listSessionNotes(): Promise<SessionNote[]> {
    let entries: string[];
    try {
      entries = await readdir(this.sessionsDir);
    } catch {
      return [];
    }
    const notes: SessionNote[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const file = path.join(this.sessionsDir, entry);
      try {
        const [info, content] = await Promise.all([stat(file), readFile(file, "utf8")]);
        if (!info.isFile()) continue;
        notes.push({ stem: entry.slice(0, -3), content, mtimeMs: info.mtimeMs });
      } catch {
        continue;
      }
    }
    return notes.sort((left, right) => left.mtimeMs - right.mtimeMs);
  }

  get statePath(): string { return path.join(this.workspaceDir, "state.json"); }

  /** Timestamp of the last consolidation, used to keep the pass low-frequency across restarts. */
  async readLastConsolidation(): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.statePath, "utf8")) as { lastConsolidationMs?: number };
      return typeof parsed.lastConsolidationMs === "number" ? parsed.lastConsolidationMs : undefined;
    } catch {
      return undefined;
    }
  }

  async writeLastConsolidation(timestamp: number): Promise<void> {
    await mkdir(this.workspaceDir, { recursive: true });
    await writeFile(this.statePath, `${JSON.stringify({ lastConsolidationMs: timestamp })}\n`, "utf8");
  }

  async removeSessionNotes(stems: readonly string[]): Promise<void> {
    for (const stem of stems) {
      await rm(path.join(this.sessionsDir, `${stem}.md`), { force: true });
    }
  }
}
