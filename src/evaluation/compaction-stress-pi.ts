import {
  calculateContextTokens,
  createAgentSession,
  createExtensionRuntime,
  DefaultResourceLoader,
  type ExtensionFactory,
  type ModelRuntime,
  type ResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import type { SessionRetryOptions } from "../agent-runtime/pi-session-factory.js";
import type { UsageSummary } from "../agent-runtime/results.js";
import {
  createCondenseExtension,
  type CompactionCondenseRecord,
} from "../context-engine/compaction/condense-extension.js";
import { DEFAULT_LEDGER_MAX_TOKENS } from "../context-engine/compaction/ledger.js";
import {
  createLedgerExtension,
  type LedgerCompletionDriver,
  type LedgerExtractionRecord,
} from "../context-engine/compaction/ledger-extension.js";
import type { RecallOutputRecord } from "../context-engine/compaction/output-recall.js";
import { LEDGER_EXTRACTION_RETRY, MemoryRunner } from "../memory/memory-runner.js";
import { BubblewrapSandbox } from "../sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../sandbox/sandbox-tools.js";
import {
  NO_REVEAL_ARM,
  type CompactionPlan,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
} from "./compaction-stress.js";

export { NO_REVEAL_ARM };

export const BASELINE_ARM = "baseline";
export const CONDENSE_ARM = "condense";
export const SIEVE_ARM = "sieve";
export const LEDGER_ARM = "ledger";
export const SIEVE_LEDGER_ARM = "sieve+ledger";
export const LEDGER_V2_ARM = "ledger2";
export const SIEVE_LEDGER_V2_ARM = "sieve+ledger2";

export interface ArmSessionContext {
  arm: string;
  workspace: string;
  plan: CompactionPlan;
  contextWindow: number;
  maxLedgerTokens: number;
  complete: LedgerCompletionDriver;
  onCondense?: (record: CompactionCondenseRecord) => void;
  onLedgerExtraction?: (record: LedgerExtractionRecord) => void;
  onRecallOutput?: (record: RecallOutputRecord) => void;
}

export type ArmExtensionEntry =
  | readonly ExtensionFactory[]
  | ((context: ArmSessionContext) => readonly ExtensionFactory[]);

/**
 * Derive the ledger token cap for a compaction plan.
 *
 * For a bounded budget B (`contextWindow - plan.reserveTokens`), cap at `min(1500, floor(0.1 * B))`.
 */
export function ledgerTokenCapForPlan(plan: CompactionPlan, contextWindow: number): number {
  if (plan.enabled && plan.reserveTokens !== undefined && contextWindow > plan.reserveTokens) {
    const budget = contextWindow - plan.reserveTokens;
    return Math.max(1, Math.min(DEFAULT_LEDGER_MAX_TOKENS, Math.floor(0.1 * budget)));
  }
  return DEFAULT_LEDGER_MAX_TOKENS;
}

/** Shipped arm map: stock Pi `baseline`, zero-LLM-call `condense`/`sieve`, and observation `ledger` arms. */
export const DEFAULT_ARM_EXTENSIONS: Record<string, ArmExtensionEntry> = {
  [BASELINE_ARM]: [],
  [NO_REVEAL_ARM]: [],
  [CONDENSE_ARM]: [createCondenseExtension({ mode: "condense" })],
  [SIEVE_ARM]: [createCondenseExtension({ mode: "sieve" })],
  [LEDGER_ARM]: (ctx) => [
    createLedgerExtension({
      projectRoot: ctx.workspace,
      complete: ctx.complete,
      maxTokens: ctx.maxLedgerTokens,
      onExtraction: ctx.onLedgerExtraction,
    }),
  ],
  [SIEVE_LEDGER_ARM]: (ctx) => [
    // Register ledger BEFORE sieve so the ledger sees the original untruncated tool results.
    createLedgerExtension({
      projectRoot: ctx.workspace,
      complete: ctx.complete,
      maxTokens: ctx.maxLedgerTokens,
      onExtraction: ctx.onLedgerExtraction,
    }),
    createCondenseExtension({
      mode: "sieve",
      onCompaction: ctx.onCondense,
    }),
  ],
  [LEDGER_V2_ARM]: (ctx) => [
    createLedgerExtension({
      version: 2,
      projectRoot: ctx.workspace,
      complete: ctx.complete,
      maxTokens: ctx.maxLedgerTokens,
      onExtraction: ctx.onLedgerExtraction,
      onRecallOutput: ctx.onRecallOutput,
    }),
  ],
  [SIEVE_LEDGER_V2_ARM]: (ctx) => [
    // Register ledger BEFORE sieve so the ledger sees the original untruncated tool results.
    createLedgerExtension({
      version: 2,
      projectRoot: ctx.workspace,
      complete: ctx.complete,
      maxTokens: ctx.maxLedgerTokens,
      onExtraction: ctx.onLedgerExtraction,
      onRecallOutput: ctx.onRecallOutput,
    }),
    createCondenseExtension({
      mode: "sieve",
      onCompaction: ctx.onCondense,
    }),
  ],
};

interface PiUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  totalTokens?: number;
  cost?: { total?: number };
}

