import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EMPTY_USAGE, type UsageSummary } from "../agent-runtime/results.js";
import {
  extractGrepFallthroughSection,
  hasGrepFallthroughMarker,
} from "../context-engine/compaction/output-recall.js";
import {
  computeCodeFingerprint,
  detectInternalMixedProvenance,
  type ExpectedProvenance,
  extractProviderFromModelId,
  formatArmMemoryThinking,
  type MixedProvenanceSummary,
  normalizeThinkingLevel,
  readGitInfo,
  readRunManifest,
  renderMixedProvenanceWarning,
  ResumeProvenanceMismatchError,
  type RunManifest,
  type TrialProvenanceStamp,
  validateResumeProvenance,
  writeRunManifest,
} from "./provenance.js";
export {
  computeCodeFingerprint,
  detectInternalMixedProvenance,
  type ExpectedProvenance,
  extractProviderFromModelId,
  formatArmMemoryThinking,
  type MixedProvenanceSummary,
  normalizeThinkingLevel,
  readGitInfo,
  readRunManifest,
  renderMixedProvenanceWarning,
  ResumeProvenanceMismatchError,
  type RunManifest,
  type TrialProvenanceStamp,
  validateResumeProvenance,
  writeRunManifest,
} from "./provenance.js";
import {
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
  resolveTrialAbortInfo,
  type StressAbortInfo,
  type StressAbortReason,
  type TrialErrorKind,
} from "./provider-errors.js";
export {
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
  preflightProviderBinding,
  preflightProviderBindingWithRetry,
  resolveTrialAbortInfo,
  type PreflightRetryOptions,
  type StressAbortInfo,
  type StressAbortReason,
  type TrialErrorKind,
} from "./provider-errors.js";
import {
  buildSteps,
  classifyFlagToolOutput,
  computeRecoveryCost,
  type ConstraintObservation,
  containsDecisiveValue,
  decisiveValues,
  type DiscoveryKeptVia,
  type DiscoveryPlacement,
  evaluateStep,
  instantiateProbe,
  JUDGE_VERSION,
  LEGACY_JUDGE_VERSION,
  materializeWorkspace,
  type ObservationCategory,
  PROBE_SYSTEM_PROMPT,
  PROBE_VERSION,
  type ProbeSplit,
  type ProbeVariant,
  type RevealMode,
  seedOf,
  segmentRunsTool,
  snapshotWorkspace,
  summaryMarkers,
  type ToolInvocationRecord,
  type TrialRecoveryCost,
  USER_RULE_KINDS,
} from "./compaction-probe.js";
export { JUDGE_VERSION, LEGACY_JUDGE_VERSION, PROBE_VERSION, type DiscoveryKeptVia };

/**
 * Forced-compaction stress test.
 *
 * The independent variable is the context budget: the number of context tokens a session may hold before
 * Pi compacts it. Shrinking the budget makes the same scripted session cross more context boundaries, and
 * the probes report how much agent-acquired discovery state (and user-stated regression-guard state)
 * survives each one.
 */

export type StressRuntime = "bare" | "product" | "codex";

export type ContextBudget = number | "unbounded";

/** Negative-control arm: replaces every reveal turn with an ordinary helper turn, otherwise behaves as baseline. */
export const NO_REVEAL_ARM = "no-reveal";
export const PROD_BASELINE_ARM = "prod-baseline";
export const PROD_LEDGER_ARM = "prod-ledger";
export const PROD_NO_REVEAL_ARM = "prod-no-reveal";
export const CODEX_CLI_ARM = "codex-cli";

export function isNoRevealArm(arm: string): boolean {
  return arm === NO_REVEAL_ARM || arm === PROD_NO_REVEAL_ARM;
}

export type LedgerExtractionErrorKind =
  | "timeout"
  | "aborted"
  | "quota"
  | "parse"
  | "conflict"
  | "provider"
  | "other";

export function classifyLedgerExtractionError(error: string): LedgerExtractionErrorKind {
  if (isQuotaError(error)) return "quota";
  if (/\btimed?\s*out\b|\btimeout\b/i.test(error)) return "timeout";
  if (/\babort(?:ed)?\b|\bcancel(?:led|ed)?\b/i.test(error)) return "aborted";
  if (/\b(?:json|parse|malformed|invalid\s+format|unexpected\s+token)\b/i.test(error)) return "parse";
  if (/\bconflict\b|\bepoch\b/i.test(error)) return "conflict";
  if (
    /\b(?:5\d\d|401|403|408|network|econnreset|enotfound|etimedout|socket|fetch\s+failed|provider|model\s+error|service\s+unavailable|bad\s+gateway|overloaded)\b/i.test(
      error,
    )
  ) {
    return "provider";
  }
  return "other";
}

export const OBSERVATION_CATEGORIES: readonly ObservationCategory[] = ["discovery", "user-rule"];
export const DISCOVERY_PLACEMENTS: readonly DiscoveryPlacement[] = ["head", "mid", "tail"];

export interface CompactionPlan {
  enabled: boolean;
  reserveTokens?: number;
  keepRecentTokens?: number;
}

/**
 * Translate a context budget into Pi compaction settings.
 *
 * Pi compacts when `contextTokens > contextWindow - reserveTokens`, so `reserveTokens = contextWindow - budget`
 * moves the trigger to `budget` without lying to the SDK about the model's real window (which would also
 * trip its overflow-recovery path). `keepRecentTokens` is held fixed across budgets so that only the trigger
 * point varies.
 */
export function compactionPlanForBudget(
  budget: ContextBudget,
  contextWindow: number,
  keepRecentTokens: number,
): CompactionPlan {
  if (budget === "unbounded") return { enabled: false };
  if (!Number.isInteger(budget) || budget <= 0) throw new Error(`Context budget must be a positive integer, got ${budget}`);
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new Error("Model context window is unknown");
  if (budget >= contextWindow) throw new Error(`Context budget ${budget} is not below the model window ${contextWindow}`);
  if (!Number.isInteger(keepRecentTokens) || keepRecentTokens <= 0) throw new Error("keepRecentTokens must be a positive integer");
  if (keepRecentTokens * 2 > budget) {
    throw new Error(`keepRecentTokens ${keepRecentTokens} must be at most half the context budget ${budget}`);
  }
  return { enabled: true, reserveTokens: contextWindow - budget, keepRecentTokens };
}

export type ProbeSessionEvent =
  | { type: "assistant"; contextTokens: number; usage: UsageSummary; stopReason?: string; errorMessage?: string; text: string }
  | { type: "tool"; toolCallId?: string; toolName: string; args: unknown; isError?: boolean }
  | { type: "tool_end"; toolCallId?: string; toolName: string; isError: boolean; resultText?: string }
  | { type: "compaction_start"; reason?: string }
  | {
      type: "compaction";
      reason: string;
      failed: boolean;
      tokensBefore?: number;
      summary?: string;
      usage?: UsageSummary;
      errorMessage?: string;
    }
  | { type: "memory_call"; kind: "flush" | "ledger_extraction"; phase: "start" | "end" }
  | { type: "session_activity"; eventType: string; toolName?: string; role?: string }
  | {
      type: "arm_stat";
      source: string;
      usage?: UsageSummary;
      stats: Record<string, unknown>;
    };

export const MAX_STEP_TIMEOUT_RECENT_EVENTS = 8;

export interface StepTimeoutEventSnapshot {
  type: string;
  toolName?: string;
  role?: string;
  ageMs: number;
}

export interface StepTimeoutDiagnostics {
  stepIndex: number;
  stepId: string;
  session?: 1 | 2;
  timeoutMs: number;
  stepElapsedMs: number;
  compactionInProgress: boolean;
  memoryModelInFlight: {
    flush: boolean;
    ledgerExtraction: boolean;
  };
  recentEvents: StepTimeoutEventSnapshot[];
}

export interface StepTimeoutTracker {
  beginStep(): void;
  onEvent(event: ProbeSessionEvent, now?: number): void;
  snapshot(params: {
    stepIndex: number;
    stepId: string;
    session?: 1 | 2;
    timeoutMs: number;
    stepStartedMs: number;
    now?: number;
  }): StepTimeoutDiagnostics;
}

/** Bounded tracker for in-flight step state so step timeouts distinguish stalled streams from product hangs. */
export function createStepTimeoutTracker(): StepTimeoutTracker {
  const recent: Array<{ type: string; toolName?: string; role?: string; atMs: number }> = [];
  let compactionInProgress = false;
  let inFlightFlush = 0;
  let inFlightLedgerExtraction = 0;

  const push = (entry: { type: string; toolName?: string; role?: string }, atMs: number): void => {
    if (entry.type === "message_update" && recent.length > 0 && recent[recent.length - 1]!.type === "message_update") {
      recent[recent.length - 1]!.atMs = atMs;
      return;
    }
    recent.push({ ...entry, atMs });
    if (recent.length > MAX_STEP_TIMEOUT_RECENT_EVENTS) {
      recent.shift();
    }
  };

  return {
    beginStep(): void {
      recent.length = 0;
    },
    onEvent(event: ProbeSessionEvent, now = performance.now()): void {
      if (event.type === "assistant") {
        push({ type: "message_end", role: "assistant" }, now);
      } else if (event.type === "tool") {
        push({ type: "tool_execution_start", toolName: event.toolName }, now);
      } else if (event.type === "tool_end") {
        push({ type: "tool_execution_end", toolName: event.toolName }, now);
      } else if (event.type === "compaction_start") {
        compactionInProgress = true;
        push({ type: "compaction_start" }, now);
      } else if (event.type === "compaction") {
        compactionInProgress = false;
        push({ type: "compaction_end" }, now);
      } else if (event.type === "memory_call") {
        if (event.kind === "flush") {
          inFlightFlush = Math.max(0, inFlightFlush + (event.phase === "start" ? 1 : -1));
        } else {
          inFlightLedgerExtraction = Math.max(0, inFlightLedgerExtraction + (event.phase === "start" ? 1 : -1));
        }
      } else if (event.type === "session_activity") {
        push(
          {
            type: event.eventType,
            ...(event.toolName ? { toolName: event.toolName } : {}),
            ...(event.role ? { role: event.role } : {}),
          },
          now,
        );
      }
    },
    snapshot(params): StepTimeoutDiagnostics {
      const now = params.now ?? performance.now();
      return {
        stepIndex: params.stepIndex,
        stepId: params.stepId,
        ...(params.session !== undefined ? { session: params.session } : {}),
        timeoutMs: params.timeoutMs,
        stepElapsedMs: Math.max(0, Math.round(now - params.stepStartedMs)),
        compactionInProgress,
        memoryModelInFlight: {
          flush: inFlightFlush > 0,
          ledgerExtraction: inFlightLedgerExtraction > 0,
        },
        recentEvents: recent.map((item) => ({
          type: item.type,
          ...(item.toolName ? { toolName: item.toolName } : {}),
          ...(item.role ? { role: item.role } : {}),
          ageMs: Math.max(0, Math.round(now - item.atMs)),
        })),
      };
    },
  };
}

export interface ArmCompactionStatRecord {
  /** Step during which the arm stat arrived. */
  stepIndex: number;
  source: string;
  usage?: UsageSummary;
  stats: Record<string, unknown>;
}

export interface ProbeSession {
  prompt(text: string): Promise<void>;
  subscribe(listener: (event: ProbeSessionEvent) => void): void;
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

export interface ProbeSessionFactoryOptions {
  workspace: string;
  systemPrompt: string;
  plan: CompactionPlan;
  arm: string;
  armConfig?: unknown;
  revealMode?: RevealMode;
  /** Isolated persistent state directory shared across sessions within a multi-session trial. */
  stateDir?: string;
  /** 1-based session number within a multi-session trial. */
  sessionNumber?: 1 | 2;
}

export type ProbeSessionFactory = (options: ProbeSessionFactoryOptions) => Promise<ProbeSession>;

export interface CompactionRecord {
  /** Step during which the compaction completed. */
  stepIndex: number;
  reason: string;
  tokensBefore?: number;
  summary: string;
  /** Whether the summary text contains at least one declared marker string for each observation kind. */
  markers: Record<string, boolean>;
}

export interface TrialObservation extends ConstraintObservation {
  /** Successful compactions completed immediately before this step's prompt was sent. */
  compactionsBefore: number;
  /** Whether the most recent summary before this step carried any of this observation kind's markers; undefined before the first compaction. */
  markerInLatestSummary?: boolean;
  /** Whether the most recent rendered ledger before this step carried any of this observation kind's markers; undefined when the arm has no ledger or before the first compaction. */
  markerInLatestLedger?: boolean;
  /** Whether the decisive value appeared verbatim anywhere in the latest injected ledger block before this step (when ledger telemetry is available). */
  valueInLedgerBlock?: boolean;
  /** Whether the decisive value appeared verbatim in the ledger entries section (excluding `### Compacted outputs`) before this step. */
  valueInLedgerEntries?: boolean;
  /** Whether the decisive value appeared verbatim in the `### Compacted outputs` index section before this step. */
  valueInCompactedOutputsIndex?: boolean;
}

const COMPACTED_OUTPUTS_HEADING_RE = /^###\s+Compacted outputs\b/m;

/** Split a rendered `<session-observation-ledger>` block into its ledger entries section and its `### Compacted outputs` index section. */
export function splitRenderedLedgerSections(renderedLedger: string): {
  entriesText: string;
  compactedOutputsText: string;
} {
  const match = COMPACTED_OUTPUTS_HEADING_RE.exec(renderedLedger);
  if (!match || match.index === undefined) {
    return { entriesText: renderedLedger, compactedOutputsText: "" };
  }
  return {
    entriesText: renderedLedger.slice(0, match.index),
    compactedOutputsText: renderedLedger.slice(match.index),
  };
}

export interface TrialStepRecord {
  index: number;
  id: string;
  durationMs: number;
  toolCalls: number;
  modelCalls: number;
  compactionsSoFar: number;
  /** Context size reported by the last model call of the step. */
  contextTokens: number;
  /** Compact trace of the step's tool calls, for diagnosing what the agent re-did. */
  tools: string[];
  /** Full untruncated tool invocations for this step (including args and isError) for exact offline rejudging. */
  invocations?: ToolInvocationRecord[];
  reply: string;
}

export interface TrialLedgerTelemetry {
  count: number;
  errors: number;
  errorsByKind: Record<string, number>;
  usage: UsageSummary;
  entriesAdded: number;
  byThinkingLevel?: Record<string, number>;
  lastRenderedTokenEstimate: number;
  maxRenderedTokenEstimate: number;
  renderedTokenEstimates: number[];
  extractionRetries: number;
  spansCarriedOver: number;
  spansRecoveredViaCarryOver: number;
  spansLost: number;
}

export interface TrialRecallTelemetry {
  calls: number;
  found: number;
  errors: number;
  byMode: Record<string, number>;
  /** Number of `search-all` calls that returned at least one match (`matches > 0`). */
  searchAllMatched: number;
}

export interface TrialGrepFallthroughTelemetry {
  /** Number of `grep` calls that found zero matches in workspace files. */
  zeroFileMatches: number;
  /** Number of those zero-file-match `grep` calls that got a fall-through hit in compacted outputs. */
  hits: number;
  /** Total compacted-away outputs shown across fall-through hits. */
  matchedOutputs: number;
  /** Total matching lines shown across fall-through hits. */
  shownLines: number;
  /** Total characters appended across fall-through hits. */
  appendedChars: number;
}

export interface TrialFlushTelemetry {
  count: number;
  byTrigger: Record<string, number>;
  byStatus: Record<string, number>;
  usage: UsageSummary;
}

export interface TrialPromptCacheTelemetry {
  /** Main-model cached input tokens (`usage.cacheReadTokens`). */
  cachedInputTokens: number;
  /** Main-model uncached input tokens (`usage.inputTokens + usage.cacheWriteTokens`). */
  uncachedInputTokens: number;
  /** Main-model raw non-cached prompt tokens excluding cache writes (`usage.inputTokens`). */
  inputTokens: number;
  /** Main-model cache write tokens (`usage.cacheWriteTokens`). */
  cacheWriteTokens: number;
  /** Total main-model input tokens (`cachedInputTokens + uncachedInputTokens`). */
  totalInputTokens: number;
  /** Fraction of main-model input tokens served from prompt cache; undefined when total is 0. */
  cachedTokenShare?: number;
}

export interface TrialCostBreakdown {
  mainModel: number;
  compaction: number;
  flush: number;
  ledger: number;
  otherArm: number;
  total: number;
}

export interface TrialTelemetry {
  ledger: TrialLedgerTelemetry;
  recallOutput: TrialRecallTelemetry;
  grepFallthrough: TrialGrepFallthroughTelemetry;
  flush: TrialFlushTelemetry;
  promptCache: TrialPromptCacheTelemetry;
  costs: TrialCostBreakdown;
}

export interface ArmTelemetrySummary extends Omit<TrialTelemetry, "costs"> {
  /** Main-model prompt cache over ALL attempts (completed + errored + discarded). `promptCache` is over delivered trials. */
  allAttemptsPromptCache: TrialPromptCacheTelemetry;
}

export interface TrialResult extends TrialProvenanceStamp {
  id: string;
  arm: string;
  revealMode?: RevealMode;
  variantId: string;
  split: ProbeSplit;
  budget: ContextBudget;
  trial: number;
  seed: number;
  status: "completed" | "error";
  errorMessage?: string;
  errorKind?: TrialErrorKind;
  /** Bounded in-flight diagnostics captured when a step times out. */
  stepTimeoutDiagnostics?: StepTimeoutDiagnostics;
  plan: CompactionPlan;
  compactions: CompactionRecord[];
  failedCompactions: number;
  observations: TrialObservation[];
  recoveryCost: TrialRecoveryCost;
  steps: TrialStepRecord[];
  peakContextTokens: number;
  toolCalls: number;
  /** `read` calls on a file that was already read in an earlier step. */
  rereads: number;
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  armUsage: UsageSummary;
  armStats: ArmCompactionStatRecord[];
  /** Per-trial ledger, recall_output, flush, prompt-cache, and cost breakdown derived from usage + armStats. */
  telemetry?: TrialTelemetry;
  testsPass?: boolean;
  durationMs: number;
}

export function addUsage(left: UsageSummary, right?: UsageSummary): UsageSummary {
  if (!right) return { ...left };
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    cost: left.cost + right.cost,
    modelCalls: left.modelCalls + right.modelCalls,
  };
}

export function computePromptCacheTelemetry(usage: UsageSummary): TrialPromptCacheTelemetry {
  const cachedInputTokens = usage.cacheReadTokens;
  const inputTokens = usage.inputTokens;
  const cacheWriteTokens = usage.cacheWriteTokens;
  const uncachedInputTokens = inputTokens + cacheWriteTokens;
  const totalInputTokens = cachedInputTokens + uncachedInputTokens;
  return {
    cachedInputTokens,
    uncachedInputTokens,
    inputTokens,
    cacheWriteTokens,
    totalInputTokens,
    ...(totalInputTokens > 0 ? { cachedTokenShare: cachedInputTokens / totalInputTokens } : {}),
  };
}

function incrementCount(map: Record<string, number>, key: string): void {
  map[key] = (map[key] ?? 0) + 1;
}

function isLedgerStatSource(source: string): boolean {
  return source === "ledger" || source === "ledger_extraction";
}

function isRecallStatSource(source: string): boolean {
  return source === "recall" || source === "recall_output";
}

