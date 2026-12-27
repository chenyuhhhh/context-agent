import { lstatSync } from "node:fs";
import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CognitiveRole } from "../agent-runtime/contracts.js";
import type { SandboxAccessMode } from "../sandbox/bwrap-sandbox.js";
import {
  findProtectedPathViolation,
  resolveGitProtection,
  type TrustedGitWorktree,
} from "./git-protection.js";
import { createGuardedFindToolDefinition, createGuardedLsToolDefinition } from "./guarded-fs-tools.js";
import { createGuardedGrepToolDefinition } from "./guarded-grep.js";
import {
  isPathInside,
  readFallbackSpellings,
  resolveSymlinks,
  resolveSymlinksWithinRoot,
  resolveToolPathLikePi,
} from "./path-resolution.js";
import {
  buildWorkspaceSensitiveScanIndex,
  isFileContentSensitive,
  isPathDeniedBySensitiveScan,
  isSensitivePath,
  isSensitiveRelativePath,
  type WorkspaceSensitiveScanIndex,
} from "./sensitive-paths.js";

export type SafetyMode = "bwrap" | "external-isolated" | "guarded";

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
  /**
   * Parameters the wrapped tool must be invoked with when `allowed`. The path argument is replaced by the
   * exact spelling the policy resolved and checked, so the tool cannot re-interpret the raw input differently.
   */
  input?: Record<string, unknown>;
}

export interface GuardedPolicyContext {
  role: CognitiveRole;
  projectRoot: string;
  acquireMutationLease?: () => Promise<{ release(): Promise<void> }>;
  /** Process tools run inside a kernel sandbox (`bwrap`), so shell enforcement is handled by the kernel. */
  kernelSandboxed?: boolean;
  sandboxMode?: SandboxAccessMode;
  /** Running inside an external disposable benchmark container (e.g. Harbor). */
  externalIsolated?: boolean;
  /** Trusted linked-worktree metadata supplied by the host (shared with BubblewrapSandbox). */
  gitWorktree?: TrustedGitWorktree;
}

const ROLE_TOOLS: Readonly<Record<CognitiveRole, ReadonlySet<string>>> = {
  orchestrator: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
  // Research gets read-only `bash` ONLY when kernel-sandboxed (`bwrap` read-only VFS + unshare-net);
  // in unsandboxed `guarded` mode, Research remains strictly file-tool-only so read-only is a hard invariant.
  research: new Set(["read", "grep", "find", "ls", "bash"]),
  execution: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
};

const HOST_DANGEROUS = /(^|[;&|]\s*)(sudo|su|shutdown|reboot|mount|umount|mkfs|fdisk)\b|rm\s+(?:-[^\s]*[rf][^\s]*\s+)*(?:\/|~)(?:\s|$)/i;

const PATH_INPUT_KEYS = ["path", "file", "directory"] as const;

function pathInputKey(input: Record<string, unknown>): (typeof PATH_INPUT_KEYS)[number] | undefined {
  return PATH_INPUT_KEYS.find((key) => typeof input[key] === "string");
}

function isSymlinkNoFollow(target: string): boolean {
  try {
    return lstatSync(target).isSymbolicLink();
  } catch {
    return false;
  }
}

