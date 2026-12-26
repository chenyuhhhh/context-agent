import { spawn, spawnSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  resolveGitProtection,
  type TrustedGitWorktree,
} from "../tool-policy/git-protection.js";
import { isPathInside } from "../tool-policy/path-resolution.js";
import {
  collectWorkspaceSensitivePaths,
  DEFAULT_MAX_SECRET_MASK_PATHS,
  DEFAULT_MAX_SECRET_SCAN_MS,
  DEFAULT_SENSITIVE_HOME_DIRS,
  DEFAULT_SENSITIVE_HOME_FILES,
  SensitivePathScanError,
  type MaskedSymlinkRecord,
} from "../tool-policy/sensitive-paths.js";

export type { TrustedGitWorktree };

export type SandboxAccessMode = "read-only" | "workspace-write";

export interface SandboxExecResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

export interface SandboxExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string | Buffer;
  signal?: AbortSignal;
  timeoutMs?: number;
  onData?: (chunk: Buffer) => void;
}

export interface PathIdentitySnapshot {
  path: string;
  dev: number;
  ino: number;
  isDirectory: boolean;
  nlink: number;
  /** Recursive snapshots of entries inside a protected directory when captured recursively. */
  children?: PathIdentitySnapshot[];
  /** Preserves whether git object blob/pack dirs (`objects/<2-hex>`, `objects/pack`) skip hardlink checks. */
  skipGitObjectDirs?: boolean;
  /** Preserves whether hard-link (`nlink > 1`) checks are skipped for this node (inside git object dirs). */
  skipHardlinkCheck?: boolean;
}

export class SandboxUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SandboxUnavailableError";
  }
}

export class SandboxViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxViolationError";
  }
}

export interface BubblewrapProbeResult {
  available: boolean;
  executable: string;
  version?: string;
  reason?: string;
}

export interface BubblewrapSandboxOptions {
  projectRoot: string;
  mode: SandboxAccessMode;
  networkEnabled?: boolean;
  executable?: string;
  /** Extra host directories to mask with an empty read-only tmpfs (e.g. product auth/config dirs). */
  maskedDirectories?: readonly string[];
  /** Extra host files to mask with /dev/null. */
  maskedFiles?: readonly string[];
  /** Additional writable directories (never permitted to override read-only git metadata protections). */
  extraWritablePaths?: readonly string[];
  /** Trusted linked-worktree git metadata supplied by the host (e.g. WorktreeManager); preferred over on-disk `.git` discovery. */
  gitWorktree?: TrustedGitWorktree;
  /** Generous wall-clock timeout (ms) for the unbounded sensitive-path scan; exceeding refuses launch. */
  maxSecretScanMs?: number;
  /** Maximum masked paths permitted before refusing sandbox launch fail-closed (also bounded by bwrap's 9000-arg ceiling). */
  maxSecretMaskPaths?: number;
}

/** Bubblewrap's compiled `MAX_ARGS` ceiling (`bwrap: Exceeded maximum number of arguments 9000`). */
export const MAX_BWRAP_ARGS = 9_000;
/** Conservative argv byte budget well below Linux's 2 MiB `ARG_MAX` (leaving headroom for envp and pointers). */
export const MAX_BWRAP_ARGV_BYTES = 1_048_576;

const HEX_OBJECT_DIR_RE = /^[0-9a-f]{2}$/;

/**
 * Probe whether Linux `bwrap` (bubblewrap) is installed and permitted to create mount, PID, and
 * network namespaces.
 */
export function probeBubblewrap(executable = process.env.CONTEXT_AGENT_BWRAP_BINARY || "bwrap"): BubblewrapProbeResult {
  if (process.platform !== "linux") {
    return { available: false, executable, reason: `Bubblewrap requires Linux (current platform: ${process.platform})` };
  }
  const versionProbe = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 5_000 });
  if (versionProbe.error || versionProbe.status !== 0) {
    return {
      available: false,
      executable,
      reason: versionProbe.error?.message ?? (versionProbe.stderr?.trim() || "bwrap binary not available"),
    };
  }
  const version = versionProbe.stdout.trim();
  const smoke = spawnSync(
    executable,
    [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--info-fd", "3",
      "--",
      "true",
    ],
    { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe", "pipe"] },
  );
  if (smoke.error || smoke.status !== 0) {
    return {
      available: false,
      executable,
      version,
      reason: smoke.error?.message ?? (smoke.stderr?.trim() || `bwrap namespace probe exited with ${smoke.status}`),
    };
  }
  return { available: true, executable, version };
}

function isGitMetadataDirParent(dirPath: string): boolean {
  try {
    return (
      lstatSync(path.join(dirPath, "HEAD")).isFile() ||
      lstatSync(path.join(dirPath, "config")).isFile()
    );
  } catch {
    return false;
  }
}