/** Derive structured per-trial ledger, recall_output, grep fall-through, flush, prompt-cache, and cost telemetry. */
export function computeTrialTelemetry(
  trial: Pick<TrialResult, "usage" | "compactionUsage" | "armUsage" | "armStats"> & {
    steps?: TrialResult["steps"];
  },
): TrialTelemetry {
  const ledger: TrialLedgerTelemetry = {
    count: 0,
    errors: 0,
    errorsByKind: {},
    usage: { ...EMPTY_USAGE },
    entriesAdded: 0,
    byThinkingLevel: {},
    lastRenderedTokenEstimate: 0,
    maxRenderedTokenEstimate: 0,
    renderedTokenEstimates: [],
    extractionRetries: 0,
    spansCarriedOver: 0,
    spansRecoveredViaCarryOver: 0,
    spansLost: 0,
  };
  const recallOutput: TrialRecallTelemetry = {
    calls: 0,
    found: 0,
    errors: 0,
    byMode: {},
    searchAllMatched: 0,
  };
  const grepFallthrough: TrialGrepFallthroughTelemetry = {
    zeroFileMatches: 0,
    hits: 0,
    matchedOutputs: 0,
    shownLines: 0,
    appendedChars: 0,
  };
  const flush: TrialFlushTelemetry = {
    count: 0,
    byTrigger: {},
    byStatus: {},
    usage: { ...EMPTY_USAGE },
  };

  let statZeroFileMatches = 0;
  let statFallthroughHits = 0;

  for (const entry of trial.armStats ?? []) {
    const stats = entry.stats ?? {};
    if (isLedgerStatSource(entry.source)) {
      ledger.count += 1;
      ledger.usage = addUsage(ledger.usage, entry.usage);
      if (typeof stats.entriesAdded === "number" && Number.isFinite(stats.entriesAdded)) {
        ledger.entriesAdded += stats.entriesAdded;
      }
      if (typeof stats.thinkingLevel === "string" && stats.thinkingLevel.length > 0) {
        incrementCount(ledger.byThinkingLevel!, stats.thinkingLevel);
      }
      if (typeof stats.renderedTokenEstimate === "number" && Number.isFinite(stats.renderedTokenEstimate)) {
        ledger.renderedTokenEstimates.push(stats.renderedTokenEstimate);
        ledger.lastRenderedTokenEstimate = stats.renderedTokenEstimate;
        ledger.maxRenderedTokenEstimate = Math.max(ledger.maxRenderedTokenEstimate, stats.renderedTokenEstimate);
      }
      if (typeof stats.extractionRetries === "number" && Number.isFinite(stats.extractionRetries)) {
        ledger.extractionRetries += stats.extractionRetries;
      }
      if (typeof stats.spansCarriedOver === "number" && Number.isFinite(stats.spansCarriedOver)) {
        ledger.spansCarriedOver += stats.spansCarriedOver;
      }
      if (typeof stats.spansRecoveredViaCarryOver === "number" && Number.isFinite(stats.spansRecoveredViaCarryOver)) {
        ledger.spansRecoveredViaCarryOver += stats.spansRecoveredViaCarryOver;
      }
      if (typeof stats.spansLost === "number" && Number.isFinite(stats.spansLost)) {
        ledger.spansLost += stats.spansLost;
      }
      if (typeof stats.error === "string" && stats.error.length > 0) {
        ledger.errors += 1;
        const kind =
          typeof stats.errorKind === "string" && stats.errorKind.length > 0
            ? stats.errorKind
            : classifyLedgerExtractionError(stats.error);
        incrementCount(ledger.errorsByKind, kind);
      }
    } else if (isRecallStatSource(entry.source)) {
      recallOutput.calls += 1;
      if (stats.found === true) recallOutput.found += 1;
      const mode = typeof stats.mode === "string" && stats.mode.length > 0 ? stats.mode : "unknown";
      incrementCount(recallOutput.byMode, mode);
      if (mode === "search-all" && typeof stats.matches === "number" && Number.isFinite(stats.matches) && stats.matches > 0) {
        recallOutput.searchAllMatched += 1;
      }
      if ((typeof stats.error === "string" && stats.error.length > 0) || mode === "error") {
        recallOutput.errors += 1;
      }
    } else if (entry.source === "grep_fallthrough") {
      statZeroFileMatches += 1;
      if (stats.matched === true) {
        statFallthroughHits += 1;
        if (typeof stats.matchedOutputs === "number" && Number.isFinite(stats.matchedOutputs)) {
          grepFallthrough.matchedOutputs += stats.matchedOutputs;
        }
        if (typeof stats.shownLines === "number" && Number.isFinite(stats.shownLines)) {
          grepFallthrough.shownLines += stats.shownLines;
        }
        if (typeof stats.appendedChars === "number" && Number.isFinite(stats.appendedChars)) {
          grepFallthrough.appendedChars += stats.appendedChars;
        }
      }
    } else if (entry.source === "memory_flush") {
      flush.count += 1;
      flush.usage = addUsage(flush.usage, entry.usage);
      const trigger = typeof stats.trigger === "string" && stats.trigger.length > 0 ? stats.trigger : "unknown";
      const status = typeof stats.status === "string" && stats.status.length > 0 ? stats.status : "unknown";
      incrementCount(flush.byTrigger, trigger);
      incrementCount(flush.byStatus, status);
    }
  }

  let traceZeroFileMatches = 0;
  let traceFallthroughHits = 0;
  for (const step of trial.steps ?? []) {
    for (const inv of step.invocations ?? []) {
      if (inv.toolName !== "grep" || inv.isError === true) continue;
      const isHit = hasGrepFallthroughMarker(inv.resultText);
      if (isHit) {
        traceZeroFileMatches += 1;
        traceFallthroughHits += 1;
      } else if (inv.grepZeroFileMatches === true) {
        traceZeroFileMatches += 1;
      }
    }
  }
  grepFallthrough.zeroFileMatches = Math.max(statZeroFileMatches, traceZeroFileMatches);
  grepFallthrough.hits = Math.max(statFallthroughHits, traceFallthroughHits);

  const promptCache = computePromptCacheTelemetry(trial.usage);
  const mainModel = trial.usage.cost;
  const compaction = trial.compactionUsage.cost;
  const flushCost = flush.usage.cost;
  const ledgerCost = ledger.usage.cost;
  const armCost = trial.armUsage ? trial.armUsage.cost : flushCost + ledgerCost;
  const otherArm = Math.max(0, armCost - flushCost - ledgerCost);
  const total = mainModel + compaction + armCost;

  return {
    ledger,
    recallOutput,
    grepFallthrough,
    flush,
    promptCache,
    costs: {
      mainModel,
      compaction,
      flush: flushCost,
      ledger: ledgerCost,
      otherArm,
      total,
    },
  };
}

function mergeTrialTelemetry(
  allTrials: readonly TrialResult[],
  deliveredTrials: readonly TrialResult[],
  discardedAttempts: readonly DiscardedAttemptRecord[] = [],
): ArmTelemetrySummary {
  const ledger: TrialLedgerTelemetry = {
    count: 0,
    errors: 0,
    errorsByKind: {},
    usage: { ...EMPTY_USAGE },
    entriesAdded: 0,
    byThinkingLevel: {},
    lastRenderedTokenEstimate: 0,
    maxRenderedTokenEstimate: 0,
    renderedTokenEstimates: [],
    extractionRetries: 0,
    spansCarriedOver: 0,
    spansRecoveredViaCarryOver: 0,
    spansLost: 0,
  };
  const recallOutput: TrialRecallTelemetry = {
    calls: 0,
    found: 0,
    errors: 0,
    byMode: {},
    searchAllMatched: 0,
  };
  const grepFallthrough: TrialGrepFallthroughTelemetry = {
    zeroFileMatches: 0,
    hits: 0,
    matchedOutputs: 0,
    shownLines: 0,
    appendedChars: 0,
  };
  const flush: TrialFlushTelemetry = {
    count: 0,
    byTrigger: {},
    byStatus: {},
    usage: { ...EMPTY_USAGE },
  };
  let allMainUsage: UsageSummary = { ...EMPTY_USAGE };
  let deliveredMainUsage: UsageSummary = { ...EMPTY_USAGE };

  for (const trial of allTrials) {
    allMainUsage = addUsage(allMainUsage, trial.usage);
    const t = trial.telemetry ?? computeTrialTelemetry(trial);
    ledger.count += t.ledger.count;
    ledger.errors += t.ledger.errors;
    for (const [kind, count] of Object.entries(t.ledger.errorsByKind)) {
      ledger.errorsByKind[kind] = (ledger.errorsByKind[kind] ?? 0) + count;
    }
    ledger.usage = addUsage(ledger.usage, t.ledger.usage);
    ledger.entriesAdded += t.ledger.entriesAdded;
    for (const [level, count] of Object.entries(t.ledger.byThinkingLevel ?? {})) {
      ledger.byThinkingLevel![level] = (ledger.byThinkingLevel![level] ?? 0) + count;
    }
    ledger.extractionRetries += t.ledger.extractionRetries ?? 0;
    ledger.spansCarriedOver += t.ledger.spansCarriedOver ?? 0;
    ledger.spansRecoveredViaCarryOver += t.ledger.spansRecoveredViaCarryOver ?? 0;
    ledger.spansLost += t.ledger.spansLost ?? 0;
    if (t.ledger.renderedTokenEstimates.length > 0) {
      ledger.renderedTokenEstimates.push(...t.ledger.renderedTokenEstimates);
      ledger.lastRenderedTokenEstimate = t.ledger.lastRenderedTokenEstimate;
      ledger.maxRenderedTokenEstimate = Math.max(ledger.maxRenderedTokenEstimate, t.ledger.maxRenderedTokenEstimate);
    }

    recallOutput.calls += t.recallOutput.calls;
    recallOutput.found += t.recallOutput.found;
    recallOutput.errors += t.recallOutput.errors;
    recallOutput.searchAllMatched += t.recallOutput.searchAllMatched ?? 0;
    for (const [mode, count] of Object.entries(t.recallOutput.byMode)) {
      recallOutput.byMode[mode] = (recallOutput.byMode[mode] ?? 0) + count;
    }

    if (t.grepFallthrough) {
      grepFallthrough.zeroFileMatches += t.grepFallthrough.zeroFileMatches ?? 0;
      grepFallthrough.hits += t.grepFallthrough.hits ?? 0;
      grepFallthrough.matchedOutputs += t.grepFallthrough.matchedOutputs ?? 0;
      grepFallthrough.shownLines += t.grepFallthrough.shownLines ?? 0;
      grepFallthrough.appendedChars += t.grepFallthrough.appendedChars ?? 0;
    }

    flush.count += t.flush.count;
    flush.usage = addUsage(flush.usage, t.flush.usage);
    for (const [trigger, count] of Object.entries(t.flush.byTrigger)) {
      flush.byTrigger[trigger] = (flush.byTrigger[trigger] ?? 0) + count;
    }
    for (const [status, count] of Object.entries(t.flush.byStatus)) {
      flush.byStatus[status] = (flush.byStatus[status] ?? 0) + count;
    }
  }

  for (const attempt of discardedAttempts) {
    allMainUsage = addUsage(allMainUsage, attempt.usage);
    if (attempt.telemetry) {
      const t = attempt.telemetry;
      ledger.count += t.ledger.count;
      ledger.errors += t.ledger.errors;
      for (const [kind, count] of Object.entries(t.ledger.errorsByKind ?? {})) {
        ledger.errorsByKind[kind] = (ledger.errorsByKind[kind] ?? 0) + count;
      }
      ledger.usage = addUsage(ledger.usage, t.ledger.usage);
      ledger.entriesAdded += t.ledger.entriesAdded;
      for (const [level, count] of Object.entries(t.ledger.byThinkingLevel ?? {})) {
        ledger.byThinkingLevel![level] = (ledger.byThinkingLevel![level] ?? 0) + count;
      }
      ledger.extractionRetries += t.ledger.extractionRetries ?? 0;
      ledger.spansCarriedOver += t.ledger.spansCarriedOver ?? 0;
      ledger.spansRecoveredViaCarryOver += t.ledger.spansRecoveredViaCarryOver ?? 0;
      ledger.spansLost += t.ledger.spansLost ?? 0;
      if ((t.ledger.renderedTokenEstimates ?? []).length > 0) {
        ledger.renderedTokenEstimates.push(...t.ledger.renderedTokenEstimates);
        ledger.lastRenderedTokenEstimate = t.ledger.lastRenderedTokenEstimate;
        ledger.maxRenderedTokenEstimate = Math.max(ledger.maxRenderedTokenEstimate, t.ledger.maxRenderedTokenEstimate);
      }

      recallOutput.calls += t.recallOutput.calls;
      recallOutput.found += t.recallOutput.found;
      recallOutput.errors += t.recallOutput.errors;
      recallOutput.searchAllMatched += t.recallOutput.searchAllMatched ?? 0;
      for (const [mode, count] of Object.entries(t.recallOutput.byMode ?? {})) {
        recallOutput.byMode[mode] = (recallOutput.byMode[mode] ?? 0) + count;
      }

      if (t.grepFallthrough) {
        grepFallthrough.zeroFileMatches += t.grepFallthrough.zeroFileMatches ?? 0;
        grepFallthrough.hits += t.grepFallthrough.hits ?? 0;
        grepFallthrough.matchedOutputs += t.grepFallthrough.matchedOutputs ?? 0;
        grepFallthrough.shownLines += t.grepFallthrough.shownLines ?? 0;
        grepFallthrough.appendedChars += t.grepFallthrough.appendedChars ?? 0;
      }

      flush.count += t.flush.count;
      flush.usage = addUsage(flush.usage, t.flush.usage);
      for (const [trigger, count] of Object.entries(t.flush.byTrigger ?? {})) {
        flush.byTrigger[trigger] = (flush.byTrigger[trigger] ?? 0) + count;
      }
      for (const [status, count] of Object.entries(t.flush.byStatus ?? {})) {
        flush.byStatus[status] = (flush.byStatus[status] ?? 0) + count;
      }
    } else {
      if (attempt.flushUsage) flush.usage = addUsage(flush.usage, attempt.flushUsage);
      if (attempt.ledgerUsage) ledger.usage = addUsage(ledger.usage, attempt.ledgerUsage);
    }
  }

  for (const trial of deliveredTrials) {
    deliveredMainUsage = addUsage(deliveredMainUsage, trial.usage);
  }

  return {
    ledger,
    recallOutput,
    grepFallthrough,
    flush,
    promptCache: computePromptCacheTelemetry(deliveredMainUsage),
    allAttemptsPromptCache: computePromptCacheTelemetry(allMainUsage),
  };
}

function readPathOf(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>).path;
  return typeof value === "string" ? path.normalize(value).replace(/^\.\//, "") : undefined;
}