function toUsageSummary(usage: PiUsage | undefined, modelCalls: number): UsageSummary {
  return {
    inputTokens: usage?.input ?? 0,
    outputTokens: usage?.output ?? 0,
    cacheReadTokens: usage?.cacheRead ?? 0,
    cacheWriteTokens: usage?.cacheWrite ?? 0,
    cost: usage?.cost?.total ?? 0,
    modelCalls,
  };
}

function extractToolResultText(result: unknown): string {
  if (!result || typeof result !== "object") return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && (part as { type?: unknown }).type === "text"
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .filter(Boolean)
    .join("\n");
}

const CAPTURED_RESULT_TOOL_NAMES = new Set(["recall_output", "search_memory", "get_memory", "remember", "grep", "bash"]);

function plainResourceLoader(systemPrompt: string): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
}

export const STRESS_SESSION_RETRY: Readonly<Required<SessionRetryOptions>> = {
  enabled: true,
  maxRetries: 5,
  baseDelayMs: 4_000,
};

export interface PiProbeSessionOptions {
  modelRuntime: ModelRuntime;
  binding: { provider: string; modelId: string; thinkingLevel?: string };
  bwrapExecutable?: string;
  /** Optional Pi auto-retry override. Defaults to `{ enabled: true, maxRetries: 5, baseDelayMs: 4000 }`. */
  retry?: SessionRetryOptions;
  /** Optional map from arm name to Pi ExtensionFactory list or per-session factory. Defaults to `DEFAULT_ARM_EXTENSIONS`. */
  armExtensions?: Record<string, ArmExtensionEntry>;
  /** Optional override for the ledger extraction completion driver. Defaults to a `MemoryRunner` bound to `binding`. */
  ledgerComplete?: LedgerCompletionDriver;
  /** Optional observer for per-compaction stats emitted by the built-in `condense` / `sieve` / `sieve+ledger` / `sieve+ledger2` arms. */
  onCondense?: (event: { arm: string; workspace: string; record: CompactionCondenseRecord }) => void;
  /** Optional observer for per-compaction extraction stats emitted by the built-in `ledger` / `ledger2` / `sieve+ledger` / `sieve+ledger2` arms. */
  onLedgerExtraction?: (event: { arm: string; workspace: string; record: LedgerExtractionRecord }) => void;
  /** Optional observer for `recall_output` tool calls emitted by `ledger2` / `sieve+ledger2` arms. */
  onRecallOutput?: (event: { arm: string; workspace: string; record: RecallOutputRecord }) => void;
}

/** Validate that `arm` is registered in `DEFAULT_ARM_EXTENSIONS` (plus optional overrides). */
export function validateArmName(
  arm: string,
  armExtensions?: Record<string, ArmExtensionEntry>,
): void {
  const registry = armExtensions ? { ...DEFAULT_ARM_EXTENSIONS, ...armExtensions } : DEFAULT_ARM_EXTENSIONS;
  if (!Object.prototype.hasOwnProperty.call(registry, arm)) {
    throw new Error(`Unknown arm: ${arm} (registered: ${Object.keys(registry).join(", ")})`);
  }
}

/** Resolve the ExtensionFactory list for an arm, rejecting unknown arm names. */
export function resolveArmExtensions(
  arm: string,
  armExtensions?: Record<string, ArmExtensionEntry>,
  sessionContext?: ArmSessionContext,
): readonly ExtensionFactory[] {
  const registry = armExtensions ? { ...DEFAULT_ARM_EXTENSIONS, ...armExtensions } : DEFAULT_ARM_EXTENSIONS;
  if (!Object.prototype.hasOwnProperty.call(registry, arm)) {
    throw new Error(`Unknown arm: ${arm} (registered: ${Object.keys(registry).join(", ")})`);
  }
  const entry = registry[arm];
  if (typeof entry === "function") {
    if (!sessionContext) {
      throw new Error(`Arm "${arm}" requires a per-session context to resolve extensions`);
    }
    return entry(sessionContext);
  }
  return entry ?? [];
}

