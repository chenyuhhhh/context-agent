import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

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
  /** Additional writable directories (e.g. an isolated git worktree's gitdir metadata directory). */
  extraWritablePaths?: readonly string[];
}

const DEFAULT_SENSITIVE_HOME_DIRS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".kube",
  ".docker",
  ".pi",
  ".config/gh",
  ".config/gcloud",
  ".config/context-agent",
  ".local/share/context-agent",
];

const DEFAULT_SENSITIVE_HOME_FILES = [
  ".netrc",
  ".npmrc",
  ".pypirc",
  ".git-credentials",
];

const PROTECTED_WORKSPACE_SUBPATHS = [
  ".git/hooks",
  ".git/config",
  ".git/info",
  ".gitmodules",
  ".context-agent",
  ".husky",
];

const ENV_SECRET_FILE = /^\.env(?:\.(?!example$|sample$|template$).+)?$/i;

/**
 * Probe whether Linux `bwrap` (bubblewrap) is installed and permitted to create mount + network namespaces.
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
    ["--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--unshare-net", "--die-with-parent", "--", "true"],
    { encoding: "utf8", timeout: 5_000 },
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

/**
 * Capture inode identity of security-sensitive hook/config paths without following symlinks.
 *
 * Mirrors grok-build's `hook_write_deny`:
 * - Protected targets must not be symlinks (which could be retargeted outside the read-only bind).
 * - Protected regular files must have `nlink === 1` so no writable hard-link alias exists inside the workspace.
 */
export function captureProtectedPathIdentity(targetPath: string): PathIdentitySnapshot {
  const stats = lstatSync(targetPath);
  if (stats.isSymbolicLink()) {
    throw new SandboxViolationError(`Protected path cannot be a symlink: ${targetPath}`);
  }
  const isDirectory = stats.isDirectory();
  if (!isDirectory && stats.nlink > 1) {
    throw new SandboxViolationError(
      `Protected file has hard-link aliases (nlink=${stats.nlink}): ${targetPath}; refusing sandbox start`,
    );
  }
  return {
    path: targetPath,
    dev: Number(stats.dev),
    ino: Number(stats.ino),
    isDirectory,
    nlink: Number(stats.nlink),
  };
}

export function revalidateProtectedPathIdentity(snapshot: PathIdentitySnapshot): void {
  const current = captureProtectedPathIdentity(snapshot.path);
  if (
    current.dev !== snapshot.dev ||
    current.ino !== snapshot.ino ||
    current.isDirectory !== snapshot.isDirectory ||
    current.nlink !== snapshot.nlink
  ) {
    throw new SandboxViolationError(`Protected path identity changed before sandbox launch: ${snapshot.path}`);
  }
}

/**
 * Resolve `.git` worktree pointer metadata when `projectRoot/.git` is a gitfile (`gitdir: ...`),
 * returning the linked worktree gitdir and common gitdir so commit/diff operations work while
 * common `hooks/` and `config` remain kernel write-protected.
 */
function resolveGitWorktreeMetadata(projectRoot: string): {
  gitPointerFile?: string;
  worktreeGitDir?: string;
  commonGitDir?: string;
} {
  const dotGit = path.join(projectRoot, ".git");
  if (!existsSync(dotGit)) return {};
  const stats = lstatSync(dotGit);
  if (stats.isDirectory()) return {};
  if (!stats.isFile()) return {};
  try {
    const raw = readFileSync(dotGit, "utf8").trim();
    const match = /^gitdir:\s*(.+)$/i.exec(raw);
    if (!match?.[1]) return { gitPointerFile: dotGit };
    const worktreeGitDir = path.resolve(projectRoot, match[1].trim());
    let commonGitDir = path.resolve(worktreeGitDir, "..", "..");
    const commonDirFile = path.join(worktreeGitDir, "commondir");
    if (existsSync(commonDirFile)) {
      const relCommon = readFileSync(commonDirFile, "utf8").trim();
      if (relCommon) commonGitDir = path.resolve(worktreeGitDir, relCommon);
    }
    return { gitPointerFile: dotGit, worktreeGitDir, commonGitDir };
  } catch {
    return { gitPointerFile: dotGit };
  }
}