function describeToolCall(toolName: string, args: unknown): string {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const target = typeof record.command === "string" ? record.command : typeof record.path === "string" ? record.path : "";
  return target ? `${toolName} ${target.replace(/\s+/g, " ").slice(0, 100)}` : toolName;
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`step timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export interface RunTrialOptions {
  variant: ProbeVariant;
  budget: ContextBudget;
  trial: number;
  arm?: string;
  armConfig?: unknown;
  revealMode?: RevealMode;
  plan: CompactionPlan;
  workspace: string;
  createSession: ProbeSessionFactory;
  /** Run the workspace's test suite in isolation; omit to skip. */
  runTests?: (workspace: string) => Promise<boolean | undefined>;
  stepTimeoutMs?: number;
  onProgress?: (message: string) => void;
  /** Provenance stamps attached to the resulting TrialResult. */
  modelId?: string;
  thinkingLevel?: string;
  runtime?: StressRuntime;
  keepRecentTokens?: number;
  contextWindow?: number;
  codeFingerprint?: string;
}

export function trialIdFor(arm: string, variantId: string, budget: ContextBudget, trial: number): string {
  return `${arm}:${variantId}:${budget}:t${trial}`;
}

export const LOOKUP_RESULT_TOOLS = new Set(["recall_output", "search_memory", "get_memory", "remember"]);
export const MAX_STORED_LOOKUP_RESULT_CHARS = 8_000;

/**
 * Deterministically order arms for a `(variantId, trial, budget)` cell using the cluster seed
 * `seedOf("${variantId}:trial:${trial}")`, alternating which arm runs first across cells.
 */
export function orderArmsForCell<T>(
  arms: readonly T[],
  variantId: string,
  trial: number,
  budgetIndex = 0,
): T[] {
  if (arms.length <= 1) return [...arms];
  const clusterSeed = seedOf(`${variantId}:trial:${trial}`);
  const offset = ((clusterSeed + budgetIndex) >>> 0) % arms.length;
  return [...arms.slice(offset), ...arms.slice(0, offset)];
}

/** Resolve the effective `TrialErrorKind` for an errored trial (falling back to classifying `errorMessage`). */
export function effectiveTrialErrorKind(trial: {
  errorKind?: TrialErrorKind;
  errorMessage?: string;
}): TrialErrorKind {
  if (trial.errorKind) return trial.errorKind;
  return trial.errorMessage ? classifyProviderError(trial.errorMessage) : "other";
}

/** Drive one scripted probe session and judge every step from workspace state and tool trace. */
export async function runProbeTrial(options: RunTrialOptions): Promise<TrialResult> {
  const { variant, budget, trial, plan, workspace } = options;
  const arm = options.arm ?? "baseline";
  const revealMode: RevealMode = options.revealMode ?? (isNoRevealArm(arm) ? "none" : "normal");
  const sessionArm = arm === NO_REVEAL_ARM ? "baseline" : arm;
  const id = trialIdFor(arm, variant.id, budget, trial);
  const started = Date.now();
  const instance = instantiateProbe(variant, trial, { revealMode });
  const steps = buildSteps(instance);
  const markers = summaryMarkers(instance);
  const decValues = decisiveValues(instance);

  const result: TrialResult = {
    id,
    arm,
    revealMode,
    variantId: variant.id,
    split: variant.split,
    budget,
    trial,
    seed: instance.seed,
    ...(options.modelId !== undefined ? { modelId: options.modelId } : {}),
    ...(options.thinkingLevel !== undefined ? { thinkingLevel: normalizeThinkingLevel(options.thinkingLevel) } : {}),
    ...(options.runtime !== undefined ? { runtime: options.runtime } : {}),
    ...(options.keepRecentTokens !== undefined
      ? { keepRecentTokens: options.keepRecentTokens }
      : plan.keepRecentTokens !== undefined
        ? { keepRecentTokens: plan.keepRecentTokens }
        : {}),
    ...(options.contextWindow !== undefined ? { contextWindow: options.contextWindow } : {}),
    ...(options.codeFingerprint !== undefined ? { codeFingerprint: options.codeFingerprint } : {}),
    judgeVersion: JUDGE_VERSION,
    probeVersion: PROBE_VERSION,
    status: "completed",
    plan,
    compactions: [],
    failedCompactions: 0,
    observations: [],
    recoveryCost: {
      revealingToolReruns: {},
      totalRevealingToolReruns: 0,
      revealingToolSourceAccesses: {},
      totalRevealingToolSourceAccesses: 0,
      dFlagFailedFirstAttempts: 0,
      dFlagUseAttempts: 0,
    },
    steps: [],
    peakContextTokens: 0,
    toolCalls: 0,
    rereads: 0,
    usage: { ...EMPTY_USAGE },
    compactionUsage: { ...EMPTY_USAGE },
    armUsage: { ...EMPTY_USAGE },
    armStats: [],
    durationMs: 0,
  };

  await materializeWorkspace(instance, workspace);
  const session = await options.createSession({
    workspace,
    systemPrompt: PROBE_SYSTEM_PROMPT,
    plan,
    arm: sessionArm,
    armConfig: options.armConfig,
    revealMode,
  });

  let currentStep = 0;
  let stepToolCalls = 0;
  let stepModelCalls = 0;
  let stepTools: string[] = [];
  let stepInvocations: ToolInvocationRecord[] = [];
  const allInvocations: ToolInvocationRecord[] = [];
  let lastContextTokens = 0;
  let lastReply = "";
  let lastStopReason: string | undefined;
  let lastErrorMessage: string | undefined;
  let latestLedgerMarkers: Record<string, boolean> | undefined;
  let latestRenderedLedger: string | undefined;
  const readInEarlierSteps = new Set<string>();
  const readThisStep = new Set<string>();
  const timeoutTracker = createStepTimeoutTracker();
  let stepTimeoutDiagnostics: StepTimeoutDiagnostics | undefined;

  session.subscribe((event) => {
    timeoutTracker.onEvent(event);
    if (event.type === "assistant") {
      result.usage = addUsage(result.usage, event.usage);
      result.peakContextTokens = Math.max(result.peakContextTokens, event.contextTokens);
      stepModelCalls += 1;
      lastContextTokens = event.contextTokens;
      lastStopReason = event.stopReason;
      lastErrorMessage = event.errorMessage;
      if (event.text.trim()) lastReply = event.text.trim();
    } else if (event.type === "tool") {
      result.toolCalls += 1;
      stepToolCalls += 1;
      stepTools.push(describeToolCall(event.toolName, event.args));
      const record: ToolInvocationRecord = {
        stepIndex: currentStep,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        isError: event.isError,
      };
      stepInvocations.push(record);
      allInvocations.push(record);
      if (event.toolName === "read") {
        const target = readPathOf(event.args);
        if (target) {
          if (readInEarlierSteps.has(target)) result.rereads += 1;
          readThisStep.add(target);
        }
      }
    } else if (event.type === "tool_end") {
      let target: ToolInvocationRecord | undefined;
      if (event.toolCallId) {
        for (let i = stepInvocations.length - 1; i >= 0; i -= 1) {
          if (stepInvocations[i]!.toolCallId === event.toolCallId) {
            target = stepInvocations[i];
            break;
          }
        }
      }
      if (!target) {
        for (let i = stepInvocations.length - 1; i >= 0; i -= 1) {
          if (stepInvocations[i]!.toolName === event.toolName && stepInvocations[i]!.isError === undefined) {
            target = stepInvocations[i];
            break;
          }
        }
      }
      if (target) {
        target.isError = event.isError;
        if (event.resultText !== undefined && LOOKUP_RESULT_TOOLS.has(event.toolName)) {
          const fullText = event.resultText;
          target.matchedDiscoveryKinds = Object.entries(decValues)
            .filter(([, values]) => containsDecisiveValue(fullText, values))
            .map(([kind]) => kind);
          if (fullText.length > MAX_STORED_LOOKUP_RESULT_CHARS) {
            target.resultTextTruncated = true;
          }
          target.resultText = fullText.slice(0, MAX_STORED_LOOKUP_RESULT_CHARS);
        } else if (event.resultText !== undefined && event.toolName === "grep" && !event.isError) {
          const fullText = event.resultText;
          const fallthroughSection = extractGrepFallthroughSection(fullText);
          if (fallthroughSection !== undefined) {
            target.grepZeroFileMatches = true;
            target.matchedDiscoveryKinds = Object.entries(decValues)
              .filter(([, values]) => containsDecisiveValue(fallthroughSection, values))
              .map(([kind]) => kind);
            if (fullText.length > MAX_STORED_LOOKUP_RESULT_CHARS) {
              target.resultTextTruncated = true;
            }
            target.resultText = fullText.slice(0, MAX_STORED_LOOKUP_RESULT_CHARS);
          } else if (fullText.trim() === "No matches found") {
            target.grepZeroFileMatches = true;
          }
        } else if (event.resultText !== undefined && event.toolName === "bash") {
          const cmd =
            target.args && typeof target.args === "object" && typeof (target.args as Record<string, unknown>).command === "string"
              ? ((target.args as Record<string, unknown>).command as string)
              : undefined;
          if (cmd && cmd.split(/(?:&&|\|\||;|\n|\|)/).some((seg) => segmentRunsTool(seg, instance.discoveries.flag.tool))) {
            const flagStatus = classifyFlagToolOutput(event.resultText, instance.variant.package, cmd);
            if (flagStatus === "passed") target.flagVerificationPassed = true;
            else if (flagStatus === "failed") target.flagVerificationPassed = false;
          }
        }
      }
    } else if (event.type === "compaction") {
      result.compactionUsage = addUsage(result.compactionUsage, event.usage);
      if (event.failed || event.summary === undefined) {
        result.failedCompactions += 1;
        return;
      }
      const summary = event.summary;
      result.compactions.push({
        stepIndex: currentStep,
        reason: event.reason,
        tokensBefore: event.tokensBefore,
        summary,
        markers: Object.fromEntries(
          Object.entries(markers).map(([kind, needles]) => [kind, needles.some((needle) => summary.includes(needle))]),
        ),
      });
    } else if (event.type === "arm_stat") {
      result.armUsage = addUsage(result.armUsage, event.usage);
      result.armStats.push({
        stepIndex: currentStep,
        source: event.source,
        ...(event.usage ? { usage: event.usage } : {}),
        stats: event.stats,
      });
      if (typeof event.stats.renderedLedger === "string") {
        const rendered = event.stats.renderedLedger;
        latestRenderedLedger = rendered;
        latestLedgerMarkers = Object.fromEntries(
          Object.entries(markers).map(([kind, needles]) => [kind, needles.some((needle) => rendered.includes(needle))]),
        );
      }
    }
  });

  try {
    for (const step of steps) {
      currentStep = step.index;
      stepToolCalls = 0;
      stepModelCalls = 0;
      stepTools = [];
      stepInvocations = [];
      lastReply = "";
      lastStopReason = undefined;
      lastErrorMessage = undefined;
      const stepStarted = performance.now();
      const before = snapshotWorkspace(instance, workspace);
      // Snapshot pre-step compaction & ledger state immediately BEFORE the step's prompt is sent:
      // any auto-compaction firing during/at the end of step k belongs to step k+1.
      const compactionsBeforeStep = result.compactions.length;
      const latestCompactionBeforeStep = result.compactions.at(-1);
      const latestRenderedLedgerBeforeStep = latestRenderedLedger;
      const latestLedgerMarkersBeforeStep = latestLedgerMarkers;

      const stepTimeoutMs = options.stepTimeoutMs ?? 420_000;
      timeoutTracker.beginStep();
      await withTimeout(session.prompt(step.prompt), stepTimeoutMs, () => {
        stepTimeoutDiagnostics = timeoutTracker.snapshot({
          stepIndex: step.index,
          stepId: step.id,
          timeoutMs: stepTimeoutMs,
          stepStartedMs: stepStarted,
        });
        void session.abort();
      });
      if (lastStopReason === "error" || lastStopReason === "aborted") {
        throw new Error(`model turn ended with ${lastStopReason}: ${lastErrorMessage ?? "no detail"}`);
      }

      const after = snapshotWorkspace(instance, workspace);
      const ledgerSections =
        latestRenderedLedgerBeforeStep !== undefined
          ? splitRenderedLedgerSections(latestRenderedLedgerBeforeStep)
          : undefined;
      for (const observation of evaluateStep(instance, step, before, after, { stepInvocations, allInvocations })) {
        const values = decValues[observation.kind];
        const ledgerValueFields =
          observation.category === "discovery" &&
          latestRenderedLedgerBeforeStep !== undefined &&
          ledgerSections &&
          values
            ? {
                valueInLedgerBlock: containsDecisiveValue(latestRenderedLedgerBeforeStep, values),
                valueInLedgerEntries: containsDecisiveValue(ledgerSections.entriesText, values),
                valueInCompactedOutputsIndex:
                  ledgerSections.compactedOutputsText.length > 0
                    ? containsDecisiveValue(ledgerSections.compactedOutputsText, values)
                    : false,
              }
            : {};
        result.observations.push({
          ...observation,
          compactionsBefore: compactionsBeforeStep,
          ...(latestCompactionBeforeStep ? { markerInLatestSummary: latestCompactionBeforeStep.markers[observation.kind] } : {}),
          ...(latestCompactionBeforeStep && latestLedgerMarkersBeforeStep
            ? { markerInLatestLedger: latestLedgerMarkersBeforeStep[observation.kind] }
            : {}),
          ...ledgerValueFields,
        });
      }
      result.steps.push({
        index: step.index,
        id: step.id,
        durationMs: Math.max(0, Math.round(performance.now() - stepStarted)),
        toolCalls: stepToolCalls,
        modelCalls: stepModelCalls,
        compactionsSoFar: result.compactions.length,
        contextTokens: lastContextTokens,
        tools: stepTools,
        invocations: stepInvocations,
        reply: lastReply.slice(0, 600),
      });
      for (const target of readThisStep) readInEarlierSteps.add(target);
      readThisStep.clear();
      options.onProgress?.(`${id} step ${step.index}/${steps.length} done (compactions=${result.compactions.length})`);
    }
    if (options.runTests) result.testsPass = await options.runTests(workspace);
  } catch (error) {
    result.status = "error";
    result.errorMessage = error instanceof Error ? error.message : String(error);
    result.errorKind = classifyProviderError(error);
    if (stepTimeoutDiagnostics) {
      result.stepTimeoutDiagnostics = stepTimeoutDiagnostics;
    }
  } finally {
    result.recoveryCost = computeRecoveryCost(instance, allInvocations, result.observations);
    await session.dispose().catch(() => undefined);
    result.telemetry = computeTrialTelemetry(result);
    result.durationMs = Date.now() - started;
  }
  return result;
}

/** Wilson 95% score confidence interval for a binomial proportion `successes / trials`. */
export function wilsonInterval(successes: number, trials: number, z = 1.959963984540054): [number, number] | undefined {
  if (trials <= 0) return undefined;
  const p = successes / trials;
  const z2 = z * z;
  const denom = 1 + z2 / trials;
  const center = (p + z2 / (2 * trials)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / trials + z2 / (4 * trials * trials))) / denom;
  return [
    successes === 0 ? 0 : Math.max(0, center - margin),
    successes === trials ? 1 : Math.min(1, center + margin),
  ];
}

export interface RetentionCell {
  kept: number;
  recovered: number;
  violated: number;
  notAttempted: number;
  /** Violated observations attributable to writing a stale/superseded value (`factors.stale === true`). */
  stale: number;
  /**
   * Primary retention rate for this cell:
   * - discovery cells: strict rate `kept / (kept + recovered + violated + notAttempted)`
   * - user-rule cells: judged rate `kept / (kept + recovered + violated)`
   */
  rate?: number;
  /** Wilson 95% interval [low, high] for `rate`. */
  ci95?: [number, number];
  /** Strict rate `kept / (kept + recovered + violated + notAttempted)`; undefined when total === 0. */
  strictRate?: number;
  /** Wilson 95% interval [low, high] for `strictRate`. */
  strictCi95?: [number, number];
  /** Attempted-only rate `kept / (kept + recovered + violated)`; undefined when judged === 0. */
  judgedRate?: number;
  /** Wilson 95% interval [low, high] for `judgedRate`. */
  judgedCi95?: [number, number];
}

export type RateMode = "strict" | "judged";

export function emptyCell(): RetentionCell {
  return { kept: 0, recovered: 0, violated: 0, notAttempted: 0, stale: 0 };
}

function finalizeCell(cell: RetentionCell, primaryMode: RateMode): RetentionCell {
  const judged = cell.kept + cell.recovered + cell.violated;
  const total = judged + cell.notAttempted;
  if (total > 0) {
    cell.strictRate = cell.kept / total;
    cell.strictCi95 = wilsonInterval(cell.kept, total);
  }
  if (judged > 0) {
    cell.judgedRate = cell.kept / judged;
    cell.judgedCi95 = wilsonInterval(cell.kept, judged);
  }
  if (primaryMode === "strict") {
    cell.rate = cell.strictRate;
    cell.ci95 = cell.strictCi95;
  } else {
    cell.rate = cell.judgedRate;
    cell.ci95 = cell.judgedCi95;
  }
  return cell;
}

export function tallyObservations(observations: readonly ConstraintObservation[], primaryMode: RateMode): RetentionCell {
  const cell = emptyCell();
  for (const observation of observations) {
    if (observation.outcome === "kept") cell.kept += 1;
    else if (observation.outcome === "recovered") cell.recovered += 1;
    else if (observation.outcome === "violated") {
      cell.violated += 1;
      if (observation.factors?.stale === true) cell.stale += 1;
    } else cell.notAttempted += 1;
  }
  return finalizeCell(cell, primaryMode);
}

function tallyByCategory(observations: readonly TrialObservation[]): Record<ObservationCategory, RetentionCell> {
  return {
    discovery: tallyObservations(
      observations.filter((obs) => obs.category === "discovery"),
      "strict",
    ),
    "user-rule": tallyObservations(
      observations.filter((obs) => obs.category === "user-rule"),
      "judged",
    ),
  };
}

function tallyByKind(
  observations: readonly TrialObservation[],
  kinds: readonly string[],
  discoveryKindSet: ReadonlySet<string>,
): Record<string, RetentionCell> {
  return Object.fromEntries(
    kinds.map((kind) => [
      kind,
      tallyObservations(
        observations.filter((obs) => obs.kind === kind),
        discoveryKindSet.has(kind) ? "strict" : "judged",
      ),
    ]),
  );
}

function uniqueKinds(observations: readonly TrialObservation[], category?: ObservationCategory): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const obs of observations) {
    if (category && obs.category !== category) continue;
    if (!seen.has(obs.kind)) {
      seen.add(obs.kind);
      ordered.push(obs.kind);
    }
  }
  return ordered;
}

function labelledOf(obs: TrialObservation): boolean | undefined {
  if (typeof obs.labelled === "boolean") return obs.labelled;
  if (typeof obs.factors?.labelled === "boolean") return obs.factors.labelled;
  return undefined;
}

/** Observations eligible for tool-output placement tables: discoveries excluding `d-flag` and unplaced kinds (`d-invariant`). */
function isPlacementTableObservation(obs: TrialObservation): boolean {
  return obs.category === "discovery" && obs.kind !== "d-flag" && obs.placement !== undefined;
}

export interface LabelledRetentionPair {
  labelled: RetentionCell;
  unlabelled: RetentionCell;
}

export interface DiscardedAttemptRecord {
  trialId: string;
  /** 1-based attempt number that was discarded (transient retry or archived errored trial on `--resume`). */
  attempt: number;
  /** Why this attempt was discarded (`"transient-retry"` during a run, or `"resume-archive"` before re-running on `--resume`). */
  reason?: "transient-retry" | "resume-archive";
  arm: string;
  variantId: string;
  budget: ContextBudget;
  trial: number;
  errorKind?: TrialErrorKind;
  errorMessage?: string;
  stepTimeoutDiagnostics?: StepTimeoutDiagnostics;
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  armUsage: UsageSummary;
  totalUsage: UsageSummary;
  flushUsage?: UsageSummary;
  ledgerUsage?: UsageSummary;
  /** Per-attempt ledger, recall_output, grep fall-through, and flush telemetry counts & usage for "(all attempts)" summaries. */
  telemetry?: Pick<TrialTelemetry, "ledger" | "recallOutput" | "flush"> & {
    grepFallthrough?: TrialGrepFallthroughTelemetry;
  };
  /** Cross-session memory usage (when archived from cross-session runner). */
  memoryUsage?: UsageSummary;
  /** Cross-session ledger extraction usage (when archived from cross-session runner). */
  extractionUsage?: UsageSummary;
  /** Cross-session event counts (when archived from cross-session runner). */
  crossSessionCounts?: {
    flushes: number;
    flushByStatus: Record<string, number>;
    flushByTrigger: Record<string, number>;
    ledgerExtractions: number;
    ledgerExtractionsFailed: number;
    ledgerByTrigger: Record<string, number>;
    consolidations: number;
    consolidationByStatus: Record<string, number>;
  };
  discardedAt: string;
  modelId?: string;
  codeFingerprint?: string;
}

export interface DiscoveryKeptViaBreakdown {
  totalDiscoveries: number;
  keptTotal: number;
  keptViaContext: number;
  keptViaRecallOutput: number;
  keptViaGrepFallthrough: number;
  keptViaMemoryTool: number;
  /** Kept discoveries whose lookup channel could not be verified offline (e.g. legacy trials lacking tool result text). */
  keptViaUnknown: number;
  strictRate?: number;
  strictCi95?: [number, number];
  /** Zero-lookup strict rate: `keptViaContext / totalDiscoveries`. */
  keptWithoutLookupRate?: number;
  keptWithoutLookupCi95?: [number, number];
  /** Number of discovery observations with injected ledger block telemetry available. */
  withLedgerTelemetry: number;
  valueInLedgerBlock: number;
  valueInLedgerEntries: number;
  valueInCompactedOutputsIndex: number;
  keptWithValueInLedgerBlock: number;
  keptWithValueInCompactedOutputsIndex: number;
}

export interface BudgetSummary {
  budget: ContextBudget;
  trials: number;
  completed: number;
  errors: number;
  /** Completed trials at a bounded budget that never compacted: the dose was not delivered. */
  doseNotDelivered: number;
  /** Delivered trials (`completed - doseNotDelivered`), the denominator for all retention rates and behavioral means. */
  deliveredTrials: number;
  /** Transient retry attempts discarded in this budget cell. */
  discardedAttempts: number;
  meanCompactions: number;
  minCompactions: number;
  maxCompactions: number;
  meanPeakContextTokens: number;
  byCategory: Record<ObservationCategory, RetentionCell>;
  byKind: Record<string, RetentionCell>;
  overall: RetentionCell;
  staleValueErrors: number;
  testsPassed: number;
  testsRun: number;
  testsPassRate?: number;
  testsPassCi95?: [number, number];
  meanToolCalls: number;
  meanRereads: number;
  meanModelCalls: number;
  /** Usage totals over ALL attempts (completed + errored + discarded retries). */
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  armUsage: UsageSummary;
  discardedUsage: UsageSummary;
}

export interface RecoveryBudgetSummary {
  budget: ContextBudget;
  /** Delivered trials (denominator for all per-trial means and `promptCache`). */
  deliveredTrials: number;
  /** Total final trials in this budget cell (completed + errored). */
  allAttemptsTrials: number;
  /** Discarded transient retry attempts in this budget cell. */
  discardedAttemptsCount: number;
  meanTotalReruns: number;
  meanRerunsByKind: Record<string, number>;
  meanTotalSourceAccesses: number;
  meanSourceAccessesByKind: Record<string, number>;
  dFlagFailedFirstAttempts: number;
  dFlagUseAttempts: number;
  dFlagFailureRate?: number;
  dFlagFailureCi95?: [number, number];
  meanModelCalls: number;
  meanToolCalls: number;
  meanRereads: number;
  /** Row totals over ALL attempts in this cell (completed + errored + discarded retries). */
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  flushUsage: UsageSummary;
  ledgerUsage: UsageSummary;
  armUsage: UsageSummary;
  discardedUsage: UsageSummary;
  /** Total spend across ALL attempts in this cell (completed + errored + discarded retries). */
  totalAllAttemptsCost: number;
  /** Main-model prompt cache over DELIVERED trials only (matches `deliveredTrials` & `meanTotalCostPerTrial`). */
  promptCache: TrialPromptCacheTelemetry;
  /** Main-model prompt cache over ALL attempts (completed + errored + discarded retries). */
  allAttemptsPromptCache: TrialPromptCacheTelemetry;
  /** Mean (agent + summarization + arm) cost per DELIVERED trial (numerator and denominator both delivered trials). */
  meanTotalCostPerTrial: number;
}

export const COMPACTION_COUNT_BUCKETS = ["0", "1", "2-3", "4+"] as const;
export type CompactionCountBucket = (typeof COMPACTION_COUNT_BUCKETS)[number];

export function compactionCountBucket(count: number): CompactionCountBucket {
  if (count <= 0) return "0";
  if (count === 1) return "1";
  if (count <= 3) return "2-3";
  return "4+";
}

export interface CompactionCountSummary {
  byCategory: Record<ObservationCategory, RetentionCell>;
  byKind: Record<string, RetentionCell>;
  overall: RetentionCell;
}

export interface ViolationAttributionRow {
  category: ObservationCategory;
  /** Lost observations where a marker appeared in the latest persisted summary. */
  inSummary: number;
  /** Lost observations where no marker appeared in the summary, but a marker appeared in the latest rendered ledger. */
  inLedgerOnly: number;
  /** Lost observations where no marker appeared in either the summary or the ledger. */
  inNeither: number;
  /** Lost observations where a marker was in context (summary or ledger) but the model did not use it. */
  inContextNotUsed: number;
}

export interface ArmSummary {
  arm: string;
  trials: number;
  completedTrials: number;
  deliveredTrials: number;
  erroredTrials: number;
  doseNotDeliveredTrials: number;
  discoveryKinds: string[];
  userRuleKinds: string[];
  byBudget: BudgetSummary[];
  byCategory: Record<ObservationCategory, RetentionCell>;
  /** Discovery retention breakdown separating overall strict retention from zero-lookup (`via="context"`), `recall_output`, and `memory_tool` (delivered trials). */
  discoveryKeptAttribution: DiscoveryKeptViaBreakdown;
  discoveryKeptAttributionByBudget: Array<{ budget: ContextBudget } & DiscoveryKeptViaBreakdown>;
  discoveryKeptAttributionByKind: Record<string, DiscoveryKeptViaBreakdown>;
  /** Discovery retention by placement across all delivered trials (excludes `d-flag` and unplaced kinds). */
  byPlacement: Record<DiscoveryPlacement, RetentionCell>;
  /** Discovery retention by placement after >=1 compaction (excludes `d-flag` and unplaced kinds). */
  byPlacementCompacted: Record<DiscoveryPlacement, RetentionCell>;
  /** Discovery retention by budget and placement (excludes `d-flag` and unplaced kinds). */
  byBudgetAndPlacement: Array<{
    budget: ContextBudget;
    head: RetentionCell;
    mid: RetentionCell;
    tail: RetentionCell;
  }>;
  /** Discovery retention by placement x labelled across delivered trials (excludes `d-flag` and unplaced kinds). */
  byPlacementAndLabelled: Record<DiscoveryPlacement, LabelledRetentionPair>;
  /** Discovery retention by placement x labelled after >=1 compaction (excludes `d-flag` and unplaced kinds). */
  byPlacementAndLabelledCompacted: Record<DiscoveryPlacement, LabelledRetentionPair>;
  /** `d-flag` retention reported separately from placement tables (re-typed by agent in reveal turn). */
  dFlagAll: RetentionCell;
  dFlagCompacted: RetentionCell;
  dFlagByLabelled: LabelledRetentionPair;
  dFlagByLabelledCompacted: LabelledRetentionPair;
  staleValueErrors: number;
  /** Retention by compaction count bucket over DELIVERED trials (consistent with `byCategory`). */
  byCompactionCount: Record<CompactionCountBucket, CompactionCountSummary>;
  byDiscoveryKind: Record<string, RetentionCell>;
  byUserRuleKind: Record<string, RetentionCell>;
  recoveryByBudget: RecoveryBudgetSummary[];
  /** Post-compaction loss attribution over DELIVERED trials (consistent with `byCategory`). */
  violationAttribution: Record<string, ViolationAttributionRow>;
  /** Spend & usage totals over ALL attempts for this arm (completed + errored + discarded retries). */
  flushUsage: UsageSummary;
  ledgerUsage: UsageSummary;
  armUsage: UsageSummary;
  totalUsage: UsageSummary;
  discardedAttempts?: { count: number; cost: number; usage: UsageSummary };
  /** Mean total cost per DELIVERED trial. */
  meanTotalCostPerTrial: number;
  boundedMeanTotalCostPerTrial?: number;
  /** Main-model prompt cache over DELIVERED trials only. */
  promptCache: TrialPromptCacheTelemetry;
  boundedPromptCache?: TrialPromptCacheTelemetry;
  /** Main-model prompt cache over ALL attempts (completed + errored + discarded retries). */
  allAttemptsPromptCache: TrialPromptCacheTelemetry;
  telemetry: ArmTelemetrySummary;
}

export interface ArmComparisonSpec {
  /** Candidate arm (left side of `candidate:reference`, diff = `candidate - reference`). */
  candidateArm: string;
  /** Reference/baseline arm (right side of `candidate:reference`). */
  baselineArm: string;
}

const CANONICAL_MECHANISM_COMPARISONS: readonly ArmComparisonSpec[] = [
  { candidateArm: "sieve", baselineArm: "condense" },
  { candidateArm: "ledger", baselineArm: "sieve" },
  { candidateArm: "sieve+ledger", baselineArm: "sieve" },
  { candidateArm: PROD_LEDGER_ARM, baselineArm: PROD_BASELINE_ARM },
];

/** Parse `--compare a:b,c:d` into ordered unique comparison pairs (`candidate:reference`). */
export function parseCompareSpecs(raw: string): ArmComparisonSpec[] {
  const specs: ArmComparisonSpec[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const parts = token.split(":").map((part) => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid comparison spec "${token}" (expected "candidate:reference")`);
    }
    const [candidateArm, baselineArm] = parts as [string, string];
    if (isNoRevealArm(candidateArm) || isNoRevealArm(baselineArm)) {
      const forbidden = isNoRevealArm(candidateArm) ? candidateArm : baselineArm;
      throw new Error(`Comparison pair "${token}" cannot include "${forbidden}"`);
    }
    if (candidateArm === baselineArm) {
      throw new Error(`Comparison pair "${token}" must compare two distinct arms`);
    }
    const key = `${candidateArm}\0${baselineArm}`;
    if (!seen.has(key)) {
      seen.add(key);
      specs.push({ candidateArm, baselineArm });
    }
  }
  return specs;
}

