import { existsSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { isPathInside, resolveSymlinks, resolveSymlinksWithinRoot } from "../tool-policy/path-resolution.js";
import {
  buildWorkspaceSensitiveScanIndex,
  evaluateWorkspacePathSensitivity,
  isFileContentSensitive,
  isPathDeniedBySensitiveScan,
  isSensitiveDirectoryName,
  isSensitivePath,
  type WorkspaceSensitiveScanIndex,
} from "../tool-policy/sensitive-paths.js";
import type { ChangedFile } from "./results.js";
import type { RunMeasurement, RunRequest } from "./run-manager.js";

interface FileState { size: number; mtimeMs: number }
interface LocalSnapshot { roots: string[]; files: Map<string, FileState>; directories: Set<string>; truncated: boolean }

const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".tox",
  "references",
  ".benchmark",
  "benchmark-results",
  "dist",
  "release",
]);
const MAX_ENTRIES = 50_000;
const MAX_REPORTED_CHANGES = 2_000;

function resolveRootSafe(target: string): string {
  try {
    return resolveSymlinks(target);
  } catch {
    return path.resolve(target);
  }
}

function isExternalPathSensitive(target: string): boolean {
  if (isSensitivePath(target)) return true;
  try {
    const real = resolveSymlinks(target);
    if (isSensitivePath(real) || isFileContentSensitive(real)) return true;
  } catch {
    // Non-existent or inaccessible path: rely on lexical classification above.
  }
  return false;
}

async function collect(roots: string[], projectRoot: string): Promise<LocalSnapshot> {
  const realProjectRoot = resolveRootSafe(projectRoot);
  let workspaceScanIndex: WorkspaceSensitiveScanIndex | undefined;
  if (existsSync(realProjectRoot)) {
    try {
      workspaceScanIndex = buildWorkspaceSensitiveScanIndex(realProjectRoot);
    } catch {
      workspaceScanIndex = undefined;
    }
  }

  const files = new Map<string, FileState>();
  const directories = new Set<string>();
  let truncated = false;

  const isExcludedInsideProject = (target: string): boolean => {
    const resolved = resolveSymlinksWithinRoot(realProjectRoot, target, { aliasRoot: projectRoot });
    if (!resolved.inside) return true;
    if (workspaceScanIndex && isPathDeniedBySensitiveScan(workspaceScanIndex, resolved.real)) {
      return true;
    }
    const evalResult = evaluateWorkspacePathSensitivity(realProjectRoot, target, { aliasRoot: projectRoot });
    return !evalResult.inside || evalResult.sensitive;
  };

  const visit = async (target: string, insideProject: boolean): Promise<void> => {
    if (files.size >= MAX_ENTRIES) { truncated = true; return; }
    if (insideProject) {
      if (target !== projectRoot && target !== realProjectRoot && isExcludedInsideProject(target)) {
        return;
      }
    } else if (isExternalPathSensitive(target)) {
      return;
    }
    let info;
    try { info = await lstat(target); } catch { return; }
    if (info.isSymbolicLink()) {
      files.set(target, { size: info.size, mtimeMs: info.mtimeMs });
      return;
    }
    if (!info.isDirectory()) {
      files.set(target, { size: info.size, mtimeMs: info.mtimeMs });
      return;
    }
    directories.add(target);
    let entries;
    try { entries = await readdir(target, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && (SKIP_DIRECTORIES.has(entry.name) || isSensitiveDirectoryName(entry.name))) continue;
      await visit(path.join(target, entry.name), insideProject);
      if (truncated) return;
    }
  };
  for (const root of roots) {
    const insideProject = isPathInside(projectRoot, root) || isPathInside(realProjectRoot, root);
    await visit(root, insideProject);
  }
  return { roots, files, directories, truncated };
}

function explicitAbsoluteTargets(task: string, projectRoot: string): string[] {
  const realProjectRoot = resolveRootSafe(projectRoot);
  const matches = task.match(/\/(?:[A-Za-z0-9._+@-]+\/?)+/g) ?? [];
  return [...new Set(matches.map((item) => item.replace(/[.,:;)]+$/, "")).filter((item) => {
    if (isPathInside(projectRoot, item) || isPathInside(realProjectRoot, item)) return false;
    if (item === "/" || item.startsWith("/dev/") || item.startsWith("/proc/") || item.startsWith("/sys/")) return false;
    return !isExternalPathSensitive(item);
  }))].slice(0, 16);
}

function displayPath(target: string, projectRoot: string): string {
  const relative = path.relative(projectRoot, target);
  return relative && !relative.startsWith(`..${path.sep}`) && relative !== ".." ? relative : target;
}

function topChangedDirectories(current: Set<string>, other: Set<string>): string[] {
  const candidates = new Set([...current].filter((directory) => !other.has(directory)));
  return [...candidates].filter((directory) => {
    for (let parent = path.dirname(directory); parent !== directory; parent = path.dirname(parent)) {
      if (candidates.has(parent)) return false;
      if (parent === path.dirname(parent)) break;
    }
    return true;
  });
}

/** Bounded metadata snapshots for project files and explicit external-isolated task targets. */
export function createLocalRunMeasurement(projectRoot: string, options: { includeTaskAbsolutePaths?: boolean } = {}): RunMeasurement {
  const root = path.resolve(projectRoot);
  return {
    begin: (_runId: string, request: RunRequest) => {
      const roots = [root, ...(options.includeTaskAbsolutePaths ? explicitAbsoluteTargets(request.task, root) : [])];
      return collect([...new Set(roots)], root);
    },
    changedFiles: async (value) => {
      const before = value as LocalSnapshot;
      const after = await collect(before.roots, root);
      const changed: ChangedFile[] = [];
      const addedDirectories = topChangedDirectories(after.directories, before.directories);
      const deletedDirectories = topChangedDirectories(before.directories, after.directories);
      for (const directory of addedDirectories) changed.push({ path: `${displayPath(directory, root)}${path.sep}`, change: "added" });
      for (const directory of deletedDirectories) changed.push({ path: `${displayPath(directory, root)}${path.sep}`, change: "deleted" });
      for (const [target, state] of after.files) {
        const prior = before.files.get(target);
        if (!prior) {
          if (!addedDirectories.some((directory) => target.startsWith(`${directory}${path.sep}`))) {
            changed.push({ path: displayPath(target, root), change: "added" });
          }
        } else if (prior.size !== state.size || prior.mtimeMs !== state.mtimeMs) {
          changed.push({ path: displayPath(target, root), change: "modified" });
        }
        if (changed.length >= MAX_REPORTED_CHANGES) break;
      }
      if (changed.length < MAX_REPORTED_CHANGES) {
        for (const target of before.files.keys()) {
          if (!after.files.has(target) && !deletedDirectories.some((directory) => target.startsWith(`${directory}${path.sep}`))) changed.push({ path: displayPath(target, root), change: "deleted" });
          if (changed.length >= MAX_REPORTED_CHANGES) break;
        }
      }
      return changed.sort((a, b) => a.path.localeCompare(b.path));
    },
  };
}
