import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AgentSessionRuntime,
  calculateContextTokens,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import type { SessionRetryOptions } from "../agent-runtime/pi-session-factory.js";
import type { UsageSummary } from "../agent-runtime/results.js";
import { resolveProductPaths, type ProductPaths } from "../app-shell/paths.js";
import {
  createProductRuntime,
  type CreateProductRuntimeOptions,
} from "../app-shell/runtime.js";
import type { SafetyMode } from "../tool-policy/guarded-tools.js";
import type { RevealMode } from "./compaction-probe.js";
import {
  classifyLedgerExtractionError,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
} from "./compaction-stress.js";
import type { EvaluationFeatures } from "./features.js";

export const PRODUCT_STRESS_SESSION_RETRY: Readonly<Required<SessionRetryOptions>> = {
  enabled: true,
  maxRetries: 5,
  baseDelayMs: 4_000,
};

export interface ProductArmConfig {
  name: string;
  description: string;
  revealMode: RevealMode;
  features: EvaluationFeatures;
  /** Optional product runtime overrides (e.g. memoryMode, compactionLedger, ledger tuning, compaction, retry, or debug flags). */
  runtimeOptions?: Partial<
    Pick<
      CreateProductRuntimeOptions,
      "features" | "compaction" | "retry" | "debug" | "memoryMode" | "userRules" | "compactionLedger" | "ledger"
    >
  >;
}

export interface ProductSessionCreatedInfo {
  arm: string;
  sessionNumber?: 1 | 2;
  workspace: string;
  stateDir: string;
  paths: ProductPaths;
  toolNames: string[];
  runtime: AgentSessionRuntime;
}

export interface BaseProductProbeSessionOptions {
  modelRuntime: ModelRuntime;
  binding: { provider: string; modelId: string; thinkingLevel?: ThinkingLevel };
  /** Execution safety boundary; defaults to `"bwrap"` (network off). */
  safetyMode?: SafetyMode;
  bwrapExecutable?: string;
  /** Whether Pi session JSONLs are persisted inside the isolated stateDir; defaults to `true`. */
  persistent?: boolean;
  /** Optional Pi auto-retry override. Defaults to `{ enabled: true, maxRetries: 5, baseDelayMs: 4000 }`. */
  retry?: SessionRetryOptions;
  /** Optional read-only hook invoked once each underlying product runtime is created. */
  onSessionCreated?: (info: ProductSessionCreatedInfo) => void;
}

export interface SharedProductProbeSessionOptions extends BaseProductProbeSessionOptions {
  /** Temp directory prefix when a session allocates its own isolated state directory. */
  stateDirPrefix?: string;
  /** Resolve an arm name and optional armConfig into a concrete `ProductArmConfig`. */
  resolveArm: (arm: string, armConfig?: unknown) => ProductArmConfig;
}

/** Derive an isolated ProductPaths hierarchy rooted inside `stateDir`. */
export function productPathsForStateDir(stateDir: string): ProductPaths {
  return resolveProductPaths(
    {
      HOME: stateDir,
      XDG_CONFIG_HOME: path.join(stateDir, "config"),
      XDG_DATA_HOME: path.join(stateDir, "data"),
      XDG_CACHE_HOME: path.join(stateDir, "cache"),
    },
    "linux",
  );
}

/** The model's real context window, needed to turn a context budget into `reserveTokens`. */
export function modelContextWindowForProduct(
  options: Pick<BaseProductProbeSessionOptions, "modelRuntime" | "binding">,
): number {
  const model = options.modelRuntime.getModel(options.binding.provider, options.binding.modelId);
  if (!model) throw new Error(`Model ${options.binding.provider}/${options.binding.modelId} is unavailable`);
  return model.contextWindow ?? 0;
}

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

const CAPTURED_RESULT_TOOL_NAMES = new Set(["search_memory", "get_memory", "remember", "recall_output", "grep", "bash"]);

