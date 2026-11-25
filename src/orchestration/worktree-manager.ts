import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChangedFile } from "../agent-runtime/results.js";
import {
  findProtectedPathViolation,
  isUnderHookManagerDirectory,
  resolveGitProtection,
  type GitProtectionProfile,
} from "../tool-policy/git-protection.js";
import { isPathInside } from "../tool-policy/path-resolution.js";
import { runSafeGit, type GitCommandResult, type SafeGitOptions } from "../tool-policy/safe-git.js";
import {
  isFileContentSensitive,
  isMultiSegmentSensitivePrefix,
  isSensitiveRelativePath,
} from "../tool-policy/sensitive-paths.js";

export type { GitCommandResult };

export class WorktreePatchPolicyError extends Error {
  readonly offendingPaths: string[];
  readonly reasons: string[];

  constructor(message: string, offendingPaths: readonly string[], reasons: readonly string[]) {
    super(message);
    this.name = "WorktreePatchPolicyError";
    this.offendingPaths = [...offendingPaths];
    this.reasons = [...reasons];
  }
}

export class WorktreePatchApplyError extends Error {
  readonly appliedPaths: string[];
  readonly failedPaths: string[];
  readonly partiallyApplied: boolean;

  constructor(
    message: string,
    options: {
      appliedPaths: readonly string[];
      failedPaths: readonly string[];
      partiallyApplied: boolean;
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WorktreePatchApplyError";
    this.appliedPaths = [...options.appliedPaths];
    this.failedPaths = [...options.failedPaths];
    this.partiallyApplied = options.partiallyApplied;
  }
}

function canonicalizePath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function unquoteGitPath(raw: string): string {
  if (!raw.startsWith('"')) return raw;
  if (!raw.endsWith('"') || raw.length < 2) {
    throw new WorktreePatchPolicyError(`Malformed quoted path in worktree patch: ${raw}`, [raw], ["Malformed quoted path"]);
  }
  const bytes: number[] = [];
  const inner = raw.slice(1, -1);
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (ch !== "\\") {
      const encoded = Buffer.from(ch, "utf8");
      for (const b of encoded) bytes.push(b);
      continue;
    }
    i += 1;
    if (i >= inner.length) {
      throw new WorktreePatchPolicyError(`Malformed escape in worktree patch path: ${raw}`, [raw], ["Malformed escape"]);
    }
    const esc = inner[i]!;
    switch (esc) {
      case "a": bytes.push(0x07); break;
      case "b": bytes.push(0x08); break;
      case "t": bytes.push(0x09); break;
      case "n": bytes.push(0x0a); break;
      case "v": bytes.push(0x0b); break;
      case "f": bytes.push(0x0c); break;
      case "r": bytes.push(0x0d); break;
      case '"': bytes.push(0x22); break;
      case "\\": bytes.push(0x5c); break;
      default: {
        if (esc >= "0" && esc <= "7" && i + 2 < inner.length) {
          const oct = inner.slice(i, i + 3);
          if (/^[0-7]{3}$/.test(oct)) {
            bytes.push(parseInt(oct, 8));
            i += 2;
            break;
          }
        }
        throw new WorktreePatchPolicyError(`Unsupported escape '\\${esc}' in worktree patch path: ${raw}`, [raw], ["Unsupported escape"]);
      }
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseQuotedOrUnquotedToken(text: string, start: number): { value: string; next: number } | undefined {
  let i = start;
  while (i < text.length && text[i] === " ") i += 1;
  if (i >= text.length) return undefined;
  if (text[i] === '"') {
    let j = i + 1;
    while (j < text.length) {
      if (text[j] === "\\") {
        j += 2;
        continue;
      }
      if (text[j] === '"') {
        return { value: unquoteGitPath(text.slice(i, j + 1)), next: j + 1 };
      }
      j += 1;
    }
    throw new WorktreePatchPolicyError(`Unterminated quoted path in diff header: ${text}`, [text], ["Malformed diff header"]);
  }
  const space = text.indexOf(" ", i);
  if (space === -1) return { value: text.slice(i), next: text.length };
  return { value: text.slice(i, space), next: space };
}

function stripDiffPrefix(token: string, expectedPrefix: "a/" | "b/"): string {
  if (!token.startsWith(expectedPrefix)) {
    throw new WorktreePatchPolicyError(
      `Unexpected path prefix in worktree patch header: '${token}' (expected '${expectedPrefix}')`,
      [token],
      ["Unexpected diff prefix"],
    );
  }
  return token.slice(expectedPrefix.length);
}

function parseDiffGitLine(rest: string): { oldPath: string; newPath: string } {
  // Handle quoted paths cleanly first.
  if (rest.startsWith('"')) {
    const first = parseQuotedOrUnquotedToken(rest, 0);
    if (!first) {
      throw new WorktreePatchPolicyError(`Malformed diff --git header: ${rest}`, [rest], ["Malformed diff header"]);
    }
    const second = parseQuotedOrUnquotedToken(rest, first.next);
    if (!second) {
      throw new WorktreePatchPolicyError(`Malformed diff --git header: ${rest}`, [rest], ["Malformed diff header"]);
    }
    return {
      oldPath: stripDiffPrefix(first.value, "a/"),
      newPath: stripDiffPrefix(second.value, "b/"),
    };
  }

  // Unquoted `a/<old> b/<new>`: try exact symmetric split first (handles unquoted filenames with spaces!).
  if (rest.startsWith("a/")) {
    const marker = " b/";
    let idx = rest.indexOf(marker);
    while (idx !== -1) {
      const lhs = rest.slice(2, idx);
      const rhsRaw = rest.slice(idx + 1);
      const rhs = rhsRaw.startsWith('"') ? stripDiffPrefix(unquoteGitPath(rhsRaw), "b/") : stripDiffPrefix(rhsRaw, "b/");
      if (lhs === rhs) {
        return { oldPath: lhs, newPath: rhs };
      }
      idx = rest.indexOf(marker, idx + 1);
    }
    // Non-identical unquoted paths (e.g. rename): check if rhs is quoted or single-space split.
    const lastQuote = rest.indexOf(' "b/');
    if (lastQuote !== -1) {
      return {
        oldPath: rest.slice(2, lastQuote),
        newPath: stripDiffPrefix(unquoteGitPath(rest.slice(lastQuote + 1)), "b/"),
      };
    }
    const firstMarker = rest.indexOf(marker);
    if (firstMarker !== -1) {
      return {
        oldPath: rest.slice(2, firstMarker),
        newPath: rest.slice(firstMarker + marker.length),
      };
    }
  }

  throw new WorktreePatchPolicyError(`Malformed diff --git header: ${rest}`, [rest], ["Malformed diff header"]);
}

function parseHeaderFileLine(rawRest: string, expectedPrefix: "a/" | "b/"): string | null {
  // git diff `---` / `+++` may have trailing `\t` (e.g. timestamps or spaces in filenames).
  const trimmedTab = rawRest.endsWith("\t") ? rawRest.slice(0, -1) : rawRest;
  if (trimmedTab === "/dev/null") return null;
  const unquoted = trimmedTab.startsWith('"') ? unquoteGitPath(trimmedTab) : trimmedTab;
  return stripDiffPrefix(unquoted, expectedPrefix);
}

interface ParsedPatchSection {
  headerOldPath: string;
  headerNewPath: string;
  oldMode?: string;
  newMode?: string;
  deletedMode?: string;
  indexMode?: string;
  isNew: boolean;
  renameFrom?: string;
  renameTo?: string;
  copyFrom?: string;
  copyTo?: string;
  minusPath?: string | null;
  plusPath?: string | null;
  isBinary: boolean;
  resultLines: string[];
  hasHunk: boolean;
}

function parseGitPatch(patchText: string): ParsedPatchSection[] {
  if (!patchText.trim()) return [];
  const rawLines = patchText.split("\n");
  // Drop single trailing empty entry caused by terminal `\n`.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const sections: ParsedPatchSection[] = [];
  let current: ParsedPatchSection | undefined;
  let state: "outside" | "header" | "hunk" | "binary" = "outside";
  let oldRemaining = 0;
  let newRemaining = 0;

  const startSection = (line: string): void => {
    const rest = line.slice("diff --git ".length);
    const { oldPath, newPath } = parseDiffGitLine(rest);
    current = {
      headerOldPath: oldPath,
      headerNewPath: newPath,
      isNew: false,
      isBinary: false,
      resultLines: [],
      hasHunk: false,
    };
    sections.push(current);
    state = "header";
    oldRemaining = 0;
    newRemaining = 0;
  };

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;

    if (state === "hunk") {
      if (oldRemaining > 0 || newRemaining > 0) {
        if (line.startsWith("\\ ")) {
          continue;
        }
        if (line.startsWith(" ")) {
          oldRemaining -= 1;
          newRemaining -= 1;
          current!.resultLines.push(line.slice(1));
          continue;
        }
        if (line.startsWith("-")) {
          oldRemaining -= 1;
          continue;
        }
        if (line.startsWith("+")) {
          newRemaining -= 1;
          current!.resultLines.push(line.slice(1));
          continue;
        }
        if (line === "") {
          // Empty context line in some diffs.
          oldRemaining -= 1;
          newRemaining -= 1;
          current!.resultLines.push("");
          continue;
        }
        throw new WorktreePatchPolicyError(
          `Unexpected line inside patch hunk at line ${i + 1}`,
          [current?.headerNewPath ?? "<patch>"],
          ["Malformed hunk body"],
        );
      }
      // Hunk counts exhausted: may see `\ No newline at end of file`, next `@@`, or next `diff --git`.
      if (line.startsWith("\\ ")) {
        continue;
      }
      if (line.startsWith("@@ ")) {
        const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (!match) {
          throw new WorktreePatchPolicyError(`Malformed hunk header: ${line}`, [current!.headerNewPath], ["Malformed hunk header"]);
        }
        oldRemaining = match[2] !== undefined ? Number(match[2]) : 1;
        newRemaining = match[4] !== undefined ? Number(match[4]) : 1;
        current!.hasHunk = true;
        continue;
      }
      if (line.startsWith("diff --git ")) {
        startSection(line);
        continue;
      }
      if (line === "") continue;
      throw new WorktreePatchPolicyError(
        `Unexpected trailing content after hunk in worktree patch at line ${i + 1}`,
        [current?.headerNewPath ?? "<patch>"],
        ["Unexpected content outside diff --git section"],
      );
    }

    if (state === "binary") {
      if (line.startsWith("diff --git ")) {
        startSection(line);
      }
      continue;
    }

    if (state === "outside") {
      if (line.startsWith("diff --git ")) {
        startSection(line);
        continue;
      }
      if (line === "") continue;
      throw new WorktreePatchPolicyError(
        `Refusing non-standard content outside 'diff --git' section at line ${i + 1}`,
        ["<patch>"],
        ["Unrecognized patch format"],
      );
    }

    // state === "header"
    if (line.startsWith("diff --git ")) {
      startSection(line);
      continue;
    }
    if (line.startsWith("@@ ")) {
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
      if (!match) {
        throw new WorktreePatchPolicyError(`Malformed hunk header: ${line}`, [current!.headerNewPath], ["Malformed hunk header"]);
      }
      oldRemaining = match[2] !== undefined ? Number(match[2]) : 1;
      newRemaining = match[4] !== undefined ? Number(match[4]) : 1;
      current!.hasHunk = true;
      state = "hunk";
      continue;
    }
    if (line === "GIT binary patch") {
      current!.isBinary = true;
      state = "binary";
      continue;
    }
    if (line.startsWith("Binary files ") && line.endsWith(" differ")) {
      current!.isBinary = true;
      continue;
    }
    if (line.startsWith("old mode ")) {
      current!.oldMode = line.slice("old mode ".length).trim();
      continue;
    }
    if (line.startsWith("new mode ")) {
      current!.newMode = line.slice("new mode ".length).trim();
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current!.deletedMode = line.slice("deleted file mode ".length).trim();
      continue;
    }
    if (line.startsWith("new file mode ")) {
      current!.newMode = line.slice("new file mode ".length).trim();
      current!.isNew = true;
      continue;
    }
    if (line.startsWith("rename from ")) {
      current!.renameFrom = unquoteGitPath(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      current!.renameTo = unquoteGitPath(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("copy from ")) {
      current!.copyFrom = unquoteGitPath(line.slice("copy from ".length));
      continue;
    }
    if (line.startsWith("copy to ")) {
      current!.copyTo = unquoteGitPath(line.slice("copy to ".length));
      continue;
    }
    if (line.startsWith("similarity index ") || line.startsWith("dissimilarity index ")) {
      continue;
    }
    if (line.startsWith("index ")) {
      const m = /^index [0-9a-f]+\.\.[0-9a-f]+(?:\s+(\d+))?$/.exec(line);
      if (m?.[1]) {
        current!.indexMode = m[1];
      }
      continue;
    }
    if (line.startsWith("--- ")) {
      current!.minusPath = parseHeaderFileLine(line.slice(4), "a/");
      continue;
    }
    if (line.startsWith("+++ ")) {
      current!.plusPath = parseHeaderFileLine(line.slice(4), "b/");
      continue;
    }
    if (line === "") continue;
    throw new WorktreePatchPolicyError(
      `Unrecognized diff header line at line ${i + 1}: ${line}`,
      [current?.headerNewPath ?? "<patch>"],
      ["Unrecognized diff header"],
    );
  }

  return sections;
}

function normalizeCleanRelativePosixPath(raw: string): string | undefined {
  if (!raw || raw.includes("\0") || raw.startsWith("/") || raw.startsWith("\\")) return undefined;
  const normalized = raw.replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
  return parts.join("/");
}

const MAX_VIRTUAL_SYMLINK_HOPS = 40;

/**
 * Resolve a path relative to `realProjectRoot` against the combination of the existing workspace
 * filesystem and virtual symlink/deletion overlays introduced by a candidate patch, WITHOUT ever
 * calling `lstat`/`stat` outside `realProjectRoot`.
 */
function resolveVirtualPathWithinRoot(
  realProjectRoot: string,
  startRelativePosix: string,
  patchSymlinks: ReadonlyMap<string, string>,
  deletedOrReplacedPaths: ReadonlySet<string>,
): { inside: true; real: string; traversedSymlink: boolean } | { inside: false } {
  const normalizedRoot = path.resolve(realProjectRoot);
  const realPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;

  let pending = startRelativePosix.split("/").filter((p) => p.length > 0);
  let resolved = normalizedRoot;
  let hops = 0;
  let traversedSymlink = false;

  while (pending.length > 0) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      if (resolved === normalizedRoot) return { inside: false };
      resolved = path.dirname(resolved);
      if (!isPathInside(normalizedRoot, resolved)) return { inside: false };
      continue;
    }

    const candidate = path.join(resolved, part);
    if (!isPathInside(normalizedRoot, candidate)) return { inside: false };
    const relPosix = path.relative(normalizedRoot, candidate).split(path.sep).join("/");

    const isFinalComponent = pending.length === 0;
    let linkTarget: string | undefined;
    if (patchSymlinks.has(relPosix)) {
      linkTarget = patchSymlinks.get(relPosix)!;
    } else if (isFinalComponent || !deletedOrReplacedPaths.has(relPosix)) {
      try {
        const stats = lstatSync(candidate);
        if (stats.isSymbolicLink()) {
          linkTarget = readlinkSync(candidate);
        } else {
          if (!stats.isDirectory() && pending.some((rest) => rest === "..")) {
            return { inside: false };
          }
          resolved = candidate;
          continue;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") {
          return { inside: false };
        }
        if (pending.some((rest) => rest === "..")) {
          return { inside: false };
        }
        const remainder = pending.filter((rest) => rest !== ".");
        const finalPath = remainder.length > 0 ? path.join(candidate, ...remainder) : candidate;
        return isPathInside(normalizedRoot, finalPath)
          ? { inside: true, real: finalPath, traversedSymlink }
          : { inside: false };
      }
    } else {
      // Deleted non-final path component earlier in this patch.
      resolved = candidate;
      continue;
    }

    // Expand symlink target.
    traversedSymlink = true;
    hops += 1;
    if (hops > MAX_VIRTUAL_SYMLINK_HOPS) return { inside: false };

    if (path.isAbsolute(linkTarget)) {
      if (linkTarget === normalizedRoot) {
        resolved = normalizedRoot;
      } else if (linkTarget.startsWith(realPrefix)) {
        resolved = normalizedRoot;
        pending = [...linkTarget.slice(realPrefix.length).split("/").filter(Boolean), ...pending];
      } else {
        return { inside: false };
      }
    } else {
      pending = [...linkTarget.split("/").filter(Boolean), ...pending];
    }
  }

  return isPathInside(normalizedRoot, resolved)
    ? { inside: true, real: resolved, traversedSymlink }
    : { inside: false };
}

function isExecutableRegularMode(mode: string | undefined): boolean {
  if (!mode || !/^100[0-7]{3}$/.test(mode)) return false;
  return (parseInt(mode.slice(3), 8) & 0o111) !== 0;
}

/**
 * Validate a worktree patch as a trust boundary before applying it to `projectRoot`.
 *
 * Whole-patch refusal if ANY section:
 * 1. Adds or modifies (including rename/copy/mode-change) a path in the protected set from
 *    `resolveGitProtection(projectRoot)` (`.git`, `.gitmodules`, `.husky`, `.context-agent`,
 *    effective `core.hooksPath`, `[include]`/`[includeIf]` git configs, `core.attributesFile`,
 *    and `.gitattributes` anywhere in the tree when filter/diff/merge drivers are configured).
 * 2. Adds, retargets, renames, or copies a symlink whose target resolves outside `projectRoot`
 *    (including relative `..` escapes, absolute outside targets, and chained symlinks).
 * 3. Changes a file's mode to executable (or creates an executable file) under a hook-manager
 *    directory (`.husky`, `.git/hooks`, or configured `core.hooksPath`).
 */
export function validateWorktreePatch(
  projectRoot: string,
  patchText: string,
  profileOverride?: GitProtectionProfile,
): void {
  const profile = profileOverride ?? resolveGitProtection(projectRoot);
  const sections = parseGitPatch(patchText);
  if (sections.length === 0) return;

  const offendingPathSet = new Set<string>();
  const reasons: string[] = [];
  const recordViolation = (offendingPath: string, reason: string): void => {
    offendingPathSet.add(offendingPath);
    reasons.push(`${offendingPath}: ${reason}`);
  };

  const patchSymlinks = new Map<string, string>();
  const deletedOrReplacedPaths = new Set<string>();
  const touchedNewPaths = new Set<string>();
  const sectionCountByPath = new Map<string, number>();
  const symlinkMadePaths = new Set<string>();
  const symlinkEntriesToValidate: Array<{ relPath: string; target: string }> = [];

  for (const section of sections) {
    const isPureDelete =
      !section.isNew &&
      (section.plusPath === null || (section.deletedMode !== undefined && section.plusPath === undefined));

    const candidateTargetPaths = new Set<string>();
    if (!isPureDelete) {
      if (section.headerNewPath) candidateTargetPaths.add(section.headerNewPath);
      if (section.plusPath) candidateTargetPaths.add(section.plusPath);
      if (section.renameTo) candidateTargetPaths.add(section.renameTo);
      if (section.copyTo) candidateTargetPaths.add(section.copyTo);
    }

    const effectiveNewPath = isPureDelete
      ? null
      : (section.plusPath ?? section.renameTo ?? section.copyTo ?? section.headerNewPath);
    const effectiveOldPath = section.minusPath ?? section.renameFrom ?? section.copyFrom ?? section.headerOldPath;

    if (isPureDelete && effectiveOldPath) {
      const cleanOld = normalizeCleanRelativePosixPath(effectiveOldPath);
      if (cleanOld) deletedOrReplacedPaths.add(cleanOld);
    }

    // Reject submodule/gitlink mode `160000` in any mode field (prevents planting embedded git repos/gitlinks).
    if (
      section.oldMode === "160000" ||
      section.newMode === "160000" ||
      section.deletedMode === "160000" ||
      section.indexMode === "160000"
    ) {
      const offending = effectiveNewPath ?? effectiveOldPath ?? section.headerNewPath ?? section.headerOldPath;
      recordViolation(offending, "gitlink/submodule mode 160000 is not permitted in worktree patches");
    }

    // Validate path cleanliness for EVERY non-null path header in the section and count sections per path.
    const distinctSectionPaths = new Set<string>();
    for (const rawPath of [
      section.headerOldPath,
      section.headerNewPath,
      section.minusPath,
      section.plusPath,
      section.renameFrom,
      section.renameTo,
      section.copyFrom,
      section.copyTo,
    ]) {
      if (!rawPath) continue;
      const clean = normalizeCleanRelativePosixPath(rawPath);
      if (!clean) {
        recordViolation(rawPath, "path escapes workspace or is malformed");
      } else {
        distinctSectionPaths.add(clean);
      }
    }
    for (const cleanPath of distinctSectionPaths) {
      sectionCountByPath.set(cleanPath, (sectionCountByPath.get(cleanPath) ?? 0) + 1);
    }

    // Check every added/modified/renamed-to/copied-to/mode-changed path against the protected set from A.
    for (const rawTarget of candidateTargetPaths) {
      const cleanTarget = normalizeCleanRelativePosixPath(rawTarget);
      if (!cleanTarget) continue;
      touchedNewPaths.add(cleanTarget);
      const absTarget = path.join(profile.realProjectRoot, cleanTarget);
      const violation = findProtectedPathViolation(profile, absTarget);
      if (violation) {
        recordViolation(cleanTarget, violation.reason);
      }
    }

    // Explicit executable-mode-change check under hook-manager directories (covers pure chmod +x patches too).
    if (!isPureDelete && effectiveNewPath) {
      const cleanNew = normalizeCleanRelativePosixPath(effectiveNewPath);
      const effectiveMode = section.newMode ?? section.indexMode;
      if (
        cleanNew &&
        isUnderHookManagerDirectory(profile, cleanNew) &&
        isExecutableRegularMode(section.newMode ?? (section.isNew ? effectiveMode : undefined))
      ) {
        recordViolation(
          cleanNew,
          `changes file mode to executable (${section.newMode ?? effectiveMode}) under hook-manager directory`,
        );
      }

      // Track symlinks (mode 120000): new, retargeted (including index-less/mode-less retargets of
      // existing symlinks), or renamed/copied symlinks (consulting both symlinks introduced earlier
      // in this same patch and existing workspace symlinks).
      const isModeSymlink =
        section.newMode === "120000" ||
        section.indexMode === "120000" ||
        (section.oldMode === "120000" && !section.newMode);
      let isRenamedOrCopiedSymlink = false;
      let renamedSourceTarget: string | undefined;
      if (!isModeSymlink && !section.newMode && (section.renameFrom || section.copyFrom)) {
        const cleanSrc = normalizeCleanRelativePosixPath(section.renameFrom ?? section.copyFrom ?? "");
        if (cleanSrc) {
          if (patchSymlinks.has(cleanSrc)) {
            isRenamedOrCopiedSymlink = true;
            renamedSourceTarget = patchSymlinks.get(cleanSrc);
          } else {
            try {
              const srcAbs = path.join(profile.realProjectRoot, cleanSrc);
              if (lstatSync(srcAbs).isSymbolicLink()) {
                isRenamedOrCopiedSymlink = true;
                renamedSourceTarget = readlinkSync(srcAbs);
              }
            } catch {
              isRenamedOrCopiedSymlink = false;
            }
          }
        }
      }

      // S-9: Treat a patch modifying an existing symlink without an `index`/`new file mode` line
      // as a symlink change so index-less retargets cannot bypass target validation.
      let isIndexlessSymlinkRetarget = false;
      let existingSymlinkTarget: string | undefined;
      if (
        !isModeSymlink &&
        !isRenamedOrCopiedSymlink &&
        !section.isNew &&
        section.newMode === undefined &&
        section.indexMode === undefined &&
        cleanNew
      ) {
        if (patchSymlinks.has(cleanNew)) {
          isIndexlessSymlinkRetarget = true;
          existingSymlinkTarget = patchSymlinks.get(cleanNew);
        } else if (!deletedOrReplacedPaths.has(cleanNew)) {
          try {
            const dstAbs = path.join(profile.realProjectRoot, cleanNew);
            if (lstatSync(dstAbs).isSymbolicLink()) {
              isIndexlessSymlinkRetarget = true;
              existingSymlinkTarget = readlinkSync(dstAbs);
            }
          } catch {
            isIndexlessSymlinkRetarget = false;
          }
        }
      }

      if (cleanNew && (isModeSymlink || isRenamedOrCopiedSymlink || isIndexlessSymlinkRetarget)) {
        symlinkMadePaths.add(cleanNew);
        if (section.isBinary) {
          recordViolation(cleanNew, "binary-encoded symlink patch cannot be verified safely");
        } else if (section.hasHunk) {
          if (section.resultLines.length === 0) {
            recordViolation(cleanNew, "symlink patch has no readable target");
          } else {
            const target = section.resultLines.join("\n");
            patchSymlinks.set(cleanNew, target);
            symlinkEntriesToValidate.push({ relPath: cleanNew, target });
            if (existingSymlinkTarget !== undefined && existingSymlinkTarget !== target) {
              // Also validate the pre-existing on-disk symlink target for mode-less patches so
              // an escaping symlink cannot hide behind a mode-less hunk body.
              const prevResolved = resolveVirtualPathWithinRoot(
                profile.realProjectRoot,
                cleanNew,
                new Map([[cleanNew, existingSymlinkTarget]]),
                deletedOrReplacedPaths,
              );
              if (!prevResolved.inside) {
                recordViolation(cleanNew, `existing symlink target '${existingSymlinkTarget}' leaves the workspace`);
              }
            }
          }
        } else if (section.renameFrom || section.copyFrom) {
          const cleanSrc = normalizeCleanRelativePosixPath(section.renameFrom ?? section.copyFrom ?? "");
          if (!cleanSrc) {
            recordViolation(cleanNew, "symlink rename/copy source cannot be resolved");
          } else {
            let target = renamedSourceTarget;
            if (target === undefined) {
              if (patchSymlinks.has(cleanSrc)) {
                target = patchSymlinks.get(cleanSrc);
              } else {
                try {
                  target = readlinkSync(path.join(profile.realProjectRoot, cleanSrc));
                } catch {
                  target = undefined;
                }
              }
            }
            if (target === undefined) {
              recordViolation(cleanNew, "symlink rename/copy target could not be read");
            } else {
              patchSymlinks.set(cleanNew, target);
              symlinkEntriesToValidate.push({ relPath: cleanNew, target });
            }
          }
        } else if (section.newMode === "120000") {
          recordViolation(cleanNew, "mode changed to symlink without verifiable target");
        } else if (existingSymlinkTarget !== undefined) {
          patchSymlinks.set(cleanNew, existingSymlinkTarget);
          symlinkEntriesToValidate.push({ relPath: cleanNew, target: existingSymlinkTarget });
        }
      }
    }
  }

  // S-9: Reject any patch that touches the same path in more than one section when ANY of those
  // sections makes it a symlink (prevents create-symlink -> write-through -> retarget/delete tricks).
  for (const symPath of symlinkMadePaths) {
    if ((sectionCountByPath.get(symPath) ?? 0) > 1) {
      recordViolation(
        symPath,
        "path is touched in multiple patch sections while a section makes it a symlink",
      );
    }
  }

  // Validate every added/retargeted/renamed symlink target against BOTH existing workspace symlinks
  // and all symlinks introduced in the same patch (catching chained-symlink escapes, targets inside
  // protected paths such as `.git/hooks/*`, and targets pointing at sensitive paths such as `.env`
  // or `.docker/config.json`).
  for (const { relPath, target } of symlinkEntriesToValidate) {
    if (!target || target.includes("\0")) {
      recordViolation(relPath, "symlink target is empty or malformed");
      continue;
    }
    const resolved = resolveVirtualPathWithinRoot(
      profile.realProjectRoot,
      relPath,
      patchSymlinks,
      deletedOrReplacedPaths,
    );
    if (!resolved.inside) {
      recordViolation(relPath, `symlink target '${target}' leaves the workspace`);
      continue;
    }
    const protectedViolation = findProtectedPathViolation(profile, resolved.real);
    if (protectedViolation) {
      recordViolation(relPath, `symlink target '${target}' resolves to protected path (${protectedViolation.reason})`);
    }
    const relResolved = path.relative(profile.realProjectRoot, resolved.real).split(path.sep).join("/");
    if (
      isSensitiveRelativePath(relPath) ||
      isSensitiveRelativePath(relResolved) ||
      isFileContentSensitive(resolved.real)
    ) {
      recordViolation(relPath, `symlink target '${target}' resolves to sensitive credential/secret path`);
    } else if (
      isMultiSegmentSensitivePrefix(path.basename(relPath)) ||
      isMultiSegmentSensitivePrefix(path.basename(relResolved))
    ) {
      // Catch symlinked multi-segment sensitive dirs like `.docker -> realdocker` or `alias -> .docker` exposing `config.json`.
      const prefixRelForCheck = isMultiSegmentSensitivePrefix(path.basename(relPath)) ? relPath : relResolved;
      let exposesSensitiveChild = false;
      try {
        const targetStat = lstatSync(resolved.real);
        if (targetStat.isDirectory()) {
          for (const childName of readdirSync(resolved.real)) {
            if (
              isSensitiveRelativePath(`${prefixRelForCheck}/${childName}`) ||
              isFileContentSensitive(path.join(resolved.real, childName), childName)
            ) {
              exposesSensitiveChild = true;
              break;
            }
          }
        }
      } catch {
        // Target directory may not exist yet on disk; check patch-added paths below.
      }
      if (!exposesSensitiveChild && relResolved) {
        const prefix = `${relResolved}/`;
        for (const touched of touchedNewPaths) {
          if (touched.startsWith(prefix)) {
            const remainder = touched.slice(prefix.length);
            const firstSeg = remainder.split("/")[0];
            if (firstSeg && isSensitiveRelativePath(`${prefixRelForCheck}/${firstSeg}`)) {
              exposesSensitiveChild = true;
              break;
            }
          }
        }
      }
      if (exposesSensitiveChild) {
        recordViolation(relPath, `symlink target '${target}' exposes sensitive credential file under '${relPath}'`);
      }
    }
  }

  // Validate every non-deleted touched path does not traverse an existing or patch-added symlink
  // escaping the workspace or resolving onto a protected path.
  for (const relPath of touchedNewPaths) {
    if (patchSymlinks.has(relPath)) continue;
    const resolved = resolveVirtualPathWithinRoot(
      profile.realProjectRoot,
      relPath,
      patchSymlinks,
      deletedOrReplacedPaths,
    );
    if (!resolved.inside) {
      recordViolation(relPath, "path resolves outside the workspace through a symlink");
      continue;
    }
    const resolvedViolation = findProtectedPathViolation(profile, resolved.real);
    if (resolvedViolation) {
      recordViolation(relPath, resolvedViolation.reason);
    }
  }

  if (reasons.length > 0) {
    const offendingPaths = [...offendingPathSet];
    throw new WorktreePatchPolicyError(
      `Refused to apply worktree patch touching protected or escaping paths (${offendingPaths.join(", ")}): ${reasons.join("; ")}`,
      offendingPaths,
      reasons,
    );
  }
}

const GENERIC_GIT_ERROR_PREFIX_RE =
  /^(?:unable to |cannot |corrupt |patch |repository |failed |git |unrecognized |fatal )/i;

/**
 * Extract applied and failed paths reported by `git apply --verbose` under `LC_ALL=C`.
 */
function parseGitApplyReport(
  stderr: string,
  stdout: string,
  unmergedPaths: readonly string[] = [],
): { appliedPaths: string[]; failedPaths: string[] } {
  const applied = new Set<string>();
  const failed = new Set<string>(unmergedPaths);
  const lines = `${stderr}\n${stdout}`.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // 3-way conflict line: "Applied patch to '<path>' with conflicts."
    const conflictMatch = /^Applied patch to '(.+)' with conflicts\.$/.exec(line);
    if (conflictMatch?.[1]) {
      failed.add(conflictMatch[1]);
      continue;
    }

    // Cleanly applied lines under `--verbose` / `--3way`:
    // "Applied patch to '<path>' cleanly." or "Applied patch <path> cleanly."
    const appliedQuoted = /^Applied patch to '(.+)' cleanly\.$/.exec(line);
    if (appliedQuoted?.[1]) {
      applied.add(appliedQuoted[1]);
      continue;
    }
    const appliedPlain = /^Applied patch (.+) cleanly\.$/.exec(line);
    if (appliedPlain?.[1]) {
      applied.add(appliedPlain[1]);
      continue;
    }

    // Unmerged status line emitted by `git apply --3way`: "U <path>"
    const unmergedLine = /^U\s+(.+)$/.exec(line);
    if (unmergedLine?.[1]) {
      failed.add(unmergedLine[1]);
      continue;
    }

    // "error: patch failed: <path>:<line>"
    const patchFailed = /^error:\s+patch failed:\s+(.+?):\d+/.exec(line);
    if (patchFailed?.[1]) {
      failed.add(patchFailed[1]);
      continue;
    }

    // Single-quoted path inside error line, e.g.:
    // "error: unable to write file 'ro_sub/new.txt' mode 100644: No such file or directory"
    // "error: unable to unlink old 'foo': Permission denied"
    const quotedErr = /^(?:error|fatal):[^']*?'([^']+)'/.exec(line);
    if (quotedErr?.[1]) {
      failed.add(quotedErr[1]);
      continue;
    }

    // Colon-delimited path error, e.g. "error: path/to/file: Permission denied"
    const colonErr = /^(?:error|fatal):\s+([^:]+?):\s+/.exec(line);
    if (colonErr?.[1] && !GENERIC_GIT_ERROR_PREFIX_RE.test(colonErr[1])) {
      failed.add(colonErr[1]);
    }
  }

  // Any path that failed or conflicted is not cleanly applied.
  for (const failedPath of failed) {
    applied.delete(failedPath);
  }

  return {
    appliedPaths: [...applied].sort(),
    failedPaths: [...failed].sort(),
  };
}

function parseDiffNameStatusNull(stdout: string): ChangedFile[] {
  const changedFiles: ChangedFile[] = [];
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const status = tokens[i];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i + 1];
      const newPath = tokens[i + 2];
      i += 2;
      if (newPath) {
        changedFiles.push({ path: newPath, change: "modified" });
      } else if (oldPath) {
        changedFiles.push({ path: oldPath, change: "modified" });
      }
      continue;
    }
    const filePath = tokens[i + 1];
    i += 1;
    if (!filePath) continue;
    const change: ChangedFile["change"] =
      code === "D" ? "deleted" : code === "A" ? "added" : "modified";
    changedFiles.push({ path: filePath, change });
  }
  changedFiles.sort((a, b) => a.path.localeCompare(b.path));
  return changedFiles;
}

export interface ManagedWorktreeHandle {
  runId: string;
  worktreePath: string;
  baseCommit: string;
  commonGitDir: string;
  worktreeGitDir: string;
  /** Capture modified/added/deleted files and a unified `git diff` patch relative to the worktree's starting state, then tear down the worktree. */
  finalize(): Promise<WorktreeRunArtifact>;
  /** Destroy the disposable worktree immediately without capturing a patch. */
  cleanup(): Promise<void>;
}

export interface WorktreeRunArtifact {
  runId: string;
  baseCommit: string;
  changedFiles: ChangedFile[];
  diffStat: string;
  patchFile?: string;
  hasChanges: boolean;
}

export type SafeGitRunner = (
  cwd: string,
  args: readonly string[],
  options?: SafeGitOptions,
) => Promise<GitCommandResult>;

export interface WorktreeManagerOptions {
  projectRoot: string;
  worktreesRoot: string;
  /** Optional override for host git execution (defaults to neutralized `runSafeGit`). */
  gitRunner?: SafeGitRunner;
}

/**
 * Manages disposable detached Git worktrees for isolated Execution runs.
 *
 * Security guarantees:
 * - Every host git invocation routes through `runSafeGit`, which disables hooks, fsmonitor,
 *   external diff/textconv, sshCommand, pager, editor, credential helpers, prompts, whitespace
 *   error aborts, and ALL configured filter/diff/merge drivers (including `filter.*.required=false`)
 *   — including `git worktree add`, `worktree remove`, `worktree prune`, `add`, `write-tree`,
 *   `commit-tree`, `reset`, `diff`, and `apply`.
 * - `applyRunPatch` enforces a whole-patch trust boundary (`validateWorktreePatch`) against the
 *   same `resolveGitProtection` profile used by the sandbox and host write policy, refusing any
 *   patch that touches protected paths, adds/retargets outside-escaping symlinks, or sets
 *   executable modes under hook-manager directories before `git apply` ever runs.
 * - `applyRunPatch` pre-checks with `git apply --check` (and `--3way` fallback) before touching
 *   disk. If the apply step itself fails after passing `--check`, it does not attempt a custom
 *   rollback; instead it reports which paths git applied, which failed, and that the workspace is
 *   in a partially applied state.
 */
export class WorktreeManager {
  readonly projectRoot: string;
  readonly worktreesRoot: string;
  readonly #runGit: SafeGitRunner;
  readonly #artifacts = new Map<string, WorktreeRunArtifact>();

