import { lstatSync } from "node:fs";
import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { CognitiveRole } from "../agent-runtime/contracts.js";
import type { SandboxAccessMode } from "../sandbox/bwrap-sandbox.js";

export type SafetyMode = "bwrap" | "external-isolated" | "guarded";

export interface PolicyDecision {
  allowed: boolean;
  reason?: string;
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
}

const ROLE_TOOLS: Readonly<Record<CognitiveRole, ReadonlySet<string>>> = {
  orchestrator: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
  // Research gets read-only `bash` ONLY when kernel-sandboxed (`bwrap` read-only VFS + unshare-net);
  // in unsandboxed `guarded` mode, Research remains strictly file-tool-only so read-only is a hard invariant.
  research: new Set(["read", "grep", "find", "ls", "bash"]),
  execution: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
};

const SENSITIVE = /(^|[\\/])(\.env(?:\.(?!example$|sample$|template$)[^\\/]*)?|\.ssh|\.aws|\.gnupg|\.kube|credentials?|auth\.json|.*(?:private|secret).*key)([\\/]|$)/i;
const PROTECTED_WRITE_PREFIXES = [
  `.git${path.sep}hooks`,
  `.git${path.sep}config`,
  `.git${path.sep}info`,
  ".git",
  ".gitmodules",
  ".husky",
  ".context-agent",
];
const HOST_DANGEROUS = /(^|[;&|]\s*)(sudo|su|shutdown|reboot|mount|umount|mkfs|fdisk)\b|rm\s+(?:-[^\s]*[rf][^\s]*\s+)*(?:\/|~)(?:\s|$)/i;

function pathInput(input: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file", "directory"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return undefined;
}

function isProtectedMutationTarget(root: string, target: string): string | undefined {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  const normalized = relative.split(path.sep).join(path.sep);
  if (normalized === ".git" || normalized.startsWith(`.git${path.sep}`)) {
    return "Direct file tools cannot mutate .git metadata or hooks";
  }
  for (const prefix of PROTECTED_WRITE_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}${path.sep}`)) {
      return `Write access to protected persistence path '${prefix}' is denied`;
    }
  }
  try {
    const stats = lstatSync(target);
    if (stats.isSymbolicLink()) {
      return "Refusing to mutate through a symlink target";
    }
  } catch {
    // Target does not exist yet; check parent symlink escape if parent exists.
  }
  return undefined;
}

export class GuardedToolPolicy {
  readonly #context: GuardedPolicyContext;
  readonly #root: string;

  constructor(context: GuardedPolicyContext) {
    this.#context = context;
    this.#root = path.resolve(context.projectRoot);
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

    const suppliedPath = pathInput(input);
    if (suppliedPath) {
      const target = path.resolve(this.#root, suppliedPath);
      if (
        target !== this.#root &&
        !target.startsWith(`${this.#root}${path.sep}`) &&
        !this.#context.externalIsolated
      ) {
        return { allowed: false, reason: "File tools cannot access paths outside the workspace" };
      }
      if (SENSITIVE.test(target)) {
        return { allowed: false, reason: "Credential and sensitive secret paths are excluded" };
      }
      if (toolName === "edit" || toolName === "write") {
        if (this.#context.sandboxMode === "read-only") {
          return { allowed: false, reason: "Workspace is mounted read-only for this role" };
        }
        const protectedReason = isProtectedMutationTarget(this.#root, target);
        if (protectedReason) return { allowed: false, reason: protectedReason };
      }
    }

    if (toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (!command.trim()) return { allowed: false, reason: "Empty shell command" };
      if (!this.#context.kernelSandboxed && !this.#context.externalIsolated) {
        if (SENSITIVE.test(command)) return { allowed: false, reason: "Shell access to sensitive paths is excluded" };
        if (HOST_DANGEROUS.test(command)) return { allowed: false, reason: "Dangerous host command denied in guarded mode" };
      }
    }

    return { allowed: true };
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
      const decision = policy.authorize(definition.name, params as Record<string, unknown>);
      // Pi marks thrown tool errors as isError=true; returning { isError: true } is ignored by agent-loop.
      if (!decision.allowed) {
        throw new Error(`Tool policy denied ${definition.name}: ${decision.reason ?? "operation denied"}`);
      }
      if ((definition.name === "edit" || definition.name === "write") && policyContext.acquireMutationLease) {
        const lease = await policyContext.acquireMutationLease();
        try {
          return await definition.execute(toolCallId, params, signal, onUpdate, context);
        } finally {
          await lease.release();
        }
      }
      return definition.execute(toolCallId, params, signal, onUpdate, context);
    },
  };
}

export function applyToolPolicy(definitions: ToolDefinition[], context: GuardedPolicyContext): ToolDefinition[] {
  const policy = new GuardedToolPolicy(context);
  return definitions
    .filter((tool) => {
      if (!ROLE_TOOLS[context.role].has(tool.name)) return false;
      if (context.role === "research" && tool.name === "bash") {
        return Boolean(context.kernelSandboxed && context.sandboxMode === "read-only");
      }
      return true;
    })
    .map((tool) => wrapWithPolicy(tool, policy, context));
}

/** Host-fallback tool definitions when running in `guarded` or `external-isolated` mode. */
export function createGuardedToolDefinitions(context: GuardedPolicyContext): ToolDefinition[] {
  const root = path.resolve(context.projectRoot);
  const definitions: ToolDefinition<any, any, any>[] = [
    createReadToolDefinition(root),
    createGrepToolDefinition(root),
    createFindToolDefinition(root),
    createLsToolDefinition(root),
    createBashToolDefinition(root, { exposeSessionEnvironment: false }),
    createEditToolDefinition(root),
    createWriteToolDefinition(root),
  ];
  return applyToolPolicy(definitions, context);
}