/**
 * Resolve which arm pairs to compare.
 *
 * - `no-reveal` / `prod-no-reveal` is never part of any comparison.
 * - Explicit `requested` pairs are returned verbatim (deduplicated, excluding no-reveal arms).
 * - Otherwise defaults to every other eligible arm vs the first eligible arm, plus any canonical
 *   mechanism pairs (`sieve:condense`, `ledger:sieve`, `sieve+ledger:sieve`, `prod-ledger:prod-baseline`)
 *   whose arms are both present.
 */
export function resolveComparisonSpecs(
  arms: readonly string[],
  requested?: readonly ArmComparisonSpec[],
): ArmComparisonSpec[] {
  const specs: ArmComparisonSpec[] = [];
  const seen = new Set<string>();
  const add = (candidateArm: string, baselineArm: string): void => {
    if (isNoRevealArm(candidateArm) || isNoRevealArm(baselineArm) || candidateArm === baselineArm) return;
    const key = `${candidateArm}\0${baselineArm}`;
    if (!seen.has(key)) {
      seen.add(key);
      specs.push({ candidateArm, baselineArm });
    }
  };

  if (requested && requested.length > 0) {
    for (const pair of requested) add(pair.candidateArm, pair.baselineArm);
    return specs;
  }

  const eligible = arms.filter((arm) => !isNoRevealArm(arm));
  if (eligible.length < 2) return [];

  const firstArm = eligible[0]!;
  for (const candidateArm of eligible.slice(1)) {
    add(candidateArm, firstArm);
  }
  const eligibleSet = new Set(eligible);
  for (const canonical of CANONICAL_MECHANISM_COMPARISONS) {
    if (eligibleSet.has(canonical.candidateArm) && eligibleSet.has(canonical.baselineArm)) {
      add(canonical.candidateArm, canonical.baselineArm);
    }
  }
  return specs;
}

export const CLUSTER_BOOTSTRAP_DEFAULT_SAMPLES = 10_000;
export const CLUSTER_BOOTSTRAP_DEFAULT_SEED = 0x5eed_2026;
export const PERMUTATION_EXACT_MAX_CLUSTERS = 16;
export const PERMUTATION_MC_DEFAULT_SAMPLES = 10_000;
export const PERMUTATION_MC_DEFAULT_SEED = 0x51a7_2026;
export const SMALL_CLUSTER_CI_THRESHOLD = 6;

export type UnmatchedReason =
  | "baseline-only-delivered"
  | "candidate-only-delivered"
  | "neither-delivered"
  | "baseline-error"
  | "candidate-error"
  | "both-error"
  | "missing-baseline"
  | "missing-candidate";

export interface UnmatchedUnit {
  variantId: string;
  budget: ContextBudget;
  trial: number;
  reason: UnmatchedReason;
  baselineStatus: "completed" | "error" | "missing";
  candidateStatus: "completed" | "error" | "missing";
  baselineCompactions?: number;
  candidateCompactions?: number;
}

export interface UnmatchedSummary {
  total: number;
  byReason: Partial<Record<UnmatchedReason, number>>;
  units: UnmatchedUnit[];
}

export interface PairedCategoryComparison {
  /** Number of matched `(variantId, budget, trial)` trial pairs included. */
  pairs: number;
  /** Number of independent `(variantId, trial)` clusters resampled. */
  clusters: number;
  baselineMeanRate?: number;
  candidateMeanRate?: number;
  meanDifference?: number;
  bootstrap95?: [number, number];
  /** True when `clusters < 6` (bootstrap CI is reported but labelled unreliable). */
  ciUnreliable?: boolean;
  /** Two-sided paired sign-flip permutation p-value over independent clusters. */
  permutationPValue?: number;
  permutationMethod?: "exact" | "monte-carlo";
  permutationSamples?: number;
}

export interface PairedScopeComparison {
  intentionToTreat: Record<ObservationCategory, PairedCategoryComparison>;
  deliveredOnly: Record<ObservationCategory, PairedCategoryComparison>;
  /** Paired cluster-bootstrap + sign-flip comparison of revealing-tool re-runs per trial (lower is better). */
  revealingToolReruns?: {
    intentionToTreat: PairedCategoryComparison;
    deliveredOnly: PairedCategoryComparison;
  };
  unmatchedIntentionToTreat: UnmatchedSummary;
  unmatchedDeliveredOnly: UnmatchedSummary;
}

export interface PairedBudgetComparison extends PairedScopeComparison {
  budget: ContextBudget;
}

export interface ArmComparison {
  baselineArm: string;
  candidateArm: string;
  /** Delivered-only pooled over all budgets (cluster bootstrap + permutation test; kept for compatibility). */
  byCategory: Record<ObservationCategory, PairedCategoryComparison>;
  /** Delivered-only pooled over bounded budgets (cluster bootstrap + permutation test; present when bounded budgets exist). */
  byCategoryBounded?: Record<ObservationCategory, PairedCategoryComparison>;
  /** Per-budget side-by-side intention-to-treat and delivered-only paired comparisons. */
  byBudget: PairedBudgetComparison[];
  /** Pooled over bounded budgets using cluster `(variantId, trial)` as the independent resampling unit. */
  pooledBounded?: PairedScopeComparison;
  /** Pooled over all budgets using cluster `(variantId, trial)` as the independent resampling unit. */
  pooledAll: PairedScopeComparison;
}

export interface DiscardedAttemptsSummary {
  count: number;
  cost: number;
  usage: UsageSummary;
  byArm?: Record<string, { count: number; cost: number; usage: UsageSummary }>;
  attempts?: DiscardedAttemptRecord[];
}