  constructor(options: WorktreeManagerOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.worktreesRoot = path.resolve(options.worktreesRoot);
    this.#runGit = options.gitRunner ?? runSafeGit;
  }

  /** Check whether `projectRoot` is a Git repository with at least one commit (`HEAD`). */
  async isSupported(): Promise<boolean> {
    const rev = await this.#runGit(this.projectRoot, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
    return Boolean(rev && rev.exitCode === 0 && rev.stdout.trim().length > 0);
  }

  getArtifact(runId: string): WorktreeRunArtifact | undefined {
    return this.#artifacts.get(runId);
  }

  async create(runId: string = randomUUID()): Promise<ManagedWorktreeHandle> {
    const head = await this.#runGit(this.projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (head.exitCode !== 0) {
      throw new Error(`Cannot create isolated git worktree (repository has no HEAD commit): ${head.stderr.trim()}`);
    }
    const baseCommit = head.stdout.trim();
    const commonDirRes = await this.#runGit(this.projectRoot, ["rev-parse", "--git-common-dir"]);
    const commonGitDir = canonicalizePath(
      path.resolve(this.projectRoot, commonDirRes.exitCode === 0 ? commonDirRes.stdout.trim() : ".git"),
    );

    const checkoutDir = path.join(this.worktreesRoot, "checkouts", runId);
    const patchesDir = path.join(this.worktreesRoot, "patches");
    await mkdir(path.dirname(checkoutDir), { recursive: true, mode: 0o700 });
    await mkdir(patchesDir, { recursive: true, mode: 0o700 });