export interface BuildProductProbeRuntimeOptionsInput {
  workspace: string;
  paths: ProductPaths;
  plan: { enabled: boolean; reserveTokens?: number; keepRecentTokens?: number };
  arm: ProductArmConfig;
  options: Pick<
    BaseProductProbeSessionOptions,
    "modelRuntime" | "binding" | "safetyMode" | "bwrapExecutable" | "persistent" | "retry"
  >;
  observer?: CreateProductRuntimeOptions["observer"];
}

/**
 * Construct the exact `CreateProductRuntimeOptions` passed to `createProductRuntime` for a
 * product-runtime probe arm. Exported so tests can verify option parity across arms directly.
 */
export function buildProductProbeRuntimeOptions(
  input: BuildProductProbeRuntimeOptionsInput,
): CreateProductRuntimeOptions {
  const { workspace, paths, plan, arm, options, observer } = input;
  const thinkingLevel: ThinkingLevel = options.binding.thinkingLevel ?? "off";
  const modelBinding = {
    provider: options.binding.provider,
    modelId: options.binding.modelId,
    thinkingLevel,
  };
  const memoryModelBinding = {
    provider: options.binding.provider,
    modelId: options.binding.modelId,
  };
  return {
    cwd: workspace,
    paths,
    persistent: options.persistent ?? true,
    headless: true,
    safetyMode: options.safetyMode ?? "bwrap",
    sandbox: {
      networkEnabled: false,
      ...(options.bwrapExecutable ? { bwrapExecutable: options.bwrapExecutable } : {}),
    },
    modelRuntime: options.modelRuntime,
    model: modelBinding,
    memoryModel: memoryModelBinding,
    features: {
      ...arm.features,
      ...(arm.runtimeOptions?.features ?? {}),
    },
    memoryMode: arm.runtimeOptions?.memoryMode,
    // Off unless an arm asks, so results stay comparable with runs recorded before user rules existed.
    userRules: arm.runtimeOptions?.userRules ?? false,
    compactionLedger: arm.runtimeOptions?.compactionLedger ?? false,
    ledger: arm.runtimeOptions?.ledger,
    compaction: arm.runtimeOptions?.compaction ?? plan,
    retry: arm.runtimeOptions?.retry ?? options.retry ?? PRODUCT_STRESS_SESSION_RETRY,
    debug: arm.runtimeOptions?.debug,
    ...(observer ? { observer } : {}),
  };
}

/**
 * Shared `ProbeSessionFactory` backed by the real product runtime (`createProductRuntime`).
 *
 * Used by both the cross-session product adapter and the single-session compaction-stress
 * product adapter. Each session runs with `cwd = workspace`, isolated per-trial `ProductPaths`
 * under `stateDir` (allocated and cleaned up on dispose when the caller does not pass one),
 * `safetyMode: "bwrap"` with network disabled, headless mode, `model` bound to the caller's
 * model binding, and `memoryModel` bound to the same provider/model without an explicit
 * `thinkingLevel` so product defaults apply.
 *
 * Note on system prompts: like `createProductRuntime`, the session runs under the product's
 * `BASE_SYSTEM_PROMPT` (since delegation is off) plus the ambient `<context-packet>` envelope,
 * ignoring `PROBE_SYSTEM_PROMPT`.
 */
