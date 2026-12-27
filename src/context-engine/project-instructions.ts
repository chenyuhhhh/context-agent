import { constants, lstatSync } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { buildWorkspaceSensitiveScanIndex, evaluateWorkspacePathSensitivity } from "../tool-policy/sensitive-paths.js";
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

/** Count trimmed UTF-16 characters for /trust while retaining only the allowed prompt prefix. */
async function readInstruction(file: string): Promise<{ chars: number; content: string } | undefined> {
  const expected = lstatSync(file);
  if (!expected.isFile()) return;
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.ino !== expected.ino || info.dev !== expected.dev || !info.size) return;
    let content = "";
    let chars = 0;
    let length = 0;
    const add = (text: string) => {
      if (!length) text = text.trimStart();
      if (content.length < MAX_INSTRUCTION_CHARS) content += text.slice(0, MAX_INSTRUCTION_CHARS - content.length);
      const trimmed = text.trimEnd();
      if (trimmed) chars = length + trimmed.length;
      length += text.length;
    };
    const decoder = new StringDecoder("utf8");
    let sample = 8192;
    for await (const chunk of handle.createReadStream({ autoClose: false, end: info.size - 1 })) {
      if (sample > 0 && chunk.subarray(0, sample).includes(0)) return;
      sample -= chunk.length;
      add(decoder.write(chunk));
    }
    add(decoder.end());
    if (chars) return { chars, content: content.slice(0, chars) };
  } finally {
    await handle.close();
  }
}

/** An instruction is a workspace read even when it will be presented as untrusted data. */
async function projectInstruction(root: string) {
  for (const filename of INSTRUCTION_FILENAMES) {
    const absolute = path.resolve(root, filename);
    try {
      if (!lstatSync(absolute, { throwIfNoEntry: false })) continue;
      const scanIndex = buildWorkspaceSensitiveScanIndex(root, { collectGitEntries: true });
      const access = evaluateWorkspacePathSensitivity(scanIndex.realRoot, absolute, { aliasRoot: root, scanIndex });
      if (!access.inside || access.sensitive || !access.real) continue;
      const result = await readInstruction(access.real);
      if (result) return { filename, ...result };
    } catch {
      // Exclude unreadable or unverified candidates from both inspection and the actual prompt.
      continue;
    }
  }
  return undefined;
}

export async function findProjectInstructionFile(root: string): Promise<{ filename: string; chars: number } | undefined> {
  const file = await projectInstruction(root);
  return file && { filename: file.filename, chars: file.chars };
}

export async function loadProjectInstructions(options: ProjectInstructionsOptions): Promise<ContextCandidate[]> {
  const file = await projectInstruction(options.root);
  if (!file) return [];
  const { filename, chars, content } = file;
  return [createContextCandidate({
    id: `instruction:${filename}`,
    sourceType: options.trusted ? "trusted-instruction" : "external",
    sourceLocation: filename,
    content: chars > MAX_INSTRUCTION_CHARS
      ? `${content}\n\n[${filename} was truncated here; read the file directly for the rest.]`
      : content,
    projectId: options.projectId,
    section: "Constraints",
  })];
}
