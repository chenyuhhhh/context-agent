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
import type { DirectOperationBudget, PolicyDecision } from "./direct-operation-budget.js";

export interface GuardedPolicyContext {
  role: CognitiveRole;
  projectRoot: string;
  taskId?: string | (() => string | undefined);
  directBudget?: DirectOperationBudget;
  acquireMutationLease?: () => Promise<{ release(): Promise<void> }>;
  /** Tool implementation executes inside a disposable hard boundary, so host path restrictions do not apply; credential exclusions remain. */
  isolated?: boolean;
}

const ROLE_TOOLS: Readonly<Record<CognitiveRole, ReadonlySet<string>>> = {
  orchestrator: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
  research: new Set(["read", "grep", "find", "ls"]),
  execution: new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]),
  shadow: new Set(["read", "grep", "find", "ls"]),
};
const SENSITIVE = /(^|[\\/])(\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|credentials?|auth\.json|.*(?:private|secret).*key)([\\/]|$)/i;
const HOST_DANGEROUS = /(^|[;&|]\s*)(sudo|su|shutdown|reboot|mount|umount|mkfs|fdisk)\b|rm\s+(?:-[^\s]*[rf][^\s]*\s+)*(?:\/|~)(?:\s|$)/i;

function shellPathDecision(command: string, root: string): PolicyDecision {
  if (SENSITIVE.test(command)) return { allowed: false, reason: "Shell access to sensitive paths is excluded" };
  if (/(^|\s)\.\.([\\/]|$)/.test(command)) return { allowed: false, reason: "Shell paths cannot traverse outside the project" };
  const absolutePaths = command.match(/(?:^|[\s=])\/(?:[^\s;&|>'"]+)/g) ?? [];
  for (const match of absolutePaths) {
    const candidate = match.trim().replace(/^=/, "");
    if (candidate === "/dev/null") continue;
    const resolved = path.resolve(candidate);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      return { allowed: false, reason: "Shell paths outside the project are denied in Guarded mode" };
    }
  }
  return { allowed: true };
}

function pathInput(input: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file", "directory"]) {
    if (typeof input[key] === "string") return input[key];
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
    const suppliedPath = pathInput(input);
    if (suppliedPath) {
      const target = path.resolve(this.#root, suppliedPath);
      if (target !== this.#root && !target.startsWith(`${this.#root}${path.sep}`) && !this.#context.isolated) {
        return { allowed: false, reason: "Guarded tools cannot access paths outside the project" };
      }
      if (SENSITIVE.test(target)) {
        return { allowed: false, reason: "Credential and sensitive paths are excluded" };
      }
      if ((toolName === "edit" || toolName === "write") && path.relative(this.#root, target).split(path.sep)[0] === ".git") {
        return { allowed: false, reason: "Guarded file tools cannot mutate Git metadata" };
      }
    }
    if (toolName === "bash") {
      const command = typeof input.command === "string" ? input.command : "";
      if (SENSITIVE.test(command)) return { allowed: false, reason: "Shell access to sensitive paths is excluded" };
      if (!this.#context.isolated) {
        if (HOST_DANGEROUS.test(command)) return { allowed: false, reason: "Dangerous host operation denied in Guarded mode" };
        const shellPaths = shellPathDecision(command, this.#root);
        if (!shellPaths.allowed) return shellPaths;
      }
      if (this.#context.role === "orchestrator") return this.#context.directBudget?.authorizeBash(command) ?? {
        allowed: false,
        reason: "Orchestrator bash requires a direct-operation budget",
      };
    }
    if ((toolName === "edit" || toolName === "write") && this.#context.role === "orchestrator") {
      const taskId = typeof this.#context.taskId === "function" ? this.#context.taskId() : this.#context.taskId;
      if (!taskId) return { allowed: false, reason: "A user Task is required for direct mutation" };
      return this.#context.directBudget?.authorizeMutation(taskId, toolName, suppliedPath ?? "") ?? {
        allowed: false,
        reason: "Orchestrator mutation requires a direct-operation budget",
      };
    }
    return { allowed: true };
  }
}

function guarded(
  definition: ToolDefinition<any, any, any>,
  policy: GuardedToolPolicy,
  policyContext: GuardedPolicyContext,
): ToolDefinition<any, any, any> {
  return {
    ...definition,
    // A Research batch must never overlap Main's direct mutation/build window. Pi serializes
    // the entire batch if one member is sequential; the scheduler governs delegated runs only.
    executionMode: policyContext.role === "orchestrator" && ["edit", "write", "bash"].includes(definition.name)
      ? "sequential" : definition.executionMode,
    async execute(toolCallId, params, signal, onUpdate, context) {
      const decision = policy.authorize(definition.name, params as Record<string, unknown>);
      // Pi marks thrown tool errors as isError; an isError property on a returned value is ignored.
      if (!decision.allowed) throw new Error(`Tool policy denied this tool call: ${decision.reason ?? "operation denied"}`);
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
  return definitions.filter((tool) => ROLE_TOOLS[context.role].has(tool.name)).map((tool) => guarded(tool, policy, context));
}

/** Pi built-ins wrapped with deterministic Guarded-mode role, path, and operation checks. */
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