/**
 * Capture inode identity of security-sensitive hook/config/git-metadata paths without following symlinks.
 *
 * - Protected targets (and EVERY entry recursively inside protected directories, including children
 *   of `.git/objects/pack` and `.git/objects/<2-hex>`) must NOT be symlinks.
 * - Protected regular files must have `nlink === 1` so no writable hard-link alias exists inside the
 *   workspace — skipping ONLY the `nlink > 1` hard-link check inside `<gitdir>/objects/<2-hex>` and
 *   `<gitdir>/objects/pack` so `git clone --local` hard-linked objects remain valid while symlinks
 *   anywhere inside those directories are still rejected fail-closed.
 */
export function captureProtectedPathIdentity(
  targetPath: string,
  options: { recursive?: boolean; skipGitObjectDirs?: boolean; skipHardlinkCheck?: boolean } = {},
): PathIdentitySnapshot {
  const recursive = options.recursive ?? true;
  const skipGitObjectDirs = options.skipGitObjectDirs ?? false;
  const skipHardlinkCheck = options.skipHardlinkCheck ?? false;
  const stats = lstatSync(targetPath);
  if (stats.isSymbolicLink()) {
    throw new SandboxViolationError(`Protected path cannot be a symlink: ${targetPath}`);
  }
  const isDirectory = stats.isDirectory();
  if (!isDirectory && !stats.isFile()) {
    throw new SandboxViolationError(
      `Protected path must be a regular file or directory (refusing special file): ${targetPath}`,
    );
  }
  if (!isDirectory && !skipHardlinkCheck && stats.nlink > 1) {
    throw new SandboxViolationError(
      `Protected file has hard-link aliases (nlink=${stats.nlink}): ${targetPath}; refusing sandbox start`,
    );
  }
  let children: PathIdentitySnapshot[] | undefined;
  if (isDirectory && recursive) {
    const names = readdirSync(targetPath).sort();
    const isGitObjectsDir =
      skipGitObjectDirs &&
      path.basename(targetPath) === "objects" &&
      isGitMetadataDirParent(path.dirname(targetPath));

    children = names.map((name) => {
      const childPath = path.join(targetPath, name);
      if (isGitObjectsDir && (name === "pack" || HEX_OBJECT_DIR_RE.test(name))) {
        // Still recurse to reject symlinks inside `objects/pack` and `objects/<2-hex>`,
        // skipping ONLY `nlink > 1` hard-link rejection so `git clone --local` works.
        return captureProtectedPathIdentity(childPath, {
          recursive: true,
          skipGitObjectDirs: false,
          skipHardlinkCheck: true,
        });
      }
      return captureProtectedPathIdentity(childPath, {
        recursive: true,
        skipGitObjectDirs,
        skipHardlinkCheck,
      });
    });
  }
  return {
    path: targetPath,
    dev: Number(stats.dev),
    ino: Number(stats.ino),
    isDirectory,
    nlink: Number(stats.nlink),
    ...(children !== undefined ? { children } : {}),
    ...(skipGitObjectDirs ? { skipGitObjectDirs: true } : {}),
    ...(skipHardlinkCheck ? { skipHardlinkCheck: true } : {}),
  };
}

function snapshotsMatch(expected: PathIdentitySnapshot, actual: PathIdentitySnapshot): boolean {
  if (
    actual.path !== expected.path ||
    actual.dev !== expected.dev ||
    actual.ino !== expected.ino ||
    actual.isDirectory !== expected.isDirectory ||
    actual.nlink !== expected.nlink
  ) {
    return false;
  }
  if (expected.children === undefined && actual.children === undefined) return true;
  if (expected.children === undefined || actual.children === undefined) return false;
  if (expected.children.length !== actual.children.length) return false;
  for (let i = 0; i < expected.children.length; i += 1) {
    if (!snapshotsMatch(expected.children[i]!, actual.children[i]!)) return false;
  }
  return true;
}

export function revalidateProtectedPathIdentity(snapshot: PathIdentitySnapshot): void {
  const current = captureProtectedPathIdentity(snapshot.path, {
    recursive: snapshot.children !== undefined,
    skipGitObjectDirs: snapshot.skipGitObjectDirs,
    skipHardlinkCheck: snapshot.skipHardlinkCheck,
  });
  if (!snapshotsMatch(snapshot, current)) {
    throw new SandboxViolationError(`Protected path identity changed before sandbox launch: ${snapshot.path}`);
  }
}

function resolveRealPath(target: string): string | undefined {
  try {
    return realpathSync(target);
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

const SAFE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMPDIR",
  "TZ",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "NVM_DIR",
  "GOPATH",
  "VIRTUAL_ENV",
];

function sanitizedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const clean: Record<string, string> = {
    HOME: baseEnv.HOME ?? os.homedir(),
    PATH: baseEnv.PATH ?? "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: baseEnv.LANG ?? "C.UTF-8",
    TERM: baseEnv.TERM ?? "dumb",
    TMPDIR: "/tmp",
    GIT_TERMINAL_PROMPT: "0",
  };
  for (const key of SAFE_ENV_KEYS) {
    const value = baseEnv[key];
    if (typeof value === "string" && value.length > 0 && !(key in clean)) {
      clean[key] = value;
    }
  }
  return clean;
}