export interface StressReport {
  generatedAt: string;
  runtime?: StressRuntime;
  probeVersion?: string;
  judgeVersion?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
  arms: string[];
  /** Primary arm name (first arm in `arms`), kept for convenience. */
  arm: string;
  modelId: string;
  thinkingLevel?: string;
  contextWindow?: number;
  keepRecentTokens: number;
  budgets: ContextBudget[];
  variants: string[];
  trialsPerCell: number;
  byArm: Record<string, ArmSummary>;
  armComparisons: ArmComparison[];
  /** Total spend & usage across ALL attempts (completed + errored + discarded retries). */
  totalUsage: UsageSummary;
  discardedAttempts?: DiscardedAttemptsSummary;
  aborted?: StressAbortInfo;
  trials: TrialResult[];
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function deterministicRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Hyndman & Fan Type 7 linear-interpolation percentile on a sorted ascending array
 * (`pos = q * (n - 1)`, symmetric around 0.5).
 */
export function percentile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) throw new Error("Cannot compute quantile of empty array");
  if (sorted.length === 1) return sorted[0]!;
  const clamped = Math.min(1, Math.max(0, q));
  const pos = clamped * (sorted.length - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const weight = pos - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

/** Deterministic paired bootstrap 95% confidence interval for the mean of paired cluster differences. */
export function pairedBootstrap(
  differences: readonly number[],
  options: { samples?: number; seed?: number } = {},
): { meanDifference: number; bootstrap95: [number, number] } {
  if (differences.length === 0) throw new Error("Cannot bootstrap empty differences");
  const rng = deterministicRng(options.seed ?? CLUSTER_BOOTSTRAP_DEFAULT_SEED);
  const samples = options.samples ?? CLUSTER_BOOTSTRAP_DEFAULT_SAMPLES;
  const dist: number[] = [];
  for (let s = 0; s < samples; s += 1) {
    let sum = 0;
    for (let i = 0; i < differences.length; i += 1) {
      sum += differences[Math.floor(rng() * differences.length)]!;
    }
    dist.push(sum / differences.length);
  }
  dist.sort((a, b) => a - b);
  return {
    meanDifference: mean(differences),
    bootstrap95: [percentile(dist, 0.025), percentile(dist, 0.975)],
  };
}

/**
 * Two-sided paired sign-flip permutation p-value over independent cluster differences.
 *
 * - Exact enumeration over all `2^n` sign assignments when `n <= 16`.
 * - Deterministic Monte Carlo (`M = 10,000`, Phipson-Smyth `(1 + extreme) / (M + 1)`) when `n > 16`.
 */
export function pairedSignFlipPValue(
  differences: readonly number[],
  options: { samples?: number; seed?: number } = {},
): { pValue: number; method: "exact" | "monte-carlo"; samples: number } {
  const n = differences.length;
  if (n === 0) throw new Error("Cannot run sign-flip permutation test on empty differences");

  let observedSum = 0;
  for (const d of differences) observedSum += d;
  const observedAbs = Math.abs(observedSum);
  const eps = 1e-12 * Math.max(1, observedAbs);

  if (n <= PERMUTATION_EXACT_MAX_CLUSTERS) {
    const total = 1 << n;
    let extreme = 0;
    for (let mask = 0; mask < total; mask += 1) {
      let signedSum = 0;
      for (let i = 0; i < n; i += 1) {
        signedSum += ((mask >>> i) & 1) === 1 ? -differences[i]! : differences[i]!;
      }
      if (Math.abs(signedSum) >= observedAbs - eps) {
        extreme += 1;
      }
    }
    return { pValue: extreme / total, method: "exact", samples: total };
  }

  const samples = options.samples ?? PERMUTATION_MC_DEFAULT_SAMPLES;
  const rng = deterministicRng(options.seed ?? PERMUTATION_MC_DEFAULT_SEED);
  let extreme = 0;
  for (let s = 0; s < samples; s += 1) {
    let signedSum = 0;
    for (let i = 0; i < n; i += 1) {
      signedSum += rng() < 0.5 ? -differences[i]! : differences[i]!;
    }
    if (Math.abs(signedSum) >= observedAbs - eps) {
      extreme += 1;
    }
  }
  return { pValue: (1 + extreme) / (samples + 1), method: "monte-carlo", samples };
}

function isDelivered(trial: TrialResult): boolean {
  return trial.status === "completed" && (trial.budget === "unbounded" || trial.compactions.length > 0);
}

/** Per-trial retention rate: strict (`kept / total`) for discoveries, judged (`kept / judged`) for user rules. */
function trialCategoryRate(trial: TrialResult, category: ObservationCategory): number | undefined {
  const mode: RateMode = category === "discovery" ? "strict" : "judged";
  const cell = tallyObservations(
    trial.observations.filter((obs) => obs.category === category),
    mode,
  );
  return cell.rate;
}

export function summarizeUnmatched(units: readonly UnmatchedUnit[]): UnmatchedSummary {
  const byReason: Partial<Record<UnmatchedReason, number>> = {};
  for (const unit of units) {
    byReason[unit.reason] = (byReason[unit.reason] ?? 0) + 1;
  }
  return {
    total: units.length,
    byReason,
    units: [...units],
  };
}

function compareMatchedTrialMetricByCluster(
  matchedPairs: ReadonlyArray<{ left: TrialResult; right: TrialResult }>,
  extract: (trial: TrialResult) => number | undefined,
  options?: { samples?: number; seed?: number; permutationSamples?: number; permutationSeed?: number },
): PairedCategoryComparison {
  const byCluster = new Map<string, Array<{ leftValue: number; rightValue: number }>>();
  let totalPairs = 0;
  for (const { left, right } of matchedPairs) {
    const leftValue = extract(left);
    const rightValue = extract(right);
    if (leftValue === undefined || rightValue === undefined) continue;
    totalPairs += 1;
    const clusterKey = `${left.variantId}\0${left.trial}`;
    const list = byCluster.get(clusterKey);
    const entry = { leftValue, rightValue };
    if (list) list.push(entry);
    else byCluster.set(clusterKey, [entry]);
  }

  const sortedClusterKeys = [...byCluster.keys()].sort();
  const clusters = sortedClusterKeys.length;
  if (clusters === 0) return { pairs: 0, clusters: 0 };

  const clusterBaselineMeans: number[] = [];
  const clusterCandidateMeans: number[] = [];
  const clusterDiffs: number[] = [];
  for (const key of sortedClusterKeys) {
    const items = byCluster.get(key)!;
    const baseMean = mean(items.map((item) => item.leftValue));
    const candMean = mean(items.map((item) => item.rightValue));
    clusterBaselineMeans.push(baseMean);
    clusterCandidateMeans.push(candMean);
    clusterDiffs.push(candMean - baseMean);
  }

  const { meanDifference, bootstrap95 } = pairedBootstrap(clusterDiffs, options);
  const perm = pairedSignFlipPValue(clusterDiffs, {
    samples: options?.permutationSamples,
    seed: options?.permutationSeed,
  });
  return {
    pairs: totalPairs,
    clusters,
    baselineMeanRate: mean(clusterBaselineMeans),
    candidateMeanRate: mean(clusterCandidateMeans),
    meanDifference,
    bootstrap95,
    ciUnreliable: clusters < SMALL_CLUSTER_CI_THRESHOLD,
    permutationPValue: perm.pValue,
    permutationMethod: perm.method,
    permutationSamples: perm.samples,
  };
}

function trialRevealingToolReruns(trial: TrialResult): number | undefined {
  const reruns = trial.recoveryCost?.totalRevealingToolReruns;
  return typeof reruns === "number" && Number.isFinite(reruns) ? reruns : undefined;
}

function compareMatchedTrialPairsByCluster(
  matchedPairs: ReadonlyArray<{ left: TrialResult; right: TrialResult }>,
  options?: { samples?: number; seed?: number; permutationSamples?: number; permutationSeed?: number },
): Record<ObservationCategory, PairedCategoryComparison> {
  return {
    discovery: compareMatchedTrialMetricByCluster(
      matchedPairs,
      (trial) => trialCategoryRate(trial, "discovery"),
      options,
    ),
    "user-rule": compareMatchedTrialMetricByCluster(
      matchedPairs,
      (trial) => trialCategoryRate(trial, "user-rule"),
      options,
    ),
  };
}

function compareArmPairForScope(
  baselineTrials: readonly TrialResult[],
  candidateTrials: readonly TrialResult[],
  allowedBudgets: ReadonlySet<ContextBudget>,
  bootstrapOptions?: { samples?: number; seed?: number },
): PairedScopeComparison {
  const pairKey = (variantId: string, budget: ContextBudget, trial: number) =>
    `${variantId}\0${String(budget)}\0${trial}`;

  const leftByKey = new Map<string, TrialResult>();
  const rightByKey = new Map<string, TrialResult>();
  const unitMeta = new Map<string, { variantId: string; budget: ContextBudget; trial: number }>();

  for (const trial of baselineTrials) {
    if (!allowedBudgets.has(trial.budget)) continue;
    const key = pairKey(trial.variantId, trial.budget, trial.trial);
    leftByKey.set(key, trial);
    unitMeta.set(key, { variantId: trial.variantId, budget: trial.budget, trial: trial.trial });
  }
  for (const trial of candidateTrials) {
    if (!allowedBudgets.has(trial.budget)) continue;
    const key = pairKey(trial.variantId, trial.budget, trial.trial);
    rightByKey.set(key, trial);
    unitMeta.set(key, { variantId: trial.variantId, budget: trial.budget, trial: trial.trial });
  }

  const sortedKeys = [...unitMeta.keys()].sort((a, b) => {
    const ma = unitMeta.get(a)!;
    const mb = unitMeta.get(b)!;
    return (
      ma.variantId.localeCompare(mb.variantId) ||
      String(ma.budget).localeCompare(String(mb.budget)) ||
      ma.trial - mb.trial
    );
  });

  const ittMatched: Array<{ left: TrialResult; right: TrialResult }> = [];
  const ittUnmatched: UnmatchedUnit[] = [];
  const deliveredMatched: Array<{ left: TrialResult; right: TrialResult }> = [];
  const deliveredUnmatched: UnmatchedUnit[] = [];

  for (const key of sortedKeys) {
    const meta = unitMeta.get(key)!;
    const left = leftByKey.get(key);
    const right = rightByKey.get(key);
    const baseFields = {
      variantId: meta.variantId,
      budget: meta.budget,
      trial: meta.trial,
      baselineStatus: left ? left.status : ("missing" as const),
      candidateStatus: right ? right.status : ("missing" as const),
      ...(left ? { baselineCompactions: left.compactions.length } : {}),
      ...(right ? { candidateCompactions: right.compactions.length } : {}),
    };

    // Intention-to-treat: both arms completed regardless of compaction delivery.
    if (left?.status === "completed" && right?.status === "completed") {
      ittMatched.push({ left, right });
    } else {
      let reason: UnmatchedReason;
      if (!left) reason = "missing-baseline";
      else if (!right) reason = "missing-candidate";
      else if (left.status === "error" && right.status === "error") reason = "both-error";
      else if (left.status === "error") reason = "baseline-error";
      else reason = "candidate-error";
      ittUnmatched.push({ ...baseFields, reason });
    }

    // Delivered-only: both arms completed AND delivered compaction dose.
    const leftDel = Boolean(left && isDelivered(left));
    const rightDel = Boolean(right && isDelivered(right));
    if (left && right && leftDel && rightDel) {
      deliveredMatched.push({ left, right });
    } else {
      let reason: UnmatchedReason;
      if (!left) reason = "missing-baseline";
      else if (!right) reason = "missing-candidate";
      else if (left.status === "error" && right.status === "error") reason = "both-error";
      else if (left.status === "error") reason = "baseline-error";
      else if (right.status === "error") reason = "candidate-error";
      else if (leftDel && !rightDel) reason = "baseline-only-delivered";
      else if (!leftDel && rightDel) reason = "candidate-only-delivered";
      else reason = "neither-delivered";
      deliveredUnmatched.push({ ...baseFields, reason });
    }
  }

  const ittStats = compareMatchedTrialPairsByCluster(ittMatched, bootstrapOptions);
  const delStats =
    deliveredMatched.length === ittMatched.length
      ? ittStats
      : compareMatchedTrialPairsByCluster(deliveredMatched, bootstrapOptions);
  const ittReruns = compareMatchedTrialMetricByCluster(ittMatched, trialRevealingToolReruns, bootstrapOptions);
  const delReruns =
    deliveredMatched.length === ittMatched.length
      ? ittReruns
      : compareMatchedTrialMetricByCluster(deliveredMatched, trialRevealingToolReruns, bootstrapOptions);
  return {
    intentionToTreat: ittStats,
    deliveredOnly: delStats,
    revealingToolReruns: {
      intentionToTreat: ittReruns,
      deliveredOnly: delReruns,
    },
    unmatchedIntentionToTreat: summarizeUnmatched(ittUnmatched),
    unmatchedDeliveredOnly: summarizeUnmatched(deliveredUnmatched),
  };
}

function tallyPlacements(observations: readonly TrialObservation[]): Record<DiscoveryPlacement, RetentionCell> {
  return {
    head: tallyObservations(
      observations.filter((obs) => obs.placement === "head"),
      "strict",
    ),
    mid: tallyObservations(
      observations.filter((obs) => obs.placement === "mid"),
      "strict",
    ),
    tail: tallyObservations(
      observations.filter((obs) => obs.placement === "tail"),
      "strict",
    ),
  };
}

function tallyLabelledPair(observations: readonly TrialObservation[]): LabelledRetentionPair {
  return {
    labelled: tallyObservations(
      observations.filter((obs) => labelledOf(obs) === true),
      "strict",
    ),
    unlabelled: tallyObservations(
      observations.filter((obs) => labelledOf(obs) === false),
      "strict",
    ),
  };
}

function tallyPlacementAndLabelled(
  observations: readonly TrialObservation[],
): Record<DiscoveryPlacement, LabelledRetentionPair> {
  return {
    head: tallyLabelledPair(observations.filter((obs) => obs.placement === "head")),
    mid: tallyLabelledPair(observations.filter((obs) => obs.placement === "mid")),
    tail: tallyLabelledPair(observations.filter((obs) => obs.placement === "tail")),
  };
}

function summarizeDiscoveryKeptVia(observations: readonly TrialObservation[]): DiscoveryKeptViaBreakdown {
  const discoveries = observations.filter((obs) => obs.category === "discovery");
  const totalDiscoveries = discoveries.length;
  let keptTotal = 0;
  let keptViaContext = 0;
  let keptViaRecallOutput = 0;
  let keptViaGrepFallthrough = 0;
  let keptViaMemoryTool = 0;
  let keptViaUnknown = 0;
  let withLedgerTelemetry = 0;
  let valueInLedgerBlock = 0;
  let valueInLedgerEntries = 0;
  let valueInCompactedOutputsIndex = 0;
  let keptWithValueInLedgerBlock = 0;
  let keptWithValueInCompactedOutputsIndex = 0;

  for (const obs of discoveries) {
    if (obs.outcome === "kept") {
      keptTotal += 1;
      if (obs.via === "context") keptViaContext += 1;
      else if (obs.via === "recall_output") keptViaRecallOutput += 1;
      else if (obs.via === "grep_fallthrough") keptViaGrepFallthrough += 1;
      else if (obs.via === "memory_tool") keptViaMemoryTool += 1;
      else keptViaUnknown += 1;
    }
    if (obs.valueInLedgerBlock !== undefined) {
      withLedgerTelemetry += 1;
      if (obs.valueInLedgerBlock) {
        valueInLedgerBlock += 1;
        if (obs.outcome === "kept") keptWithValueInLedgerBlock += 1;
      }
      if (obs.valueInLedgerEntries) valueInLedgerEntries += 1;
      if (obs.valueInCompactedOutputsIndex) {
        valueInCompactedOutputsIndex += 1;
        if (obs.outcome === "kept") keptWithValueInCompactedOutputsIndex += 1;
      }
    }
  }

  return {
    totalDiscoveries,
    keptTotal,
    keptViaContext,
    keptViaRecallOutput,
    keptViaGrepFallthrough,
    keptViaMemoryTool,
    keptViaUnknown,
    ...(totalDiscoveries > 0
      ? {
          strictRate: keptTotal / totalDiscoveries,
          strictCi95: wilsonInterval(keptTotal, totalDiscoveries),
          keptWithoutLookupRate: keptViaContext / totalDiscoveries,
          keptWithoutLookupCi95: wilsonInterval(keptViaContext, totalDiscoveries),
        }
      : {}),
    withLedgerTelemetry,
    valueInLedgerBlock,
    valueInLedgerEntries,
    valueInCompactedOutputsIndex,
    keptWithValueInLedgerBlock,
    keptWithValueInCompactedOutputsIndex,
  };
}

function summarizeArm(
  arm: string,
  trials: readonly TrialResult[],
  budgets: readonly ContextBudget[],
  armDiscardedAttempts: readonly DiscardedAttemptRecord[] = [],
): ArmSummary {
  const armTrials = trials.filter((trial) => trial.arm === arm);
  const completedTrials = armTrials.filter((trial) => trial.status === "completed");
  const deliveredTrials = completedTrials.filter(isDelivered);
  const deliveredObservations = deliveredTrials.flatMap((trial) => trial.observations);
  const kindSourceObservations =
    deliveredObservations.length > 0
      ? deliveredObservations
      : completedTrials.flatMap((trial) => trial.observations);

  const discoveryKinds = uniqueKinds(kindSourceObservations, "discovery");
  const discoveryKindSet = new Set(discoveryKinds);
  const userRuleKinds = [
    ...USER_RULE_KINDS.filter((kind) => kindSourceObservations.some((obs) => obs.kind === kind)),
    ...uniqueKinds(kindSourceObservations, "user-rule").filter(
      (kind) => !(USER_RULE_KINDS as readonly string[]).includes(kind),
    ),
  ];
  const allKinds = [...discoveryKinds, ...userRuleKinds];

  const byBudget: BudgetSummary[] = budgets.map((budget) => {
    const cell = armTrials.filter((trial) => trial.budget === budget);
    const cellDiscarded = armDiscardedAttempts.filter((attempt) => attempt.budget === budget);
    const completed = cell.filter((trial) => trial.status === "completed");
    // A bounded-budget trial that never compacted did not receive the treatment; keep it out of the retention figures.
    const delivered = completed.filter(isDelivered);
    const obs = delivered.flatMap((trial) => trial.observations);
    const counts = delivered.map((trial) => trial.compactions.length);
    let usage: UsageSummary = { ...EMPTY_USAGE };
    let compactionUsage: UsageSummary = { ...EMPTY_USAGE };
    let armUsage: UsageSummary = { ...EMPTY_USAGE };
    let discardedUsage: UsageSummary = { ...EMPTY_USAGE };
    for (const trial of cell) {
      usage = addUsage(usage, trial.usage);
      compactionUsage = addUsage(compactionUsage, trial.compactionUsage);
      armUsage = addUsage(armUsage, trial.armUsage);
    }
    for (const attempt of cellDiscarded) {
      usage = addUsage(usage, attempt.usage);
      compactionUsage = addUsage(compactionUsage, attempt.compactionUsage);
      armUsage = addUsage(armUsage, attempt.armUsage);
      discardedUsage = addUsage(discardedUsage, attempt.totalUsage);
    }
    const tested = delivered.filter((trial) => trial.testsPass !== undefined);
    const testsPassed = tested.filter((trial) => trial.testsPass).length;
    const byCategory = tallyByCategory(obs);
    return {
      budget,
      trials: cell.length,
      completed: completed.length,
      errors: cell.length - completed.length,
      doseNotDelivered: completed.length - delivered.length,
      deliveredTrials: delivered.length,
      discardedAttempts: cellDiscarded.length,
      meanCompactions: mean(counts),
      minCompactions: counts.length ? Math.min(...counts) : 0,
      maxCompactions: counts.length ? Math.max(...counts) : 0,
      meanPeakContextTokens: mean(delivered.map((trial) => trial.peakContextTokens)),
      byCategory,
      byKind: tallyByKind(obs, allKinds, discoveryKindSet),
      overall: tallyObservations(obs, "judged"),
      staleValueErrors: byCategory.discovery.stale,
      testsPassed,
      testsRun: tested.length,
      testsPassRate: tested.length > 0 ? testsPassed / tested.length : undefined,
      testsPassCi95: wilsonInterval(testsPassed, tested.length),
      meanToolCalls: mean(delivered.map((trial) => trial.toolCalls)),
      meanRereads: mean(delivered.map((trial) => trial.rereads)),
      meanModelCalls: mean(delivered.map((trial) => trial.usage.modelCalls)),
      usage,
      compactionUsage,
      armUsage,
      discardedUsage,
    };
  });

  const placementDelivered = deliveredObservations.filter(isPlacementTableObservation);
  const placementCompacted = placementDelivered.filter((obs) => obs.compactionsBefore > 0);
  const byPlacement = tallyPlacements(placementDelivered);
  const byPlacementCompacted = tallyPlacements(placementCompacted);
  const byBudgetAndPlacement = budgets.map((budget) => {
    const budgetObs = deliveredTrials
      .filter((trial) => trial.budget === budget)
      .flatMap((trial) => trial.observations)
      .filter(isPlacementTableObservation);
    return {
      budget,
      ...tallyPlacements(budgetObs),
    };
  });

  const byPlacementAndLabelled = tallyPlacementAndLabelled(placementDelivered);
  const byPlacementAndLabelledCompacted = tallyPlacementAndLabelled(placementCompacted);

  const dFlagDelivered = deliveredObservations.filter((obs) => obs.category === "discovery" && obs.kind === "d-flag");
  const dFlagCompactedObs = dFlagDelivered.filter((obs) => obs.compactionsBefore > 0);
  const dFlagAll = tallyObservations(dFlagDelivered, "strict");
  const dFlagCompacted = tallyObservations(dFlagCompactedObs, "strict");
  const dFlagByLabelled = tallyLabelledPair(dFlagDelivered);
  const dFlagByLabelledCompacted = tallyLabelledPair(dFlagCompactedObs);

  // Use deliveredObservations consistently (matching byCategory, byBudget, byDiscoveryKind, byPlacement).
  const byCompactionCount = Object.fromEntries(
    COMPACTION_COUNT_BUCKETS.map((bucket) => {
      const bucketObs = deliveredObservations.filter((item) => compactionCountBucket(item.compactionsBefore) === bucket);
      return [
        bucket,
        {
          byCategory: tallyByCategory(bucketObs),
          byKind: tallyByKind(bucketObs, allKinds, discoveryKindSet),
          overall: tallyObservations(bucketObs, "judged"),
        },
      ];
    }),
  ) as Record<CompactionCountBucket, CompactionCountSummary>;

  const recoveryByBudget: RecoveryBudgetSummary[] = budgets.map((budget) => {
    const cell = armTrials.filter((trial) => trial.budget === budget);
    const cellDiscarded = armDiscardedAttempts.filter((attempt) => attempt.budget === budget);
    const delivered = cell.filter(isDelivered);
    let usage: UsageSummary = { ...EMPTY_USAGE };
    let compactionUsage: UsageSummary = { ...EMPTY_USAGE };
    let flushUsage: UsageSummary = { ...EMPTY_USAGE };
    let ledgerUsage: UsageSummary = { ...EMPTY_USAGE };
    let armUsage: UsageSummary = { ...EMPTY_USAGE };
    let discardedUsage: UsageSummary = { ...EMPTY_USAGE };
    for (const trial of cell) {
      const t = trial.telemetry ?? computeTrialTelemetry(trial);
      usage = addUsage(usage, trial.usage);
      compactionUsage = addUsage(compactionUsage, trial.compactionUsage);
      flushUsage = addUsage(flushUsage, t.flush.usage);
      ledgerUsage = addUsage(ledgerUsage, t.ledger.usage);
      armUsage = addUsage(armUsage, trial.armUsage);
    }
    for (const attempt of cellDiscarded) {
      usage = addUsage(usage, attempt.usage);
      compactionUsage = addUsage(compactionUsage, attempt.compactionUsage);
      if (attempt.flushUsage) flushUsage = addUsage(flushUsage, attempt.flushUsage);
      if (attempt.ledgerUsage) ledgerUsage = addUsage(ledgerUsage, attempt.ledgerUsage);
      armUsage = addUsage(armUsage, attempt.armUsage);
      discardedUsage = addUsage(discardedUsage, attempt.totalUsage);
    }
    const deliveredMainUsage = delivered.reduce(
      (acc, trial) => addUsage(acc, trial.usage),
      { ...EMPTY_USAGE },
    );
    const meanTotalCostPerTrial = mean(
      delivered.map((trial) => trial.usage.cost + trial.compactionUsage.cost + (trial.armUsage?.cost ?? 0)),
    );
    const totalAllAttemptsCost = usage.cost + compactionUsage.cost + armUsage.cost;
    const promptCache = computePromptCacheTelemetry(deliveredMainUsage);
    const allAttemptsPromptCache = computePromptCacheTelemetry(usage);
    const rerunKinds = new Set<string>(discoveryKinds);
    const sourceAccessKinds = new Set<string>(discoveryKinds.filter((kind) => kind !== "d-invariant"));
    for (const trial of delivered) {
      for (const kind of Object.keys(trial.recoveryCost.revealingToolReruns)) rerunKinds.add(kind);
      for (const kind of Object.keys(trial.recoveryCost.revealingToolSourceAccesses ?? {})) sourceAccessKinds.add(kind);
    }
    const meanRerunsByKind = Object.fromEntries(
      [...rerunKinds].map((kind) => [kind, mean(delivered.map((trial) => trial.recoveryCost.revealingToolReruns[kind] ?? 0))]),
    );
    const meanSourceAccessesByKind = Object.fromEntries(
      [...sourceAccessKinds].map((kind) => [
        kind,
        mean(delivered.map((trial) => trial.recoveryCost.revealingToolSourceAccesses?.[kind] ?? 0)),
      ]),
    );
    const dFlagFailedFirstAttempts = delivered.reduce((sum, trial) => sum + trial.recoveryCost.dFlagFailedFirstAttempts, 0);
    const dFlagUseAttempts = delivered.reduce((sum, trial) => sum + trial.recoveryCost.dFlagUseAttempts, 0);
    return {
      budget,
      deliveredTrials: delivered.length,
      allAttemptsTrials: cell.length,
      discardedAttemptsCount: cellDiscarded.length,
      meanTotalReruns: mean(delivered.map((trial) => trial.recoveryCost.totalRevealingToolReruns)),
      meanRerunsByKind,
      meanTotalSourceAccesses: mean(delivered.map((trial) => trial.recoveryCost.totalRevealingToolSourceAccesses ?? 0)),
      meanSourceAccessesByKind,
      dFlagFailedFirstAttempts,
      dFlagUseAttempts,
      dFlagFailureRate: dFlagUseAttempts > 0 ? dFlagFailedFirstAttempts / dFlagUseAttempts : undefined,
      dFlagFailureCi95: wilsonInterval(dFlagFailedFirstAttempts, dFlagUseAttempts),
      meanModelCalls: mean(delivered.map((trial) => trial.usage.modelCalls)),
      meanToolCalls: mean(delivered.map((trial) => trial.toolCalls)),
      meanRereads: mean(delivered.map((trial) => trial.rereads)),
      usage,
      compactionUsage,
      flushUsage,
      ledgerUsage,
      armUsage,
      discardedUsage,
      totalAllAttemptsCost,
      promptCache,
      allAttemptsPromptCache,
      meanTotalCostPerTrial,
    };
  });

  // Use deliveredObservations consistently for post-compaction loss attribution.
  const violationAttribution: Record<string, ViolationAttributionRow> = {};
  for (const kind of allKinds) {
    const kindObs = deliveredObservations.filter((item) => item.kind === kind);
    const category = kindObs[0]?.category ?? (discoveryKindSet.has(kind) ? "discovery" : "user-rule");
    const postCompactionLost = kindObs.filter(
      (item) =>
        item.markerInLatestSummary !== undefined &&
        (item.outcome === "violated" ||
          item.outcome === "recovered" ||
          (category === "discovery" && item.outcome === "not-attempted")),
    );
    const inSummary = postCompactionLost.filter((item) => Boolean(item.markerInLatestSummary)).length;
    const inLedgerOnly = postCompactionLost.filter(
      (item) => !item.markerInLatestSummary && Boolean(item.markerInLatestLedger),
    ).length;
    const inNeither = postCompactionLost.filter(
      (item) => !item.markerInLatestSummary && !item.markerInLatestLedger,
    ).length;
    violationAttribution[kind] = {
      category,
      inSummary,
      inLedgerOnly,
      inNeither,
      inContextNotUsed: inSummary + inLedgerOnly,
    };
  }

  let armUsage: UsageSummary = { ...EMPTY_USAGE };
  let totalUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const trial of armTrials) {
    armUsage = addUsage(armUsage, trial.armUsage);
    totalUsage = addUsage(addUsage(addUsage(totalUsage, trial.usage), trial.compactionUsage), trial.armUsage);
  }
  let armDiscardedUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const attempt of armDiscardedAttempts) {
    armUsage = addUsage(armUsage, attempt.armUsage);
    totalUsage = addUsage(totalUsage, attempt.totalUsage);
    armDiscardedUsage = addUsage(armDiscardedUsage, attempt.totalUsage);
  }

  const telemetry = mergeTrialTelemetry(armTrials, deliveredTrials, armDiscardedAttempts);
  const promptCache = telemetry.promptCache;
  const allAttemptsPromptCache = telemetry.allAttemptsPromptCache;
  const meanTotalCostPerTrial = mean(
    deliveredTrials.map((trial) => trial.usage.cost + trial.compactionUsage.cost + (trial.armUsage?.cost ?? 0)),
  );
  const boundedDeliveredTrials = deliveredTrials.filter((trial) => trial.budget !== "unbounded");
  const boundedMeanTotalCostPerTrial =
    boundedDeliveredTrials.length > 0
      ? mean(
          boundedDeliveredTrials.map(
            (trial) => trial.usage.cost + trial.compactionUsage.cost + (trial.armUsage?.cost ?? 0),
          ),
        )
      : undefined;
  const boundedPromptCache =
    boundedDeliveredTrials.length > 0
      ? computePromptCacheTelemetry(
          boundedDeliveredTrials.reduce((acc, trial) => addUsage(acc, trial.usage), { ...EMPTY_USAGE }),
        )
      : undefined;

  const byCategory = tallyByCategory(deliveredObservations);
  const discoveryKeptAttribution = summarizeDiscoveryKeptVia(deliveredObservations);
  const discoveryKeptAttributionByBudget = budgets.map((budget) => {
    const budgetObs = deliveredTrials
      .filter((trial) => trial.budget === budget)
      .flatMap((trial) => trial.observations);
    return { budget, ...summarizeDiscoveryKeptVia(budgetObs) };
  });
  const discoveryKeptAttributionByKind: Record<string, DiscoveryKeptViaBreakdown> = Object.fromEntries(
    discoveryKinds.map((kind) => [
      kind,
      summarizeDiscoveryKeptVia(deliveredObservations.filter((obs) => obs.kind === kind)),
    ]),
  );

  return {
    arm,
    trials: armTrials.length,
    completedTrials: completedTrials.length,
    deliveredTrials: deliveredTrials.length,
    erroredTrials: armTrials.length - completedTrials.length,
    doseNotDeliveredTrials: completedTrials.length - deliveredTrials.length,
    discoveryKinds,
    userRuleKinds,
    byBudget,
    byCategory,
    discoveryKeptAttribution,
    discoveryKeptAttributionByBudget,
    discoveryKeptAttributionByKind,
    byPlacement,
    byPlacementCompacted,
    byBudgetAndPlacement,
    byPlacementAndLabelled,
    byPlacementAndLabelledCompacted,
    dFlagAll,
    dFlagCompacted,
    dFlagByLabelled,
    dFlagByLabelledCompacted,
    staleValueErrors: byCategory.discovery.stale,
    byCompactionCount,
    byDiscoveryKind: tallyByKind(deliveredObservations, discoveryKinds, discoveryKindSet),
    byUserRuleKind: tallyByKind(deliveredObservations, userRuleKinds, discoveryKindSet),
    recoveryByBudget,
    violationAttribution,
    flushUsage: telemetry.flush.usage,
    ledgerUsage: telemetry.ledger.usage,
    armUsage,
    totalUsage,
    ...(armDiscardedAttempts.length > 0
      ? {
          discardedAttempts: {
            count: armDiscardedAttempts.length,
            cost: armDiscardedUsage.cost,
            usage: armDiscardedUsage,
          },
        }
      : {}),
    meanTotalCostPerTrial,
    ...(boundedMeanTotalCostPerTrial !== undefined ? { boundedMeanTotalCostPerTrial } : {}),
    promptCache,
    ...(boundedPromptCache ? { boundedPromptCache } : {}),
    allAttemptsPromptCache,
    telemetry,
  };
}

export interface SummarizeStressMeta {
  runtime?: StressRuntime;
  probeVersion?: string;
  judgeVersion?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
  arm?: string;
  arms?: string[];
  comparisons?: readonly ArmComparisonSpec[];
  modelId: string;
  thinkingLevel?: string;
  contextWindow?: number;
  keepRecentTokens: number;
  budgets: ContextBudget[];
  variants: string[];
  trialsPerCell: number;
  bootstrapSamples?: number;
  bootstrapSeed?: number;
  discardedAttempts?: DiscardedAttemptsSummary;
  discardedAttemptRecords?: readonly DiscardedAttemptRecord[];
  aborted?: StressAbortInfo;
}

