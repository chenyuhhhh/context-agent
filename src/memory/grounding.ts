import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface ExtractedCodeReference {
  /** Repo-relative path normalized with forward slashes. */
  path: string;
  /** Optional exported/symbol identifiers mentioned alongside this path in the same bullet/paragraph. */
  identifiers: string[];
  /** Markdown section heading (`## ...`) under which this reference appeared. */
  section?: string;
}

export interface BrokenIdentifierReference {
  path: string;
  identifier: string;
  section?: string;
}

export interface MemoryGroundingReport {
  checkedPaths: number;
  verifiedPaths: string[];
  missingPaths: string[];
  missingIdentifiers: BrokenIdentifierReference[];
  staleSections: string[];
}

const KNOWN_TOP_DIRS = new Set([
  "src",
  "test",
  "tests",
  "lib",
  "app",
  "packages",
  "crates",
  "scripts",
  "docs",
  "evaluation",
  "config",
  "configs",
  "cmd",
  "internal",
  "pkg",
  "bin",
]);

const KNOWN_ROOT_FILES = new Set([
  "package.json",
  "tsconfig.json",
  "tsconfig.build.json",
  "vitest.config.ts",
  "Cargo.toml",
  "pyproject.toml",
  "Makefile",
  "Dockerfile",
  "README.md",
  "DESIGN.md",
  "CONTEXT.md",
]);

const CODE_EXTENSIONS = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cc|cpp|h|hpp|json|yaml|yml|toml|md|sh|sql)$/i;
const IDENTIFIER_TOKEN = /^[A-Za-z_$][A-Za-z0-9_$]{2,63}$/;
const STOP_IDENTIFIERS = new Set([
  "true",
  "false",
  "null",
  "undefined",
  "string",
  "number",
  "boolean",
  "Promise",
  "Record",
  "Array",
  "Error",
  "npm",
  "git",
  "node",
  "bash",
  "main",
]);

function normalizeCandidatePath(raw: string): string | undefined {
  const cleaned = raw
    .trim()
    .replace(/^[`"'(<\[]+/, "")
    .replace(/[`"').,:;>\]!?]+$/, "")
    .replace(/(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)$/, "")
    .replace(/^\.\//, "");
  if (!cleaned || cleaned.includes("..") || cleaned.startsWith("/") || cleaned.includes("://") || cleaned.startsWith("~")) {
    return undefined;
  }
  if (KNOWN_ROOT_FILES.has(cleaned)) return cleaned;
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  if (!KNOWN_TOP_DIRS.has(parts[0]!) && !CODE_EXTENSIONS.test(cleaned)) {
    return undefined;
  }
  if (parts.some((segment) => !/^[A-Za-z0-9._-]+$/.test(segment))) return undefined;
  return parts.join("/");
}

/**
 * Extract concrete repository file/directory references and co-occurring backticked symbol names
 * from Markdown memory text so historical claims can be checked against the live workspace.
 */
export function extractCodeReferences(markdown: string): ExtractedCodeReference[] {
  const byPath = new Map<string, { identifiers: Set<string>; section?: string }>();
  let currentSection: string | undefined;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const heading = /^#{1,3}\s+(.+?)\s*$/.exec(rawLine);
    if (heading) {
      currentSection = heading[1];
      continue;
    }

    const linePaths: string[] = [];
    // Backticked spans and bare repo-like relative paths.
    const pathMatches = rawLine.match(/(?:`[^`\n]+`|\b(?:\.\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+(?::\d+)?|\b(?:package|tsconfig(?:\.build)?)\.json\b|\bCargo\.toml\b|\bpyproject\.toml\b)/g) ?? [];
    for (const token of pathMatches) {
      const normalized = normalizeCandidatePath(token);
      if (!normalized) continue;
      linePaths.push(normalized);
      if (!byPath.has(normalized)) {
        byPath.set(normalized, { identifiers: new Set(), section: currentSection });
      }
    }

    // If a line cites exactly one source file and also mentions backticked symbol identifiers,
    // bind those identifiers for lightweight symbol-existence verification.
    if (linePaths.length === 1 && /\.(?:ts|tsx|js|mjs|py|rs|go)$/i.test(linePaths[0]!)) {
      const target = byPath.get(linePaths[0]!)!;
      const backticks = [...rawLine.matchAll(/`([A-Za-z_$][A-Za-z0-9_$]{2,63})(?:\(\))?`/g)];
      for (const match of backticks) {
        const symbol = match[1]!;
        if (!IDENTIFIER_TOKEN.test(symbol) || STOP_IDENTIFIERS.has(symbol)) continue;
        target.identifiers.add(symbol);
      }
    }
  }

  return [...byPath.entries()].map(([refPath, meta]) => ({
    path: refPath,
    identifiers: [...meta.identifiers],
    section: meta.section,
  }));
}

/**
 * Verify extracted memory code references against the current workspace on disk.
 *
 * Detects:
 * 1. Missing files or directories (`missingPaths`) — e.g. deleted modules still described in memory.
 * 2. Missing symbols (`missingIdentifiers`) — e.g. a function/class/constant removed from an existing file.
 */
export function verifyMemoryGrounding(markdown: string, projectRoot: string): MemoryGroundingReport {
  const root = path.resolve(projectRoot);
  const refs = extractCodeReferences(markdown);
  const verifiedPaths: string[] = [];
  const missingPaths: string[] = [];
  const missingIdentifiers: BrokenIdentifierReference[] = [];
  const staleSectionSet = new Set<string>();

  for (const ref of refs) {
    const resolved = path.resolve(root, ref.path);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) continue;
    if (!existsSync(resolved)) {
      missingPaths.push(ref.path);
      if (ref.section) staleSectionSet.add(ref.section);
      continue;
    }
    verifiedPaths.push(ref.path);
    if (ref.identifiers.length > 0) {
      try {
        const stats = statSync(resolved);
        if (stats.isFile() && stats.size <= 512_000) {
          const source = readFileSync(resolved, "utf8");
          for (const identifier of ref.identifiers) {
            if (!source.includes(identifier)) {
              missingIdentifiers.push({ path: ref.path, identifier, section: ref.section });
              if (ref.section) staleSectionSet.add(ref.section);
            }
          }
        }
      } catch {
        // Unreadable file does not count as verified symbol failure.
      }
    }
  }

  return {
    checkedPaths: refs.length,
    verifiedPaths: verifiedPaths.sort(),
    missingPaths: missingPaths.sort(),
    missingIdentifiers,
    staleSections: [...staleSectionSet],
  };
}

/**
 * Render a concise grounding verification block for Consolidation or Context Packet drift notices.
 */
export function formatGroundingNotice(report: MemoryGroundingReport): string | undefined {
  if (report.missingPaths.length === 0 && report.missingIdentifiers.length === 0) {
    return undefined;
  }
  const lines = [
    "Grounding drift detected against the current workspace (drop or re-verify claims relying on missing artifacts):",
  ];
  if (report.missingPaths.length > 0) {
    lines.push(`- Missing paths: ${report.missingPaths.join(", ")}`);
  }
  if (report.missingIdentifiers.length > 0) {
    lines.push(
      `- Missing symbols: ${report.missingIdentifiers.map((item) => `${item.path}#${item.identifier}`).join(", ")}`,
    );
  }
  return lines.join("\n");
}