interface BuiltBubblewrapCommand {
  realProjectRoot: string;
  args: string[];
  protectedSnapshots: PathIdentitySnapshot[];
  maskedDirs: string[];
  maskedFiles: string[];
  maskedSymlinks: MaskedSymlinkRecord[];
}

function computeArgvBytes(args: readonly string[]): number {
  let bytes = 0;
  for (const arg of args) {
    bytes += Buffer.byteLength(arg, "utf8") + 1;
  }
  return bytes;
}

function assertBwrapArgvLimits(args: readonly string[]): void {
  if (args.length > MAX_BWRAP_ARGS) {
    throw new SandboxViolationError(
      `Refusing sandbox launch: ${args.length} bwrap arguments exceed bubblewrap's maximum (${MAX_BWRAP_ARGS})`,
    );
  }
  const argvBytes = computeArgvBytes(args);
  if (argvBytes > MAX_BWRAP_ARGV_BYTES) {
    throw new SandboxViolationError(
      `Refusing sandbox launch: bwrap argv size (${argvBytes} bytes) exceeds safe limit (${MAX_BWRAP_ARGV_BYTES} bytes)`,
    );
  }
}

/**
 * Filter out any sensitive-path masks that disappeared immediately before `spawn`, fail closed
 * if any masked path changed type (e.g. replaced with a symlink or directory), fail closed if
 * any workspace sensitive file gained hard-link aliases (`nlink > 1`), and fail closed if any
 * masked sensitive symlink was retargeted between scan and launch.
 */
function finalizePreSpawnArgs(
  args: readonly string[],
  realProjectRoot: string,
  maskedDirs: readonly string[],
  maskedFiles: readonly string[],
  maskedSymlinks: readonly MaskedSymlinkRecord[],
): string[] {
  for (const { linkPath, expectedTarget } of maskedSymlinks) {
    let stats;
    try {
      stats = lstatSync(linkPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      throw new SandboxViolationError(
        `Cannot verify masked sensitive symlink before launch (${linkPath}): ${code ?? String(error)}`,
      );
    }
    if (!stats.isSymbolicLink()) {
      throw new SandboxViolationError(`Masked sensitive symlink changed type before sandbox launch: ${linkPath}`);
    }
    const currentTarget = resolveRealPath(linkPath);
    if (currentTarget !== expectedTarget) {
      throw new SandboxViolationError(
        `Masked sensitive symlink was retargeted before sandbox launch: ${linkPath}`,
      );
    }
  }

  const droppedDirs = new Set<string>();
  for (const dir of maskedDirs) {
    try {
      const stats = lstatSync(dir);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new SandboxViolationError(
          `Masked sensitive directory changed type before sandbox launch: ${dir}`,
        );
      }
    } catch (error) {
      if (error instanceof SandboxViolationError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        droppedDirs.add(dir);
      } else {
        throw new SandboxViolationError(
          `Cannot verify masked sensitive directory before launch (${dir}): ${code ?? String(error)}`,
        );
      }
    }
  }

  const droppedFiles = new Set<string>();
  for (const file of maskedFiles) {
    try {
      const stats = lstatSync(file);
      if (stats.isSymbolicLink() || !stats.isFile()) {
        throw new SandboxViolationError(
          `Masked sensitive file changed type before sandbox launch: ${file}`,
        );
      }
      if (isPathInside(realProjectRoot, file) && stats.nlink > 1) {
        throw new SandboxViolationError(
          `Sensitive file has hard-link aliases (nlink=${stats.nlink}) before sandbox launch: ${file}`,
        );
      }
    } catch (error) {
      if (error instanceof SandboxViolationError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        droppedFiles.add(file);
      } else {
        throw new SandboxViolationError(
          `Cannot verify masked sensitive file before launch (${file}): ${code ?? String(error)}`,
        );
      }
    }
  }

  if (droppedDirs.size === 0 && droppedFiles.size === 0) {
    return [...args];
  }

  const filtered: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--") {
      filtered.push(...args.slice(i));
      break;
    }
    if (args[i] === "--tmpfs" && i + 1 < args.length && droppedDirs.has(args[i + 1]!)) {
      i += 1;
      continue;
    }
    if (
      args[i] === "--ro-bind" &&
      i + 2 < args.length &&
      args[i + 1] === "/dev/null" &&
      droppedFiles.has(args[i + 2]!)
    ) {
      i += 2;
      continue;
    }
    filtered.push(args[i]!);
  }
  return filtered;
}

