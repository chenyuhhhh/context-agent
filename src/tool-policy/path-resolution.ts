import { existsSync, lstatSync, readlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[  -   　]/g;
const NARROW_NO_BREAK_SPACE = " ";
const MAX_SYMLINK_HOPS = 40;

export class PathResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathResolutionError";
  }
}

function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(filePath);
  if (!match?.[1]) return filePath;
  return `${match[1].toUpperCase()}:\\${match[2]?.replaceAll("/", "\\") ?? ""}`;
}

/**
 * Reproduce the rewriting Pi's file tools apply to a model-supplied path before touching the filesystem
 * (`resolveToCwd` in pi-coding-agent: Unicode-space folding, `@` prefix stripping, `~` expansion, `file://` URLs).
 *
 * A policy that checks `path.resolve(root, raw)` instead judges a different path from the one the tool opens:
 * `~/x`, `@/abs/x`, and `file:///abs/x` all look workspace-relative to `path.resolve` and are not.
 */
export function resolveToolPathLikePi(root: string, supplied: string): string {
  let normalized = supplied.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (process.platform === "win32") normalized = normalizeWindowsShellPath(normalized);
  if (normalized === "~") {
    normalized = os.homedir();
  } else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\"))) {
    normalized = path.join(os.homedir(), normalized.slice(2));
  }
  if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      throw new PathResolutionError(`Malformed file URL: ${supplied}`);
    }
  }
  return path.isAbsolute(normalized) ? path.resolve(normalized) : path.resolve(root, normalized);
}

/**
 * Spellings Pi's `read` tool silently falls back to when the requested path does not exist
 * (`resolveReadPath` in pi-coding-agent: macOS screenshot AM/PM spacing, NFD, curly apostrophe).
 */
export function readFallbackSpellings(resolved: string): string[] {
  const amPm = resolved.replace(/ (AM|PM)\./gi, `${NARROW_NO_BREAK_SPACE}$1.`);
  const nfd = resolved.normalize("NFD");
  const curly = resolved.replace(/'/g, "’");
  const nfdCurly = nfd.replace(/'/g, "’");
  return [...new Set([amPm, nfd, curly, nfdCurly])].filter((candidate) => candidate !== resolved);
}

/** The path Pi's `read` tool will open for `resolved`: itself if present, else the first fallback spelling that exists. */
export function effectiveReadPath(resolved: string): string {
  if (existsSync(resolved)) return resolved;
  return readFallbackSpellings(resolved).find((candidate) => existsSync(candidate)) ?? resolved;
}

function splitComponents(target: string): string[] {
  return target.split(path.sep).filter((part) => part.length > 0);
}

/**
 * Resolve every symlink in `input` the way the kernel would, without requiring the path to exist.
 *
 * Only used for resolving `projectRoot` itself or in `externalIsolated` mode. Normal workspace-confined
 * access checks must use `resolveSymlinksWithinRoot` so outside symlink targets are never stat-ed.
 */
export function resolveSymlinks(input: string): string {
  const absolute = path.resolve(input);
  const filesystemRoot = path.parse(absolute).root;
  let pending = splitComponents(absolute.slice(filesystemRoot.length));
  let resolved = filesystemRoot;
  let hops = 0;

  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      resolved = path.dirname(resolved);
      continue;
    }
    const candidate = path.join(resolved, part);
    let stats;
    try {
      stats = lstatSync(candidate);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw new PathResolutionError(`Cannot inspect path component ${candidate}: ${code ?? String(error)}`);
      }
      if (pending.some((rest) => rest === "..")) {
        throw new PathResolutionError(`Path traverses '..' beyond a missing component: ${candidate}`);
      }
      return path.join(candidate, ...pending.filter((rest) => rest !== "."));
    }
    if (!stats.isSymbolicLink()) {
      resolved = candidate;
      continue;
    }
    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) {
      throw new PathResolutionError(`Too many levels of symbolic links: ${input}`);
    }
    const linkTarget = readlinkSync(candidate);
    if (path.isAbsolute(linkTarget)) {
      const targetRoot = path.parse(linkTarget).root;
      resolved = targetRoot;
      pending = [...splitComponents(linkTarget.slice(targetRoot.length)), ...pending];
    } else {
      pending = [...splitComponents(linkTarget), ...pending];
    }
  }
  return resolved;
}

