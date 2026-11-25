import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInside, resolveSymlinks, resolveSymlinksWithinRoot } from "./path-resolution.js";
import { runSafeGitSync } from "./safe-git.js";

export interface TrustedGitWorktree {
  /** Trusted common git directory (e.g. `<mainRepo>/.git`) supplied by the host caller. */
  commonGitDir: string;
  /** Optional trusted per-worktree gitdir (e.g. `<commonGitDir>/worktrees/<name>`). */
  worktreeGitDir?: string;
}

export interface GitWorktreeMetadata {
  gitPointerFile?: string;
  worktreeGitDir?: string;
  commonGitDir?: string;
}

export interface ProtectedWorkspacePath {
  /** Canonical-root-anchored target path inside `realProjectRoot`. */
  path: string;
  /** Expected filesystem object kind for this protected path. */
  kind: "dir" | "file";
  /** Human-readable category/reason for denial messages. */
  reason: string;
  /** True for hook-manager directories (`.husky`) and configured `core.hooksPath` directories. */
  isHookManager?: boolean;
}

export interface WorkspaceGitDiscoveryInput {
  gitEntries?: readonly { path: string; kind: "dir" | "file" | "symlink" }[];
  nestedProtectedPaths?: readonly { path: string; kind: "dir" | "file" }[];
  gitAttributesFiles?: readonly string[];
}

export interface GitProtectionProfile {
  realProjectRoot: string;
  isGitRepo: boolean;
  /** True when the workspace root `.git` entry is a symlink (fail-closed refusal for sandbox launch and host writes). */
  rootDotGitIsSymlink: boolean;
  gitTopLevel?: string;
  dotGitDir?: string;
  worktreeMeta: GitWorktreeMetadata;
  /** Git metadata directories mounted read-only and recursively identity-checked (skipping only object blobs/packs). */
  gitMetadataDirs: string[];
  /** Git metadata regular files (e.g. linked worktree `.git` pointer file or submodule gitfile). */
  gitMetadataFiles: string[];
  /** Every configured `core.hooksPath` resolved the way git resolves it (lexical and symlink-resolved, existing or absent). */
  hooksPaths: string[];
  /** True when a configured `core.hooksPath` (or symlinked hook dir) covers `realProjectRoot` itself (or an ancestor). */
  hooksPathCoversWorkspaceRoot: boolean;
  /** Every in-workspace git config file loaded via `[include]` / `[includeIf]` (existing or absent). */
  includedConfigFiles: string[];
  /** Every configured `core.attributesFile` (lexical and symlink-resolved, existing or absent). */
  attributesFiles: string[];
  /** Hook-manager directories (`.husky`, symlinked `.husky`/`.git/hooks` targets, plus any in-workspace `core.hooksPath`). */
  hookManagerDirs: string[];
  /** True when any filter, diff, or merge driver command is configured in effective git config. */
  hasConfiguredDrivers: boolean;
  /** Complete deduplicated set of in-workspace protected paths consumed by both sandbox and host write policy. */
  workspaceProtectedPaths: ProtectedWorkspacePath[];
}

export interface ProtectedPathViolation {
  path: string;
  reason: string;
}

const DRIVER_COMMAND_KEY_RE = /^(?:filter|diff|merge)\..+\.(?:clean|smudge|process|textconv|command|driver)$/i;
const INCLUDE_IF_PATH_RE = /^includeif\..+\.path$/i;
const MAX_GIT_POINTER_FILE_BYTES = 8192;

function resolveRealPath(target: string): string | undefined {
  try {
    return realpathSync(target);
  } catch {
    return undefined;
  }
}

/**
 * Resolve every symlink in `candidate` (even if the final target does not exist yet on disk),
 * returning `undefined` only on unresolvable loops or permission errors.
 */
function resolveCandidateRealPath(candidate: string): string | undefined {
  const existingReal = resolveRealPath(candidate);
  if (existingReal) return existingReal;
  try {
    return resolveSymlinks(candidate);
  } catch {
    return undefined;
  }
}

function pathExistsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function isSymlinkNoFollow(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function isFileNoFollow(target: string): boolean {
  try {
    return lstatSync(target).isFile();
  } catch {
    return false;
  }
}

function isDirectoryNoFollow(target: string): boolean {
  try {
    return lstatSync(target).isDirectory();
  } catch {
    return false;
  }
}

function assertNotSpecialFileNoFollow(target: string): void {
  try {
    const st = lstatSync(target);
    if (st.isFIFO() || st.isSocket() || st.isCharacterDevice() || st.isBlockDevice()) {
      throw new Error(`Refusing to inspect special non-regular git metadata file: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    if (error instanceof Error && error.message.startsWith("Refusing to inspect special")) throw error;
  }
}

function looksLikeGitDir(dir: string): boolean {
  return (
    isDirectoryNoFollow(dir) &&
    isFileNoFollow(path.join(dir, "HEAD")) &&
    isDirectoryNoFollow(path.join(dir, "objects")) &&
    isDirectoryNoFollow(path.join(dir, "refs"))
  );
}

/** Ensures a git metadata directory is neither the workspace itself, inside it, nor an ancestor of it. */
function isSeparateFromWorkspace(realProjectRoot: string, realCandidate: string): boolean {
  return !isPathInside(realProjectRoot, realCandidate) && !isPathInside(realCandidate, realProjectRoot);
}

/** Verifies `realWorktreeGitDir` is a direct child `<realCommonGitDir>/worktrees/<name>` on canonical paths. */
function isDirectWorktreeUnderCommon(realCommonGitDir: string, realWorktreeGitDir: string): boolean {
  const worktreesDir = path.join(realCommonGitDir, "worktrees");
  if (!isDirectoryNoFollow(worktreesDir) || resolveRealPath(worktreesDir) !== worktreesDir) {
    return false;
  }
  if (path.dirname(realWorktreeGitDir) !== worktreesDir) {
    return false;
  }
  const worktreeName = path.basename(realWorktreeGitDir);
  return worktreeName.length > 0 && worktreeName !== "." && worktreeName !== "..";
}

/**
 * Safely read a small single-line regular file (such as `.git`, `gitdir`, or `commondir`) without
 * following symlinks or ever blocking on a FIFO, device node, or socket.
 */
function readSingleLineRegularFile(filePath: string): string | undefined {
  if (!isFileNoFollow(filePath)) return undefined;
  let fd: number | undefined;
  try {
    const flags =
      fsConstants.O_RDONLY |
      (fsConstants.O_NOFOLLOW ?? 0) |
      (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) return undefined;
    const size = Number(st.size);
    if (size <= 0 || size > MAX_GIT_POINTER_FILE_BYTES) return undefined;
    const buf = Buffer.allocUnsafe(size);
    let offset = 0;
    while (offset < size) {
      const n = readSync(fd, buf, offset, size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const content = buf.subarray(0, offset).toString("utf8").trim();
    if (!content || /[\r\n]/.test(content)) return undefined;
    return content;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

/**
 * Resolve `.git` worktree pointer metadata for a genuine linked worktree.
 *
 * Strictly verifies canonical paths, back-pointer `<worktreeGitDir>/gitdir`, and `<worktreeGitDir>/commondir`
 * so forged `.git` files can never steer mounts or config discovery.
 */
export function resolveGitWorktreeMetadata(
  realProjectRoot: string,
  trustedWorktree?: TrustedGitWorktree,
): GitWorktreeMetadata {
  const dotGit = path.join(realProjectRoot, ".git");
  if (isSymlinkNoFollow(dotGit)) {
    return {};
  }
  let expectedCommonGitDir: string | undefined;

  if (trustedWorktree) {
    const realTrustedCommon = resolveRealPath(path.resolve(trustedWorktree.commonGitDir));
    if (
      !realTrustedCommon ||
      !looksLikeGitDir(realTrustedCommon) ||
      !isSeparateFromWorkspace(realProjectRoot, realTrustedCommon)
    ) {
      return {};
    }
    if (trustedWorktree.worktreeGitDir) {
      const realTrustedWorktree = resolveRealPath(path.resolve(trustedWorktree.worktreeGitDir));
      if (
        !realTrustedWorktree ||
        !isDirectoryNoFollow(realTrustedWorktree) ||
        !isSeparateFromWorkspace(realProjectRoot, realTrustedWorktree) ||
        !isDirectWorktreeUnderCommon(realTrustedCommon, realTrustedWorktree)
      ) {
        return {};
      }
      return {
        gitPointerFile: isFileNoFollow(dotGit) ? dotGit : undefined,
        worktreeGitDir: realTrustedWorktree,
        commonGitDir: realTrustedCommon,
      };
    }
    expectedCommonGitDir = realTrustedCommon;
  }

  const rawGitFile = readSingleLineRegularFile(dotGit);
  if (!rawGitFile) return {};
  const realDotGit = resolveRealPath(dotGit);
  if (!realDotGit || realDotGit !== dotGit) return {};

  const match = /^gitdir:\s*(.+)$/i.exec(rawGitFile);
  if (!match?.[1]) return {};

  const realWorktreeGitDir = resolveRealPath(path.resolve(realProjectRoot, match[1].trim()));
  if (
    !realWorktreeGitDir ||
    !isDirectoryNoFollow(realWorktreeGitDir) ||
    !isSeparateFromWorkspace(realProjectRoot, realWorktreeGitDir)
  ) {
    return {};
  }

  const rawBackPointer = readSingleLineRegularFile(path.join(realWorktreeGitDir, "gitdir"));
  if (!rawBackPointer) return {};
  const realBackPointer = resolveRealPath(path.resolve(realWorktreeGitDir, rawBackPointer));
  if (!realBackPointer || realBackPointer !== realDotGit) return {};

  const rawCommonDir = readSingleLineRegularFile(path.join(realWorktreeGitDir, "commondir"));
  if (!rawCommonDir) return {};
  const realCommonGitDir = resolveRealPath(path.resolve(realWorktreeGitDir, rawCommonDir));
  if (
    !realCommonGitDir ||
    !looksLikeGitDir(realCommonGitDir) ||
    !isSeparateFromWorkspace(realProjectRoot, realCommonGitDir) ||
    !isDirectWorktreeUnderCommon(realCommonGitDir, realWorktreeGitDir)
  ) {
    return {};
  }

  if (expectedCommonGitDir && realCommonGitDir !== expectedCommonGitDir) {
    return {};
  }

  return {
    gitPointerFile: dotGit,
    worktreeGitDir: realWorktreeGitDir,
    commonGitDir: realCommonGitDir,
  };
}

function expandGitPath(rawValue: string, baseDir: string): string {
  let value = rawValue.trim();
  if (value === "~") {
    value = os.homedir();
  } else if (value.startsWith("~/") || (process.platform === "win32" && value.startsWith("~\\"))) {
    value = path.join(os.homedir(), value.slice(2));
  }
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(baseDir, value);
}

interface ParsedConfigEntry {
  scope?: string;
  originFile?: string;
  key: string;
  value: string;
  /** Working directory against which relative `core.hooksPath` / `core.attributesFile` resolve (e.g. submodule or nested repo root). */
  relativeBaseDir?: string;
}

function parseGitConfigNullList(
  stdout: string,
  cwd: string,
  hasScope: boolean,
  relativeBaseDir?: string,
): ParsedConfigEntry[] {
  const tokens = stdout.split("\0");
  // Trailing empty element after final NUL
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") {
    tokens.pop();
  }
  const stride = hasScope ? 3 : 2;
  const entries: ParsedConfigEntry[] = [];
  for (let i = 0; i + stride - 1 < tokens.length; i += stride) {
    const scope = hasScope ? tokens[i] : undefined;
    const rawOrigin = hasScope ? tokens[i + 1]! : tokens[i]!;
    const rawKv = hasScope ? tokens[i + 2]! : tokens[i + 1]!;
    let originFile: string | undefined;
    if (rawOrigin.startsWith("file:")) {
      const filePart = rawOrigin.slice("file:".length);
      if (filePart) {
        const resolvedOrigin = path.isAbsolute(filePart) ? path.resolve(filePart) : path.resolve(cwd, filePart);
        originFile = resolveRealPath(resolvedOrigin) ?? resolvedOrigin;
      }
    }
    const nl = rawKv.indexOf("\n");
    const key = nl >= 0 ? rawKv.slice(0, nl) : rawKv;
    const value = nl >= 0 ? rawKv.slice(nl + 1) : "";
    if (!key) continue;
    entries.push({ scope, originFile, key, value, ...(relativeBaseDir ? { relativeBaseDir } : {}) });
  }
  return entries;
}

/** Env overrides allowing `git config --list` inspection to read standard user/system config without honoring hostile inherited `GIT_*` vars. */
const INSPECT_HOST_GIT_CONFIG_ENV: NodeJS.ProcessEnv = {
  GIT_CONFIG_NOSYSTEM: undefined,
  GIT_CONFIG_GLOBAL: undefined,
};

function inspectGitRepoConfig(
  cwd: string,
  options: {
    gitDir?: string;
    workTree?: string;
    relativeBaseDir?: string;
    label: string;
  },
): ParsedConfigEntry[] {
  if (options.gitDir) {
    assertNotSpecialFileNoFollow(path.join(options.gitDir, "config"));
    assertNotSpecialFileNoFollow(path.join(options.gitDir, "config.worktree"));
  }
  const envOverrides: NodeJS.ProcessEnv = {
    ...INSPECT_HOST_GIT_CONFIG_ENV,
    ...(options.gitDir ? { GIT_DIR: options.gitDir } : {}),
    ...(options.workTree ? { GIT_WORK_TREE: options.workTree } : {}),
  };
  const res = runSafeGitSync(
    cwd,
    ["config", "--includes", "--show-origin", "--show-scope", "--null", "--list"],
    { disableDrivers: false, envOverrides },
  );
  if (res.exitCode !== 0 && res.exitCode !== 1) {
    throw new Error(
      `Failed to inspect ${options.label}: ${res.stderr.trim() || `exit ${res.exitCode}`}`,
    );
  }
  if (!res.stdout) return [];
  return parseGitConfigNullList(res.stdout, cwd, true, options.relativeBaseDir);
}

function collectSubmoduleGitDirs(gitDir: string): Array<{ modulesRoot: string; submodGitDir: string }> {
  const modulesRoot = path.join(gitDir, "modules");
  if (!isDirectoryNoFollow(modulesRoot)) return [];
  const found: Array<{ modulesRoot: string; submodGitDir: string }> = [];
  const stack = [modulesRoot];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    if (isFileNoFollow(path.join(current, "config")) && isFileNoFollow(path.join(current, "HEAD"))) {
      found.push({ modulesRoot, submodGitDir: current });
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "objects" || entry.name === "refs" || entry.name === "logs" || entry.name === "hooks") {
        continue;
      }
      stack.push(path.join(current, entry.name));
    }
  }
  return found;
}

function resolveSubmoduleWorkTree(
  subEntries: readonly ParsedConfigEntry[],
  modulesRoot: string,
  submodGitDir: string,
  fallbackRepoRoot: string,
): string {
  // Prefer the submodule's own `core.worktree` (resolved relative to `submodGitDir`, matching git).
  for (let i = subEntries.length - 1; i >= 0; i -= 1) {
    const entry = subEntries[i]!;
    if (entry.scope === "command") continue;
    if (entry.key.toLowerCase() === "core.worktree" && entry.value.trim().length > 0) {
      const candidate = expandGitPath(entry.value, submodGitDir);
      return resolveRealPath(candidate) ?? candidate;
    }
  }
  // Fallback: derive from `<modulesRoot>/<a>/modules/<b>` -> `<fallbackRepoRoot>/a/b`.
  const relFromModules = path.relative(modulesRoot, submodGitDir);
  const strippedSegments = relFromModules.split(path.sep).filter((seg) => seg.length > 0 && seg !== "modules");
  return strippedSegments.length > 0 ? path.join(fallbackRepoRoot, ...strippedSegments) : fallbackRepoRoot;
}

function queryGlobalAndSystemConfig(fallbackCwd: string): ParsedConfigEntry[] {
  const entries: ParsedConfigEntry[] = [];
  for (const scopeFlag of ["--system", "--global"] as const) {
    let res;
    try {
      res = runSafeGitSync(
        fallbackCwd,
        ["config", scopeFlag, "--includes", "--show-origin", "--null", "--list"],
        { disableDrivers: false, envOverrides: INSPECT_HOST_GIT_CONFIG_ENV },
      );
    } catch {
      continue;
    }
    if (res.exitCode === 0 && res.stdout) {
      entries.push(...parseGitConfigNullList(res.stdout, fallbackCwd, false));
    }
  }
  return entries;
}

/**
 * Single non-following workspace walk collecting non-root `.git` entries, nested `.husky`/`.gitmodules`,
 * and `.gitattributes` files when caller did not already provide them from `collectWorkspaceSensitivePaths`.
 */
function discoverWorkspaceGitEntries(realProjectRoot: string): Required<WorkspaceGitDiscoveryInput> {
  const gitEntries: Array<{ path: string; kind: "dir" | "file" | "symlink" }> = [];
  const nestedProtectedPaths: Array<{ path: string; kind: "dir" | "file" }> = [];
  const gitAttributesFiles: string[] = [];

  const stack: Array<{ abs: string; isRoot: boolean }> = [{ abs: realProjectRoot, isRoot: true }];
  while (stack.length > 0) {
    const { abs, isRoot } = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const name = entry.name;
      const fullPath = `${abs}${path.sep}${name}`;
      if (name === ".git") {
        if (!isRoot) {
          gitEntries.push({
            path: fullPath,
            kind: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "symlink",
          });
        }
        continue;
      }
      if (name === ".gitattributes") {
        gitAttributesFiles.push(fullPath);
      }
      if (!isRoot && (name === ".gitmodules" || name === ".husky")) {
        nestedProtectedPaths.push({
          path: fullPath,
          kind: entry.isDirectory() ? "dir" : "file",
        });
      }
      if (entry.isDirectory()) {
        stack.push({ abs: fullPath, isRoot: false });
      }
    }
  }
  return { gitEntries, nestedProtectedPaths, gitAttributesFiles };
}

/**
 * Single shared resolver of "what git will execute or obey" for a workspace.
 *
 * Consumed by:
 * 1. `BubblewrapSandbox` (read-only mounts for existing protected paths and recursive hardlink/symlink checks)
 * 2. `GuardedToolPolicy` (host `write`/`edit` denials)
 * 3. `WorktreeManager.applyRunPatch` (patch trust boundary validation)
 */
export function resolveGitProtection(
  projectRoot: string,
  options: {
    gitWorktree?: TrustedGitWorktree;
    workspaceEntries?: WorkspaceGitDiscoveryInput;
  } = {},
): GitProtectionProfile {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedRealRoot = resolveRealPath(resolvedRoot);
  const rootExists = resolvedRealRoot !== undefined && isDirectoryNoFollow(resolvedRealRoot);
  const realProjectRoot = rootExists ? resolvedRealRoot : resolvedRoot;

  const dotGitPath = path.join(realProjectRoot, ".git");
  const rootDotGitIsSymlink = rootExists && isSymlinkNoFollow(dotGitPath);
  const worktreeMeta =
    rootExists && !rootDotGitIsSymlink ? resolveGitWorktreeMetadata(realProjectRoot, options.gitWorktree) : {};
  const hasRegularDotGitDir =
    rootExists && !rootDotGitIsSymlink && !worktreeMeta.worktreeGitDir && isDirectoryNoFollow(dotGitPath);
  const hasForgedDotGit =
    rootExists &&
    !rootDotGitIsSymlink &&
    !worktreeMeta.worktreeGitDir &&
    !hasRegularDotGitDir &&
    pathExistsNoFollow(dotGitPath);

  const gitMetadataDirSet = new Set<string>();
  const gitMetadataFileSet = new Set<string>();
  let isGitRepo = false;
  let gitTopLevel: string | undefined;
  let dotGitDir: string | undefined;

  const configEntries: ParsedConfigEntry[] = [];
  const configWorkDir = rootExists ? realProjectRoot : os.tmpdir();
  const submoduleParentGitDirs = new Map<string, string>();
  const addSubmoduleParent = (gitDir: string, repoRoot: string): void => {
    if (!submoduleParentGitDirs.has(gitDir)) {
      submoduleParentGitDirs.set(gitDir, repoRoot);
    }
  };

  if (rootDotGitIsSymlink) {
    // S-5a: Fail closed on a symlinked root `.git` — do NOT invoke local git discovery against it.
    configEntries.push(...queryGlobalAndSystemConfig(os.tmpdir()));
  } else if (worktreeMeta.commonGitDir && worktreeMeta.worktreeGitDir) {
    isGitRepo = true;
    gitTopLevel = realProjectRoot;
    gitMetadataDirSet.add(worktreeMeta.commonGitDir);
    gitMetadataDirSet.add(worktreeMeta.worktreeGitDir);
    addSubmoduleParent(worktreeMeta.commonGitDir, realProjectRoot);
    addSubmoduleParent(worktreeMeta.worktreeGitDir, realProjectRoot);
    if (worktreeMeta.gitPointerFile) {
      gitMetadataFileSet.add(worktreeMeta.gitPointerFile);
    }
    configEntries.push(
      ...inspectGitRepoConfig(realProjectRoot, {
        gitDir: worktreeMeta.worktreeGitDir,
        workTree: realProjectRoot,
        label: "effective git configuration",
      }),
    );
  } else if (hasRegularDotGitDir) {
    isGitRepo = true;
    gitTopLevel = realProjectRoot;
    dotGitDir = dotGitPath;
    gitMetadataDirSet.add(dotGitPath);
    addSubmoduleParent(dotGitPath, realProjectRoot);
    configEntries.push(
      ...inspectGitRepoConfig(realProjectRoot, {
        gitDir: dotGitPath,
        workTree: realProjectRoot,
        label: "effective git configuration",
      }),
    );
  } else if (hasForgedDotGit) {
    // Do NOT invoke local git discovery against a forged/unverified `.git` file.
    if (isFileNoFollow(dotGitPath)) {
      gitMetadataFileSet.add(dotGitPath);
    }
    configEntries.push(...queryGlobalAndSystemConfig(os.tmpdir()));
  } else if (rootExists) {
    // Workspace has no `.git` directly; check whether it is inside an ancestor git repository.
    let revRes;
    try {
      revRes = runSafeGitSync(
        realProjectRoot,
        ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-dir", "--git-common-dir"],
        { disableDrivers: false },
      );
    } catch {
      revRes = undefined;
    }
    if (revRes && revRes.exitCode === 0) {
      const lines = revRes.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const top = lines[0] ? (resolveRealPath(lines[0]) ?? path.resolve(lines[0])) : undefined;
      const gDir = lines[1] ? (resolveRealPath(lines[1]) ?? path.resolve(lines[1])) : undefined;
      const commonDir = lines[2] ? (resolveRealPath(lines[2]) ?? path.resolve(lines[2])) : undefined;
      if (top && isPathInside(top, realProjectRoot)) {
        isGitRepo = true;
        gitTopLevel = top;
        if (gDir) {
          gitMetadataDirSet.add(gDir);
          addSubmoduleParent(gDir, top);
        }
        if (commonDir) {
          gitMetadataDirSet.add(commonDir);
          addSubmoduleParent(commonDir, top);
        }
        configEntries.push(
          ...inspectGitRepoConfig(realProjectRoot, {
            label: "effective git configuration",
          }),
        );
      } else {
        configEntries.push(...queryGlobalAndSystemConfig(configWorkDir));
      }
    } else {
      configEntries.push(...queryGlobalAndSystemConfig(configWorkDir));
    }
  } else {
    configEntries.push(...queryGlobalAndSystemConfig(os.tmpdir()));
  }

  // S-5b: Discover nested `.git` entries (and nested `.husky`/`.gitmodules`/`.gitattributes`)
  // and run EVERY discovered nested standalone `.git` repository's config through the exact same
  // inspection routine as the root repository.
  const discoveredEntries: Required<WorkspaceGitDiscoveryInput> = rootExists
    ? options.workspaceEntries?.gitEntries !== undefined
      ? {
          gitEntries: options.workspaceEntries.gitEntries,
          nestedProtectedPaths: options.workspaceEntries.nestedProtectedPaths ?? [],
          gitAttributesFiles: options.workspaceEntries.gitAttributesFiles ?? [],
        }
      : discoverWorkspaceGitEntries(realProjectRoot)
    : { gitEntries: [], nestedProtectedPaths: [], gitAttributesFiles: [] };

  const nestedSymlinkGitEntries: string[] = [];
  for (const gitEntry of discoveredEntries.gitEntries) {
    if (gitEntry.kind === "dir") {
      gitMetadataDirSet.add(gitEntry.path);
      const nestedRepoRoot = path.dirname(gitEntry.path);
      if (looksLikeGitDir(gitEntry.path)) {
        addSubmoduleParent(gitEntry.path, nestedRepoRoot);
        configEntries.push(
          ...inspectGitRepoConfig(nestedRepoRoot, {
            gitDir: gitEntry.path,
            workTree: nestedRepoRoot,
            relativeBaseDir: nestedRepoRoot,
            label: `nested git configuration (${gitEntry.path})`,
          }),
        );
      } else if (isFileNoFollow(path.join(gitEntry.path, "config"))) {
        const cfgFile = path.join(gitEntry.path, "config");
        const cfgRes = runSafeGitSync(
          nestedRepoRoot,
          ["config", "--file", cfgFile, "--includes", "--show-origin", "--null", "--list"],
          { disableDrivers: false },
        );
        if (cfgRes.exitCode !== 0 && cfgRes.exitCode !== 1) {
          throw new Error(
            `Failed to inspect nested git config file (${cfgFile}): ${cfgRes.stderr.trim() || `exit ${cfgRes.exitCode}`}`,
          );
        }
        if (cfgRes.stdout) {
          configEntries.push(...parseGitConfigNullList(cfgRes.stdout, nestedRepoRoot, false, nestedRepoRoot));
        }
      }
    } else if (gitEntry.kind === "file") {
      gitMetadataFileSet.add(gitEntry.path);
    } else if (gitEntry.kind === "symlink") {
      nestedSymlinkGitEntries.push(gitEntry.path);
    }
  }

  // Inspect submodule git configurations under `<parentGitDir>/modules/**` for root, worktree,
  // ancestor `rev-parse` git/common dirs (S-5c), and nested standalone repos (S-5b).
  const seenSubmodGitDirs = new Set<string>();
  for (const [parentGitDir, parentRepoRoot] of submoduleParentGitDirs) {
    for (const { modulesRoot, submodGitDir } of collectSubmoduleGitDirs(parentGitDir)) {
      if (seenSubmodGitDirs.has(submodGitDir)) continue;
      seenSubmodGitDirs.add(submodGitDir);
      const rawSubEntries = inspectGitRepoConfig(realProjectRoot, {
        gitDir: submodGitDir,
        label: `submodule git configuration (${submodGitDir})`,
      });
      if (rawSubEntries.length > 0) {
        const subWorkTree = resolveSubmoduleWorkTree(
          rawSubEntries,
          modulesRoot,
          submodGitDir,
          parentRepoRoot,
        );
        for (const subEntry of rawSubEntries) {
          configEntries.push({ ...subEntry, relativeBaseDir: subWorkTree });
        }
      }
    }
  }

  const gitMetadataDirs = [...gitMetadataDirSet];
  const gitMetadataFiles = [...gitMetadataFileSet];
  const isInsideGitMetadata = (candidate: string): boolean =>
    gitMetadataDirs.some((metaDir) => isPathInside(metaDir, candidate));

  const hooksPathSet = new Set<string>();
  const includedConfigFileSet = new Set<string>();
  const attributesFileSet = new Set<string>();
  let hooksPathCoversWorkspaceRoot = false;
  let hasConfiguredDrivers = false;

  const inspectQueue: ParsedConfigEntry[] = [...configEntries];
  const inspectedIncludedFiles = new Set<string>();
  const baseForRelativeRepoPaths = gitTopLevel ?? realProjectRoot;

  /**
   * Always resolve the real path of `candidate` BEFORE any inside-workspace check (S-3),
   * and collect both the lexical and resolved targets (plus in-workspace symlink resolutions).
   */
  const collectLexicalAndResolvedCandidates = (candidate: string): string[] => {
    const out = new Set<string>([candidate]);
    const real = resolveCandidateRealPath(candidate);
    if (real) out.add(real);
    for (const item of [...out]) {
      if (isPathInside(realProjectRoot, item)) {
        const within = resolveSymlinksWithinRoot(realProjectRoot, item);
        if (within.inside && within.real !== item) {
          out.add(within.real);
        }
      }
    }
    return [...out];
  };

  while (inspectQueue.length > 0) {
    const entry = inspectQueue.shift()!;
    if (entry.scope === "command") continue;
    const keyLower = entry.key.toLowerCase();
    const valTrimmed = entry.value.trim();
    const entryBaseDir = entry.relativeBaseDir ?? baseForRelativeRepoPaths;

    // Any existing config file that contributed keys and lives inside the workspace (outside `.git`) is protected.
    if (entry.originFile) {
      for (const candidate of collectLexicalAndResolvedCandidates(entry.originFile)) {
        if (
          isPathInside(realProjectRoot, candidate) &&
          candidate !== realProjectRoot &&
          !isInsideGitMetadata(candidate)
        ) {
          includedConfigFileSet.add(candidate);
        }
      }
    }

    if (keyLower === "core.hookspath" && valTrimmed.length > 0) {
      const lexicalHookPath = expandGitPath(valTrimmed, entryBaseDir);
      if (lexicalHookPath !== "/dev/null") {
        for (const candidate of collectLexicalAndResolvedCandidates(lexicalHookPath)) {
          if (candidate === "/dev/null") continue;
          if (candidate === realProjectRoot || isPathInside(candidate, realProjectRoot)) {
            hooksPathCoversWorkspaceRoot = true;
          }
          hooksPathSet.add(candidate);
        }
      }
      continue;
    }

    if ((keyLower === "include.path" || INCLUDE_IF_PATH_RE.test(keyLower)) && valTrimmed.length > 0) {
      const includeBaseDir = entry.originFile ? path.dirname(entry.originFile) : entryBaseDir;
      const targetPath = expandGitPath(valTrimmed, includeBaseDir);
      for (const candidate of collectLexicalAndResolvedCandidates(targetPath)) {
        if (
          isPathInside(realProjectRoot, candidate) &&
          candidate !== realProjectRoot &&
          !isInsideGitMetadata(candidate)
        ) {
          includedConfigFileSet.add(candidate);
        }
      }
      const realExistingTarget = resolveRealPath(targetPath);
      // Resolve symlinks and inspect the real included/conditional target file (matching git, which
      // follows symlinks on both `[include]` and `[includeIf]`) so hooksPath / attributesFile /
      // drivers inside it drive BOTH bwrap and host GuardedToolPolicy identically.
      if (realExistingTarget && isFileNoFollow(realExistingTarget)) {
        const dedupeKey = `${entry.relativeBaseDir ?? ""}::${realExistingTarget}`;
        if (!inspectedIncludedFiles.has(dedupeKey)) {
          inspectedIncludedFiles.add(dedupeKey);
          try {
            const condRes = runSafeGitSync(
              configWorkDir,
              ["config", "--file", targetPath, "--includes", "--show-origin", "--null", "--list"],
              { disableDrivers: false },
            );
            if (condRes.exitCode === 0 && condRes.stdout) {
              inspectQueue.push(
                ...parseGitConfigNullList(condRes.stdout, configWorkDir, false, entry.relativeBaseDir),
              );
            }
          } catch {
            // Ignore unreadable external conditional target; if in-workspace it is already in includedConfigFileSet.
          }
        }
      }
      continue;
    }

    if (keyLower === "core.attributesfile" && valTrimmed.length > 0) {
      const lexicalAttrPath = expandGitPath(valTrimmed, entryBaseDir);
      if (lexicalAttrPath !== "/dev/null") {
        for (const candidate of collectLexicalAndResolvedCandidates(lexicalAttrPath)) {
          if (candidate === "/dev/null" || candidate === realProjectRoot || isInsideGitMetadata(candidate)) {
            continue;
          }
          attributesFileSet.add(candidate);
        }
      }
      continue;
    }

    if (DRIVER_COMMAND_KEY_RE.test(keyLower) && valTrimmed.length > 0) {
      hasConfiguredDrivers = true;
    }
  }

  const hooksPaths = [...hooksPathSet];
  const includedConfigFiles = [...includedConfigFileSet];
  const attributesFiles = [...attributesFileSet];

  // Build deduplicated workspace-protected target list (both existing and absent).
  const workspaceMap = new Map<string, ProtectedWorkspacePath>();
  const hookManagerDirSet = new Set<string>([
    path.join(realProjectRoot, ".husky"),
    ...hooksPaths.filter((p) => isPathInside(realProjectRoot, p) && !isInsideGitMetadata(p)),
  ]);

  const registerWorkspaceTarget = (item: ProtectedWorkspacePath): void => {
    if (!isPathInside(realProjectRoot, item.path) || item.path === realProjectRoot) return;
    if (isInsideGitMetadata(item.path)) return;
    const existing = workspaceMap.get(item.path);
    if (!existing) {
      workspaceMap.set(item.path, item);
    } else {
      const nextKind = item.kind === "file" || existing.kind === "file" ? "file" : "dir";
      const nextIsHook = existing.isHookManager || item.isHookManager;
      workspaceMap.set(item.path, {
        ...existing,
        kind: nextKind,
        ...(nextIsHook ? { isHookManager: true } : {}),
      });
    }
    if (item.isHookManager) {
      hookManagerDirSet.add(item.path);
    }
  };

  /**
   * S-6: Protect both a static protected path AND any in-workspace symlink target it points to,
   * so host `GuardedToolPolicy` / `validateWorktreePatch` and `bwrap` agree.
   */
  const registerStaticWithSymlinkTarget = (
    staticPath: string,
    spec: { kind: "dir" | "file"; reason: string; isHookManager?: boolean; registerSelf?: boolean },
  ): void => {
    if (spec.registerSelf !== false) {
      registerWorkspaceTarget({
        path: staticPath,
        kind: spec.kind,
        reason: spec.reason,
        ...(spec.isHookManager ? { isHookManager: true } : {}),
      });
    }
    const resolvedTarget = resolveCandidateRealPath(staticPath);
    if (!resolvedTarget || resolvedTarget === staticPath) return;
    if (resolvedTarget === realProjectRoot || isPathInside(resolvedTarget, realProjectRoot)) {
      if (spec.isHookManager) {
        hooksPathCoversWorkspaceRoot = true;
      }
      return;
    }
    if (isPathInside(realProjectRoot, resolvedTarget) && !isInsideGitMetadata(resolvedTarget)) {
      const relTarget = path.relative(realProjectRoot, resolvedTarget).split(path.sep).join("/");
      const relStatic = isPathInside(realProjectRoot, staticPath)
        ? path.relative(realProjectRoot, staticPath).split(path.sep).join("/")
        : staticPath;
      registerWorkspaceTarget({
        path: resolvedTarget,
        kind: spec.kind,
        reason: `Symlink target '${relTarget}' of protected path '${relStatic}' is protected`,
        ...(spec.isHookManager ? { isHookManager: true } : {}),
      });
    }
  };

  registerStaticWithSymlinkTarget(path.join(realProjectRoot, ".gitmodules"), {
    kind: "file",
    reason: "Git submodule configuration '.gitmodules' is protected",
  });
  registerStaticWithSymlinkTarget(path.join(realProjectRoot, ".husky"), {
    kind: "dir",
    reason: "Hook-manager directory '.husky' is protected",
    isHookManager: true,
  });
  registerStaticWithSymlinkTarget(path.join(realProjectRoot, ".context-agent"), {
    kind: "dir",
    reason: "Protected persistence path '.context-agent' is denied",
  });

  // Protect in-workspace symlink targets of `.git/hooks` and `.git/config` for root, worktree,
  // and nested git metadata directories (S-6).
  const gitHookParents = new Set<string>(gitMetadataDirs);
  if (rootExists && !rootDotGitIsSymlink && isDirectoryNoFollow(dotGitPath)) {
    gitHookParents.add(dotGitPath);
  }
  for (const metaDir of gitHookParents) {
    registerStaticWithSymlinkTarget(path.join(metaDir, "hooks"), {
      kind: "dir",
      reason: "Git hooks directory is protected",
      isHookManager: true,
      registerSelf: false,
    });
    registerStaticWithSymlinkTarget(path.join(metaDir, "config"), {
      kind: "file",
      reason: "Git configuration file is protected",
      registerSelf: false,
    });
  }

  // Also protect in-workspace symlink targets of nested `.git` symlinks and nested `.husky`/`.gitmodules`.
  for (const nestedSymGit of nestedSymlinkGitEntries) {
    registerStaticWithSymlinkTarget(nestedSymGit, {
      kind: "dir",
      reason: "Nested symlinked '.git' target is protected",
      registerSelf: false,
    });
  }
  for (const nested of discoveredEntries.nestedProtectedPaths) {
    const base = path.basename(nested.path);
    const isHusky = base === ".husky";
    registerStaticWithSymlinkTarget(nested.path, {
      kind: isHusky ? "dir" : "file",
      reason: isHusky
        ? "Hook-manager directory '.husky' is protected"
        : "Git submodule configuration '.gitmodules' is protected",
      ...(isHusky ? { isHookManager: true } : {}),
    });
  }

  for (const hooksPath of hooksPaths) {
    if (isPathInside(realProjectRoot, hooksPath) && hooksPath !== realProjectRoot && !isInsideGitMetadata(hooksPath)) {
      const rel = path.relative(realProjectRoot, hooksPath).split(path.sep).join("/");
      registerWorkspaceTarget({
        path: hooksPath,
        kind: "dir",
        reason: `Configured git core.hooksPath '${rel}' is protected`,
        isHookManager: true,
      });
    }
  }

  for (const cfgFile of includedConfigFiles) {
    const rel = path.relative(realProjectRoot, cfgFile).split(path.sep).join("/");
    registerWorkspaceTarget({
      path: cfgFile,
      kind: "file",
      reason: `Included git configuration file '${rel}' is protected`,
    });
  }

  for (const attrFile of attributesFiles) {
    if (isPathInside(realProjectRoot, attrFile) && attrFile !== realProjectRoot && !isInsideGitMetadata(attrFile)) {
      const rel = path.relative(realProjectRoot, attrFile).split(path.sep).join("/");
      registerWorkspaceTarget({
        path: attrFile,
        kind: "file",
        reason: `Configured git core.attributesFile '${rel}' is protected`,
      });
    }
  }

  if (hasConfiguredDrivers) {
    registerStaticWithSymlinkTarget(path.join(realProjectRoot, ".gitattributes"), {
      kind: "file",
      reason: "Git attributes file '.gitattributes' is protected while filter/diff/merge drivers are configured",
    });
    for (const attrPath of discoveredEntries.gitAttributesFiles) {
      registerStaticWithSymlinkTarget(attrPath, {
        kind: "file",
        reason: "Git attributes file '.gitattributes' is protected while filter/diff/merge drivers are configured",
      });
    }
  }

  return {
    realProjectRoot,
    isGitRepo,
    rootDotGitIsSymlink,
    gitTopLevel,
    dotGitDir,
    worktreeMeta,
    gitMetadataDirs,
    gitMetadataFiles,
    hooksPaths,
    hooksPathCoversWorkspaceRoot,
    includedConfigFiles,
    attributesFiles,
    hookManagerDirs: [...hookManagerDirSet],
    hasConfiguredDrivers,
    workspaceProtectedPaths: [...workspaceMap.values()],
  };
}

/**
 * Determine whether `targetPath` (absolute, lexical or canonical) falls inside the workspace's
 * git-protected set from `resolveGitProtection`.
 */
export function findProtectedPathViolation(
  profile: GitProtectionProfile,
  targetPath: string,
  options: { aliasRoot?: string } = {},
): ProtectedPathViolation | undefined {
  const normalizedTarget = path.resolve(targetPath);
  const candidates = new Set<string>([normalizedTarget]);
  if (options.aliasRoot) {
    const normAlias = path.resolve(options.aliasRoot);
    if (isPathInside(normAlias, normalizedTarget)) {
      const rel = path.relative(normAlias, normalizedTarget);
      candidates.add(rel ? path.join(profile.realProjectRoot, rel) : profile.realProjectRoot);
    }
  }

  for (const candidate of candidates) {
    if (profile.rootDotGitIsSymlink && isPathInside(profile.realProjectRoot, candidate)) {
      return {
        path: candidate,
        reason: "Workspace root '.git' is a symlink; host writes to this workspace are denied",
      };
    }

    for (const metaDir of profile.gitMetadataDirs) {
      if (isPathInside(metaDir, candidate)) {
        return { path: candidate, reason: "Direct mutation of git metadata is denied" };
      }
    }
    for (const metaFile of profile.gitMetadataFiles) {
      if (candidate === metaFile || isPathInside(metaFile, candidate)) {
        return { path: candidate, reason: "Direct mutation of git worktree pointer metadata is denied" };
      }
    }

    if (profile.hooksPathCoversWorkspaceRoot && isPathInside(profile.realProjectRoot, candidate)) {
      return {
        path: candidate,
        reason: "Configured git core.hooksPath covers the workspace root; mutations are denied",
      };
    }

    for (const hooksPath of profile.hooksPaths) {
      if (isPathInside(hooksPath, candidate)) {
        const display = isPathInside(profile.realProjectRoot, hooksPath)
          ? path.relative(profile.realProjectRoot, hooksPath).split(path.sep).join("/")
          : hooksPath;
        return {
          path: candidate,
          reason: `Write access to configured git core.hooksPath '${display}' is denied`,
        };
      }
    }

    for (const cfgFile of profile.includedConfigFiles) {
      if (candidate === cfgFile || isPathInside(cfgFile, candidate)) {
        const display = isPathInside(profile.realProjectRoot, cfgFile)
          ? path.relative(profile.realProjectRoot, cfgFile).split(path.sep).join("/")
          : cfgFile;
        return {
          path: candidate,
          reason: `Write access to included git configuration file '${display}' is denied`,
        };
      }
    }

    for (const attrFile of profile.attributesFiles) {
      if (candidate === attrFile || isPathInside(attrFile, candidate)) {
        const display = isPathInside(profile.realProjectRoot, attrFile)
          ? path.relative(profile.realProjectRoot, attrFile).split(path.sep).join("/")
          : attrFile;
        return {
          path: candidate,
          reason: `Write access to configured git core.attributesFile '${display}' is denied`,
        };
      }
    }

    // Check the complete shared `workspaceProtectedPaths` set (including S-6 symlink targets
    // of `.husky`, `.gitmodules`, `.gitattributes`, `.git/hooks`, `.context-agent`).
    for (const item of profile.workspaceProtectedPaths) {
      if (candidate === item.path || isPathInside(item.path, candidate)) {
        return { path: candidate, reason: item.reason };
      }
    }

    if (isPathInside(profile.realProjectRoot, candidate)) {
      const rel = path.relative(profile.realProjectRoot, candidate);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
        const segments = rel.split(path.sep).filter(Boolean);
        if (segments.includes(".git")) {
          return { path: candidate, reason: "Direct file tools cannot mutate .git metadata or hooks" };
        }
        if (segments.includes(".gitmodules")) {
          return { path: candidate, reason: "Write access to protected persistence path '.gitmodules' is denied" };
        }
        if (segments.includes(".husky")) {
          return { path: candidate, reason: "Write access to protected hook-manager directory '.husky' is denied" };
        }
        if (segments[0] === ".context-agent") {
          return { path: candidate, reason: "Write access to protected persistence path '.context-agent' is denied" };
        }
        if (profile.hasConfiguredDrivers && segments[segments.length - 1] === ".gitattributes") {
          return {
            path: candidate,
            reason: "Write access to '.gitattributes' is denied while git filter, diff, or merge drivers are configured",
          };
        }
      }
    }
  }

  return undefined;
}

/**
 * Check whether a workspace-relative path (POSIX or native separators) lies under a hook-manager
 * directory (`.husky`, `.git/hooks`, or any configured in-workspace `core.hooksPath`).
 */
export function isUnderHookManagerDirectory(profile: GitProtectionProfile, relativePath: string): boolean {
  const normalizedPosix = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
  const segments = normalizedPosix.split("/").filter(Boolean);
  if (segments.includes(".husky")) return true;
  if (segments.length >= 2 && segments[0] === ".git" && segments[1] === "hooks") return true;
  const abs = path.resolve(profile.realProjectRoot, normalizedPosix);
  if (profile.hooksPathCoversWorkspaceRoot && isPathInside(profile.realProjectRoot, abs)) {
    return true;
  }
  return profile.hookManagerDirs.some((dir) => isPathInside(dir, abs));
}