/**
 * Kernel-enforced Linux process sandbox using `bubblewrap` (`bwrap`).
 *
 * Guarantees (and intentional scope):
 * - `/` is mounted read-only; no host binaries, system configs, or sibling projects can be mutated.
 * - `--unshare-pid` + `--die-with-parent` isolates PIDs so no background process can outlive the
 *   command or inspect host PIDs.
 * - `read-only` mode keeps even the workspace read-only at the VFS layer.
 * - `workspace-write` mode consumes the single `resolveGitProtection` profile shared with
 *   `GuardedToolPolicy` and `WorktreeManager`:
 *   - Whole git metadata (`.git` in regular repos, plus common/worktree git dirs and `.git` pointer
 *     file in linked worktrees) is mounted read-only inside the sandbox, so nothing invisible to
 *     `git status` can be planted.
 *   - Protected paths that already exist at launch (existing `core.hooksPath` directories resolved
 *     through config includes, existing included config files, existing `core.attributesFile`,
 *     existing `.gitattributes` when filter/diff/merge drivers are configured, existing `.husky`,
 *     `.gitmodules`, `.context-agent`, and nested `.gitmodules`/`.husky`) are recursively
 *     identity-checked (rejecting symlinks everywhere including `.git/objects/pack` and
 *     `.git/objects/<2-hex>`, and rejecting hardlinks outside git object dirs) and mounted read-only,
 *     with existing intermediate parent directories pinned via `--bind`.
 *   - The sandbox does NOT try to block or undo creation of new workspace-visible files at absent
 *     paths (no host placeholders, no post-command host deletion/quarantine/chmod/rewriting). A
 *     command with `workspace-write` can already change build scripts, package manifests, and tests
 *     that the user will later run on the host; a newly created `.husky/`, `.gitmodules`, or
 *     `.gitattributes` in the working tree is the same class of change, visible in `git status` and
 *     in review, and mechanisms that tried to block or undo it created worse failure modes
 *     (including destroying legitimate user files). Meanwhile, git metadata is read-only so nothing
 *     invisible to `git status` can be planted; existing protected paths are mounted read-only; the
 *     product's own host-side git never executes hooks, filters, diff, or merge drivers; landing a
 *     worktree run's patch refuses protected paths; and secrets matched by the shared sensitive-path
 *     definition are masked.
 * - Network namespace is unshared by default (`--unshare-net`).
 * - Sensitive credential paths are derived from the exact same `evaluateWorkspacePathSensitivity`
 *   classifier used by host `read`/`grep`/`ls`/`find`, located via an unbounded fail-closed walk,
 *   and masked with empty tmpfs or `/dev/null`.
 */
export class BubblewrapSandbox {
  readonly projectRoot: string;
  readonly mode: SandboxAccessMode;
  readonly networkEnabled: boolean;
  readonly executable: string;
  readonly #maskedDirectories: string[];
  readonly #maskedFiles: string[];
  readonly #extraWritablePaths: string[];
  readonly #gitWorktree?: TrustedGitWorktree;
  readonly #maxSecretScanMs?: number;
  readonly #maxSecretMaskPaths: number;

  constructor(options: BubblewrapSandboxOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.mode = options.mode;
    this.networkEnabled = options.networkEnabled ?? false;
    this.executable = options.executable ?? process.env.CONTEXT_AGENT_BWRAP_BINARY ?? "bwrap";
    this.#maskedDirectories = [...(options.maskedDirectories ?? [])];
    this.#maskedFiles = [...(options.maskedFiles ?? [])];
    this.#extraWritablePaths = [...(options.extraWritablePaths ?? [])];
    this.#gitWorktree = options.gitWorktree
      ? {
          commonGitDir: options.gitWorktree.commonGitDir,
          worktreeGitDir: options.gitWorktree.worktreeGitDir,
        }
      : undefined;
    this.#maxSecretScanMs = options.maxSecretScanMs;
    this.#maxSecretMaskPaths = Math.max(1, options.maxSecretMaskPaths ?? DEFAULT_MAX_SECRET_MASK_PATHS);
  }

  get gitWorktree(): TrustedGitWorktree | undefined {
    return this.#gitWorktree
      ? {
          commonGitDir: this.#gitWorktree.commonGitDir,
          worktreeGitDir: this.#gitWorktree.worktreeGitDir,
        }
      : undefined;
  }

  ensureAvailable(): BubblewrapProbeResult {
    const probe = probeBubblewrap(this.executable);
    if (!probe.available) {
      throw new SandboxUnavailableError(
        `Bubblewrap kernel sandbox is unavailable (${probe.reason ?? "unknown"}). Install bwrap or pass --no-sandbox explicitly.`,
      );
    }
    return probe;
  }

