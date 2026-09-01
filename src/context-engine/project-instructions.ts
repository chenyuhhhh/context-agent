import { readFile } from "node:fs/promises";
import path from "node:path";
import { createContextCandidate, type ContextCandidate } from "./context-packet.js";

/** Precedence order: later entries win, matching the deepest-overrides convention. */
const INSTRUCTION_FILENAMES = ["CLAUDE.md", "AGENTS.md", "AGENTS.override.md"] as const;

const MAX_INSTRUCTION_BYTES = 64 * 1024;

export interface ProjectInstructionsOptions {
  root: string;
  projectId: string;
  /** Untrusted projects contribute attributed data only; trust promotes the same files to instruction authority. */
  trusted: boolean;
}

/**
 * Load project instruction files verbatim.
 *
 * These files are never chunked into the knowledge index, so retrieval cannot dilute or partially
 * surface them. Trusted files carry instruction authority; untrusted ones stay inert data.
 */
export async function loadProjectInstructions(options: ProjectInstructionsOptions): Promise<ContextCandidate[]> {
  const candidates: ContextCandidate[] = [];
  for (const filename of INSTRUCTION_FILENAMES) {
    const absolute = path.join(options.root, filename);
    let content: string;
    try {
      const bytes = await readFile(absolute);
      if (bytes.byteLength > MAX_INSTRUCTION_BYTES || bytes.subarray(0, 8192).includes(0)) continue;
      content = bytes.toString("utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;
    candidates.push(createContextCandidate({
      id: `instruction:${filename}`,
      sourceType: options.trusted ? "trusted-instruction" : "external",
      sourceLocation: filename,
      content,
      projectId: options.projectId,
      section: "Constraints",
      normative: options.trusted,
    }));
  }
  return candidates;
}
