import { spawn, spawnSync } from "node:child_process";

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface GitConfigOverride {
  readonly key: string;
  readonly value: string;
}

export interface SafeGitOptions {
  /** Optional UTF-8 stdin payload to deliver to the git subprocess. */
  input?: string;
  /**
   * Automatically query effective git configuration and disable every configured filter, diff,
   * merge, difftool, and mergetool driver before running the requested git command.
   * Defaults to `true`. Only `git config` itself passes `false` to avoid recursion.
   */
  disableDrivers?: boolean;
  /** Additional environment variables to set after neutralizing dangerous git env overrides. */
  envOverrides?: NodeJS.ProcessEnv;
  /** Optional timeout in milliseconds (applied to synchronous calls). */
  timeoutMs?: number;
}

/**
 * Minimum supported git version required for `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
 * `GIT_CONFIG_VALUE_<n>` environment-based config neutralization (introduced in git 2.31.0).
 */
export const MIN_SAFE_GIT_VERSION = { major: 2, minor: 31 } as const;

/**
 * Baseline config overrides passed to EVERY host-side git invocation via `GIT_CONFIG_COUNT` /
 * `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` so repository config cannot execute hooks,
 * fsmonitor daemons, external diff commands, attributesFile drivers, alternate ref commands,
 * git proxies, ssh helpers, GPG/SSH signature verifiers, pagers, editors, credential helpers,
 * submodule recursion, ext:: protocol handlers, or background gc/maintenance.
 */
export const HARDENED_GIT_CONFIG_OVERRIDES: readonly GitConfigOverride[] = [
  { key: "apply.whitespace", value: "nowarn" },
  { key: "core.hooksPath", value: "/dev/null" },
  { key: "core.attributesFile", value: "/dev/null" },
  { key: "core.alternateRefsCommand", value: "" },
  { key: "core.gitProxy", value: "" },
  { key: "core.fsmonitor", value: "false" },
  { key: "core.sshCommand", value: "false" },
  { key: "core.pager", value: "cat" },
  { key: "core.editor", value: "false" },
  { key: "core.askPass", value: "" },
  { key: "core.quotePath", value: "true" },
  { key: "credential.helper", value: "" },
  { key: "diff.external", value: "" },
  { key: "diff.noprefix", value: "false" },
  { key: "diff.mnemonicPrefix", value: "false" },
  { key: "diff.srcPrefix", value: "a/" },
  { key: "diff.dstPrefix", value: "b/" },
  { key: "diff.renames", value: "true" },
  { key: "diff.relative", value: "false" },
  { key: "diff.submodule", value: "short" },
  { key: "diff.suppressBlankEmpty", value: "false" },
  { key: "diff.interHunkContext", value: "0" },
  { key: "color.diff", value: "never" },
  { key: "color.ui", value: "false" },
  { key: "log.showSignature", value: "false" },
  { key: "gpg.program", value: "false" },
  { key: "gpg.openpgp.program", value: "false" },
  { key: "gpg.x509.program", value: "false" },
  { key: "gpg.ssh.program", value: "false" },
  { key: "protocol.ext.allow", value: "never" },
  { key: "submodule.recurse", value: "false" },
  { key: "gc.auto", value: "0" },
  { key: "maintenance.auto", value: "false" },
];

/**
 * Explicit allow-list of global git flags permitted BEFORE the subcommand in `runSafeGit` /
 * `runSafeGitSync`. Empty by design: callers pass the working directory via the `cwd` parameter
 * rather than `-C`, and must never pass `-c`, `--config-env`, `--exec-path`, `--git-dir`,
 * `--work-tree`, `--namespace`, etc.
 */
export const ALLOWED_SAFE_GIT_GLOBAL_FLAGS: ReadonlySet<string> = new Set([]);

/**
 * Local-only git subcommands permitted through `safe-git`. Network-capable subcommands
 * (`clone`, `fetch`, `pull`, `push`, `ls-remote`, `remote`, `submodule`, `credential*`, etc.)
 * and arbitrary aliases/external commands are refused fail-closed.
 */