  /** Construct validated `bwrap` CLI arguments and inode snapshots. */
  buildCommandArgs(command: readonly string[], cwd = this.projectRoot): BuiltBubblewrapCommand {
    const realProjectRoot = resolveRealPath(this.projectRoot) ?? this.projectRoot;
    const rawCwd = path.resolve(this.projectRoot, cwd);
    const realCwd = resolveRealPath(rawCwd);
    if (!realCwd || !isPathInside(realProjectRoot, realCwd)) {
      throw new SandboxViolationError(`Sandbox working directory must stay inside workspace: ${rawCwd}`);
    }

    // Fail fast on a symlinked root `.git` before running any scan or git inspection (S-5a).
    const rootDotGit = path.join(realProjectRoot, ".git");
    try {
      if (lstatSync(rootDotGit).isSymbolicLink()) {
        throw new SandboxViolationError(
          `Workspace root '.git' cannot be a symlink ('${rootDotGit}'); refusing sandbox launch`,
        );
      }
    } catch (error) {
      if (error instanceof SandboxViolationError) throw error;
    }

    // Unbounded, single-pass, fail-closed walk for sensitive paths (including bounded `.git/`
    // scan skipping `objects/`) plus workspace `.git` / `.gitattributes` / `.gitmodules` / `.husky`
    // entries shared with `resolveGitProtection`.
    let workspaceScan;
    try {
      workspaceScan = collectWorkspaceSensitivePaths(realProjectRoot, {
        maxScanMs: this.#maxSecretScanMs ?? DEFAULT_MAX_SECRET_SCAN_MS,
        collectGitAttributes: this.mode === "workspace-write",
        collectNestedGitProtected: this.mode === "workspace-write",
        collectGitEntries: true,
      });
    } catch (error) {
      if (error instanceof SensitivePathScanError) {
        throw new SandboxViolationError(error.message);
      }
      throw new SandboxViolationError(
        `Workspace sensitive-path scan failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let gitProtection;
    try {
      gitProtection = resolveGitProtection(realProjectRoot, {
        gitWorktree: this.#gitWorktree,
        workspaceEntries: {
          gitEntries: workspaceScan.gitEntries,
          nestedProtectedPaths: workspaceScan.nestedProtectedPaths,
          gitAttributesFiles: workspaceScan.gitAttributesFiles,
        },
      });
    } catch (error) {
      throw new SandboxViolationError(
        `Failed to resolve git write protections: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    if (gitProtection.rootDotGitIsSymlink) {
      throw new SandboxViolationError(
        `Workspace root '.git' cannot be a symlink ('${rootDotGit}'); refusing sandbox launch`,
      );
    }

    if (this.mode === "workspace-write" && gitProtection.hooksPathCoversWorkspaceRoot) {
      throw new SandboxViolationError(
        `Configured git core.hooksPath covers workspace root '${realProjectRoot}'; refusing workspace-write sandbox launch`,
      );
    }

    const args: string[] = [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--unshare-pid",
      "--die-with-parent",
      "--new-session",
    ];

    if (!this.networkEnabled) {
      args.push("--unshare-net");
    }

    const protectedSnapshots: PathIdentitySnapshot[] = [];
    const validatedPaths = new Map<string, PathIdentitySnapshot>();
    const recordProtected = (
      targetPath: string,
      options: { recursive: boolean; skipGitObjectDirs?: boolean },
    ): PathIdentitySnapshot | undefined => {
      if (!pathExistsNoFollow(targetPath)) return undefined;
      const key = `${options.recursive ? "R" : "S"}:${options.skipGitObjectDirs ? "G" : "F"}:${targetPath}`;
      const existing = validatedPaths.get(key);
      if (existing) return existing;
      const snapshot = captureProtectedPathIdentity(targetPath, options);
      validatedPaths.set(key, snapshot);
      protectedSnapshots.push(snapshot);
      return snapshot;
    };

    // Fail closed if any sensitive regular file inside the workspace has hard-link aliases (`nlink > 1`),
    // because bind-mounting `/dev/null` masks only the sensitive dentry, not a hard-linked alias inode.
    if (workspaceScan.hardlinkedSensitiveFiles.length > 0) {
      const first = workspaceScan.hardlinkedSensitiveFiles[0]!;
      throw new SandboxViolationError(
        `Sensitive file has hard-link aliases (nlink=${first.nlink}): ${first.path}; refusing sandbox start`,
      );
    }

    // `--tmpfs /tmp` above replaces the host /tmp, so anything the sandbox must see has to be bound back
    // explicitly; relying on `--ro-bind / /` silently hides a workspace or repository that lives under /tmp.
    if (this.mode === "read-only") {
      for (const metaDir of gitProtection.gitMetadataDirs) {
        if (!isPathInside(realProjectRoot, metaDir)) {
          try {
            if (lstatSync(metaDir).isDirectory()) {
              args.push("--ro-bind", metaDir, metaDir);
            }
          } catch {
            // Skip absent/inaccessible outside git metadata dir.
          }
        }
      }
      args.push("--ro-bind", realProjectRoot, realProjectRoot);
    }

    if (this.mode === "workspace-write") {
      args.push("--bind", realProjectRoot, realProjectRoot);

      const resolvedExtraWritable: string[] = [];
      for (const extra of this.#extraWritablePaths) {
        const resolved = resolveRealPath(path.resolve(extra)) ?? path.resolve(extra);
        try {
          const st = lstatSync(resolved);
          if (st.isDirectory() || st.isFile()) {
            args.push("--bind", resolved, resolved);
            resolvedExtraWritable.push(resolved);
          }
        } catch {
          // Absent extra writable path; skip.
        }
      }

      // Layer read-only mounts for outside and root-level git metadata dirs/files directly.
      // Nested in-workspace `.git` dirs/files (depth > 1) are added to `workspaceTargets` below so
      // every intermediate parent directory (`nested/`, `sub/`) is identity-checked and pinned via `--bind`.
      const mountedTopLevelMetaDirs: string[] = [];
      const mountedTopLevelMetaFiles = new Set<string>();
      const workspaceTargets = new Map<string, { recursive: boolean; skipGitObjectDirs: boolean }>();
      const addWorkspaceTarget = (targetPath: string, opts: { recursive: boolean; skipGitObjectDirs: boolean }): void => {
        const existing = workspaceTargets.get(targetPath);
        if (!existing) {
          workspaceTargets.set(targetPath, opts);
        } else {
          workspaceTargets.set(targetPath, {
            recursive: existing.recursive || opts.recursive,
            skipGitObjectDirs: existing.skipGitObjectDirs || opts.skipGitObjectDirs,
          });
        }
      };

      for (const metaDir of gitProtection.gitMetadataDirs) {
        if (!pathExistsNoFollow(metaDir)) continue;
        if (!isPathInside(realProjectRoot, metaDir) || path.dirname(metaDir) === realProjectRoot) {
          recordProtected(metaDir, { recursive: true, skipGitObjectDirs: true });
          args.push("--ro-bind", metaDir, metaDir);
          mountedTopLevelMetaDirs.push(metaDir);
        } else {
          addWorkspaceTarget(metaDir, { recursive: true, skipGitObjectDirs: true });
        }
      }
      for (const metaFile of gitProtection.gitMetadataFiles) {
        if (!pathExistsNoFollow(metaFile)) continue;
        if (!isPathInside(realProjectRoot, metaFile) || path.dirname(metaFile) === realProjectRoot) {
          recordProtected(metaFile, { recursive: false });
          args.push("--ro-bind", metaFile, metaFile);
          mountedTopLevelMetaFiles.add(metaFile);
        } else {
          addWorkspaceTarget(metaFile, { recursive: false, skipGitObjectDirs: false });
        }
      }

      // Build unified in-workspace protected target set from `resolveGitProtection` + existing
      // `.git` entries (submodule gitfiles, nested repos), `.gitattributes`, and nested `.gitmodules`/`.husky`.
      for (const item of gitProtection.workspaceProtectedPaths) {
        addWorkspaceTarget(item.path, { recursive: true, skipGitObjectDirs: false });
      }
      if (gitProtection.hasConfiguredDrivers) {
        for (const attrFile of workspaceScan.gitAttributesFiles) {
          addWorkspaceTarget(attrFile, { recursive: false, skipGitObjectDirs: false });
        }
      }
      for (const nested of workspaceScan.nestedProtectedPaths) {
        addWorkspaceTarget(nested.path, { recursive: nested.kind === "dir", skipGitObjectDirs: false });
      }
      for (const gitEntry of workspaceScan.gitEntries) {
        addWorkspaceTarget(gitEntry.path, {
          recursive: gitEntry.kind === "dir",
          skipGitObjectDirs: gitEntry.kind === "dir",
        });
      }

      // Also protect any outside `hooksPaths` / `includedConfigFiles` / `attributesFiles` that
      // happen to live inside an `extraWritablePaths` bind.
      const extraProtectedOutside = new Set<string>();
      for (const extraRoot of resolvedExtraWritable) {
        for (const p of [...gitProtection.hooksPaths, ...gitProtection.includedConfigFiles, ...gitProtection.attributesFiles]) {
          if (isPathInside(extraRoot, p) && !isPathInside(realProjectRoot, p)) {
            extraProtectedOutside.add(p);
          }
        }
      }

      const pinnedAncestors = new Set<string>();
      const existingRoBinds = new Set<string>();

      // Process targets shallow-to-deep so existing parent protected dirs subsume children inside them.
      const sortedTargets = [...workspaceTargets.keys()].sort(
        (a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b),
      );

      for (const targetPath of sortedTargets) {
        if (!isPathInside(realProjectRoot, targetPath) || targetPath === realProjectRoot) continue;
        if (mountedTopLevelMetaDirs.some((metaDir) => isPathInside(metaDir, targetPath))) continue;
        if (mountedTopLevelMetaFiles.has(targetPath)) continue;
        if ([...existingRoBinds].some((ro) => ro !== targetPath && isPathInside(ro, targetPath))) continue;

        const rel = path.relative(realProjectRoot, targetPath);
        const parts = rel.split(path.sep).filter(Boolean);
        let current = realProjectRoot;
        let ancestorAbsent = false;
        const candidateAncestors: string[] = [];

        for (let i = 0; i < parts.length - 1; i += 1) {
          current = path.join(current, parts[i]!);
          let ancStats;
          try {
            ancStats = lstatSync(current);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "ENOENT") {
              // Absent ancestor: leave absent on host.
              ancestorAbsent = true;
              break;
            }
            throw new SandboxViolationError(
              `Cannot inspect ancestor '${current}' of protected path '${targetPath}': ${code ?? String(error)}`,
            );
          }
          if (ancStats.isSymbolicLink()) {
            throw new SandboxViolationError(
              `Ancestor '${current}' of protected path '${targetPath}' cannot be a symlink`,
            );
          }
          if (!ancStats.isDirectory()) {
            throw new SandboxViolationError(
              `Ancestor '${current}' of protected path '${targetPath}' is not a directory`,
            );
          }
          candidateAncestors.push(current);
        }

        if (ancestorAbsent) continue;

        // Protected paths that do NOT exist at launch are left absent on the host.
        if (!pathExistsNoFollow(targetPath)) continue;

        for (const anc of candidateAncestors) {
          pinnedAncestors.add(anc);
        }
        const targetOpts = workspaceTargets.get(targetPath)!;
        recordProtected(targetPath, targetOpts);
        existingRoBinds.add(targetPath);
      }

      // Pin existing intermediate parent directories (`--bind anc anc`) BEFORE layering read-only
      // overlays so a hostile sandbox cannot bypass a nested read-only mount via `mv parent parent_old`.
      const sortedPinned = [...pinnedAncestors]
        .filter(
          (anc) =>
            !existingRoBinds.has(anc) &&
            ![...existingRoBinds].some((ro) => isPathInside(ro, anc)),
        )
        .sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b));
      for (const anc of sortedPinned) {
        args.push("--bind", anc, anc);
      }

      const sortedRoBinds = [...existingRoBinds].sort(
        (a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b),
      );
      for (const target of sortedRoBinds) {
        args.push("--ro-bind", target, target);
      }

      for (const outsideTarget of extraProtectedOutside) {
        if (pathExistsNoFollow(outsideTarget)) {
          recordProtected(outsideTarget, { recursive: true });
          args.push("--ro-bind", outsideTarget, outsideTarget);
        } else {
          throw new SandboxViolationError(
            `Absent git-protected path '${outsideTarget}' lies inside extraWritablePaths; refusing sandbox launch`,
          );
        }
      }
    }