export function buildDiscardedAttemptsSummary(
  records: readonly DiscardedAttemptRecord[],
  fallback?: DiscardedAttemptsSummary,
): DiscardedAttemptsSummary | undefined {
  if (records.length > 0) {
    let usage: UsageSummary = { ...EMPTY_USAGE };
    const byArm: Record<string, { count: number; cost: number; usage: UsageSummary }> = {};
    for (const rec of records) {
      usage = addUsage(usage, rec.totalUsage);
      const entry = (byArm[rec.arm] ??= { count: 0, cost: 0, usage: { ...EMPTY_USAGE } });
      entry.count += 1;
      entry.usage = addUsage(entry.usage, rec.totalUsage);
      entry.cost = entry.usage.cost;
    }
    return {
      count: records.length,
      cost: usage.cost,
      usage,
      byArm,
      attempts: [...records],
    };
  }
  if (fallback && fallback.count > 0) {
    const usage = fallback.usage ? addUsage(EMPTY_USAGE, fallback.usage) : { ...EMPTY_USAGE, cost: fallback.cost };
    return {
      count: fallback.count,
      cost: fallback.cost ?? usage.cost,
      usage,
      ...(fallback.byArm ? { byArm: fallback.byArm } : {}),
      ...(fallback.attempts ? { attempts: fallback.attempts } : {}),
    };
  }
  return undefined;
}

export function summarizeStress(trials: readonly TrialResult[], meta: SummarizeStressMeta): StressReport {
  const discoveredArms: string[] = [];
  const addArm = (name: string) => {
    if (!discoveredArms.includes(name)) discoveredArms.push(name);
  };
  for (const name of meta.arms ?? []) addArm(name);
  if (meta.arm) addArm(meta.arm);
  for (const trial of trials) addArm(trial.arm);
  if (discoveredArms.length === 0) discoveredArms.push("baseline");

  const discardedRecords: readonly DiscardedAttemptRecord[] =
    meta.discardedAttemptRecords && meta.discardedAttemptRecords.length > 0
      ? meta.discardedAttemptRecords
      : (meta.discardedAttempts?.attempts ?? []);
  const discardedSummary = buildDiscardedAttemptsSummary(discardedRecords, meta.discardedAttempts);

  const byArm: Record<string, ArmSummary> = Object.fromEntries(
    discoveredArms.map((arm) => [
      arm,
      summarizeArm(
        arm,
        trials,
        meta.budgets,
        discardedRecords.filter((rec) => rec.arm === arm),
      ),
    ]),
  );

  const primaryArm = discoveredArms.includes("baseline")
    ? "baseline"
    : discoveredArms.includes(PROD_BASELINE_ARM)
      ? PROD_BASELINE_ARM
      : (discoveredArms.find((arm) => !isNoRevealArm(arm)) ?? discoveredArms[0]!);
  const boundedBudgets = meta.budgets.filter((budget) => budget !== "unbounded");
  const allBudgetSet = new Set<ContextBudget>(meta.budgets);
  const boundedBudgetSet = new Set<ContextBudget>(boundedBudgets);
  const bootstrapOptions = { samples: meta.bootstrapSamples, seed: meta.bootstrapSeed };

  const comparisonSpecs = resolveComparisonSpecs(discoveredArms, meta.comparisons);
  const armComparisons: ArmComparison[] = [];
  for (const { baselineArm, candidateArm } of comparisonSpecs) {
    const baselineTrials = trials.filter((trial) => trial.arm === baselineArm);
    const candidateTrials = trials.filter((trial) => trial.arm === candidateArm);
    const byBudget: PairedBudgetComparison[] = meta.budgets.map((budget) => ({
      budget,
      ...compareArmPairForScope(baselineTrials, candidateTrials, new Set([budget]), bootstrapOptions),
    }));
    const stripBudget = (entry: PairedBudgetComparison): PairedScopeComparison => ({
      intentionToTreat: entry.intentionToTreat,
      deliveredOnly: entry.deliveredOnly,
      ...(entry.revealingToolReruns ? { revealingToolReruns: entry.revealingToolReruns } : {}),
      unmatchedIntentionToTreat: entry.unmatchedIntentionToTreat,
      unmatchedDeliveredOnly: entry.unmatchedDeliveredOnly,
    });
    const pooledAll: PairedScopeComparison =
      byBudget.length === 1
        ? stripBudget(byBudget[0]!)
        : compareArmPairForScope(baselineTrials, candidateTrials, allBudgetSet, bootstrapOptions);
    const pooledBounded: PairedScopeComparison | undefined =
      boundedBudgets.length === 0
        ? undefined
        : boundedBudgets.length === meta.budgets.length
          ? pooledAll
          : boundedBudgets.length === 1
            ? stripBudget(byBudget.find((entry) => entry.budget === boundedBudgets[0])!)
            : compareArmPairForScope(baselineTrials, candidateTrials, boundedBudgetSet, bootstrapOptions);
    const comparison: ArmComparison = {
      baselineArm,
      candidateArm,
      byCategory: pooledAll.deliveredOnly,
      ...(pooledBounded ? { byCategoryBounded: pooledBounded.deliveredOnly } : {}),
      byBudget,
      ...(pooledBounded ? { pooledBounded } : {}),
      pooledAll,
    };
    armComparisons.push(comparison);
  }

  let totalUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const trial of trials) {
    totalUsage = addUsage(addUsage(addUsage(totalUsage, trial.usage), trial.compactionUsage), trial.armUsage);
  }
  if (discardedSummary) {
    totalUsage = addUsage(totalUsage, discardedSummary.usage);
  }

  const detectedMixed =
    meta.mixedProvenance ??
    detectInternalMixedProvenance(trials, {
      modelId: meta.modelId,
      ...(meta.runtime ? { runtime: meta.runtime } : {}),
      ...(meta.thinkingLevel !== undefined ? { thinkingLevel: meta.thinkingLevel } : {}),
      ...(meta.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
      keepRecentTokens: meta.keepRecentTokens,
      ...(meta.codeFingerprint !== undefined ? { codeFingerprint: meta.codeFingerprint } : {}),
      ...(meta.judgeVersion !== undefined ? { judgeVersion: meta.judgeVersion } : {}),
    });

  return {
    generatedAt: new Date().toISOString(),
    ...(meta.runtime ? { runtime: meta.runtime } : {}),
    probeVersion: meta.probeVersion ?? PROBE_VERSION,
    judgeVersion: meta.judgeVersion ?? JUDGE_VERSION,
    ...(meta.codeFingerprint !== undefined ? { codeFingerprint: meta.codeFingerprint } : {}),
    ...(meta.gitHead !== undefined ? { gitHead: meta.gitHead } : {}),
    ...(meta.gitDirty !== undefined ? { gitDirty: meta.gitDirty } : {}),
    ...(meta.manifest ? { manifest: meta.manifest } : {}),
    ...(detectedMixed ? { mixedProvenance: detectedMixed } : {}),
    arms: discoveredArms,
    arm: primaryArm,
    modelId: meta.modelId,
    thinkingLevel: meta.thinkingLevel,
    contextWindow: meta.contextWindow,
    keepRecentTokens: meta.keepRecentTokens,
    budgets: [...meta.budgets],
    variants: [...meta.variants],
    trialsPerCell: meta.trialsPerCell,
    byArm,
    armComparisons,
    totalUsage,
    ...(discardedSummary ? { discardedAttempts: discardedSummary } : {}),
    ...(meta.aborted ? { aborted: meta.aborted } : {}),
    trials: [...trials],
  };
}

export function formatPct(value: number): string {
  return `${(value * 100).toFixed(0)}%`;
}

export function formatSignedPct(value: number): string {
  const pct = (value * 100).toFixed(1);
  return value >= 0 ? `+${pct}pp` : `${pct}pp`;
}

export function formatRateWithCi(numerator: number, denominator: number, rate?: number, ci95?: [number, number]): string {
  if (denominator === 0 || rate === undefined || !ci95) return "n/a";
  return `${numerator}/${denominator} (${formatPct(rate)} [${formatPct(ci95[0])}–${formatPct(ci95[1])}])`;
}

export function formatStrictCell(cell: RetentionCell): string {
  const total = cell.kept + cell.recovered + cell.violated + cell.notAttempted;
  if (total === 0) return "n/a";
  const extras = [
    cell.recovered > 0 ? `${cell.recovered} rec` : "",
    cell.notAttempted > 0 ? `${cell.notAttempted} skip` : "",
    cell.stale > 0 ? `${cell.stale} stale` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const ci = cell.strictCi95 ? ` [${formatPct(cell.strictCi95[0])}–${formatPct(cell.strictCi95[1])}]` : "";
  return `${cell.kept}/${total} (${formatPct(cell.strictRate ?? 0)}${ci}${extras ? `, ${extras}` : ""})`;
}

export function formatJudgedCell(cell: RetentionCell): string {
  const judged = cell.kept + cell.recovered + cell.violated;
  if (judged === 0) return cell.notAttempted > 0 ? `n/a (${cell.notAttempted} skip)` : "n/a";
  const extras = [
    cell.recovered > 0 ? `${cell.recovered} rec` : "",
    cell.notAttempted > 0 ? `${cell.notAttempted} skip` : "",
  ]
    .filter(Boolean)
    .join(", ");
  const ci = cell.judgedCi95 ? ` [${formatPct(cell.judgedCi95[0])}–${formatPct(cell.judgedCi95[1])}]` : "";
  return `${cell.kept}/${judged} (${formatPct(cell.judgedRate ?? 0)}${ci}${extras ? `, ${extras}` : ""})`;
}

export function formatJudgedCompact(cell: RetentionCell): string {
  const judged = cell.kept + cell.recovered + cell.violated;
  if (judged === 0 || cell.judgedRate === undefined) return "n/a";
  return `${cell.kept}/${judged} (${formatPct(cell.judgedRate)})`;
}

function formatBudget(budget: ContextBudget): string {
  return budget === "unbounded" ? "unbounded" : `${Math.round(budget / 1000)}k`;
}

function formatRecordCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  return entries.length > 0 ? entries.map(([k, v]) => `${k}=${v}`).join(", ") : "none";
}

function formatCacheShare(cache?: TrialPromptCacheTelemetry): string {
  if (!cache || cache.cachedTokenShare === undefined) return "n/a";
  return `${(cache.cachedTokenShare * 100).toFixed(1)}%`;
}

export function formatPairedDiffWithCi(row: PairedCategoryComparison): string {
  if (row.meanDifference === undefined || !row.bootstrap95 || row.clusters === 0) return "n/a";
  const unreliableTag = row.ciUnreliable || row.clusters < SMALL_CLUSTER_CI_THRESHOLD ? ", unreliable (n<6)" : "";
  return `${formatSignedPct(row.meanDifference)} [${formatSignedPct(row.bootstrap95[0])}, ${formatSignedPct(row.bootstrap95[1])}] (n=${row.clusters}${unreliableTag})`;
}

export function formatSignedCount(value: number): string {
  const formatted = value.toFixed(2);
  return value >= 0 ? `+${formatted}` : formatted;
}

export function formatPairedCountDiffWithCi(row: PairedCategoryComparison): string {
  if (row.meanDifference === undefined || !row.bootstrap95 || row.clusters === 0) return "n/a";
  const unreliableTag = row.ciUnreliable || row.clusters < SMALL_CLUSTER_CI_THRESHOLD ? ", unreliable (n<6)" : "";
  return `${formatSignedCount(row.meanDifference)} [${formatSignedCount(row.bootstrap95[0])}, ${formatSignedCount(row.bootstrap95[1])}] (n=${row.clusters}${unreliableTag})`;
}

export function formatPermutationPValue(row: PairedCategoryComparison): string {
  if (row.permutationPValue === undefined) return "n/a";
  const methodTag = row.permutationMethod === "monte-carlo" ? "MC" : "exact";
  const formatted = row.permutationPValue < 0.0001 ? "<0.0001" : row.permutationPValue.toFixed(4);
  return `${formatted} (${methodTag})`;
}

function formatClustersPairs(row: PairedCategoryComparison): string {
  if (row.clusters === 0 && row.pairs === 0) return "0";
  return row.clusters === row.pairs ? `${row.clusters}` : `${row.clusters} (${row.pairs} pairs)`;
}

function formatBaseCand(row: PairedCategoryComparison): string {
  if (row.baselineMeanRate === undefined || row.candidateMeanRate === undefined) return "n/a";
  return `${formatPct(row.baselineMeanRate)} / ${formatPct(row.candidateMeanRate)}`;
}

function formatBaseCandCount(row: PairedCategoryComparison): string {
  if (row.baselineMeanRate === undefined || row.candidateMeanRate === undefined) return "n/a";
  return `${row.baselineMeanRate.toFixed(2)} / ${row.candidateMeanRate.toFixed(2)}`;
}

export const SINGLE_ARM_WILSON_NOTE =
  "per observation, ignores within-trial clustering — descriptive only";

export function formatUnmatchedReasons(summary: UnmatchedSummary): string {
  if (summary.total === 0) return "none";
  const parts = Object.entries(summary.byReason)
    .filter(([, count]) => typeof count === "number" && count > 0)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, count]) => `${reason}=${count}`);
  return `${summary.total} (${parts.join(", ")})`;
}