export const ALLOWED_SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "add",
  "apply",
  "checkout",
  "commit-tree",
  "config",
  "diff",
  "log",
  "ls-files",
  "reset",
  "rev-parse",
  "show",
  "status",
  "worktree",
  "write-tree",
]);

/**
 * Built-in git 3-way merge driver override used in place of any repo/user `merge.<name>.driver`.
 * Inherits `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` from `buildSafeGitEnv`
 * and avoids executing custom merge drivers while preserving clean 3-way text merges.
 */
const SAFE_BUILTIN_MERGE_DRIVER = "git merge-file %A %O %B";

const DRIVER_CONFIG_KEY_REGEX =
  "^((filter|diff|merge|difftool|mergetool)\\..+\\.(clean|smudge|process|textconv|command|driver|cmd|required)|credential\\..+\\.helper)$";

/**
 * Explicit allow-list of inherited `GIT_*` environment variables permitted to survive from
 * `process.env`. Empty by design: every inherited `GIT_*` variable (including `GIT_DIR`,
 * `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_COUNT`,
 * `GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, `GIT_CONFIG_PARAMETERS`, `GIT_EXEC_PATH`,
 * `GIT_EXTERNAL_DIFF`, `GIT_PROXY_COMMAND`, etc.) is stripped before applying hardened defaults
 * and our own `GIT_CONFIG_COUNT` overrides.
 */
export const ALLOWED_INHERITED_GIT_ENV_VARS: ReadonlySet<string> = new Set([]);

const GIT_CONFIG_ENV_OVERRIDE_RE = /^GIT_CONFIG_(?:COUNT|PARAMETERS|(?:KEY|VALUE)_\d+)$/i;

const verifiedGitPathCache = new Set<string>();

export function parseGitVersion(versionOutput: string): { major: number; minor: number; patch: number } | undefined {
  const match = /\bgit\s+version\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(versionOutput);
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: match[3] !== undefined ? Number(match[3]) : 0,
  };
}

export function assertSupportedGitVersion(versionOutput: string): void {
  const parsed = parseGitVersion(versionOutput);
  if (!parsed) {
    throw new Error(`Unable to determine installed git version from output: ${JSON.stringify(versionOutput.trim())}`);
  }
  if (
    parsed.major < MIN_SAFE_GIT_VERSION.major ||
    (parsed.major === MIN_SAFE_GIT_VERSION.major && parsed.minor < MIN_SAFE_GIT_VERSION.minor)
  ) {
    throw new Error(
      `safe-git requires git >= ${MIN_SAFE_GIT_VERSION.major}.${MIN_SAFE_GIT_VERSION.minor} for GIT_CONFIG_COUNT neutralization (found ${parsed.major}.${parsed.minor}.${parsed.patch})`,
    );
  }
}

function ensureSupportedGitVersionSync(envOverrides?: NodeJS.ProcessEnv): void {
  const effectivePath =
    envOverrides && "PATH" in envOverrides ? (envOverrides.PATH ?? "") : (process.env.PATH ?? "");
  if (verifiedGitPathCache.has(effectivePath)) {
    return;
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_/i.test(key)) continue;
    env[key] = value;
  }
  if (envOverrides && "PATH" in envOverrides) {
    if (envOverrides.PATH === undefined) delete env.PATH;
    else env.PATH = envOverrides.PATH;
  }
  const probe = spawnSync("git", ["--version"], {
    encoding: "utf8",
    env,
    timeout: 5_000,
    windowsHide: true,
  });
  if (probe.error) {
    throw new Error(`Failed to determine installed git version: ${probe.error.message}`);
  }
  if (probe.status !== 0) {
    throw new Error(
      `Failed to determine installed git version (git --version exited ${probe.status}): ${probe.stderr?.trim() || "unknown error"}`,
    );
  }
  assertSupportedGitVersion(probe.stdout ?? "");
  verifiedGitPathCache.add(effectivePath);
}

