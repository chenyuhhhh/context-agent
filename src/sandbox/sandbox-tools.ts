import path from "node:path";
import type { BashOperations, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createGuardedToolDefinitions, type GuardedPolicyContext } from "../tool-policy/guarded-tools.js";
import type { BubblewrapSandbox } from "./bwrap-sandbox.js";

/**
 * Create Pi tool definitions backed by `BubblewrapSandbox` for process execution and
 * deterministic host path/credential/hook-write-deny checks for direct file tools.
 */
export function createSandboxedToolDefinitions(
  context: GuardedPolicyContext,
  sandbox: BubblewrapSandbox,
): ToolDefinition[] {
  const root = path.resolve(context.projectRoot);
  const effectiveContext: GuardedPolicyContext = {
    ...context,
    kernelSandboxed: true,
    sandboxMode: sandbox.mode,
    gitWorktree: context.gitWorktree ?? sandbox.gitWorktree,
  };
  const bashOperations: BashOperations = {
    async exec(command, cwd, options) {
      const result = await sandbox.execBash(command, {
        cwd: cwd || root,
        signal: options.signal,
        timeoutMs: options.timeout ? options.timeout * 1000 : undefined,
        onData: options.onData,
      });
      return { exitCode: result.exitCode };
    },
  };

  return createGuardedToolDefinitions(effectiveContext, bashOperations);
}
