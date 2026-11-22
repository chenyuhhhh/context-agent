import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type BashOperations,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { applyToolPolicy, type GuardedPolicyContext } from "../tool-policy/guarded-tools.js";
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

  const definitions: ToolDefinition<any, any, any>[] = [
    createReadToolDefinition(root),
    createGrepToolDefinition(root),
    createFindToolDefinition(root),
    createLsToolDefinition(root),
    createBashToolDefinition(root, { operations: bashOperations, exposeSessionEnvironment: false }),
    createEditToolDefinition(root),
    createWriteToolDefinition(root),
  ];

  return applyToolPolicy(definitions, {
    ...context,
    kernelSandboxed: true,
    sandboxMode: sandbox.mode,
  });
}
