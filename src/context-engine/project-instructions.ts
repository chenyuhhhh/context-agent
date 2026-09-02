import { readFile } from "node:fs/promises";
import path from "node:path";
import { createContextCandidate, type ContextCandidate } from "./context-packet.js";

/**
 * Candidates in precedence order: the first that exists is used and the rest are ignored.
 *
 * This mirrors Pi's own resource loader. `AGENTS.override.md` replaces `AGENTS.md` rather than
 * supplementing it, which is the point of an override file — loading both would apply the
 * instructions it was written to supersede.
 */
const INSTRUCTION_FILENAMES = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"] as const;

/** Instruction files are protected from packet trimming, so their size must be bounded up front. */
const MAX_INSTRUCTION_CHARS = 24_000;

export interface ProjectInstructionsOptions {
  root: string;
  projectId: string;
  /** Untrusted projects contribute attributed data only; trust promotes the same files to instruction authority. */
  trusted: boolean;
}

/**
 * Load the project's instruction file verbatim.
 *
 * The file is never chunked into the knowledge index, so retrieval cannot dilute or partially
 * surface it. A trusted project's file carries instruction authority; an untrusted one stays inert
 * data. Oversized files are truncated rather than dropped: silently ignoring a project's
 * instructions is worse than applying the part that fits, and the truncation is stated in-band so
 * the model knows it is not seeing everything.
 */
/** The instruction file this project would use, if any, without loading its full content. */
export async function findProjectInstructionFile(root: string): Promise<{ filename: string; chars: number } | undefined> {
  for (const filename of INSTRUCTION_FILENAMES) {
    try {
      const bytes = await readFile(path.join(root, filename));
      if (bytes.subarray(0, 8192).includes(0)) continue;
      const content = bytes.toString("utf8").trim();
      if (content) return { filename, chars: content.length };
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function loadProjectInstructions(options: ProjectInstructionsOptions): Promise<ContextCandidate[]> {
  for (const filename of INSTRUCTION_FILENAMES) {
    const absolute = path.join(options.root, filename);
    let content: string;
    try {
      const bytes = await readFile(absolute);
      if (bytes.subarray(0, 8192).includes(0)) continue;
      content = bytes.toString("utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;
    if (content.length > MAX_INSTRUCTION_CHARS) {
      content = `${content.slice(0, MAX_INSTRUCTION_CHARS)}\n\n[${filename} was truncated here; read the file directly for the rest.]`;
    }
    return [createContextCandidate({
      id: `instruction:${filename}`,
      sourceType: options.trusted ? "trusted-instruction" : "external",
      sourceLocation: filename,
      content,
      projectId: options.projectId,
      section: "Constraints",
      normative: options.trusted,
    })];
  }
  return [];
}