function existsNoFollow(target: string): boolean {
  try {
    lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function isSpecialNonRegularFileNoFollow(target: string): boolean {
  try {
    const st = lstatSync(target);
    return st.isFIFO() || st.isSocket() || st.isCharacterDevice() || st.isBlockDevice();
  } catch {
    return false;
  }
}

export class GuardedToolPolicy {
  readonly #context: GuardedPolicyContext;
  readonly #root: string;

  constructor(context: GuardedPolicyContext) {
    this.#context = context;
    this.#root = path.resolve(context.projectRoot);
  }

  get root(): string {
    return this.#root;
  }

  get externalIsolated(): boolean {
    return Boolean(this.#context.externalIsolated);
  }

  /**
   * Build the workspace sensitive-path scan index shared with `BubblewrapSandbox` once per
   * multi-file operation (`grep`, `find`, `ls`) so host tools and `bwrap` evaluate the exact same
   * computed set of masked real paths and `(dev, ino)` pairs without rescanning per match.
   */
  createSensitiveScanIndex(): WorkspaceSensitiveScanIndex | undefined {
    if (this.#context.externalIsolated) return undefined;
    let realRoot: string;
    try {
      realRoot = resolveSymlinks(this.#root);
    } catch {
      return undefined;
    }
    if (!existsNoFollow(realRoot)) return undefined;
    return buildWorkspaceSensitiveScanIndex(realRoot, {
      collectGitEntries: true,
      collectNestedGitProtected: true,
      collectGitAttributes: true,
    });
  }

  /**
   * Single source of truth for whether a resolved filesystem path may have its contents read
   * by host tools (`read`, `grep`, `find`, `ls`, etc.).
   *
   * In workspace-confined modes (`bwrap` and `guarded`), ALWAYS resolves via `resolveSymlinksWithinRoot`
   * so symlinks pointing outside the workspace are NEVER followed, stat-ed, or described — eliminating
   * outside existence, type, and `EACCES`/`ENOTDIR` oracles. Enforces the exact same computed
   * workspace sensitive-path scan (`buildWorkspaceSensitiveScanIndex`) used by `BubblewrapSandbox`,
   * including symlinked sensitive directories (e.g. `.docker -> realdocker`), content-based secret
   * detection, `(dev, ino)` hardlink alias denial, always-on lexical sensitive-name checks, and
   * refusal of special non-regular files (FIFOs, devices, sockets).
   */
  checkReadAccess(
    lexicalPath: string,
    scanIndex?: WorkspaceSensitiveScanIndex,
  ): { allowed: true; real: string } | { allowed: false; reason: string } {
    let realRoot: string;
    try {
      realRoot = resolveSymlinks(this.#root);
    } catch {
      return { allowed: false, reason: "Workspace root could not be resolved safely" };
    }

    if (this.#context.externalIsolated) {
      let real: string;
      try {
        real = resolveSymlinks(lexicalPath);
      } catch (error) {
        return {
          allowed: false,
          reason: `Path could not be resolved safely (${error instanceof Error ? error.message : String(error)})`,
        };
      }
      if (isSensitivePath(lexicalPath) || isSensitivePath(real) || isFileContentSensitive(real)) {
        return { allowed: false, reason: "Credential and sensitive secret paths are excluded" };
      }
      if (isSpecialNonRegularFileNoFollow(real)) {
        return { allowed: false, reason: "File tools cannot access special files (FIFO, device, or socket)" };
      }
      return { allowed: true, real };
    }

    const resolved = resolveSymlinksWithinRoot(realRoot, lexicalPath, { aliasRoot: this.#root });
    if (!resolved.inside) {
      return { allowed: false, reason: "File tools cannot access paths outside the workspace" };
    }

    // Always evaluate lexical/resolved/hop sensitive-name rules regardless of whether a workspace
    // scan exists, so sensitive paths inside skipped or non-existent subtrees are always denied.
    const relLexical =
      (isPathInside(this.#root, lexicalPath) ? path.relative(this.#root, lexicalPath) : undefined) ??
      (isPathInside(realRoot, lexicalPath) ? path.relative(realRoot, lexicalPath) : lexicalPath);
    const relReal = path.relative(realRoot, resolved.real);
    if (
      isSensitiveRelativePath(relLexical) ||
      isSensitiveRelativePath(relReal) ||
      resolved.visitedRelativePaths.some((hopRel) => isSensitiveRelativePath(hopRel))
    ) {
      return { allowed: false, reason: "Credential and sensitive secret paths are excluded" };
    }

    let effectiveScan: WorkspaceSensitiveScanIndex | undefined = scanIndex;
    if (!effectiveScan && existsNoFollow(realRoot)) {
      try {
        effectiveScan = buildWorkspaceSensitiveScanIndex(realRoot, { collectGitEntries: true });
      } catch (error) {
        return {
          allowed: false,
          reason: `Workspace sensitive-path scan failed (${error instanceof Error ? error.message : String(error)})`,
        };
      }
    }

    if (effectiveScan && isPathDeniedBySensitiveScan(effectiveScan, resolved.real)) {
      return { allowed: false, reason: "Credential and sensitive secret paths are excluded" };
    }

    if (isSpecialNonRegularFileNoFollow(resolved.real)) {
      return { allowed: false, reason: "File tools cannot access special files (FIFO, device, or socket)" };
    }

    return { allowed: true, real: resolved.real };
  }

  authorize(toolName: string, input: Record<string, unknown>): PolicyDecision {
    if (!ROLE_TOOLS[this.#context.role].has(toolName)) {
      return { allowed: false, reason: `${this.#context.role} is not permitted to use ${toolName}` };
    }
    if (this.#context.role === "research") {
      if (toolName === "edit" || toolName === "write") {
        return { allowed: false, reason: "research role is read-only" };
      }
      if (toolName === "bash" && !(this.#context.kernelSandboxed && this.#context.sandboxMode === "read-only")) {
        return {
          allowed: false,
          reason: "research bash requires a read-only kernel sandbox (bwrap); use read/grep/find/ls in guarded mode",
        };
      }
    }

    let effectiveInput: Record<string, unknown> | undefined;
    const pathKey = pathInputKey(input);
    if (pathKey && input[pathKey]) {
      const resolved = this.#resolvePathArgument(toolName, input[pathKey] as string);
      if ("reason" in resolved) return { allowed: false, reason: resolved.reason };
      effectiveInput = { ...input, [pathKey]: resolved.toolArgument };
    }

    if (toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!command.trim()) return { allowed: false, reason: "Empty shell command" };
      if (!this.#context.kernelSandboxed && !this.#context.externalIsolated) {
        if (isSensitivePath(command)) return { allowed: false, reason: "Shell access to sensitive paths is excluded" };
        if (HOST_DANGEROUS.test(command)) return { allowed: false, reason: "Dangerous host command denied in guarded mode" };
      }
    }

    return effectiveInput ? { allowed: true, input: effectiveInput } : { allowed: true };
  }

  /**
   * Decide a file-tool path on the location the kernel will actually reach, not on how it is spelled.
   *
   * Never calls `stat`/`existsSync` on any path before `checkReadAccess` (`resolveSymlinksWithinRoot`)
   * has proven it stays strictly inside the workspace.
   */
  #resolvePathArgument(toolName: string, supplied: string): { toolArgument: string } | { reason: string } {
    const isMutation = toolName === "edit" || toolName === "write";
    let requested: string;
    try {
      requested = resolveToolPathLikePi(this.#root, supplied);
    } catch (error) {
      return { reason: `Path could not be resolved safely (${error instanceof Error ? error.message : String(error)})` };
    }

    let scanIndex: WorkspaceSensitiveScanIndex | undefined;
    if (!this.#context.externalIsolated) {
      try {
        scanIndex = this.createSensitiveScanIndex();
      } catch (error) {
        return {
          reason: `Workspace sensitive-path scan failed (${error instanceof Error ? error.message : String(error)})`,
        };
      }
    }

    const primaryAccess = this.checkReadAccess(requested, scanIndex);
    if (!primaryAccess.allowed) {
      return { reason: primaryAccess.reason };
    }

    // For `read`, if the requested path does not exist inside the workspace, Pi may try fallback
    // spellings (NFD, curly apostrophe, macOS AM/PM spacing). Check every fallback via
    // `checkReadAccess` (which never stats outside the workspace) so none can escape or read secrets.
    if (toolName === "read" && !existsNoFollow(primaryAccess.real)) {
      for (const fallback of readFallbackSpellings(requested)) {
        const fallbackAccess = this.checkReadAccess(fallback, scanIndex);
        if (!fallbackAccess.allowed) {
          return { reason: fallbackAccess.reason };
        }
      }
    }

    if (isMutation) {
      if (this.#context.sandboxMode === "read-only") {
        return { reason: "Workspace is mounted read-only for this role" };
      }

      let gitProtection;
      try {
        gitProtection = resolveGitProtection(this.#root, {
          gitWorktree: this.#context.gitWorktree,
          workspaceEntries: scanIndex
            ? {
                gitEntries: scanIndex.scan.gitEntries,
                nestedProtectedPaths: scanIndex.scan.nestedProtectedPaths,
                gitAttributesFiles: scanIndex.scan.gitAttributesFiles,
              }
            : undefined,
        });
      } catch (error) {
        return {
          reason: `Cannot verify git write protections (${error instanceof Error ? error.message : String(error)})`,
        };
      }

      const violation =
        findProtectedPathViolation(gitProtection, requested, { aliasRoot: this.#root }) ??
        findProtectedPathViolation(gitProtection, primaryAccess.real, { aliasRoot: this.#root });
      if (violation) {
        return { reason: violation.reason };
      }

      // Check final component symlink on the canonicalized-parent path (guaranteed inside workspace).
      const rebasedLexical = isPathInside(this.#root, requested)
        ? path.join(gitProtection.realProjectRoot, path.relative(this.#root, requested))
        : requested;
      if (isSymlinkNoFollow(rebasedLexical)) {
        return { reason: "Refusing to mutate through a symlink target" };
      }

      // Refuse mutating any existing file with multiple hard links (`nlink > 1`) because Pi's
      // `write`/`edit` write in place and would mutate protected hard-link aliases.
      try {
        const targetStats = lstatSync(primaryAccess.real);
        if (!targetStats.isDirectory() && targetStats.nlink > 1) {
          return { reason: "Refusing to mutate target: file has multiple hard links" };
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          return { reason: `Cannot inspect mutation target (${code ?? String(error)})` };
        }
      }
    }

    // Hand the tool a spelling its own normalization leaves untouched, and verify that it does.
    const toolArgument = isPathInside(this.#root, requested)
      ? `.${path.sep}${path.relative(this.#root, requested)}`
      : requested;
    let roundTrip: string | undefined;
    try {
      roundTrip = resolveToolPathLikePi(this.#root, toolArgument);
    } catch {
      roundTrip = undefined;
    }
    if (roundTrip !== requested) {
      return { reason: "Path cannot be passed to the file tool unambiguously" };
    }
    return { toolArgument };
  }
}

function wrapWithPolicy(
  definition: ToolDefinition<any, any, any>,
  policy: GuardedToolPolicy,
  policyContext: GuardedPolicyContext,
): ToolDefinition<any, any, any> {
  const isMutatingOrProcess = ["edit", "write", "bash"].includes(definition.name);

  return {
    ...definition,
    executionMode:
      policyContext.role === "orchestrator" && isMutatingOrProcess
        ? "sequential"
        : definition.executionMode,
    async execute(toolCallId, params, signal, onUpdate, context) {
      const rawParams = params as Record<string, unknown>;
      const decision = policy.authorize(definition.name, rawParams);
      // Pi marks thrown tool errors as isError=true; returning { isError: true } is ignored by agent-loop.
      if (!decision.allowed) {
        throw new Error(`Tool policy denied ${definition.name}: ${decision.reason ?? "operation denied"}`);
      }
      // Execute with the path the policy checked, never with the raw model-supplied spelling.
      let effectiveParams = (decision.input ?? rawParams) as typeof params;
      if ((definition.name === "edit" || definition.name === "write") && policyContext.acquireMutationLease) {
        const lease = await policyContext.acquireMutationLease();
        try {
          // Re-run authorization after acquiring the mutation lease to shrink the async TOCTOU window.
          const postLeaseDecision = policy.authorize(definition.name, rawParams);
          if (!postLeaseDecision.allowed) {
            throw new Error(`Tool policy denied ${definition.name}: ${postLeaseDecision.reason ?? "operation denied"}`);
          }
          effectiveParams = (postLeaseDecision.input ?? rawParams) as typeof params;
          return await definition.execute(toolCallId, effectiveParams, signal, onUpdate, context);
        } finally {
          await lease.release();
        }
      }
      return definition.execute(toolCallId, effectiveParams, signal, onUpdate, context);
    },
  };
}

/**
 * Enforce tool policy on a set of tool definitions.
 *
 * Always replaces any `grep`, `ls`, or `find` definition with the single guarded implementation
 * bound to this policy so there is no separate post-filter fallback code path.
 */
export function applyToolPolicy(
  definitions: readonly ToolDefinition<any, any, any>[],
  context: GuardedPolicyContext,
): ToolDefinition[] {
  const policy = new GuardedToolPolicy(context);
  return definitions
    .filter(({ name }) => isAvailable(name, context))
    .map((tool): ToolDefinition<any, any, any> => {
      // These tools authorize the root and every result against the same fresh scan.
      // Never accept an arbitrary implementation of a multi-file tool from the caller.
      switch (tool.name) {
        case "grep": return createGuardedGrepToolDefinition(policy.root, policy);
        case "find": return createGuardedFindToolDefinition(policy.root, policy);
        case "ls": return createGuardedLsToolDefinition(policy.root, policy);
        default: return wrapWithPolicy(tool, policy, context);
      }
    });
}

function isAvailable(name: string, context: GuardedPolicyContext): boolean {
  if (!ROLE_TOOLS[context.role].has(name)) return false;
  if (name !== "bash" || context.role !== "research") return true;
  return Boolean(context.kernelSandboxed && context.sandboxMode === "read-only");
}

/** Only the process backend differs between the host and Bubblewrap. */
export function createGuardedToolDefinitions(
  context: GuardedPolicyContext,
  operations?: BashOperations,
): ToolDefinition[] {
  const policy = new GuardedToolPolicy(context);
  const { root } = policy;
  const tools: ToolDefinition<any, any, any>[] = [
    wrapWithPolicy(createReadToolDefinition(root), policy, context),
    createGuardedGrepToolDefinition(root, policy),
    createGuardedFindToolDefinition(root, policy),
    createGuardedLsToolDefinition(root, policy),
  ];
  if (isAvailable("bash", context)) {
    tools.push(wrapWithPolicy(createBashToolDefinition(root, { operations, exposeSessionEnvironment: false }), policy, context));
  }
  if (isAvailable("edit", context)) tools.push(wrapWithPolicy(createEditToolDefinition(root), policy, context));
  if (isAvailable("write", context)) tools.push(wrapWithPolicy(createWriteToolDefinition(root), policy, context));
  return tools;
}