/** The model's real context window, needed to turn a context budget into `reserveTokens`. */
export function modelContextWindow(options: PiProbeSessionOptions): number {
  const model = options.modelRuntime.getModel(options.binding.provider, options.binding.modelId);
  if (!model) throw new Error(`Model ${options.binding.provider}/${options.binding.modelId} is unavailable`);
  return model.contextWindow ?? 0;
}

function probeSandbox(workspace: string, options: PiProbeSessionOptions): BubblewrapSandbox {
  const sandbox = new BubblewrapSandbox({
    projectRoot: workspace,
    mode: "workspace-write",
    networkEnabled: false,
    executable: options.bwrapExecutable,
  });
  sandbox.ensureAvailable();
  return sandbox;
}

/**
 * Probe sessions on Pi with per-arm extensions (defaulting to stock Pi `baseline` with no extensions).
 *
 * Model-written code is executed by the probe, so every process tool runs inside the bubblewrap sandbox
 * (workspace-write, network unshared) and the file tools are confined to the trial workspace.
 */
export function createPiProbeSessionFactory(options: PiProbeSessionOptions): ProbeSessionFactory {
  return async ({ workspace, systemPrompt, plan, arm }) => {
    const model = options.modelRuntime.getModel(options.binding.provider, options.binding.modelId);
    if (!model) throw new Error(`Model ${options.binding.provider}/${options.binding.modelId} is unavailable`);
    const contextWindow = model.contextWindow ?? 0;
    const maxLedgerTokens = ledgerTokenCapForPlan(plan, contextWindow);

    const thinkingLevel = (options.binding.thinkingLevel ?? "off") as ThinkingLevel;
    const runner = new MemoryRunner({
      modelRuntime: options.modelRuntime,
      binding: {
        provider: options.binding.provider,
        modelId: options.binding.modelId,
        thinkingLevel,
      },
      cwd: workspace,
    });
    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent): void => {
      for (const listener of listeners) listener(event);
    };

    const rawComplete: LedgerCompletionDriver =
      options.ledgerComplete ??
      ((extractionSystemPrompt, userMessage, signal, timeoutMs) =>
        runner.complete(extractionSystemPrompt, userMessage, signal, timeoutMs, {
          retry: LEDGER_EXTRACTION_RETRY,
        }));
    const complete: LedgerCompletionDriver = async (extractionSystemPrompt, userMessage, signal, timeoutMs, driverOpts) => {
      emit({ type: "memory_call", kind: "ledger_extraction", phase: "start" });
      try {
        return await rawComplete(extractionSystemPrompt, userMessage, signal, timeoutMs, driverOpts);
      } finally {
        emit({ type: "memory_call", kind: "ledger_extraction", phase: "end" });
      }
    };

    const handleCondense = (record: CompactionCondenseRecord): void => {
      emit({
        type: "arm_stat",
        source: "condense",
        stats: { ...record },
      });
      options.onCondense?.({ arm, workspace, record });
    };

    const handleLedgerExtraction = (record: LedgerExtractionRecord): void => {
      const { usage, ...rest } = record;
      emit({
        type: "arm_stat",
        source: "ledger",
        usage,
        stats: rest,
      });
      options.onLedgerExtraction?.({ arm, workspace, record });
    };

    const handleRecallOutput = (record: RecallOutputRecord): void => {
      emit({
        type: "arm_stat",
        source: "recall",
        stats: {
          id: record.id,
          query: record.query ?? null,
          matches: record.matches,
          omittedMatches: record.omittedMatches,
          mode: record.mode,
          found: record.found,
          ...(record.searchedOutputs !== undefined ? { searchedOutputs: record.searchedOutputs } : {}),
          ...(record.matchedOutputIds !== undefined ? { matchedOutputIds: record.matchedOutputIds } : {}),
          ...(record.usedTermFallback ? { usedTermFallback: true } : {}),
          ...(record.error ? { error: record.error } : {}),
        },
      });
      options.onRecallOutput?.({ arm, workspace, record });
    };

    const sessionContext: ArmSessionContext = {
      arm,
      workspace,
      plan,
      contextWindow,
      maxLedgerTokens,
      complete,
      onCondense: handleCondense,
      onLedgerExtraction: handleLedgerExtraction,
      onRecallOutput: handleRecallOutput,
    };

    const hasCustomArm = options.armExtensions && Object.prototype.hasOwnProperty.call(options.armExtensions, arm);
    const extensionFactories =
      !hasCustomArm && (arm === CONDENSE_ARM || arm === SIEVE_ARM)
        ? [
            createCondenseExtension({
              mode: arm,
              onCompaction: handleCondense,
            }),
          ]
        : resolveArmExtensions(arm, options.armExtensions, sessionContext);
    const tools = createSandboxedToolDefinitions({ role: "execution", projectRoot: workspace }, probeSandbox(workspace, options));

    const settingsManager = SettingsManager.inMemory({
      compaction: plan,
      retry: {
        enabled: options.retry?.enabled ?? STRESS_SESSION_RETRY.enabled,
        maxRetries: options.retry?.maxRetries ?? STRESS_SESSION_RETRY.maxRetries,
        baseDelayMs: options.retry?.baseDelayMs ?? STRESS_SESSION_RETRY.baseDelayMs,
      },
    });

    let resourceLoader: ResourceLoader = plainResourceLoader(systemPrompt);
    if (extensionFactories.length > 0) {
      resourceLoader = new DefaultResourceLoader({
        cwd: workspace,
        agentDir: workspace,
        settingsManager,
        noExtensions: true,
        extensionFactories: [...extensionFactories],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPrompt,
      });
      await resourceLoader.reload();
    }

    const extensionToolNames = resourceLoader
      .getExtensions()
      .extensions.flatMap((extension) => Array.from(extension.tools.keys()));
    const allowedToolNames = [...new Set([...tools.map((tool) => tool.name), ...extensionToolNames])];

    const { session } = await createAgentSession({
      cwd: workspace,
      modelRuntime: options.modelRuntime,
      model,
      thinkingLevel: options.binding.thinkingLevel as never,
      tools: allowedToolNames,
      noTools: "builtin",
      customTools: tools,
      resourceLoader,
      sessionManager: SessionManager.inMemory(workspace),
      settingsManager,
    });

    const unsubscribe = session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") {
        const message = event.message as {
          usage?: PiUsage;
          stopReason?: string;
          errorMessage?: string;
          content?: Array<{ type: string; text?: string }>;
        };
        const text = (message.content ?? [])
          .map((part) => (part.type === "text" ? part.text ?? "" : ""))
          .join("");
        emit({
          type: "assistant",
          contextTokens: message.usage ? calculateContextTokens(message.usage as never) : 0,
          usage: toUsageSummary(message.usage, 1),
          stopReason: message.stopReason,
          errorMessage: message.errorMessage,
          text,
        });
      } else if (event.type === "tool_execution_start") {
        emit({ type: "tool", toolCallId: event.toolCallId, toolName: event.toolName, args: event.args });
      } else if (event.type === "tool_execution_end") {
        emit({
          type: "tool_end",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          isError: event.isError,
          ...(CAPTURED_RESULT_TOOL_NAMES.has(event.toolName)
            ? { resultText: extractToolResultText((event as { result?: unknown }).result) }
            : {}),
        });
      } else if (event.type === "compaction_start") {
        emit({ type: "compaction_start", reason: event.reason });
      } else if (event.type === "compaction_end") {
        const usage = event.result?.usage as PiUsage | undefined;
        emit({
          type: "compaction",
          reason: event.reason,
          failed: event.aborted || event.result === undefined,
          tokensBefore: event.result?.tokensBefore,
          summary: event.result?.summary,
          usage: usage ? toUsageSummary(usage, 1) : undefined,
          errorMessage: event.errorMessage,
        });
      } else if (
        event.type === "turn_start" ||
        event.type === "turn_end" ||
        event.type === "message_start" ||
        event.type === "message_update" ||
        event.type === "message_end" ||
        event.type === "auto_retry_start" ||
        event.type === "auto_retry_end"
      ) {
        const role =
          "message" in event && event.message && typeof event.message === "object" && "role" in event.message
            ? String((event.message as { role?: unknown }).role ?? "")
            : undefined;
        emit({
          type: "session_activity",
          eventType: event.type,
          ...(role ? { role } : {}),
        });
      }
    });

    const probe: ProbeSession = {
      prompt: (text) => session.prompt(text),
      subscribe: (listener) => {
        listeners.push(listener);
      },
      abort: async () => {
        await session.abort();
      },
      dispose: async () => {
        unsubscribe();
        session.dispose();
      },
    };
    return probe;
  };
}

/** Run the probe workspace's unit tests inside the sandbox; model-written code never runs on the host. */
export function createSandboxedTestRunner(options: PiProbeSessionOptions): (workspace: string) => Promise<boolean | undefined> {
  return async (workspace) => {
    try {
      const result = await probeSandbox(workspace, options).execBash("python3 -B -m unittest discover -s tests", {
        timeoutMs: 120_000,
      });
      return result.exitCode === 0;
    } catch {
      return undefined;
    }
  };
}