export function createSharedProductProbeSessionFactory(
  options: SharedProductProbeSessionOptions,
): ProbeSessionFactory {
  const stateDirPrefix = options.stateDirPrefix ?? "context-agent-prod-";

  return async ({ workspace, plan, arm, armConfig, stateDir, sessionNumber }) => {
    const resolvedArm = options.resolveArm(arm, armConfig);

    const model = options.modelRuntime.getModel(options.binding.provider, options.binding.modelId);
    if (!model) throw new Error(`Model ${options.binding.provider}/${options.binding.modelId} is unavailable`);

    let ownedStateDir: string | undefined;
    const effectiveStateDir = stateDir ?? (ownedStateDir = await mkdtemp(path.join(os.tmpdir(), stateDirPrefix)));
    const paths = productPathsForStateDir(effectiveStateDir);

    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    // Buffer events emitted during createProductRuntime (such as a fast skipped startup
    // consolidation) so they are delivered as soon as the runner attaches its listener.
    const pendingEvents: ProbeSessionEvent[] = [];
    const emit = (event: ProbeSessionEvent): void => {
      if (listeners.length === 0) {
        pendingEvents.push(event);
        return;
      }
      for (const listener of listeners) listener(event);
    };

    let runtime: AgentSessionRuntime;
    try {
      runtime = await createProductRuntime(
        buildProductProbeRuntimeOptions({
          workspace,
          paths,
          plan,
          arm: resolvedArm,
          options,
          observer: {
          onFlush: (event) => {
            emit({
              type: "arm_stat",
              source: "memory_flush",
              usage: event.usage,
              stats: {
                status: event.status,
                trigger: event.trigger,
                chars: event.chars,
                ...(event.redacted ? { redacted: event.redacted } : {}),
              },
            });
          },
          onLedgerExtraction: (record) => {
            emit({
              type: "arm_stat",
              source: "ledger_extraction",
              usage: record.usage,
              stats: {
                trigger: record.trigger ?? "compaction",
                reason: record.reason,
                compactionIndex: record.compactionIndex,
                ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
                entriesAdded: record.entriesAdded,
                entriesSuperseded: record.entriesSuperseded,
                entriesEvicted: record.entriesEvicted,
                activeCount: record.activeCount,
                renderedTokenEstimate: record.renderedTokenEstimate,
                renderedLedger: record.renderedLedger,
                durationMs: record.durationMs,
                condenserChunksDetected: record.condenserChunksDetected,
                precision: record.precision,
                ...(record.indexedOutputsCompacted !== undefined
                  ? { indexedOutputsCompacted: record.indexedOutputsCompacted }
                  : {}),
                ...(record.indexedOutputsRendered !== undefined
                  ? { indexedOutputsRendered: record.indexedOutputsRendered }
                  : {}),
                ...(record.addedEntries
                  ? {
                      addedEntries: record.addedEntries.map((entry) => ({
                        id: entry.id,
                        kind: entry.kind,
                        source: entry.source ?? "environment",
                        durability: entry.durability,
                        claim: entry.claim,
                      })),
                    }
                  : {}),
                ...(record.evictedIds && record.evictedIds.length > 0 ? { evictedIds: record.evictedIds } : {}),
                ...(record.supersededExternalIds && record.supersededExternalIds.length > 0
                  ? { supersededExternalIds: record.supersededExternalIds }
                  : {}),
                ...(record.extractionRetries ? { extractionRetries: record.extractionRetries } : {}),
                ...(record.spansCarriedOver ? { spansCarriedOver: record.spansCarriedOver } : {}),
                ...(record.spansRecoveredViaCarryOver
                  ? { spansRecoveredViaCarryOver: record.spansRecoveredViaCarryOver }
                  : {}),
                ...(record.spansLost ? { spansLost: record.spansLost } : {}),
                ...(record.error
                  ? { error: record.error, errorKind: classifyLedgerExtractionError(record.error) }
                  : {}),
              },
            });
          },
          onRecallOutput: (record) => {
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
          },
          onGrepFallthrough: (record) => {
            emit({
              type: "arm_stat",
              source: "grep_fallthrough",
              stats: {
                pattern: record.pattern,
                ignoreCase: record.ignoreCase,
                literal: record.literal,
                matched: record.matched,
                searchedOutputs: record.searchedOutputs,
                matchedOutputs: record.matchedOutputs,
                totalMatchedOutputs: record.totalMatchedOutputs,
                shownLines: record.shownLines,
                totalMatches: record.totalMatches,
                omittedMatches: record.omittedMatches,
                appendedChars: record.appendedChars,
                matchedOutputIds: record.matchedOutputIds,
                ...(record.skippedReason ? { skippedReason: record.skippedReason } : {}),
              },
            });
          },
          onMemoryModelCall: (event) => {
            emit({
              type: "memory_call",
              kind: event.kind,
              phase: event.phase,
            });
          },
          onPendingEvent: (event) => {
            emit({
              type: "arm_stat",
              source: "ledger_pending",
              usage: event.usage,
              stats: {
                action: event.action,
                pendingId: event.pendingId,
                sessionId: event.sessionId,
                ...(event.entriesAdded !== undefined ? { entriesAdded: event.entriesAdded } : {}),
                ...(event.reason ? { reason: event.reason } : {}),
                ...(event.error ? { error: event.error } : {}),
              },
            });
          },
          onRecentObservations: (snapshot) => {
            emit({
              type: "arm_stat",
              source: "recent_observations",
              stats: {
                rendered: snapshot.text,
                includedIds: snapshot.includedIds,
                cappedOutIds: snapshot.cappedOutIds,
                stalenessFlags: snapshot.stalenessFlags,
                tokenEstimate: snapshot.tokenEstimate,
              },
            });
          },
          onConsolidation: (outcome) => {
            emit({
              type: "arm_stat",
              source: "memory_consolidation",
              usage: "usage" in outcome ? outcome.usage : undefined,
              stats: {
                status: outcome.status,
                ...("reason" in outcome ? { reason: outcome.reason } : {}),
                ...(outcome.status === "completed"
                  ? {
                      charsWritten: outcome.charsWritten,
                      topicsWritten: outcome.topicsWritten,
                      cleaned: outcome.cleanedStems.length,
                    }
                  : {}),
                ...(outcome.status === "nothing-to-consolidate"
                  ? { declined: outcome.declinedStems.length }
                  : {}),
              },
            });
          },
          onContextPacket: (packet) => {
            const memoryTexts = packet.sections["Curated Memory"].map((candidate) => candidate.content);
            const constraintTexts = packet.sections.Constraints.map((candidate) => candidate.content);
            const recentTexts = packet.sections["Recent observations"].map((candidate) => candidate.content);
            const injectedText = [...memoryTexts, ...constraintTexts, ...recentTexts].filter(Boolean).join("\n\n");
            emit({
              type: "arm_stat",
              source: "context_packet",
              stats: {
                packetId: packet.id,
                revision: packet.revision,
                tokenEstimate: packet.budget.tokenEstimate,
                tokenBudget: packet.budget.tokenBudget,
                memoryCandidateCount: memoryTexts.length,
                constraintCandidateCount: constraintTexts.length,
                recentObservationsCandidateCount: recentTexts.length,
                recentObservationsText: recentTexts.join("\n\n"),
                injectedText,
              },
            });
          },
          },
        }),
      );
    } catch (error) {
      if (ownedStateDir) {
        await rm(ownedStateDir, { recursive: true, force: true }).catch(() => undefined);
      }
      throw error;
    }

    const toolNames = runtime.session.getAllTools().map((tool) => tool.name);
    options.onSessionCreated?.({
      arm: resolvedArm.name,
      sessionNumber,
      workspace,
      stateDir: effectiveStateDir,
      paths,
      toolNames,
      runtime,
    });

    const unsubscribe = runtime.session.subscribe((event) => {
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
      prompt: (text) => runtime.session.prompt(text),
      subscribe: (listener) => {
        listeners.push(listener);
        if (pendingEvents.length > 0) {
          for (const queued of pendingEvents.splice(0)) listener(queued);
        }
      },
      abort: async () => {
        await runtime.session.abort();
      },
      dispose: async () => {
        try {
          // Wait for the real product shutdown path (session_shutdown -> shutdown flush -> drain).
          // Listeners remain attached during dispose so shutdown flush/consolidation stats arrive.
          await runtime.dispose();
        } finally {
          unsubscribe();
          if (ownedStateDir) {
            await rm(ownedStateDir, { recursive: true, force: true }).catch(() => undefined);
          }
        }
      },
    };
    return probe;
  };
}