export function isPathInside(root: string, target: string): boolean {
  if (target === root) return true;
  const relative = path.relative(root, target);
  return relative.length > 0 && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export interface ResolveWithinRootOptions {
  /**
   * Optional symlinked workspace root spelling (e.g. `aliasWs` when `aliasWs -> realWs`).
   * Paths spelled under `aliasRoot` are rebased onto `realRoot` without touching any outside filesystem path.
   */
  aliasRoot?: string;
}

function rebaseToRealRoot(
  normalizedRoot: string,
  normalizedAliasRoot: string | undefined,
  absoluteTarget: string,
): string | undefined {
  if (isPathInside(normalizedRoot, absoluteTarget)) {
    return absoluteTarget;
  }
  if (normalizedAliasRoot && isPathInside(normalizedAliasRoot, absoluteTarget)) {
    const rel = path.relative(normalizedAliasRoot, absoluteTarget);
    return rel ? path.join(normalizedRoot, rel) : normalizedRoot;
  }
  return undefined;
}

/**
 * Resolve symlinks strictly within `realRoot` without ever calling `lstat`/`stat` on any path
 * outside `realRoot`.
 *
 * The instant any symlink hop or `..` traversal leaves `realRoot`, this returns `{ inside: false }`
 * without touching the outside filesystem — eliminating existence, file-vs-directory, and permission
 * oracles for paths outside the workspace.
 */
export function resolveSymlinksWithinRoot(
  realRoot: string,
  targetPath: string,
  options: ResolveWithinRootOptions = {},
): { inside: true; real: string; visitedRelativePaths: string[] } | { inside: false } {
  const normalizedRoot = path.resolve(realRoot);
  const normalizedAliasRoot = options.aliasRoot ? path.resolve(options.aliasRoot) : undefined;
  const absoluteTarget = path.resolve(targetPath);

  const rebasedTarget = rebaseToRealRoot(normalizedRoot, normalizedAliasRoot, absoluteTarget);
  if (!rebasedTarget) {
    return { inside: false };
  }

  const initialRelative = path.relative(normalizedRoot, rebasedTarget);
  let pending = initialRelative ? splitComponents(initialRelative) : [];
  let resolved = normalizedRoot;
  let hops = 0;
  const visitedRelativePaths: string[] = [];
  const recordCurrentCandidate = (): void => {
    const baseRel = path.relative(normalizedRoot, resolved);
    const combined = baseRel
      ? pending.length > 0
        ? path.join(baseRel, ...pending)
        : baseRel
      : pending.join(path.sep);
    if (combined) {
      visitedRelativePaths.push(combined);
    }
  };

  const realPrefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`;
  const aliasPrefix = normalizedAliasRoot
    ? normalizedAliasRoot.endsWith(path.sep)
      ? normalizedAliasRoot
      : `${normalizedAliasRoot}${path.sep}`
    : undefined;

  while (pending.length > 0) {
    const part = pending.shift() as string;
    if (part === ".") continue;
    if (part === "..") {
      if (resolved === normalizedRoot) {
        return { inside: false };
      }
      resolved = path.dirname(resolved);
      if (!isPathInside(normalizedRoot, resolved)) {
        return { inside: false };
      }
      continue;
    }

    const candidate = path.join(resolved, part);
    if (!isPathInside(normalizedRoot, candidate)) {
      return { inside: false };
    }

    let stats;
    try {
      stats = lstatSync(candidate);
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
        ? { inside: true, real: finalPath, visitedRelativePaths }
        : { inside: false };
    }

    if (!stats.isSymbolicLink()) {
      if (!stats.isDirectory() && pending.some((rest) => rest === "..")) {
        return { inside: false };
      }
      resolved = candidate;
      continue;
    }

    hops += 1;
    if (hops > MAX_SYMLINK_HOPS) {
      return { inside: false };
    }

    let linkTarget: string;
    try {
      linkTarget = readlinkSync(candidate);
    } catch {
      return { inside: false };
    }

    if (path.isAbsolute(linkTarget)) {
      if (linkTarget === normalizedRoot) {
        resolved = normalizedRoot;
      } else if (linkTarget.startsWith(realPrefix)) {
        resolved = normalizedRoot;
        pending = [...splitComponents(linkTarget.slice(realPrefix.length)), ...pending];
      } else if (normalizedAliasRoot && linkTarget === normalizedAliasRoot) {
        resolved = normalizedRoot;
      } else if (aliasPrefix && linkTarget.startsWith(aliasPrefix)) {
        resolved = normalizedRoot;
        pending = [...splitComponents(linkTarget.slice(aliasPrefix.length)), ...pending];
      } else {
        // Symlink points outside `realRoot`: fail closed immediately without statting outside.
        return { inside: false };
      }
    } else {
      pending = [...splitComponents(linkTarget), ...pending];
    }
    recordCurrentCandidate();
  }

  return isPathInside(normalizedRoot, resolved)
    ? { inside: true, real: resolved, visitedRelativePaths }
    : { inside: false };
}