/**
 * Validate a git config key before placing it in `GIT_CONFIG_KEY_<n>`.
 * Fails closed on empty keys, NUL bytes, newlines (`\n`/`\r`), or malformed section/variable syntax.
 */
export function validateGitConfigKey(key: string): void {
  if (!key || key.includes("\0") || key.includes("\n") || key.includes("\r")) {
    throw new Error(`Refusing unsafe git config key containing empty, newline, or NUL character: ${JSON.stringify(key)}`);
  }
  const firstDot = key.indexOf(".");
  const lastDot = key.lastIndexOf(".");
  if (firstDot <= 0 || lastDot >= key.length - 1) {
    throw new Error(`Refusing malformed git config key: ${JSON.stringify(key)}`);
  }
}

export function buildSafeGitEnv(
  envOverrides?: NodeJS.ProcessEnv,
  configOverrides?: readonly GitConfigOverride[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_/i.test(key) && !ALLOWED_INHERITED_GIT_ENV_VARS.has(key)) {
      continue;
    }
    env[key] = value;
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_ATTR_NOSYSTEM = "1";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  env.GIT_EDITOR = "false";
  env.GIT_ASKPASS = "";
  env.SSH_ASKPASS = "";
  env.GIT_SSH_COMMAND = "false";
  if (envOverrides) {
    for (const [key, value] of Object.entries(envOverrides)) {
      if (GIT_CONFIG_ENV_OVERRIDE_RE.test(key)) {
        continue;
      }
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  const allConfigOverrides: GitConfigOverride[] = [
    ...HARDENED_GIT_CONFIG_OVERRIDES,
    ...(configOverrides ?? []),
  ];
  env.GIT_CONFIG_COUNT = String(allConfigOverrides.length);
  for (let i = 0; i < allConfigOverrides.length; i += 1) {
    const entry = allConfigOverrides[i]!;
    validateGitConfigKey(entry.key);
    if (entry.value.includes("\0")) {
      throw new Error(`Refusing unsafe git config value containing NUL for key ${JSON.stringify(entry.key)}`);
    }
    env[`GIT_CONFIG_KEY_${i}`] = entry.key;
    env[`GIT_CONFIG_VALUE_${i}`] = entry.value;
  }
  return env;
}

/**
 * Parse NUL-delimited config key names from `git config --includes --null --name-only --get-regexp`
 * into environment config overrides for `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>`.
 *
 * Fails closed if any discovered key is empty, malformed, or contains a newline or NUL.
 */
export function parseDriverDisableOverrides(nullDelimitedNames: string): GitConfigOverride[] {
  if (!nullDelimitedNames) return [];
  const rawTokens = nullDelimitedNames.split("\0");
  // Drop only the single trailing empty token produced by git's terminating NUL.
  if (rawTokens.length > 0 && rawTokens[rawTokens.length - 1] === "") {
    rawTokens.pop();
  }
  if (rawTokens.length === 0) return [];

  const keys = new Set<string>();
  for (const key of rawTokens) {
    validateGitConfigKey(key);
    keys.add(key);
  }

  const disableMap = new Map<string, string>();
  for (const key of keys) {
    const lower = key.toLowerCase();
    if (lower.endsWith(".required")) {
      disableMap.set(key, "false");
    } else if (lower.startsWith("merge.") && lower.endsWith(".driver")) {
      // Replace custom merge drivers with git's own built-in 3-way merge so `git apply --3way`
      // never executes repo/user merge commands and still merges clean non-overlapping hunks.
      disableMap.set(key, SAFE_BUILTIN_MERGE_DRIVER);
    } else {
      disableMap.set(key, "");
      if (lower.startsWith("filter.")) {
        const lastDot = key.lastIndexOf(".");
        if (lastDot >= "filter.".length) {
          const requiredKey = `${key.slice(0, lastDot)}.required`;
          validateGitConfigKey(requiredKey);
          disableMap.set(requiredKey, "false");
        }
      }
    }
  }

  const overrides: GitConfigOverride[] = [];
  for (const [key, value] of disableMap) {
    overrides.push({ key, value });
  }
  return overrides;
}

function rawRunGitSync(
  cwd: string,
  args: readonly string[],
  options: {
    input?: string;
    envOverrides?: NodeJS.ProcessEnv;
    configOverrides?: readonly GitConfigOverride[];
    timeoutMs?: number;
  } = {},
): GitCommandResult {
  ensureSupportedGitVersionSync(options.envOverrides);
  const result = spawnSync("git", ["-C", cwd, ...args], {
    input: options.input,
    encoding: "utf8",
    env: buildSafeGitEnv(options.envOverrides, options.configOverrides),
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error) {
    throw result.error;
  }
  return {
    exitCode: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function rawRunGitAsync(
  cwd: string,
  args: readonly string[],
  options: {
    input?: string;
    envOverrides?: NodeJS.ProcessEnv;
    configOverrides?: readonly GitConfigOverride[];
  } = {},
): Promise<GitCommandResult> {
  ensureSupportedGitVersionSync(options.envOverrides);
  const env = buildSafeGitEnv(options.envOverrides, options.configOverrides);
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env,
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    if (options.input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(options.input, "utf8");
    }
  });
}

/**
 * Query effective git config (following `[include]` / `[includeIf]`) for all configured filter,
 * diff, merge, difftool, mergetool, and URL-scoped credential helper keys and return
 * `GitConfigOverride[]` entries applied via `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_<n>` /
 * `GIT_CONFIG_VALUE_<n>` (including `filter.<name>.required=false` so checkout/worktree
 * operations do not fail after disabling a required smudge/clean filter).
 */
export function collectDriverDisableOverridesSync(
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): GitConfigOverride[] {
  const res = rawRunGitSync(
    cwd,
    ["config", "--includes", "--null", "--name-only", "--get-regexp", DRIVER_CONFIG_KEY_REGEX],
    { envOverrides },
  );
  if (res.exitCode === 1) return [];
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git driver configuration (exit ${res.exitCode}): ${res.stderr.trim() || "unknown git config error"}`,
    );
  }
  return res.stdout ? parseDriverDisableOverrides(res.stdout) : [];
}

export async function collectDriverDisableOverrides(
  cwd: string,
  envOverrides?: NodeJS.ProcessEnv,
): Promise<GitConfigOverride[]> {
  const res = await rawRunGitAsync(
    cwd,
    ["config", "--includes", "--null", "--name-only", "--get-regexp", DRIVER_CONFIG_KEY_REGEX],
    { envOverrides },
  );
  if (res.exitCode === 1) return [];
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git driver configuration (exit ${res.exitCode}): ${res.stderr.trim() || "unknown git config error"}`,
    );
  }
  return res.stdout ? parseDriverDisableOverrides(res.stdout) : [];
}

const DIFF_SUBCOMMANDS = new Set(["diff", "show", "log"]);

/** Global git options that consume a separate following argument when not given with `=`. */
const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--attr-source",
]);