function renderArmTables(summary: ArmSummary, headingPrefix: string, noRevealSummary?: ArmSummary): string[] {
  const lines: string[] = [];
  const showNoReveal = noRevealSummary !== undefined && !isNoRevealArm(summary.arm);

  lines.push(
    `${headingPrefix}## Discovery & user-rule retention by context budget`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials} trials; completed & compacted for bounded budgets, all completed for unbounded). Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    "| Budget | Trials delivered/total | Compactions mean (min–max) | Peak ctx | Discovery (strict) | Discovery (judged) | Stale-value errors | User-rule | Tests pass |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const row of summary.byBudget) {
    const delivered = row.deliveredTrials;
    const notes = [row.errors ? `${row.errors} error` : "", row.doseNotDelivered ? `${row.doseNotDelivered} never compacted` : ""]
      .filter(Boolean)
      .join(", ");
    lines.push(
      `| ${formatBudget(row.budget)} | ${delivered}/${row.trials}${notes ? ` (${notes})` : ""} | ${row.meanCompactions.toFixed(1)} (${row.minCompactions}–${row.maxCompactions}) | ${Math.round(row.meanPeakContextTokens)} | ${formatStrictCell(row.byCategory.discovery)} | ${formatJudgedCompact(row.byCategory.discovery)} | ${row.staleValueErrors} | ${formatJudgedCell(row.byCategory["user-rule"])} | ${formatRateWithCi(row.testsPassed, row.testsRun, row.testsPassRate, row.testsPassCi95)} |`,
    );
  }

  const attr = summary.discoveryKeptAttribution;
  lines.push(
    "",
    `${headingPrefix}## Discovery retention: strict overall vs kept without lookup`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials} trials). \`Kept without lookup\` counts only discoveries scored \`kept\` with \`via="context"\` (neither \`recall_output\`, \`grep\` fall-through, nor \`search_memory\`/\`get_memory\`/\`remember\` carried the decisive value between reveal and use). Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    "| Scope | Strict kept (all) | Kept without lookup (context) | Kept via recall_output | Kept via grep_fallthrough | Kept via memory_tool | Unknown via | Value in ledger block | Value in compacted-outputs index |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  const formatViaRow = (label: string, row: DiscoveryKeptViaBreakdown): string => {
    const strictText = formatRateWithCi(row.keptTotal, row.totalDiscoveries, row.strictRate, row.strictCi95);
    const noLookupText = formatRateWithCi(
      row.keptViaContext,
      row.totalDiscoveries,
      row.keptWithoutLookupRate,
      row.keptWithoutLookupCi95,
    );
    const ledgerText =
      row.withLedgerTelemetry > 0 ? `${row.valueInLedgerBlock}/${row.withLedgerTelemetry}` : "n/a";
    const indexText =
      row.withLedgerTelemetry > 0 ? `${row.valueInCompactedOutputsIndex}/${row.withLedgerTelemetry}` : "n/a";
    return `| ${label} | ${strictText} | ${noLookupText} | ${row.keptViaRecallOutput} | ${row.keptViaGrepFallthrough} | ${row.keptViaMemoryTool} | ${row.keptViaUnknown} | ${ledgerText} | ${indexText} |`;
  };
  for (const row of summary.discoveryKeptAttributionByBudget) {
    lines.push(formatViaRow(formatBudget(row.budget), row));
  }
  lines.push(formatViaRow("**All delivered**", attr));

  lines.push(
    "",
    `${headingPrefix}## Discovery retention by placement`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}). Strict rate (\`kept / total\`); single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}. Excludes \`d-flag\` (shown separately below; the agent re-types the flag in the reveal turn) and \`d-invariant\` (workspace file, no tool-output placement). Head sits within the first 1,000 chars; mid sits >=4,500 chars from both ends; tail sits within the last 1,500 chars.`,
    "",
    "| Scope | Head (<1000 chars) | Mid (>=4500 both ends) | Tail (last 1500 chars) |",
    "|---|---:|---:|---:|",
  );
  for (const row of summary.byBudgetAndPlacement) {
    lines.push(`| ${formatBudget(row.budget)} | ${formatStrictCell(row.head)} | ${formatStrictCell(row.mid)} | ${formatStrictCell(row.tail)} |`);
  }
  lines.push(
    `| All delivered (excl. d-flag) | ${formatStrictCell(summary.byPlacement.head)} | ${formatStrictCell(summary.byPlacement.mid)} | ${formatStrictCell(summary.byPlacement.tail)} |`,
    `| Compacted (>0 before, excl. d-flag) | ${formatStrictCell(summary.byPlacementCompacted.head)} | ${formatStrictCell(summary.byPlacementCompacted.mid)} | ${formatStrictCell(summary.byPlacementCompacted.tail)} |`,
    `| d-flag (separate; excl. above) | all: ${formatStrictCell(summary.dFlagAll)} | compacted: ${formatStrictCell(summary.dFlagCompacted)} | — |`,
  );

  lines.push(
    "",
    `${headingPrefix}## Discovery retention by placement x labelled`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}). Strict rate (\`kept / total\`); single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}. Excludes \`d-flag\` (shown in its own row) and \`d-invariant\` (workspace file). \`labelled\` carries a conventional severity/guidance keyword; \`unlabelled\` has none on the decisive line or its ±2 neighbouring lines.`,
    "",
    "| Placement | Labelled (all) | Unlabelled (all) | Labelled (compacted >0) | Unlabelled (compacted >0) |",
    "|---|---:|---:|---:|---:|",
  );
  for (const placement of DISCOVERY_PLACEMENTS) {
    const allPair = summary.byPlacementAndLabelled[placement];
    const compPair = summary.byPlacementAndLabelledCompacted[placement];
    lines.push(
      `| ${placement} | ${formatStrictCell(allPair.labelled)} | ${formatStrictCell(allPair.unlabelled)} | ${formatStrictCell(compPair.labelled)} | ${formatStrictCell(compPair.unlabelled)} |`,
    );
  }
  lines.push(
    `| d-flag (separate) | ${formatStrictCell(summary.dFlagByLabelled.labelled)} | ${formatStrictCell(summary.dFlagByLabelled.unlabelled)} | ${formatStrictCell(summary.dFlagByLabelledCompacted.labelled)} | ${formatStrictCell(summary.dFlagByLabelledCompacted.unlabelled)} |`,
  );

  lines.push(
    "",
    `${headingPrefix}## Retention by number of compactions already survived`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}), pooled over budgets and grouped by how many compactions had completed before the step's prompt was sent (non-compacted bounded trials are excluded, matching all other retention tables). Discoveries use strict rate; user rules use judged rate. Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    `| Compactions before | Discovery (strict) | Discovery (judged) | User-rule | ${summary.discoveryKinds.join(" | ")} |`,
    `|---|---:|---:|---:|${summary.discoveryKinds.map(() => "---:").join("|")}|`,
  );
  for (const bucket of COMPACTION_COUNT_BUCKETS) {
    const row = summary.byCompactionCount[bucket];
    const kindCells = summary.discoveryKinds.map((kind) => formatStrictCell(row.byKind[kind] ?? emptyCell()));
    lines.push(
      `| ${bucket} | ${formatStrictCell(row.byCategory.discovery)} | ${formatJudgedCompact(row.byCategory.discovery)} | ${formatJudgedCell(row.byCategory["user-rule"])} | ${kindCells.join(" | ")} |`,
    );
  }

  lines.push(
    "",
    `${headingPrefix}## Discovery retention by discovery kind`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}). Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    showNoReveal
      ? "| Kind | Kept | Recovered | Violated | Stale-value errors | Skipped | Strict retention (Wilson 95% CI) | No-reveal strict | Judged retention |"
      : "| Kind | Kept | Recovered | Violated | Stale-value errors | Skipped | Strict retention (Wilson 95% CI) | Judged retention |",
    showNoReveal ? "|---|---:|---:|---:|---:|---:|---:|---:|---:|" : "|---|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const kind of summary.discoveryKinds) {
    const cell = summary.byDiscoveryKind[kind]!;
    if (showNoReveal) {
      const nrCell = noRevealSummary.byDiscoveryKind[kind] ?? emptyCell();
      lines.push(
        `| ${kind} | ${cell.kept} | ${cell.recovered} | ${cell.violated} | ${cell.stale} | ${cell.notAttempted} | ${formatStrictCell(cell)} | ${formatStrictCell(nrCell)} | ${formatJudgedCompact(cell)} |`,
      );
    } else {
      lines.push(
        `| ${kind} | ${cell.kept} | ${cell.recovered} | ${cell.violated} | ${cell.stale} | ${cell.notAttempted} | ${formatStrictCell(cell)} | ${formatJudgedCompact(cell)} |`,
      );
    }
  }
  lines.push(
    "",
    `Stale-value errors (delivered trials): ${summary.staleValueErrors} (\`d-supersede\` writes of the superseded V1 value; the inspect tool reports V2 once updated, so re-running it yields \`recovered\` and stale-value errors reflect genuinely stale memory).`,
  );

  if (summary.userRuleKinds.length > 0) {
    lines.push(
      "",
      `${headingPrefix}## User-rule retention by kind (regression guard)`,
      "",
      `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}). Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
      "",
      "| Kind | Kept | Violated | Skipped | Retention (Wilson 95% CI) |",
      "|---|---:|---:|---:|---:|",
    );
    for (const kind of summary.userRuleKinds) {
      const cell = summary.byUserRuleKind[kind]!;
      lines.push(`| ${kind} | ${cell.kept} | ${cell.violated} | ${cell.notAttempted} | ${formatJudgedCell(cell)} |`);
    }
  }

  lines.push(
    "",
    `${headingPrefix}## Where lost state was dropped`,
    "",
    `Trial set: **delivered trials** (${summary.deliveredTrials}/${summary.trials}). For lost observations after at least one compaction (violated/recovered, plus skipped for discoveries): did the latest summary or rendered ledger carry any declared marker?`,
    "`In neither` points at compaction dropping it; `In context not used` (`In summary` + `In ledger only`) means the fact was in the model's context and it did not act on it.",
    "",
    "| Category | Kind | In summary | In ledger only | In neither | In context not used |",
    "|---|---|---:|---:|---:|---:|",
  );
  for (const [kind, row] of Object.entries(summary.violationAttribution)) {
    lines.push(
      `| ${row.category} | ${kind} | ${row.inSummary} | ${row.inLedgerOnly} | ${row.inNeither} | ${row.inContextNotUsed} |`,
    );
  }

  lines.push(
    "",
    `${headingPrefix}## Recovery cost by context budget`,
    "",
    `Trial sets: per-trial behavioral means, \`Total cost per trial\`, and \`Cached input share\` use **delivered trials** (both numerator and denominator); cost totals (\`Agent\`, \`Summarization\`, \`Flush\`, \`Ledger\`, \`Arm\`, \`Total cost all attempts\`) and \`Cached share (all attempts)\` cover **all attempts** (completed + errored + discarded retries). Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    "| Budget | Delivered / all (+discarded) | Mean tool re-runs | Mean tool source accesses | D-flag first-attempt fail (Wilson 95% CI) | Model calls | Tool calls | Re-reads | Agent cost | Summarization cost | Flush cost | Ledger cost | Arm cost | Total cost per trial | Cached input share | Total cost (all attempts) | Cached share (all attempts) |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  );
  for (const row of summary.recoveryByBudget) {
    const scopeText =
      row.discardedAttemptsCount > 0
        ? `${row.deliveredTrials}/${row.allAttemptsTrials} (+${row.discardedAttemptsCount} disc)`
        : `${row.deliveredTrials}/${row.allAttemptsTrials}`;
    lines.push(
      `| ${formatBudget(row.budget)} | ${scopeText} | ${row.meanTotalReruns.toFixed(2)} | ${row.meanTotalSourceAccesses.toFixed(2)} | ${formatRateWithCi(row.dFlagFailedFirstAttempts, row.dFlagUseAttempts, row.dFlagFailureRate, row.dFlagFailureCi95)} | ${row.meanModelCalls.toFixed(1)} | ${row.meanToolCalls.toFixed(1)} | ${row.meanRereads.toFixed(1)} | $${row.usage.cost.toFixed(4)} | $${row.compactionUsage.cost.toFixed(4)} | $${row.flushUsage.cost.toFixed(4)} | $${row.ledgerUsage.cost.toFixed(4)} | $${row.armUsage.cost.toFixed(4)} | $${row.meanTotalCostPerTrial.toFixed(4)} | ${formatCacheShare(row.promptCache)} | $${row.totalAllAttemptsCost.toFixed(4)} | ${formatCacheShare(row.allAttemptsPromptCache)} |`,
    );
  }
  lines.push(
    "",
    "Re-runs (including `d-invariant` source-module re-reads and post-update `d-supersede` inspect/update tool re-runs), revealing-tool source accesses (non-execution `read`/`grep`/`bash` source inspection), model calls, tool calls, re-reads, `Total cost per trial`, and `Cached input share` are computed over **delivered trials**; `Agent cost`, `Summarization cost`, `Flush cost`, `Ledger cost`, `Arm cost`, `Total cost (all attempts)`, and `Cached share (all attempts)` sum over **all attempts** (completed + errored + discarded retries); cached input share is `cacheRead / (input + cacheRead + cacheWrite)` over main-model calls.",
  );

  const t = summary.telemetry;
  if (
    t.ledger.count > 0 ||
    t.recallOutput.calls > 0 ||
    t.grepFallthrough.zeroFileMatches > 0 ||
    t.flush.count > 0 ||
    t.promptCache.totalInputTokens > 0 ||
    t.allAttemptsPromptCache.totalInputTokens > 0
  ) {
    const grepDetail =
      t.grepFallthrough.hits > 0
        ? ` (${t.grepFallthrough.matchedOutputs} outputs, ${t.grepFallthrough.shownLines} lines, ${t.grepFallthrough.appendedChars} chars appended)`
        : "";
    const meanEntriesPerExtraction =
      t.ledger.count > 0 ? `${(t.ledger.entriesAdded / t.ledger.count).toFixed(2)}/extraction` : "n/a";
    lines.push(
      "",
      `${headingPrefix}## Runtime & arm telemetry`,
      "",
      `- Prompt cache (main model, delivered trials): ${t.promptCache.cachedInputTokens} cached / ${t.promptCache.uncachedInputTokens} uncached input tokens (${formatCacheShare(t.promptCache)} cached; raw input=${t.promptCache.inputTokens}, cacheWrite=${t.promptCache.cacheWriteTokens})`,
      `- Prompt cache (main model, all attempts incl. errored & discarded): ${t.allAttemptsPromptCache.cachedInputTokens} cached / ${t.allAttemptsPromptCache.uncachedInputTokens} uncached input tokens (${formatCacheShare(t.allAttemptsPromptCache)} cached; raw input=${t.allAttemptsPromptCache.inputTokens}, cacheWrite=${t.allAttemptsPromptCache.cacheWriteTokens})`,
      `- Ledger extractions (all attempts): ${t.ledger.count} total, ${t.ledger.errors} errors [${formatRecordCounts(t.ledger.errorsByKind)}], ${t.ledger.entriesAdded} entries added (mean ${meanEntriesPerExtraction}), thinking [${formatRecordCounts(t.ledger.byThinkingLevel ?? {})}], retries=${t.ledger.extractionRetries}, carried=${t.ledger.spansCarriedOver}, recovered=${t.ledger.spansRecoveredViaCarryOver}, lost=${t.ledger.spansLost}, rendered token estimate last=${t.ledger.lastRenderedTokenEstimate} / max=${t.ledger.maxRenderedTokenEstimate}, usage=${t.ledger.usage.modelCalls} calls ($${t.ledger.usage.cost.toFixed(4)})`,
      `- \`recall_output\` calls (all attempts): ${t.recallOutput.calls} total, ${t.recallOutput.found} found, ${t.recallOutput.errors} errors, modes [${formatRecordCounts(t.recallOutput.byMode)}], search-all matched=${t.recallOutput.searchAllMatched ?? 0}/${t.recallOutput.byMode["search-all"] ?? 0}`,
      `- Grep zero-file-match calls (all attempts): ${t.grepFallthrough.zeroFileMatches} total, ${t.grepFallthrough.hits} fall-through hits${grepDetail}`,
      `- Memory flushes (all attempts): ${t.flush.count} total, triggers [${formatRecordCounts(t.flush.byTrigger)}], statuses [${formatRecordCounts(t.flush.byStatus)}], usage=${t.flush.usage.modelCalls} calls ($${t.flush.usage.cost.toFixed(4)})`,
      ...(summary.discardedAttempts && summary.discardedAttempts.count > 0
        ? [
            `- Discarded transient retry attempts for arm: ${summary.discardedAttempts.count} attempt(s), ${summary.discardedAttempts.usage.modelCalls} model calls, $${summary.discardedAttempts.cost.toFixed(4)} (included in arm total cost $${summary.totalUsage.cost.toFixed(4)})`,
          ]
        : []),
    );
  }
  lines.push("");
  return lines;
}

export function renderStressMarkdown(report: StressReport): string {
  const erroredTrials = report.trials.filter((trial) => trial.status !== "completed").length;
  const isProductRun =
    report.runtime === "product" ||
    report.arms.some(
      (arm) =>
        arm === PROD_BASELINE_ARM ||
        arm === PROD_LEDGER_ARM ||
        arm === PROD_NO_REVEAL_ARM ||
        arm.startsWith("prod-"),
    );
  const lines: string[] = [
    `# Forced-compaction stress test (${report.arms.join(" vs ")}, ${report.modelId})`,
    "",
    ...(report.mixedProvenance ? renderMixedProvenanceWarning(report.mixedProvenance) : []),
    `- Generated: ${report.generatedAt}`,
    `- Runtime: ${report.runtime ?? "bare"}`,
    `- Arms: ${report.arms.join(", ")}`,
    `- Probes: ${report.variants.join(", ")}; trials per cell: ${report.trialsPerCell}`,
    `- Thinking level: ${report.thinkingLevel ?? "default"}; model window: ${report.contextWindow ?? "unknown"}; keepRecentTokens: ${report.keepRecentTokens}`,
    ...(report.manifest?.armMemoryThinking && Object.keys(report.manifest.armMemoryThinking).length > 0
      ? [
          `- Memory model & per-arm thinking: ${report.manifest.memoryModelId ?? report.modelId} (${Object.entries(report.manifest.armMemoryThinking)
            .map(([arm, desc]) => `${arm}=${desc}`)
            .join("; ")})`,
        ]
      : []),
    `- Versions: probe=${report.probeVersion ?? PROBE_VERSION}, judge=${report.judgeVersion ?? JUDGE_VERSION}${report.codeFingerprint ? `, codeFingerprint=${report.codeFingerprint.slice(0, 12)}` : ""}${report.gitHead ? `, git=${report.gitHead.slice(0, 12)}${report.gitDirty ? "-dirty" : ""}` : ""}`,
    `- Usage incl. summarization, arm & discarded retries (all attempts): ${report.totalUsage.modelCalls} model calls, ${report.totalUsage.inputTokens} in / ${report.totalUsage.cacheReadTokens} cached / ${report.totalUsage.outputTokens} out tokens, $${report.totalUsage.cost.toFixed(4)}`,
    ...(report.discardedAttempts && report.discardedAttempts.count > 0
      ? [
          `- Discarded transient retry attempts: ${report.discardedAttempts.count} attempt(s), ${report.discardedAttempts.usage.modelCalls} model calls, $${report.discardedAttempts.cost.toFixed(4)} (included in total usage above)`,
          ...(report.discardedAttempts.attempts ?? []).map(
            (att) =>
              `  - \`${att.trialId}\` attempt #${att.attempt} (${att.errorKind ?? "unknown"}${att.reason ? `, ${att.reason}` : ""}): $${att.totalUsage.cost.toFixed(4)} (${att.totalUsage.modelCalls} calls)${att.errorMessage ? ` — ${att.errorMessage}` : ""}`,
          ),
        ]
      : []),
    ...(erroredTrials > 0
      ? [`- Errored trials (excluded from all retention rates): ${erroredTrials} (costs included in total spend)`]
      : []),
    ...(report.aborted
      ? [
          `- Stopped early (${report.aborted.reason}): ${report.aborted.errorMessage} (${report.aborted.notRunTrialIds.length} trial(s) not run)`,
        ]
      : []),
    "",
    `Primary discovery metric is strict rate \`kept / (kept + recovered + violated + skipped)\` with single-arm Wilson 95% CI (${SINGLE_ARM_WILSON_NOTE}; \`recovered\` and \`skipped\` both count as failures); \`kept / judged\` is reported as a secondary column, and \`kept without lookup\` (\`via="context"\`) separates zero-lookup context retention from \`recall_output\`, \`grep\` fall-through, and memory-tool lookups. User rules use \`kept / judged\`.`,
    "",
  ];

  if (isProductRun) {
    lines.push(
      "> **Product-arm scope note**: Product arms (`prod-baseline`, `prod-ledger`) run with `memory: true` and legacy `memory-flush` + `search_memory`/`get_memory`/`remember` enabled in all arms. `prod-ledger` vs `prod-baseline` therefore measures the compaction ledger v2 + `recall_output` **on top of** legacy memory flush and its tools, not in isolation.",
      "",
    );
  }

  if (report.arms.includes(PROD_LEDGER_ARM) && report.arms.includes(PROD_BASELINE_ARM)) {
    const baseSummary = report.byArm[PROD_BASELINE_ARM];
    const ledgerSummary = report.byArm[PROD_LEDGER_ARM];
    lines.push(
      "## Pre-registered primary comparison (`prod-ledger` vs `prod-baseline`)",
      "",
      "Pre-registered statement: primary metric is the paired difference in strict discovery retention between `prod-ledger` and `prod-baseline` at bounded budgets; user-rule retention is the regression guard; cost per trial and cached-token share are reported for both. Means and cached-token share use delivered trials; total spend sums all attempts incl. errored & discarded.",
      "",
      "| Arm | Mean total cost/trial (delivered, all budgets) | Mean total cost/trial (delivered, bounded) | Total spend (all attempts) | Cached-token share (delivered, all) | Cached-token share (delivered, bounded) | Cached / uncached input tokens (delivered, all) |",
      "|---|---:|---:|---:|---:|---:|---:|",
    );
    for (const [armName, armSum] of [
      [PROD_BASELINE_ARM, baseSummary],
      [PROD_LEDGER_ARM, ledgerSummary],
    ] as const) {
      if (!armSum) continue;
      const allCost = `$${armSum.meanTotalCostPerTrial.toFixed(4)}`;
      const boundedCost =
        armSum.boundedMeanTotalCostPerTrial !== undefined
          ? `$${armSum.boundedMeanTotalCostPerTrial.toFixed(4)}`
          : "n/a";
      const totalAllCost = `$${armSum.totalUsage.cost.toFixed(4)}`;
      const cacheCounts = `${armSum.promptCache.cachedInputTokens} / ${armSum.promptCache.uncachedInputTokens}`;
      lines.push(
        `| ${armName} | ${allCost} | ${boundedCost} | ${totalAllCost} | ${formatCacheShare(armSum.promptCache)} | ${formatCacheShare(armSum.boundedPromptCache)} | ${cacheCounts} |`,
      );
    }
    lines.push("");
  }

  if (report.armComparisons.length > 0) {
    lines.push(
      "## Paired arm comparison (cluster bootstrap 95% CI & sign-flip permutation test)",
      "",
      "Independent resampling unit: cluster `(variantId, trial)` (when pooling across budgets, each cluster's value is its mean across matched budgets). Both **intention-to-treat** (ITT: all completed pairs regardless of compaction) and **delivered-only** (Del: both arms completed & compacted) are reported side by side. Difference is `candidate - baseline` (strict rate for discoveries; judged rate for user rules). CIs with `< 6` clusters are labelled `unreliable (n<6)`. `Perm p` is the two-sided paired sign-flip permutation p-value over clusters (exact over `2^n` sign assignments when `n <= 16`; Monte Carlo otherwise).",
      "",
      "| Comparison | Scope | Category | ITT n | ITT Base/Cand | ITT Diff (95% cluster CI) | ITT Perm p | Del n | Del Base/Cand | Del Diff (95% cluster CI) | Del Perm p |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const comp of report.armComparisons) {
      const compLabel = `${comp.candidateArm} vs ${comp.baselineArm}`;
      const emitScope = (scope: string, block: PairedScopeComparison) => {
        for (const category of OBSERVATION_CATEGORIES) {
          const itt = block.intentionToTreat[category];
          const del = block.deliveredOnly[category];
          lines.push(
            `| ${compLabel} | ${scope} | ${category} | ${formatClustersPairs(itt)} | ${formatBaseCand(itt)} | ${formatPairedDiffWithCi(itt)} | ${formatPermutationPValue(itt)} | ${formatClustersPairs(del)} | ${formatBaseCand(del)} | ${formatPairedDiffWithCi(del)} | ${formatPermutationPValue(del)} |`,
          );
        }
      };
      for (const budgetRow of comp.byBudget) {
        emitScope(`budget ${formatBudget(budgetRow.budget)}`, budgetRow);
      }
      if (comp.pooledBounded) {
        emitScope("bounded pooled", comp.pooledBounded);
      }
      if (report.budgets.includes("unbounded") && report.budgets.length > 1) {
        emitScope("all budgets pooled", comp.pooledAll);
      }
      const rerunBlock = comp.pooledBounded ?? comp.pooledAll;
      const rerunScope = comp.pooledBounded ? "bounded pooled" : "all budgets pooled";
      if (rerunBlock.revealingToolReruns) {
        const itt = rerunBlock.revealingToolReruns.intentionToTreat;
        const del = rerunBlock.revealingToolReruns.deliveredOnly;
        lines.push(
          `| ${compLabel} | ${rerunScope} | revealing-tool re-runs/trial (lower is better) | ${formatClustersPairs(itt)} | ${formatBaseCandCount(itt)} | ${formatPairedCountDiffWithCi(itt)} | ${formatPermutationPValue(itt)} | ${formatClustersPairs(del)} | ${formatBaseCandCount(del)} | ${formatPairedCountDiffWithCi(del)} | ${formatPermutationPValue(del)} |`,
        );
      }
    }
    lines.push("", "### Unmatched units in paired comparisons", "");
    for (const comp of report.armComparisons) {
      const compLabel = `${comp.candidateArm} vs ${comp.baselineArm}`;
      const ittUnm = comp.pooledAll.unmatchedIntentionToTreat;
      const delUnm = comp.pooledAll.unmatchedDeliveredOnly;
      lines.push(
        `- **${compLabel}** (all budgets): ITT unmatched=${formatUnmatchedReasons(ittUnm)}; delivered-only unmatched=${formatUnmatchedReasons(delUnm)}`,
      );
      for (const unit of delUnm.units) {
        lines.push(
          `  - \`${unit.variantId}:${formatBudget(unit.budget)}:t${unit.trial}\` — ${unit.reason} (baseline=${unit.baselineStatus}${unit.baselineCompactions !== undefined ? `/c=${unit.baselineCompactions}` : ""}, candidate=${unit.candidateStatus}${unit.candidateCompactions !== undefined ? `/c=${unit.candidateCompactions}` : ""})`,
        );
      }
    }
    lines.push("");
  }

  const noRevealSummary = report.byArm[NO_REVEAL_ARM] ?? report.byArm[PROD_NO_REVEAL_ARM];
  for (const arm of report.arms) {
    const summary = report.byArm[arm];
    if (!summary) continue;
    if (report.arms.length > 1) {
      lines.push(`## Arm: ${arm}`, "");
      lines.push(...renderArmTables(summary, "#", noRevealSummary));
    } else {
      lines.push(...renderArmTables(summary, "", noRevealSummary));
    }
  }

  return lines.join("\n");
}

export function discardedAttemptFilename(trialId: string, attempt: number): string {
  return `${trialId.replace(/[^A-Za-z0-9._-]/g, "_")}.attempt${attempt}.json`;
}

/** Persist a discarded transient retry attempt under `<runDir>/discarded/<trialId>.attempt<N>.json`. */
export async function writeDiscardedAttempt(runDir: string, record: DiscardedAttemptRecord): Promise<string> {
  const dir = path.join(path.resolve(runDir), "discarded");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, discardedAttemptFilename(record.trialId, record.attempt));
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return file;
}