    // Create the detached worktree with `--no-checkout` first so conditional includes matching the
    // new worktree's gitdir (e.g. `includeIf "gitdir:worktrees/"`) cannot execute repo-controlled
    // smudge filters before driver neutralization is collected inside `checkoutDir`'s own context.
    const added = await this.#runGit(this.projectRoot, [
      "worktree",
      "add",
      "--no-checkout",
      "--detach",
      checkoutDir,
      baseCommit,
    ]);
    if (added.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      await this.#runGit(this.projectRoot, ["worktree", "remove", "--force", checkoutDir]).catch(() => undefined);
      if (existsSync(checkoutDir)) {
        await rm(checkoutDir, { recursive: true, force: true }).catch(() => undefined);
      }
      await this.#runGit(this.projectRoot, ["worktree", "prune"]).catch(() => undefined);
    };

    let worktreeGitDir: string;
    let baselineRef = baseCommit;
    try {
      // Collect driver/filter neutralizations in the NEW worktree's own config context before checkout.
      const checkedOut = await this.#runGit(checkoutDir, ["checkout", "--force", "HEAD"]);
      if (checkedOut.exitCode !== 0) {
        throw new Error(
          `git checkout in isolated worktree failed: ${checkedOut.stderr.trim() || checkedOut.stdout.trim()}`,
        );
      }

      const worktreeGitDirRes = await this.#runGit(checkoutDir, ["rev-parse", "--git-dir"]);
      if (worktreeGitDirRes.exitCode !== 0 || !worktreeGitDirRes.stdout.trim()) {
        throw new Error(`Cannot resolve gitdir for isolated worktree: ${worktreeGitDirRes.stderr.trim()}`);
      }
      worktreeGitDir = canonicalizePath(path.resolve(checkoutDir, worktreeGitDirRes.stdout.trim()));

      // Carry over any uncommitted diff (staged, unstaged, and newly-staged/intent-to-add files)
      // from the main checkout so the isolated run sees current edits, then record the worktree's
      // starting state as a temporary baseline commit on the disposable detached HEAD so
      // `finalize()` diffs ONLY what the run itself changed.
      const dirtyDiff = await this.#runGit(this.projectRoot, [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--binary",
        "HEAD",
      ]);
      if (dirtyDiff.exitCode !== 0) {
        throw new Error(
          `Failed to inspect uncommitted workspace changes: ${dirtyDiff.stderr.trim() || `exit ${dirtyDiff.exitCode}`}`,
        );
      }
      if (dirtyDiff.stdout.length > 0) {
        const appliedDirty = await this.#runGit(checkoutDir, ["apply", "--whitespace=nowarn", "-"], {
          input: dirtyDiff.stdout,
        });
        if (appliedDirty.exitCode !== 0) {
          throw new Error(
            `Failed to carry over uncommitted workspace changes into isolated worktree: ${appliedDirty.stderr.trim() || appliedDirty.stdout.trim()}`,
          );
        }
        const staged = await this.#runGit(checkoutDir, ["add", "-A", "-f"]);
        if (staged.exitCode !== 0) {
          throw new Error(
            `Failed to stage carried workspace baseline in isolated worktree: ${staged.stderr.trim() || staged.stdout.trim()}`,
          );
        }
        const treeRes = await this.#runGit(checkoutDir, ["write-tree"]);
        if (treeRes.exitCode !== 0 || !treeRes.stdout.trim()) {
          throw new Error(
            `Failed to write carried workspace baseline tree: ${treeRes.stderr.trim() || treeRes.stdout.trim()}`,
          );
        }
        const commitRes = await this.#runGit(
          checkoutDir,
          ["commit-tree", treeRes.stdout.trim(), "-p", baseCommit, "-m", "worktree-baseline"],
          {
            envOverrides: {
              GIT_AUTHOR_NAME: "context-agent",
              GIT_AUTHOR_EMAIL: "context-agent@local",
              GIT_COMMITTER_NAME: "context-agent",
              GIT_COMMITTER_EMAIL: "context-agent@local",
            },
          },
        );
        if (commitRes.exitCode !== 0 || !commitRes.stdout.trim()) {
          throw new Error(
            `Failed to commit carried workspace baseline: ${commitRes.stderr.trim() || commitRes.stdout.trim()}`,
          );
        }
        const baselineCommit = commitRes.stdout.trim();
        const resetRes = await this.#runGit(checkoutDir, ["reset", "--soft", baselineCommit]);
        if (resetRes.exitCode !== 0) {
          throw new Error(
            `Failed to advance disposable worktree HEAD to baseline commit: ${resetRes.stderr.trim() || resetRes.stdout.trim()}`,
          );
        }
        baselineRef = baselineCommit;
      }
    } catch (error) {
      await cleanup();
      throw error;
    }

    const finalize = async (): Promise<WorktreeRunArtifact> => {
      try {
        // Mark untracked files with intent-to-add so `git diff <baselineRef>` captures new files cleanly too.
        const intentAddRes = await this.#runGit(checkoutDir, ["add", "-N", "."]);
        if (intentAddRes.exitCode !== 0) {
          throw new Error(
            `git add -N failed during worktree finalize (exit ${intentAddRes.exitCode}): ${intentAddRes.stderr.trim() || intentAddRes.stdout.trim() || "unknown error"}`,
          );
        }

        const nameStatusRes = await this.#runGit(checkoutDir, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-status",
          "-z",
          baselineRef,
        ]);
        if (nameStatusRes.exitCode !== 0) {
          throw new Error(
            `git diff --name-status failed during worktree finalize (exit ${nameStatusRes.exitCode}): ${nameStatusRes.stderr.trim() || nameStatusRes.stdout.trim() || "unknown error"}`,
          );
        }
        const changedFiles = parseDiffNameStatusNull(nameStatusRes.stdout);

        const statRes = await this.#runGit(checkoutDir, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--stat",
          baselineRef,
        ]);
        if (statRes.exitCode !== 0) {
          throw new Error(
            `git diff --stat failed during worktree finalize (exit ${statRes.exitCode}): ${statRes.stderr.trim() || statRes.stdout.trim() || "unknown error"}`,
          );
        }

        const patchRes = await this.#runGit(checkoutDir, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--binary",
          "--full-index",
          baselineRef,
        ]);
        if (patchRes.exitCode !== 0) {
          throw new Error(
            `git diff patch capture failed during worktree finalize (exit ${patchRes.exitCode}): ${patchRes.stderr.trim() || patchRes.stdout.trim() || "unknown error"}`,
          );
        }
        const hasChanges = patchRes.stdout.length > 0;
        let patchFile: string | undefined;
        if (hasChanges) {
          patchFile = path.join(patchesDir, `${runId}.patch`);
          await writeFile(patchFile, patchRes.stdout, { mode: 0o600 });
        }
        const artifact: WorktreeRunArtifact = {
          runId,
          baseCommit,
          changedFiles,
          diffStat: statRes.stdout.trim(),
          patchFile,
          hasChanges,
        };
        this.#artifacts.set(runId, artifact);
        return artifact;
      } finally {
        await cleanup();
      }
    };

    return {
      runId,
      worktreePath: checkoutDir,
      baseCommit,
      commonGitDir,
      worktreeGitDir,
      finalize,
      cleanup,
    };
  }

  /**
   * Validate and apply a captured worktree run patch onto `projectRoot` after enforcing the
   * whole-patch trust boundary (`validateWorktreePatch`).
   *
   * Behaviour:
   * - Custom `merge.<name>.driver` commands are replaced by git's built-in `git merge-file` via
   *   `runSafeGit` so 3-way merges never invoke custom merge drivers.
   * - Pre-checks with `git apply --check` (and `--check --3way` fallback) without modifying disk;
   *   if the check fails or errors, refuses and changes nothing.
   * - If the check passes, runs `git apply --verbose` (with `--3way` if needed). If the apply
   *   step itself then fails or throws, does NOT attempt any custom rollback; instead reports
   *   precisely which paths git reported as applied, which failed, and that the workspace is in a
   *   partially applied state.
   */
  async applyRunPatch(runId: string): Promise<WorktreeRunArtifact> {
    const artifact = this.#artifacts.get(runId);
    if (!artifact) {
      throw new Error(`Unknown worktree run '${runId}' (no captured worktree artifact found)`);
    }
    if (!artifact.hasChanges || !artifact.patchFile) {
      return artifact;
    }
    const patch = await readFile(artifact.patchFile, "utf8");

    // Trust boundary: whole-patch refusal before any git apply runs.
    validateWorktreePatch(this.projectRoot, patch);

    // 1. Pre-apply check (direct first, then 3-way fallback) — changes nothing on disk.
    let directCheck: GitCommandResult;
    try {
      directCheck = await this.#runGit(this.projectRoot, ["apply", "--check", "-"], {
        input: patch,
        envOverrides: { LC_ALL: "C" },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorktreePatchApplyError(
        `Pre-apply check for worktree run ${runId} failed to execute git (workspace was not modified): ${detail}`,
        { appliedPaths: [], failedPaths: [], partiallyApplied: false, cause: error },
      );
    }

    let useThreeWay = false;
    if (directCheck.exitCode !== 0) {
      // Note: `git apply --check --3way` exits 0 even on merge conflicts, signaling them on stderr
      // ("Applied patch to '<file>' with conflicts."), so inspect stderr under `LC_ALL=C` too.
      let threeWayCheck: GitCommandResult;
      try {
        threeWayCheck = await this.#runGit(this.projectRoot, ["apply", "--check", "--3way", "-"], {
          input: patch,
          envOverrides: { LC_ALL: "C" },
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new WorktreePatchApplyError(
          `Pre-apply 3-way check for worktree run ${runId} failed to execute git (workspace was not modified): ${detail}`,
          { appliedPaths: [], failedPaths: [], partiallyApplied: false, cause: error },
        );
      }
      if (
        threeWayCheck.exitCode !== 0 ||
        /with conflicts\.|cannot run|error:/i.test(threeWayCheck.stderr)
      ) {
        const report = parseGitApplyReport(threeWayCheck.stderr || directCheck.stderr, threeWayCheck.stdout);
        throw new WorktreePatchApplyError(
          `Worktree patch for run ${runId} conflicts with current workspace (workspace was not modified): ${(threeWayCheck.stderr || directCheck.stderr).trim()}`,
          { appliedPaths: [], failedPaths: report.failedPaths, partiallyApplied: false },
        );
      }
      useThreeWay = true;
    }

    // 2. Apply after check succeeded. On any failure or thrown error, do NOT attempt custom rollback;
    //    report applied/failed paths honestly and tell the caller the workspace is partially applied.
    const applyArgs = useThreeWay
      ? ["apply", "--3way", "--verbose", "--whitespace=nowarn", "-"]
      : ["apply", "--verbose", "--whitespace=nowarn", "-"];
    let applied: GitCommandResult;
    try {
      applied = await this.#runGit(this.projectRoot, applyArgs, {
        input: patch,
        envOverrides: { LC_ALL: "C" },
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorktreePatchApplyError(
        `Applying worktree patch for run ${runId} failed due to a git execution error; workspace may be in a partially applied state (no automatic rollback was attempted). Applied paths: unknown. Failed paths: unknown. Details: ${detail}`,
        { appliedPaths: [], failedPaths: [], partiallyApplied: true, cause: error },
      );
    }

    let unmergedPaths: string[] = [];
    let unmergedCheckError: string | undefined;
    if (useThreeWay) {
      try {
        const unmerged = await this.#runGit(this.projectRoot, ["ls-files", "-u", "-z"], {
          envOverrides: { LC_ALL: "C" },
        });
        if (unmerged.exitCode !== 0) {
          unmergedCheckError = unmerged.stderr.trim() || `git ls-files -u exited with ${unmerged.exitCode}`;
        } else if (unmerged.stdout.length > 0) {
          const seen = new Set<string>();
          for (const entry of unmerged.stdout.split("\0")) {
            const tab = entry.indexOf("\t");
            if (tab !== -1) {
              const p = entry.slice(tab + 1);
              if (p) seen.add(p);
            }
          }
          unmergedPaths = [...seen].sort();
        }
      } catch (error) {
        unmergedCheckError = error instanceof Error ? error.message : String(error);
      }
    }

    if (applied.exitCode !== 0 || unmergedPaths.length > 0 || unmergedCheckError !== undefined) {
      const report = parseGitApplyReport(applied.stderr, applied.stdout, unmergedPaths);
      const appliedSummary = report.appliedPaths.length > 0 ? report.appliedPaths.join(", ") : "none";
      const failedSummary = report.failedPaths.length > 0 ? report.failedPaths.join(", ") : "unknown";
      const detailParts = [
        applied.stderr.trim(),
        applied.stdout.trim(),
        unmergedCheckError ? `ls-files -u error: ${unmergedCheckError}` : "",
      ].filter(Boolean);
      const details = detailParts.join(" | ") || `git apply exited with ${applied.exitCode}`;
      throw new WorktreePatchApplyError(
        `Applying worktree patch for run ${runId} failed; workspace is in a partially applied state (no automatic rollback was attempted). Applied paths: ${appliedSummary}. Failed paths: ${failedSummary}. Details: ${details}`,
        {
          appliedPaths: report.appliedPaths,
          failedPaths: report.failedPaths,
          partiallyApplied: true,
        },
      );
    }

    return artifact;
  }
}