/** Locate the git subcommand anywhere in `args`, skipping leading global git flags and their values. */
export function findGitSubcommandIndex(args: readonly string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") return -1;
    if (!token.startsWith("-")) return i;
    if (GIT_GLOBAL_VALUE_FLAGS.has(token)) {
      i += 1;
    }
  }
  return -1;
}

function validateSafeGitInvocation(args: readonly string[]): {
  subcommandIndex: number;
  subcommand: string;
} {
  if (args.length === 0) {
    throw new Error("Refusing safe-git invocation without an explicit git subcommand");
  }

  let subcommandIndex = 0;
  while (subcommandIndex < args.length) {
    const token = args[subcommandIndex]!;
    if (token === "--") {
      throw new Error("Refusing safe-git invocation without an explicit git subcommand");
    }
    if (!token.startsWith("-")) break;
    if (!ALLOWED_SAFE_GIT_GLOBAL_FLAGS.has(token)) {
      throw new Error(
        `Refusing disallowed global git option '${token}' before subcommand in safe-git`,
      );
    }
    subcommandIndex += 1;
  }

  if (subcommandIndex >= args.length) {
    throw new Error("Refusing safe-git invocation without an explicit git subcommand");
  }

  const subcommand = args[subcommandIndex]!;
  if (!ALLOWED_SAFE_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new Error(
      `Refusing disallowed git subcommand '${subcommand}' in safe-git (only local non-network subcommands are permitted)`,
    );
  }

  if (subcommand === "worktree") {
    const subArgs = args.slice(subcommandIndex + 1);
    const dashDash = subArgs.indexOf("--");
    const preDash = dashDash === -1 ? subArgs : subArgs.slice(0, dashDash);
    const action = preDash.find((tok) => !tok.startsWith("-"));
    if (action === "add") {
      const hasNoCheckout = preDash.includes("--no-checkout") || preDash.includes("-n");
      const hasCheckoutOverride = preDash.some(
        (tok) => tok === "--checkout" || tok.startsWith("--checkout=") || tok.startsWith("--no-checkout="),
      );
      if (!hasNoCheckout) {
        throw new Error(
          "Refusing 'git worktree add' without '--no-checkout' in safe-git; inspect driver config in the new worktree before checking out",
        );
      }
      if (hasCheckoutOverride) {
        throw new Error(
          "Refusing 'git worktree add' with '--checkout' in safe-git; inspect driver config in the new worktree before checking out",
        );
      }
    }
  }

  return { subcommandIndex, subcommand };
}