    // Mask host credential directories and workspace sensitive paths
    // (derived from the exact same `evaluateWorkspacePathSensitivity` classifier used by host file tools)
    // in both read-only and workspace-write modes.
    const home = os.homedir();
    const rawDirsToMask = new Set<string>([
      ...DEFAULT_SENSITIVE_HOME_DIRS.map((rel) => path.join(home, rel)),
      ...this.#maskedDirectories.map((dir) => resolveRealPath(path.resolve(dir)) ?? path.resolve(dir)),
      ...workspaceScan.directories,
    ]);
    const sortedDirsToMask = [...rawDirsToMask]
      .map((dir) => resolveRealPath(dir) ?? dir)
      .sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.localeCompare(b));

    const appliedMaskedDirs: string[] = [];
    for (const canonicalDir of sortedDirsToMask) {
      if (canonicalDir === realProjectRoot || isPathInside(canonicalDir, realProjectRoot)) continue;
      if (appliedMaskedDirs.some((parent) => isPathInside(parent, canonicalDir))) continue;
      try {
        const stats = lstatSync(canonicalDir);
        if (stats.isDirectory()) {
          args.push("--tmpfs", canonicalDir);
          appliedMaskedDirs.push(canonicalDir);
        }
      } catch {
        // Directory does not exist; nothing to mask.
      }
    }

    const rawFilesToMask = new Set<string>([
      ...DEFAULT_SENSITIVE_HOME_FILES.map((rel) => path.join(home, rel)),
      ...workspaceScan.files,
      ...this.#maskedFiles.map((file) => resolveRealPath(path.resolve(file)) ?? path.resolve(file)),
    ]);
    // Also cover any `~/.cargo/credentials*` variant when `~/.cargo` exists.
    const cargoDir = path.join(home, ".cargo");
    try {
      if (lstatSync(cargoDir).isDirectory()) {
        for (const entry of readdirSync(cargoDir, { withFileTypes: true })) {
          if (entry.name.startsWith("credentials")) {
            rawFilesToMask.add(path.join(cargoDir, entry.name));
          }
        }
      }
    } catch {
      // ~/.cargo absent or unreadable; ignore.
    }
    const appliedMaskedFiles: string[] = [];
    for (const file of rawFilesToMask) {
      const canonicalFile = resolveRealPath(file);
      if (!canonicalFile) continue;
      if (appliedMaskedDirs.some((maskedDir) => isPathInside(maskedDir, canonicalFile))) continue;
      try {
        const stats = lstatSync(canonicalFile);
        if (stats.isFile()) {
          args.push("--ro-bind", "/dev/null", canonicalFile);
          appliedMaskedFiles.push(canonicalFile);
        }
      } catch {
        // File does not exist; nothing to mask.
      }
    }

    const totalMasks = appliedMaskedDirs.length + appliedMaskedFiles.length;
    if (totalMasks > this.#maxSecretMaskPaths) {
      throw new SandboxViolationError(
        `Refusing sandbox launch: ${totalMasks} sensitive paths require masking, exceeding limit (${this.#maxSecretMaskPaths})`,
      );
    }

    args.push("--chdir", realCwd, "--", ...command);
    assertBwrapArgvLimits(args);

    return {
      realProjectRoot,
      args,
      protectedSnapshots,
      maskedDirs: appliedMaskedDirs,
      maskedFiles: appliedMaskedFiles,
      maskedSymlinks: workspaceScan.maskedSymlinks,
    };
  }

  exec(command: readonly string[], options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error("Sandboxed command aborted"));
        return;
      }

      let built: BuiltBubblewrapCommand;
      let spawnArgs: string[];
      let useInfoFd = false;
      try {
        built = this.buildCommandArgs(command, options.cwd);
        for (const snapshot of built.protectedSnapshots) {
          revalidateProtectedPathIdentity(snapshot);
        }
        const finalArgs = finalizePreSpawnArgs(
          built.args,
          built.realProjectRoot,
          built.maskedDirs,
          built.maskedFiles,
          built.maskedSymlinks,
        );
        const sepIdx = finalArgs.indexOf("--");
        useInfoFd = sepIdx >= 0;
        spawnArgs = useInfoFd
          ? [...finalArgs.slice(0, sepIdx), "--info-fd", "3", ...finalArgs.slice(sepIdx)]
          : finalArgs;
        assertBwrapArgvLimits(spawnArgs);
      } catch (error) {
        reject(error);
        return;
      }

      let child;
      try {
        child = spawn(this.executable, spawnArgs, {
          // Run outer bwrap as its own process-group leader (`detached: true`) and capture the
          // inner PID-namespace init PID via `--info-fd 3`. Killing only outer bwrap during
          // bwrap's startup window can leave inner bwrap reparented to a subreaper (holding
          // stdout/stderr open and leaking `setsid`-detached grandchildren). Sending SIGKILL to
          // `-child.pid` kills outer+inner atomically before `setsid()`, and killing `innerPid`
          // kills PID 1 of the unshared PID namespace after `setsid()`, terminating the whole tree.
          detached: true,
          stdio: useInfoFd
            ? [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe", "pipe"]
            : [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
          env: sanitizedChildEnv(options.env),
          windowsHide: true,
        });
      } catch (error) {
        reject(
          new SandboxUnavailableError(
            `Failed to execute bwrap: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          ),
        );
        return;
      }

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let killed = false;
      let exited = false;
      let innerPid: number | undefined;
      let timer: NodeJS.Timeout | undefined;

      const killPidBestEffort = (pid: number): void => {
        if (exited) return;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ESRCH / already exited
        }
      };

      const killChild = (): void => {
        killed = true;
        if (exited) {
          // Outer bwrap has already emitted `exit` (after its PID-namespace init exited);
          // never send signals to potentially recycled PIDs. Close stdio handles so timeout
          // or abort settles promptly even if an inherited fd lingered.
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.stdin?.destroy();
          infoStream?.destroy();
          return;
        }
        if (child.pid !== undefined) {
          killPidBestEffort(-child.pid);
          killPidBestEffort(child.pid);
        }
        if (innerPid !== undefined) {
          killPidBestEffort(innerPid);
        }
      };

      const infoStream = useInfoFd ? (child.stdio[3] as Readable | null | undefined) : undefined;
      if (infoStream) {
        let infoRaw = "";
        const parseInfoPid = (): void => {
          if (innerPid !== undefined || !infoRaw) return;
          try {
            const parsed = JSON.parse(infoRaw) as { "child-pid"?: unknown };
            const pid = parsed["child-pid"];
            if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
              innerPid = pid;
              if (killed && !exited) {
                killPidBestEffort(innerPid);
              }
            }
          } catch {
            // Wait for remaining bytes on fd 3.
          }
        };
        infoStream.on("data", (chunk: Buffer) => {
          if (innerPid === undefined && infoRaw.length < 4096) {
            infoRaw += chunk.toString("utf8");
            parseInfoPid();
          }
        });
        infoStream.on("end", parseInfoPid);
        infoStream.on("error", () => {});
      }

      options.signal?.addEventListener("abort", killChild, { once: true });
      if (options.timeoutMs && options.timeoutMs > 0) {
        timer = setTimeout(() => {
          timedOut = true;
          killChild();
        }, options.timeoutMs);
        timer.unref?.();
      }

      child.stdout?.on("data", (chunk: Buffer) => {
        stdout.push(chunk);
        options.onData?.(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr.push(chunk);
        options.onData?.(chunk);
      });
      const cleanup = (): void => {
        if (timer) clearTimeout(timer);
        options.signal?.removeEventListener("abort", killChild);
        infoStream?.destroy();
      };
      child.on("exit", () => {
        exited = true;
      });
      child.on("error", (error) => {
        exited = true;
        cleanup();
        reject(new SandboxUnavailableError(`Failed to execute bwrap: ${error.message}`, { cause: error }));
      });
      child.on("close", (exitCode) => {
        exited = true;
        cleanup();
        if (options.signal?.aborted) {
          reject(new Error("Sandboxed command aborted"));
          return;
        }
        if (timedOut) {
          reject(new Error(`Sandboxed command timed out after ${options.timeoutMs}ms`));
          return;
        }
        resolve({
          exitCode,
          stdout: Buffer.concat(stdout),
          stderr: Buffer.concat(stderr),
        });
      });
      if (options.input !== undefined) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.input);
      }
    });
  }

  execBash(script: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return this.exec(["bash", "-lc", script], options);
  }
}