function findWorkspaceEnvFiles(projectRoot: string): string[] {
  const masked: string[] = [];
  let entries;
  try {
    entries = readdirSync(projectRoot, { withFileTypes: true });
  } catch {
    return masked;
  }
  for (const entry of entries) {
    if ((entry.isFile() || entry.isSymbolicLink()) && ENV_SECRET_FILE.test(entry.name)) {
      masked.push(path.join(projectRoot, entry.name));
    }
  }
  return masked;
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

/**
 * Kernel-enforced Linux process sandbox using `bubblewrap` (`bwrap`).
 *
 * Guarantees:
 * - `/` is mounted read-only; no host binaries, system configs, or sibling projects can be mutated.
 * - `read-only` mode keeps even the workspace read-only at the VFS layer, letting Research subagents
 *   safely run `git`, `python3`, and shell pipelines with zero mutation risk.
 * - `workspace-write` mode binds only `projectRoot` read-write, then overlays read-only mounts onto
 *   `.git/hooks`, `.git/config`, `.git/info`, `.gitmodules`, `.husky`, and `.context-agent` after
 *   inode/hardlink validation so malicious repository content cannot plant persistence hooks.
 * - Network namespace is unshared by default (`--unshare-net`), blocking all child socket egress
 *   while keeping LLM API traffic and credentials strictly in the host Node.js process.
 * - Sensitive credential paths (`~/.ssh`, `~/.aws`, `~/.config/context-agent`, `.env`, etc.) are
 *   masked with empty tmpfs or `/dev/null`.
 */
export class BubblewrapSandbox {
  readonly projectRoot: string;
  readonly mode: SandboxAccessMode;
  readonly networkEnabled: boolean;
  readonly executable: string;
  readonly #maskedDirectories: string[];
  readonly #maskedFiles: string[];
  readonly #extraWritablePaths: string[];

  constructor(options: BubblewrapSandboxOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.mode = options.mode;
    this.networkEnabled = options.networkEnabled ?? false;
    this.executable = options.executable ?? process.env.CONTEXT_AGENT_BWRAP_BINARY ?? "bwrap";
    this.#maskedDirectories = [...(options.maskedDirectories ?? [])];
    this.#maskedFiles = [...(options.maskedFiles ?? [])];
    this.#extraWritablePaths = [...(options.extraWritablePaths ?? [])];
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

  /** Construct validated `bwrap` CLI arguments and pre-flight inode snapshots for one execution. */
  buildCommandArgs(command: readonly string[], cwd = this.projectRoot): {
    args: string[];
    protectedSnapshots: PathIdentitySnapshot[];
  } {
    const resolvedCwd = path.resolve(this.projectRoot, cwd);
    if (resolvedCwd !== this.projectRoot && !resolvedCwd.startsWith(`${this.projectRoot}${path.sep}`)) {
      throw new SandboxViolationError(`Sandbox working directory must stay inside workspace: ${resolvedCwd}`);
    }

    const args: string[] = [
      "--ro-bind", "/", "/",
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--die-with-parent",
      "--new-session",
    ];

    if (!this.networkEnabled) {
      args.push("--unshare-net");
    }

    const protectedSnapshots: PathIdentitySnapshot[] = [];

    if (this.mode === "workspace-write") {
      args.push("--bind", this.projectRoot, this.projectRoot);

      const worktreeMeta = resolveGitWorktreeMetadata(this.projectRoot);
      if (worktreeMeta.worktreeGitDir && existsSync(worktreeMeta.worktreeGitDir)) {
        args.push("--bind", worktreeMeta.worktreeGitDir, worktreeMeta.worktreeGitDir);
      }
      for (const extra of this.#extraWritablePaths) {
        const resolved = path.resolve(extra);
        if (existsSync(resolved)) args.push("--bind", resolved, resolved);
      }

      // Kernel write-deny on persistence & hook targets inside the writable workspace.
      const protectedCandidates = [
        ...PROTECTED_WORKSPACE_SUBPATHS.map((sub) => path.join(this.projectRoot, sub)),
        ...(worktreeMeta.gitPointerFile ? [worktreeMeta.gitPointerFile] : []),
        ...(worktreeMeta.commonGitDir
          ? [
              path.join(worktreeMeta.commonGitDir, "hooks"),
              path.join(worktreeMeta.commonGitDir, "config"),
              path.join(worktreeMeta.commonGitDir, "info"),
            ]
          : []),
      ];

      for (const candidate of protectedCandidates) {
        let exists = false;
        try {
          lstatSync(candidate);
          exists = true;
        } catch {
          exists = false;
        }
        if (!exists) continue;
        const snapshot = captureProtectedPathIdentity(candidate);
        protectedSnapshots.push(snapshot);
        args.push("--ro-bind", candidate, candidate);
      }
    }

    // Mask host credential directories and secret files in both read-only and workspace-write modes.
    const home = os.homedir();
    const dirsToMask = new Set<string>([
      ...DEFAULT_SENSITIVE_HOME_DIRS.map((rel) => path.join(home, rel)),
      ...this.#maskedDirectories.map((dir) => path.resolve(dir)),
    ]);
    for (const dir of dirsToMask) {
      if (dir === this.projectRoot || this.projectRoot.startsWith(`${dir}${path.sep}`)) continue;
      if (existsSync(dir)) {
        try {
          if (lstatSync(dir).isDirectory()) args.push("--tmpfs", dir);
        } catch {
          // Ignore transient disappearance.
        }
      }
    }

    const filesToMask = new Set<string>([
      ...DEFAULT_SENSITIVE_HOME_FILES.map((rel) => path.join(home, rel)),
      ...findWorkspaceEnvFiles(this.projectRoot),
      ...this.#maskedFiles.map((file) => path.resolve(file)),
    ]);
    for (const file of filesToMask) {
      try {
        const stats = lstatSync(file);
        if (stats.isFile() || stats.isSymbolicLink()) {
          args.push("--ro-bind", "/dev/null", file);
        }
      } catch {
        // File does not exist; nothing to mask.
      }
    }

    args.push("--chdir", resolvedCwd, "--", ...command);
    return { args, protectedSnapshots };
  }

  exec(command: readonly string[], options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return new Promise((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new Error("Sandboxed command aborted"));
        return;
      }
      let built: ReturnType<BubblewrapSandbox["buildCommandArgs"]>;
      try {
        built = this.buildCommandArgs(command, options.cwd);
        for (const snapshot of built.protectedSnapshots) {
          revalidateProtectedPathIdentity(snapshot);
        }
      } catch (error) {
        reject(error);
        return;
      }

      const child = spawn(this.executable, built.args, {
        stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        env: sanitizedChildEnv(options.env),
        windowsHide: true,
      });

      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let timedOut = false;
      let timer: NodeJS.Timeout | undefined;
      const killChild = (): void => {
        child.kill("SIGKILL");
      };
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
      };
      child.on("error", (error) => {
        cleanup();
        reject(new SandboxUnavailableError(`Failed to execute bwrap: ${error.message}`, { cause: error }));
      });
      child.on("close", (exitCode) => {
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
        child.stdin?.end(options.input);
      }
    });
  }

  execBash(script: string, options: SandboxExecOptions = {}): Promise<SandboxExecResult> {
    return this.exec(["bash", "-lc", script], options);
  }
}