export function ensureDiffSafeFlags(args: readonly string[]): string[] {
  const subIdx = findGitSubcommandIndex(args);
  if (subIdx === -1) return [...args];
  const subcommand = args[subIdx]!;
  if (!DIFF_SUBCOMMANDS.has(subcommand)) return [...args];
  const prefix = args.slice(0, subIdx + 1);
  const rest = args.slice(subIdx + 1);
  const dashDash = rest.indexOf("--");
  const optionTokens = dashDash === -1 ? rest : rest.slice(0, dashDash);
  const extra: string[] = [];
  if (!optionTokens.includes("--no-ext-diff")) extra.push("--no-ext-diff");
  if (!optionTokens.includes("--no-textconv")) extra.push("--no-textconv");
  return [...prefix, ...extra, ...rest];
}

/**
 * Execute a host-side git command asynchronously with execution neutralization enforced.
 *
 * All product host-side git spawns must go through `runSafeGit` / `runSafeGitSync`.
 */
export async function runSafeGit(
  cwd: string,
  args: readonly string[],
  options: SafeGitOptions = {},
): Promise<GitCommandResult> {
  validateSafeGitInvocation(args);
  const configOverrides =
    options.disableDrivers === false
      ? []
      : await collectDriverDisableOverrides(cwd, options.envOverrides);
  const safeArgs = ensureDiffSafeFlags(args);
  return rawRunGitAsync(cwd, safeArgs, {
    input: options.input,
    envOverrides: options.envOverrides,
    configOverrides,
  });
}

/**
 * Execute a host-side git command synchronously with execution neutralization enforced.
 */
export function runSafeGitSync(
  cwd: string,
  args: readonly string[],
  options: SafeGitOptions = {},
): GitCommandResult {
  validateSafeGitInvocation(args);
  const configOverrides =
    options.disableDrivers === false
      ? []
      : collectDriverDisableOverridesSync(cwd, options.envOverrides);
  const safeArgs = ensureDiffSafeFlags(args);
  return rawRunGitSync(cwd, safeArgs, {
    input: options.input,
    envOverrides: options.envOverrides,
    configOverrides,
    timeoutMs: options.timeoutMs,
  });
}