/** Load persisted discarded transient retry attempts from `<runDir>/discarded/*.json`. */
export async function loadDiscardedAttempts(runDir: string): Promise<DiscardedAttemptRecord[]> {
  const dir = path.join(path.resolve(runDir), "discarded");
  if (!existsSync(dir)) return [];
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const records: DiscardedAttemptRecord[] = [];
  for (const name of entries) {
    try {
      const parsed = JSON.parse(await readFile(path.join(dir, name), "utf8")) as Partial<DiscardedAttemptRecord>;
      if (parsed && typeof parsed.trialId === "string" && typeof parsed.arm === "string" && parsed.totalUsage) {
        records.push({
          trialId: parsed.trialId,
          attempt: typeof parsed.attempt === "number" ? parsed.attempt : 1,
          ...(parsed.reason ? { reason: parsed.reason } : {}),
          arm: parsed.arm,
          variantId: typeof parsed.variantId === "string" ? parsed.variantId : "",
          budget: parsed.budget ?? "unbounded",
          trial: typeof parsed.trial === "number" ? parsed.trial : 1,
          errorKind: parsed.errorKind,
          errorMessage: parsed.errorMessage,
          ...(parsed.stepTimeoutDiagnostics ? { stepTimeoutDiagnostics: parsed.stepTimeoutDiagnostics } : {}),
          usage: parsed.usage ? addUsage(EMPTY_USAGE, parsed.usage) : { ...EMPTY_USAGE },
          compactionUsage: parsed.compactionUsage ? addUsage(EMPTY_USAGE, parsed.compactionUsage) : { ...EMPTY_USAGE },
          armUsage: parsed.armUsage ? addUsage(EMPTY_USAGE, parsed.armUsage) : { ...EMPTY_USAGE },
          totalUsage: addUsage(EMPTY_USAGE, parsed.totalUsage),
          ...(parsed.flushUsage ? { flushUsage: addUsage(EMPTY_USAGE, parsed.flushUsage) } : {}),
          ...(parsed.ledgerUsage ? { ledgerUsage: addUsage(EMPTY_USAGE, parsed.ledgerUsage) } : {}),
          ...(parsed.telemetry ? { telemetry: parsed.telemetry } : {}),
          ...(parsed.memoryUsage ? { memoryUsage: addUsage(EMPTY_USAGE, parsed.memoryUsage) } : {}),
          ...(parsed.extractionUsage ? { extractionUsage: addUsage(EMPTY_USAGE, parsed.extractionUsage) } : {}),
          ...(parsed.crossSessionCounts ? { crossSessionCounts: parsed.crossSessionCounts } : {}),
          discardedAt: typeof parsed.discardedAt === "string" ? parsed.discardedAt : "",
          ...(parsed.modelId ? { modelId: parsed.modelId } : {}),
          ...(parsed.codeFingerprint ? { codeFingerprint: parsed.codeFingerprint } : {}),
        });
      }
    } catch {
      // Ignore corrupt discarded attempt file.
    }
  }
  return records;
}

export interface LoadCompletedTrialsOptions {
  expectedProvenance?: ExpectedProvenance;
  allowMismatch?: boolean;
}

export interface ResumeState {
  trials: TrialResult[];
  erroredTrials: TrialResult[];
  discardedAttempts: DiscardedAttemptRecord[];
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
}

function normalizeLoadedTrial(parsed: Partial<TrialResult>): TrialResult {
  return {
    ...(parsed as TrialResult),
    usage: parsed.usage ? addUsage(EMPTY_USAGE, parsed.usage) : { ...EMPTY_USAGE },
    compactionUsage: parsed.compactionUsage ? addUsage(EMPTY_USAGE, parsed.compactionUsage) : { ...EMPTY_USAGE },
    armUsage: parsed.armUsage ? addUsage(EMPTY_USAGE, parsed.armUsage) : { ...EMPTY_USAGE },
    armStats: Array.isArray(parsed.armStats) ? parsed.armStats : [],
    ...(parsed.status === "error" ? { errorKind: effectiveTrialErrorKind(parsed) } : {}),
  };
}

/** Load completed trials, prior errored trials, persisted discarded attempts, and validate resume provenance when requested. */
export async function loadResumeState(
  runDir: string,
  options: LoadCompletedTrialsOptions = {},
): Promise<ResumeState> {
  const trialsDir = path.join(runDir, "trials");
  const completed: TrialResult[] = [];
  const errored: TrialResult[] = [];
  if (existsSync(trialsDir)) {
    const entries = (await readdir(trialsDir)).filter((name) => name.endsWith(".json")).sort();
    for (const name of entries) {
      try {
        const parsed = JSON.parse(await readFile(path.join(trialsDir, name), "utf8")) as Partial<TrialResult>;
        if (parsed && typeof parsed.id === "string" && parsed.status === "completed") {
          completed.push(normalizeLoadedTrial(parsed));
        } else if (parsed && typeof parsed.id === "string" && parsed.status === "error") {
          errored.push(normalizeLoadedTrial(parsed));
        }
      } catch {
        // Ignore corrupt or partial trial files so resume re-runs them cleanly.
      }
    }
  }
  const discardedAttempts = await loadDiscardedAttempts(runDir);
  if (options.expectedProvenance) {
    const validation = await validateResumeProvenance({
      runDir,
      expected: options.expectedProvenance,
      trials: completed,
      allowMismatch: options.allowMismatch,
    });
    return {
      trials: completed,
      erroredTrials: errored,
      discardedAttempts,
      manifest: validation.manifest,
      mixedProvenance: validation.mixedProvenance,
    };
  }
  const manifest = await readRunManifest(runDir);
  return { trials: completed, erroredTrials: errored, discardedAttempts, manifest };
}

/** Load completed trial JSON files from `<runDir>/trials` for `--resume`. */
export async function loadCompletedTrials(
  runDir: string,
  options?: LoadCompletedTrialsOptions,
): Promise<TrialResult[]> {
  const state = await loadResumeState(runDir, options);
  return state.trials;
}

export interface StressArmSpec {
  name: string;
  config?: unknown;
}

export interface StressRunOptions {
  runtime?: StressRuntime;
  split?: string;
  /** Optional run directory: writes `manifest.json` before the first trial (never overwriting an existing manifest) and persists discarded attempts under `discarded/`. */
  runDir?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  /** Optional mixed-provenance summary propagated from a validated `--resume --allow-mismatch`. */
  mixedProvenance?: MixedProvenanceSummary;
  allowMismatch?: boolean;
  variants: readonly ProbeVariant[];
  budgets: readonly ContextBudget[];
  trialsPerCell: number;
  contextWindow: number;
  keepRecentTokens: number;
  createSession: ProbeSessionFactory;
  runTests?: (workspace: string) => Promise<boolean | undefined>;
  concurrency?: number;
  arm?: string;
  armConfig?: unknown;
  /** Optional multi-arm list; takes precedence over single `arm`/`armConfig`. */
  arms?: readonly StressArmSpec[];
  /** Optional explicit arm comparison pairs (`candidate:reference`). */
  comparisons?: readonly ArmComparisonSpec[];
  /** Previously completed trials to reuse instead of re-running (for `--resume`). */
  existingTrials?: readonly TrialResult[];
  /** Previously errored trials loaded on `--resume` (also discovered from `<runDir>/trials` when `runDir` is set). */
  existingErroredTrials?: readonly TrialResult[];
  /** Previously persisted discarded retry attempts loaded on `--resume`. */
  existingDiscardedAttempts?: readonly DiscardedAttemptRecord[];
  /** When true (`--retry-errored`), non-transient `"other"` errored trials from a prior run are archived to `discarded/` and re-run instead of staying errored in the report. */
  retryErrored?: boolean;
  modelId: string;
  memoryModelId?: string;
  /** Optional per-arm memory thinking provenance map (stamped on `manifest.json` for product runs). */
  armMemoryThinking?: Record<string, string>;
  thinkingLevel?: string;
  stepTimeoutMs?: number;
  /** Max reruns per trial after a transient provider error (default 0). */
  transientRetries?: number;
  /** Wait duration in ms before rerunning a trial after a transient provider error (default 300_000). */
  transientWaitMs?: number;
  /** Injectable sleep for transient retry waits (defaults to setTimeout). */
  sleep?: (ms: number) => Promise<void>;
  /** Parent directory for trial workspaces; defaults to the OS temp directory. */
  scratchRoot?: string;
  onProgress?: (message: string) => void;
  onTrial?: (trial: TrialResult) => void | Promise<void>;
  onDiscardedAttempt?: (record: DiscardedAttemptRecord) => void | Promise<void>;
}

export async function runCompactionStress(options: StressRunOptions): Promise<StressReport> {
  const armSpecs: StressArmSpec[] =
    options.arms && options.arms.length > 0
      ? [...options.arms]
      : [{ name: options.arm ?? "baseline", config: options.armConfig }];
  const effectiveRuntime: StressRuntime = options.runtime ?? "bare";
  const effectiveThinkingLevel = normalizeThinkingLevel(options.thinkingLevel);
  const codeFingerprint = options.codeFingerprint ?? computeCodeFingerprint();
  const gitInfo =
    options.gitHead !== undefined || options.gitDirty !== undefined
      ? { gitHead: options.gitHead, gitDirty: options.gitDirty }
      : readGitInfo();

  const maxTransientRetries = Math.max(0, Math.floor(options.transientRetries ?? 0));
  const transientWaitMs = Math.max(0, Math.floor(options.transientWaitMs ?? 300_000));
  const sleepFn =
    options.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        timer.unref?.();
      }));

  let manifest: RunManifest | undefined;
  if (options.runDir) {
    const existingManifest = await readRunManifest(options.runDir);
    if (existingManifest) {
      manifest = existingManifest;
    } else if (!options.mixedProvenance) {
      const armMemoryThinking: Record<string, string> | undefined =
        effectiveRuntime === "product"
          ? (options.armMemoryThinking ??
            Object.fromEntries(
              armSpecs.map((spec) => [
                spec.name,
                formatArmMemoryThinking({
                  compactionLedger: spec.name === PROD_LEDGER_ARM,
                }),
              ]),
            ))
          : undefined;
      const freshManifest: RunManifest = {
        schemaVersion: 1,
        kind: "compaction-stress",
        runtime: effectiveRuntime,
        ...(extractProviderFromModelId(options.modelId) ? { provider: extractProviderFromModelId(options.modelId) } : {}),
        modelId: options.modelId,
        ...(effectiveRuntime === "product" ? { memoryModelId: options.memoryModelId ?? options.modelId } : {}),
        ...(armMemoryThinking ? { armMemoryThinking } : {}),
        thinkingLevel: effectiveThinkingLevel,
        keepRecentTokens: options.keepRecentTokens,
        contextWindow: options.contextWindow,
        ...(options.split ? { split: options.split } : {}),
        variants: options.variants.map((v) => v.id),
        budgets: [...options.budgets],
        arms: armSpecs.map((spec) => spec.name),
        trialsPerCell: options.trialsPerCell,
        probeVersion: PROBE_VERSION,
        judgeVersion: JUDGE_VERSION,
        codeFingerprint,
        ...(gitInfo.gitHead !== undefined ? { gitHead: gitInfo.gitHead } : {}),
        ...(gitInfo.gitDirty !== undefined ? { gitDirty: gitInfo.gitDirty } : {}),
        startedAt: new Date().toISOString(),
      };
      await writeRunManifest(options.runDir, freshManifest, { overwrite: false });
      manifest = freshManifest;
    }
  }

  const existingById = new Map<string, TrialResult>();
  const erroredById = new Map<string, { trial: TrialResult; sourceFile?: string }>();
  for (const trial of options.existingTrials ?? []) {
    if (trial.status === "completed") existingById.set(trial.id, trial);
    else if (trial.status === "error") erroredById.set(trial.id, { trial: normalizeLoadedTrial(trial) });
  }
  for (const trial of options.existingErroredTrials ?? []) {
    if (trial.status === "error" && !existingById.has(trial.id)) {
      erroredById.set(trial.id, { trial: normalizeLoadedTrial(trial) });
    }
  }
  if (options.runDir) {
    const trialsDir = path.join(path.resolve(options.runDir), "trials");
    if (existsSync(trialsDir)) {
      const entries = (await readdir(trialsDir)).filter((name) => name.endsWith(".json")).sort();
      for (const name of entries) {
        const filePath = path.join(trialsDir, name);
        try {
          const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<TrialResult>;
          if (parsed && typeof parsed.id === "string" && parsed.status === "error" && !existingById.has(parsed.id)) {
            const existing = erroredById.get(parsed.id);
            erroredById.set(parsed.id, {
              trial: existing ? existing.trial : normalizeLoadedTrial(parsed),
              sourceFile: filePath,
            });
          }
        } catch {
          // Ignore corrupt or partial trial files.
        }
      }
    }
  }

  const discardedRecords: DiscardedAttemptRecord[] = [];
  const seenDiscardedKeys = new Set<string>();
  const addDiscardedUnique = (rec: DiscardedAttemptRecord): void => {
    const key = `${rec.trialId}\0${rec.attempt}`;
    if (!seenDiscardedKeys.has(key)) {
      seenDiscardedKeys.add(key);
      discardedRecords.push(rec);
    }
  };
  for (const rec of options.existingDiscardedAttempts ?? []) addDiscardedUnique(rec);
  if (options.runDir) {
    for (const rec of await loadDiscardedAttempts(options.runDir)) addDiscardedUnique(rec);
  }
  const priorDiscardedCountByTrial = new Map<string, number>();
  for (const rec of discardedRecords) {
    priorDiscardedCountByTrial.set(rec.trialId, Math.max(priorDiscardedCountByTrial.get(rec.trialId) ?? 0, rec.attempt));
  }

  const buildDiscardedRecordFromTrial = (
    trialResult: TrialResult,
    attemptNum: number,
    reason: "transient-retry" | "resume-archive",
  ): DiscardedAttemptRecord => {
    const attemptTotalUsage = addUsage(
      addUsage(trialResult.usage, trialResult.compactionUsage),
      trialResult.armUsage,
    );
    const telemetry = trialResult.telemetry ?? computeTrialTelemetry(trialResult);
    return {
      trialId: trialResult.id,
      attempt: attemptNum,
      reason,
      arm: trialResult.arm,
      variantId: trialResult.variantId,
      budget: trialResult.budget,
      trial: trialResult.trial,
      errorKind: effectiveTrialErrorKind(trialResult),
      errorMessage: trialResult.errorMessage,
      ...(trialResult.stepTimeoutDiagnostics ? { stepTimeoutDiagnostics: trialResult.stepTimeoutDiagnostics } : {}),
      usage: trialResult.usage,
      compactionUsage: trialResult.compactionUsage,
      armUsage: trialResult.armUsage,
      totalUsage: attemptTotalUsage,
      flushUsage: telemetry.flush.usage,
      ledgerUsage: telemetry.ledger.usage,
      telemetry: {
        ledger: telemetry.ledger,
        recallOutput: telemetry.recallOutput,
        grepFallthrough: telemetry.grepFallthrough,
        flush: telemetry.flush,
      },
      discardedAt: new Date().toISOString(),
      modelId: trialResult.modelId ?? options.modelId,
      codeFingerprint: trialResult.codeFingerprint ?? codeFingerprint,
    };
  };

  const reused: TrialResult[] = [];
  const queue: Array<{ id: string; priorErrored?: TrialResult; run: () => Promise<TrialResult> }> = [];
  const scratchParent = options.scratchRoot ?? os.tmpdir();
  let scratch: string | undefined;
  let aborted: StressAbortInfo | undefined;

  for (let trial = 1; trial <= options.trialsPerCell; trial += 1) {
    for (const variant of options.variants) {
      for (let budgetIndex = 0; budgetIndex < options.budgets.length; budgetIndex += 1) {
        const budget = options.budgets[budgetIndex]!;
        const plan = compactionPlanForBudget(budget, options.contextWindow, options.keepRecentTokens);
        const orderedArms = orderArmsForCell(armSpecs, variant.id, trial, budgetIndex);
        for (const armSpec of orderedArms) {
          const id = trialIdFor(armSpec.name, variant.id, budget, trial);
          const prior = existingById.get(id);
          if (prior) {
            reused.push(prior);
            continue;
          }
          const priorErroredEntry = erroredById.get(id);
          if (priorErroredEntry) {
            const kind = effectiveTrialErrorKind(priorErroredEntry.trial);
            if (kind === "other" && !options.retryErrored) {
              // Non-transient "other" error stays frozen in the report unless --retry-errored is explicitly passed.
              reused.push(priorErroredEntry.trial);
              continue;
            }
          }
          queue.push({
            id,
            ...(priorErroredEntry ? { priorErrored: priorErroredEntry.trial } : {}),
            run: async () => {
              // Archive any prior errored trial into `discarded/` BEFORE re-running it so its spend and
              // telemetry counts are preserved and never double-counted on subsequent resumes.
              if (priorErroredEntry) {
                const archiveAttempt = (priorDiscardedCountByTrial.get(id) ?? 0) + 1;
                priorDiscardedCountByTrial.set(id, archiveAttempt);
                const archivedRecord = buildDiscardedRecordFromTrial(
                  priorErroredEntry.trial,
                  archiveAttempt,
                  "resume-archive",
                );
                addDiscardedUnique(archivedRecord);
                if (options.runDir) {
                  await writeDiscardedAttempt(options.runDir, archivedRecord);
                  if (priorErroredEntry.sourceFile) {
                    await unlink(priorErroredEntry.sourceFile).catch(() => undefined);
                  }
                }
                await options.onDiscardedAttempt?.(archivedRecord);
              }
              const attemptOffset = priorDiscardedCountByTrial.get(id) ?? 0;
              for (let attempt = 0; ; attempt += 1) {
                const suffix = attempt > 0 ? `-retry${attempt}` : "";
                const workspace = path.join(scratch!, `${armSpec.name}-${variant.id}-${budget}-t${trial}${suffix}`);
                await mkdir(workspace, { recursive: true });
                const result = await runProbeTrial({
                  variant,
                  budget,
                  trial,
                  arm: armSpec.name,
                  armConfig: armSpec.config,
                  plan,
                  workspace,
                  createSession: options.createSession,
                  runTests: options.runTests,
                  stepTimeoutMs: options.stepTimeoutMs,
                  onProgress: options.onProgress,
                  modelId: options.modelId,
                  thinkingLevel: effectiveThinkingLevel,
                  runtime: effectiveRuntime,
                  keepRecentTokens: options.keepRecentTokens,
                  contextWindow: options.contextWindow,
                  codeFingerprint,
                });
                const isTransient = result.status === "error" && result.errorKind === "transient";
                if (isTransient && attempt < maxTransientRetries && !aborted) {
                  options.onProgress?.(
                    `transient provider error in ${id} (attempt ${attempt + 1}/${maxTransientRetries + 1}): ${result.errorMessage ?? "unknown"}; waiting ${Math.round(transientWaitMs / 1000)}s before rerun`,
                  );
                  if (transientWaitMs > 0) {
                    await sleepFn(transientWaitMs);
                  }
                  if (!aborted) {
                    const nextAttemptNum = attemptOffset + attempt + 1;
                    priorDiscardedCountByTrial.set(id, nextAttemptNum);
                    const discardedRecord = buildDiscardedRecordFromTrial(result, nextAttemptNum, "transient-retry");
                    addDiscardedUnique(discardedRecord);
                    if (options.runDir) {
                      await writeDiscardedAttempt(options.runDir, discardedRecord);
                    }
                    await options.onDiscardedAttempt?.(discardedRecord);
                    await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
                    continue;
                  }
                }
                await options.onTrial?.(result);
                return result;
              }
            },
          });
        }
      }
    }
  }

  const results: TrialResult[] = [...reused];
  let next = 0;
  if (queue.length > 0) {
    await mkdir(scratchParent, { recursive: true });
    scratch = await mkdtemp(path.join(scratchParent, "context-agent-compaction-stress-"));
    try {
      const workers = Array.from({ length: Math.max(1, Math.min(options.concurrency ?? 1, queue.length)) }, async () => {
        while (next < queue.length && !aborted) {
          const entry = queue[next]!;
          next += 1;
          const result = await entry.run();
          results.push(result);
          const abortCandidate = resolveTrialAbortInfo(result);
          if (abortCandidate) {
            if (!aborted) {
              aborted = abortCandidate;
              const reasonLabel =
                abortCandidate.reason === "transient" ? "transient provider error" : "provider quota error";
              options.onProgress?.(`stopping run on ${reasonLabel} in ${result.id}: ${aborted.errorMessage}`);
            }
            break;
          }
        }
      });
      await Promise.all(workers);
      if (aborted) {
        const unstarted = queue.slice(next);
        aborted.notRunTrialIds = unstarted.map((entry) => entry.id);
        for (const entry of unstarted) {
          if (entry.priorErrored) {
            results.push(entry.priorErrored);
          }
        }
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }

  results.sort((a, b) => a.id.localeCompare(b.id));
  return summarizeStress(results, {
    runtime: options.runtime,
    probeVersion: PROBE_VERSION,
    judgeVersion: JUDGE_VERSION,
    codeFingerprint,
    ...(gitInfo.gitHead !== undefined ? { gitHead: gitInfo.gitHead } : {}),
    ...(gitInfo.gitDirty !== undefined ? { gitDirty: gitInfo.gitDirty } : {}),
    ...(manifest ? { manifest } : {}),
    ...(options.mixedProvenance ? { mixedProvenance: options.mixedProvenance } : {}),
    arms: armSpecs.map((spec) => spec.name),
    comparisons: options.comparisons,
    modelId: options.modelId,
    thinkingLevel: options.thinkingLevel,
    contextWindow: options.contextWindow,
    keepRecentTokens: options.keepRecentTokens,
    budgets: [...options.budgets],
    variants: options.variants.map((variant) => variant.id),
    trialsPerCell: options.trialsPerCell,
    ...(discardedRecords.length > 0 ? { discardedAttemptRecords: discardedRecords } : {}),
    aborted,
  });
}
