import { existsSync, lstatSync, readdirSync } from "node:fs";
import { scheduler } from "node:timers/promises";
import path from "node:path";
import { isPathInside, resolveSymlinks } from "../tool-policy/path-resolution.js";
import {
  buildWorkspaceSensitiveScanIndex,
  evaluateWorkspacePathSensitivity,
  isFileContentSensitive,
  isSensitiveDirectoryName,
  isSensitivePath,
} from "../tool-policy/sensitive-paths.js";
import type { ChangedFile } from "./results.js";
import type { RunMeasurement, RunRequest } from "./run-manager.js";

// ctime catches a same-size rewrite with restored mtime. Inode identity also catches atomic replacement.
interface FileState { size: number; mtimeMs: number; ctimeMs: number; ino: number; dev: number; mode: number }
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
  // The scan also recognizes sensitive hardlink aliases, which lexical checks cannot recover.
  const workspaceScanIndex = existsSync(realProjectRoot) ? buildWorkspaceSensitiveScanIndex(realProjectRoot) : undefined;
  let deadline = performance.now() + 4;

  const files = new Map<string, FileState>();
  const directories = new Set<string>();
  let truncated = false;

  const isExcludedInsideProject = (target: string): boolean => {
    const result = evaluateWorkspacePathSensitivity(realProjectRoot, target, {
      aliasRoot: projectRoot,
      scanIndex: workspaceScanIndex,
    });
    return !result.inside || !result.real || result.sensitive;
  };

  const visit = async (target: string, insideProject: boolean): Promise<void> => {
    if (files.size >= MAX_ENTRIES) { truncated = true; return; }
    if (performance.now() >= deadline) {
      await scheduler.yield();
      deadline = performance.now() + 4;
    }
    if (insideProject) {
      if (target !== projectRoot && target !== realProjectRoot && isExcludedInsideProject(target)) {
        return;
      }
    } else if (isExternalPathSensitive(target)) {
      return;
    }
    let info;
    // The project root may be a symlink. Only descend through the canonical root and
    // keep all reported names relative to the user's spelling.
    const canonical = insideProject && projectRoot !== realProjectRoot && isPathInside(projectRoot, target)
      ? path.join(realProjectRoot, path.relative(projectRoot, target))
      : target;
    try { info = lstatSync(canonical); } catch { return; }
    if (!info.isDirectory()) {
      const { size, mtimeMs, ctimeMs, ino, dev, mode } = info;
      files.set(target, { size, mtimeMs, ctimeMs, ino, dev, mode });
      return;
    }
    directories.add(target);
    let entries;
    try { entries = readdirSync(canonical, { withFileTypes: true }); } catch { return; }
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
        } else if (
          prior.size !== state.size || prior.mtimeMs !== state.mtimeMs || prior.ctimeMs !== state.ctimeMs ||
          prior.ino !== state.ino || prior.dev !== state.dev || prior.mode !== state.mode
        ) {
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
