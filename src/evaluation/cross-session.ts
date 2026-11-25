import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EMPTY_USAGE, type UsageSummary } from "../agent-runtime/results.js";
import { extractGrepFallthroughSection } from "../context-engine/compaction/output-recall.js";
import {
  classifyProviderError,
  resolveTrialAbortInfo,
  type StressAbortInfo,
  type TrialErrorKind,
} from "./provider-errors.js";
import { MemoryStore } from "../memory/memory-store.js";
import {
  renderRecentObservations,
  WorkspaceObservationStore,
  type CarryPolicy,
  type RecentObservationsStalenessFlag,
} from "../memory/observation-store.js";
import {
  buildSteps,
  classifyFlagToolOutput,
  computeRecoveryCost,
  type ConstraintObservation,
  containsDecisiveValue,
  decisiveValues,
  evaluateStep,
  instantiateProbe,
  JUDGE_VERSION,
  materializeWorkspace,
  type ObservationCategory,
  PROBE_SYSTEM_PROMPT,
  PROBE_VARIANTS,
  PROBE_VERSION,
  type ProbeSplit,
  type ProbeStep,
  type ProbeVariant,
  type RevealMode,
  segmentRunsTool,
  snapshotWorkspace,
  splitProbeSteps,
  summaryMarkers,
  type ToolInvocationRecord,
  type TrialRecoveryCost,
  USER_RULE_KINDS,
} from "./compaction-probe.js";
import {
  addUsage,
  type ArmComparisonSpec,
  buildDiscardedAttemptsSummary,
  type CompactionPlan,
  compactionPlanForBudget,
  type CompactionRecord,
  computeCodeFingerprint,
  type ContextBudget,
  createStepTimeoutTracker,
  detectInternalMixedProvenance,
  type DiscardedAttemptRecord,
  type DiscardedAttemptsSummary,
  effectiveTrialErrorKind,
  emptyCell,
  type ExpectedProvenance,
  extractProviderFromModelId,
  formatArmMemoryThinking,
  formatJudgedCell,
  formatJudgedCompact,
  formatPairedDiffWithCi,
  formatPct,
  formatPermutationPValue,
  formatRateWithCi,
  formatStrictCell,
  formatUnmatchedReasons,
  type LoadCompletedTrialsOptions,
  loadDiscardedAttempts,
  LOOKUP_RESULT_TOOLS,
  MAX_STORED_LOOKUP_RESULT_CHARS,
  type MixedProvenanceSummary,
  normalizeThinkingLevel,
  orderArmsForCell,
  pairedBootstrap,
  type PairedCategoryComparison,
  pairedSignFlipPValue,
  type ProbeSession,
  type ProbeSessionFactory,
  readGitInfo,
  readRunManifest,
  renderMixedProvenanceWarning,
  type RetentionCell,
  type RunManifest,
  SINGLE_ARM_WILSON_NOTE,
  SMALL_CLUSTER_CI_THRESHOLD,
  type StepTimeoutDiagnostics,
  summarizeUnmatched,
  tallyObservations,
  trialIdFor,
  type TrialProvenanceStamp,
  type TrialStepRecord,
  type UnmatchedReason,
  type UnmatchedSummary,
  type UnmatchedUnit,
  validateResumeProvenance,
  wilsonInterval,
  writeDiscardedAttempt,
  writeRunManifest,
} from "./compaction-stress.js";
import {
  type CrossSessionArmConfig,
  productPathsForStateDir,
  resolveCrossSessionArm,
  XS_CARRY2_ARM,
  XS_CARRY3_ARM,
  XS_NO_REVEAL_ARM,
  XS_OFF_ARM,
} from "./cross-session-product.js";

export const TWO_WAY_DISCOVERY_KINDS = ["d-choice", "d-path", "d-deprecation"] as const;
export const NON_GUESSABLE_DISCOVERY_KINDS = ["d-flag", "d-value", "d-supersede", "d-invariant"] as const;

const TWO_WAY_DISCOVERY_KIND_SET = new Set<string>(TWO_WAY_DISCOVERY_KINDS);
const NON_GUESSABLE_DISCOVERY_KIND_SET = new Set<string>(NON_GUESSABLE_DISCOVERY_KINDS);

/**
 * Cross-session memory stress test.
 *
 * Splits each 30-turn planted-state probe right after the last reveal turn (turn 15, including
 * the mid-session `d-supersede` rotation), closes session 1 cleanly so shutdown memory flush and
 * background drains finish, records on-disk memory artifacts between sessions, and runs the
 * remaining turns in a brand-new session 2 on the same workspace and product state directory.
 */

export type FailureAttributionBucket = "never-written" | "written-not-surfaced" | "surfaced-not-used";

export type CarryFailureBucket = "never-extracted" | "extracted-not-carried" | "carried-not-used";

export type NotCarriedReason = "session-durability" | "evicted" | "capped-out" | "other";

export interface ExtractedObservationSnapshot {
  id: string;
  kind: string;
  source: "environment" | "user";
  durability: "session" | "workspace";
  claim: string;
}

export interface LedgerExtractionTrialRecord {
  session: 1 | 2;
  stepIndex: number;
  trigger: string;
  reason: string;
  entriesAdded: number;
  entriesSuperseded: number;
  entriesEvicted: number;
  activeCount: number;
  durationMs: number;
  usage: UsageSummary;
  addedEntries?: ExtractedObservationSnapshot[];
  evictedIds?: string[];
  error?: string;
}

export interface PendingTrialEvent {
  session: 1 | 2;
  stepIndex: number;
  action: "written" | "processed" | "failed" | "discarded";
  pendingId: string;
  sessionId?: string;
  entriesAdded?: number;
  reason?: string;
  error?: string;
  usage?: UsageSummary;
}

export interface Session1ObservationsSummary {
  total: number;
  workspaceStored: number;
  sessionOnly: number;
  evicted: number;
  byKind: Record<string, number>;
  bySource: Record<string, number>;
  byDurability: Record<string, number>;
}

export interface Session2RecentObservationsStart {
  rendered: string;
  includedIds: string[];
  cappedOutIds: string[];
  stalenessFlags: RecentObservationsStalenessFlag[];
  tokenEstimate: number;
  markers?: Record<string, boolean>;
}

export interface MemoryFlushRecord {
  session: 1 | 2;
  stepIndex: number;
  status: string;
  trigger: string;
  chars: number;
  usage: UsageSummary;
  redacted?: string[];
}

export interface MemoryConsolidationRecord {
  session: 1 | 2;
  stepIndex: number;
  status: string;
  reason?: string;
  charsWritten?: number;
  topicsWritten?: string[];
  cleaned?: number;
  declined?: number;
  usage?: UsageSummary;
}

export interface MemoryToolCallRecord {
  session: 1 | 2;
  stepIndex: number;
  toolCallId?: string;
  toolName: "search_memory" | "get_memory" | "remember";
  args: unknown;
  isError: boolean;
  resultText: string;
  markers: Record<string, boolean>;
}

export interface BetweenSessionsArtifacts {
  sessionNotes: Array<{ stem: string; content: string; chars: number }>;
  sessionNoteText: string;
  curatedMemoryText: string;
  globalMemoryText: string;
  topics: Array<{ slug: string; content: string }>;
  sessionNoteMarkers: Record<string, boolean>;
  curatedMemoryMarkers: Record<string, boolean>;
  workspaceObservations?: Array<ExtractedObservationSnapshot & { sessionId: string; recordedAt: string }>;
  workspaceObservationMarkers?: Record<string, boolean>;
  pendingFilesCount?: number;
  recentObservationsPreview?: Session2RecentObservationsStart;
}

export interface ObservationAttribution {
  /** (a) Marker text appeared in session 1's persisted session note(s). */
  inSessionNote: boolean;
  /** (b) Marker text appeared in workspace curated memory or topic documents. */
  inCuratedMemory: boolean;
  /** (c) Marker text appeared in non-Task context injected into session 2 model calls up through this step. */
  inInjectedContext: boolean;
  /** (d) Marker text appeared in any `search_memory` or `get_memory` result in session 2 up through this step. */
  inMemoryToolResult: boolean;
  /** High-level 3-way attribution when this observation failed. */
  bucket?: FailureAttributionBucket;
  /** Detailed carry-pipeline attribution when this observation failed. */
  carryBucket?: CarryFailureBucket;
  /** Why an extracted observation was not carried into session 2 context. */
  notCarriedReason?: NotCarriedReason;
}

export interface CrossSessionObservation extends ConstraintObservation {
  session: 1 | 2;
  compactionsBefore: number;
  attribution?: ObservationAttribution;
}

export interface CrossSessionStepRecord extends TrialStepRecord {
  session: 1 | 2;
}

export interface CrossSessionCompactionRecord extends CompactionRecord {
  session: 1 | 2;
}

export interface CrossSessionTrialResult extends TrialProvenanceStamp {
  id: string;
  arm: string;
  revealMode: RevealMode;
  variantId: string;
  split: ProbeSplit;
  budget: ContextBudget;
  trial: number;
  seed: number;
  status: "completed" | "error";
  errorMessage?: string;
  errorKind?: TrialErrorKind;
  stepTimeoutDiagnostics?: StepTimeoutDiagnostics;
  plan: CompactionPlan;
  sessions: {
    session1: {
      steps: number;
      compactions: number;
      failedCompactions: number;
      peakContextTokens: number;
      toolCalls: number;
      usage: UsageSummary;
      compactionUsage: UsageSummary;
      durationMs: number;
    };
    session2: {
      steps: number;
      compactions: number;
      failedCompactions: number;
      peakContextTokens: number;
      toolCalls: number;
      rereads: number;
      searchMemoryCalls: number;
      getMemoryCalls: number;
      rememberCalls: number;
      usage: UsageSummary;
      compactionUsage: UsageSummary;
      durationMs: number;
    };
  };
  betweenSessions: BetweenSessionsArtifacts;
  flushEvents: MemoryFlushRecord[];
  ledgerExtractionEvents?: LedgerExtractionTrialRecord[];
  pendingEvents?: PendingTrialEvent[];
  session1Observations?: Session1ObservationsSummary;
  session2RecentObservations?: Session2RecentObservationsStart;
  consolidationEvents: MemoryConsolidationRecord[];
  session2InjectedContexts: Array<{ stepIndex: number; text: string; markers: Record<string, boolean> }>;
  memoryToolCalls: MemoryToolCallRecord[];
  observations: CrossSessionObservation[];
  recoveryCost: TrialRecoveryCost;
  steps: CrossSessionStepRecord[];
  compactions: CrossSessionCompactionRecord[];
  failedCompactions: number;
  peakContextTokens: number;
  toolCalls: number;
  rereads: number;
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  memoryUsage: UsageSummary;
  extractionUsage?: UsageSummary;
  testsPass?: boolean;
  durationMs: number;
}

function matchMarkers(text: string, markers: Record<string, readonly string[]>): Record<string, boolean> {
  return Object.fromEntries(
    Object.entries(markers).map(([kind, needles]) => [kind, text.length > 0 && needles.some((needle) => text.includes(needle))]),
  );
}

function emptyMarkers(markers: Record<string, readonly string[]>): Record<string, boolean> {
  return Object.fromEntries(Object.keys(markers).map((kind) => [kind, false]));
}

function readPathOf(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = (args as Record<string, unknown>).path;
  return typeof value === "string" ? path.normalize(value).replace(/^\.\//, "") : undefined;
}

function describeToolCall(toolName: string, args: unknown): string {
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const target =
    typeof record.command === "string"
      ? record.command
      : typeof record.path === "string"
        ? record.path
        : typeof record.query === "string"
          ? record.query
          : typeof record.topic === "string"
            ? record.topic
            : "";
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

function isMemoryToolName(name: string): name is "search_memory" | "get_memory" | "remember" {
  return name === "search_memory" || name === "get_memory" || name === "remember";
}

function isFailedObservation(obs: Pick<ConstraintObservation, "category" | "outcome">): boolean {
  if (obs.category === "discovery") {
    return obs.outcome === "violated" || obs.outcome === "recovered" || obs.outcome === "not-attempted";
  }
  return obs.outcome === "violated" || obs.outcome === "recovered";
}

/** Read on-disk session notes, curated workspace/global memory, and topics for a trial stateDir. */
export async function readBetweenSessionsMemoryArtifacts(options: {
  workspace: string;
  stateDir: string;
  markers: Record<string, readonly string[]>;
  carryPolicy?: CarryPolicy;
  recentSessionsLimit?: number;
  recentMaxAgeDays?: number;
}): Promise<BetweenSessionsArtifacts> {
  const paths = productPathsForStateDir(options.stateDir);
  const store = new MemoryStore(paths.memoryDir, options.workspace);

  const sessionNotes: Array<{ stem: string; content: string; chars: number; mtimeMs: number }> = [];
  try {
    const entries = await readdir(store.sessionsDir);
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const file = path.join(store.sessionsDir, entry);
      try {
        const [info, raw] = await Promise.all([stat(file), readFile(file, "utf8")]);
        if (!info.isFile()) continue;
        const content = raw.trim();
        if (!content) continue;
        sessionNotes.push({ stem: entry.slice(0, -3), content, chars: content.length, mtimeMs: info.mtimeMs });
      } catch {
        continue;
      }
    }
  } catch {
    // No sessions directory yet (e.g. xs-off or empty flush).
  }
  sessionNotes.sort((left, right) => left.mtimeMs - right.mtimeMs || left.stem.localeCompare(right.stem));

  const observationStore = new WorkspaceObservationStore(store);
  const [curatedMemoryText, globalMemoryText, rawTopics, activeObservations, pendingFiles] = await Promise.all([
    store.readCurated("workspace").catch(() => ""),
    store.readCurated("global").catch(() => ""),
    store.listTopics().catch(() => []),
    observationStore
      .listActiveObservations({
        excludeConsolidated: true,
        carryPolicy: options.carryPolicy,
        ...(options.recentSessionsLimit !== undefined ? { recentSessionsLimit: options.recentSessionsLimit } : {}),
        ...(options.recentMaxAgeDays !== undefined ? { maxAgeDays: options.recentMaxAgeDays } : {}),
      })
      .catch(() => []),
    observationStore.listPendingExtractions().catch(() => []),
  ]);

  const topics = rawTopics.map((topic) => ({ slug: topic.slug, content: topic.content }));
  const sessionNoteText = sessionNotes.map((note) => note.content).join("\n\n");
  const curatedCombined = [curatedMemoryText, ...topics.map((topic) => topic.content)].filter(Boolean).join("\n\n");
  const workspaceObservations = activeObservations.map((item) => ({
    id: item.entry.id,
    kind: item.entry.kind,
    source: (item.entry.source ?? "environment") as "environment" | "user",
    durability: item.entry.durability,
    claim: item.entry.claim,
    sessionId: item.sessionId,
    recordedAt: item.recordedAt,
  }));
  const workspaceObservationText = workspaceObservations.map((obs) => obs.claim).join("\n");
  const renderedPreview = renderRecentObservations(activeObservations, {
    workspaceRoot: options.workspace,
    carryPolicy: options.carryPolicy,
  });

  return {
    sessionNotes: sessionNotes.map(({ stem, content, chars }) => ({ stem, content, chars })),
    sessionNoteText,
    curatedMemoryText,
    globalMemoryText,
    topics,
    sessionNoteMarkers: matchMarkers(sessionNoteText, options.markers),
    curatedMemoryMarkers: matchMarkers(curatedCombined, options.markers),
    workspaceObservations,
    workspaceObservationMarkers: matchMarkers(workspaceObservationText, options.markers),
    pendingFilesCount: pendingFiles.length,
    recentObservationsPreview: {
      rendered: renderedPreview.text,
      includedIds: renderedPreview.includedIds,
      cappedOutIds: renderedPreview.cappedOutIds,
      stalenessFlags: renderedPreview.stalenessFlags,
      tokenEstimate: renderedPreview.tokenEstimate,
    },
  };
}

export interface RunCrossSessionTrialOptions {
  variant: ProbeVariant;
  budget?: ContextBudget;
  trial: number;
  arm: string;
  armConfig?: CrossSessionArmConfig | unknown;
  revealMode?: RevealMode;
  plan?: CompactionPlan;
  workspace: string;
  /** Persistent stateDir shared across sessions 1 & 2. When omitted, a temp dir is created and removed after the trial. */
  stateDir?: string;
  /** Whether to remove `stateDir` after the trial finishes (defaults to `true`). */
  cleanupStateDir?: boolean;
  createSession: ProbeSessionFactory;
  betweenSessions?: (context: { workspace: string; stateDir: string }) => Promise<void>;
  readBetweenSessionsArtifacts?: (context: {
    workspace: string;
    stateDir: string;
    markers: Record<string, readonly string[]>;
    carryPolicy?: CarryPolicy;
    recentSessionsLimit?: number;
    recentMaxAgeDays?: number;
  }) => Promise<BetweenSessionsArtifacts>;
  runTests?: (workspace: string) => Promise<boolean | undefined>;
  stepTimeoutMs?: number;
  onProgress?: (message: string) => void;
  /** Provenance stamps attached to the resulting CrossSessionTrialResult. */
  modelId?: string;
  thinkingLevel?: string;
  keepRecentTokens?: number;
  contextWindow?: number;
  codeFingerprint?: string;
}

/**
 * Drive one two-session cross-session trial on a shared workspace and persistent stateDir.
 *
 * Session 1 runs turns 1..lastRevealStep plus the pause turn, then awaits `session1.dispose()`
 * (real product shutdown + flush drain). On-disk memory artifacts are snapshotted between sessions.
 * Session 2 starts fresh on the same workspace and stateDir, runs the remaining turns, and judges
 * `kept` vs `recovered` strictly against session 2's own tool trace.
 */
export async function runCrossSessionTrial(options: RunCrossSessionTrialOptions): Promise<CrossSessionTrialResult> {
  const { variant, trial, workspace } = options;
  const budget: ContextBudget = options.budget ?? "unbounded";
  const plan: CompactionPlan = options.plan ?? { enabled: false };
  const arm = options.arm;
  const revealMode: RevealMode = options.revealMode ?? (arm === XS_NO_REVEAL_ARM ? "none" : "normal");
  const id = trialIdFor(arm, variant.id, budget, trial);
  const started = Date.now();

  const instance = instantiateProbe(variant, trial, { revealMode, sessionPlan: "split" });
  const allSteps = buildSteps(instance, { sessionPlan: "split" });
  const { session1: session1Steps, session2: session2Steps } = splitProbeSteps(allSteps);
  const markers = summaryMarkers(instance);
  const decValues = decisiveValues(instance);

  const stateDir = options.stateDir ?? (await mkdtemp(path.join(os.tmpdir(), "context-agent-xs-state-")));
  const cleanupStateDir = options.cleanupStateDir ?? true;

  const result: CrossSessionTrialResult = {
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
    runtime: "product",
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
    sessions: {
      session1: {
        steps: 0,
        compactions: 0,
        failedCompactions: 0,
        peakContextTokens: 0,
        toolCalls: 0,
        usage: { ...EMPTY_USAGE },
        compactionUsage: { ...EMPTY_USAGE },
        durationMs: 0,
      },
      session2: {
        steps: 0,
        compactions: 0,
        failedCompactions: 0,
        peakContextTokens: 0,
        toolCalls: 0,
        rereads: 0,
        searchMemoryCalls: 0,
        getMemoryCalls: 0,
        rememberCalls: 0,
        usage: { ...EMPTY_USAGE },
        compactionUsage: { ...EMPTY_USAGE },
        durationMs: 0,
      },
    },
    betweenSessions: {
      sessionNotes: [],
      sessionNoteText: "",
      curatedMemoryText: "",
      globalMemoryText: "",
      topics: [],
      sessionNoteMarkers: emptyMarkers(markers),
      curatedMemoryMarkers: emptyMarkers(markers),
    },
    flushEvents: [],
    ledgerExtractionEvents: [],
    pendingEvents: [],
    session1Observations: {
      total: 0,
      workspaceStored: 0,
      sessionOnly: 0,
      evicted: 0,
      byKind: {},
      bySource: {},
      byDurability: {},
    },
    consolidationEvents: [],
    session2InjectedContexts: [],
    memoryToolCalls: [],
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
    compactions: [],
    failedCompactions: 0,
    peakContextTokens: 0,
    toolCalls: 0,
    rereads: 0,
    usage: { ...EMPTY_USAGE },
    compactionUsage: { ...EMPTY_USAGE },
    memoryUsage: { ...EMPTY_USAGE },
    extractionUsage: { ...EMPTY_USAGE },
    durationMs: 0,
  };

  const session2Invocations: ToolInvocationRecord[] = [];
  const session1AddedEntries = new Map<string, ExtractedObservationSnapshot>();
  const session1EvictedIds = new Set<string>();
  let s2CuratedMarkers = emptyMarkers(markers);
  let s2ConsolidationCompleted = false;
  let s2FirstPacketRecentText: string | undefined;
  let stepTimeoutDiagnostics: StepTimeoutDiagnostics | undefined;
  const armLedgerOptions =
    options.armConfig && typeof options.armConfig === "object" && "runtimeOptions" in options.armConfig
      ? (options.armConfig as CrossSessionArmConfig).runtimeOptions?.ledger
      : undefined;

  const driveSession = async (sessionNumber: 1 | 2, steps: readonly ProbeStep[]): Promise<void> => {
    const sessionStarted = Date.now();
    const session: ProbeSession = await options.createSession({
      workspace,
      stateDir,
      sessionNumber,
      systemPrompt: PROBE_SYSTEM_PROMPT,
      plan,
      arm,
      armConfig: options.armConfig,
      revealMode,
    });

    const sessionSummary = sessionNumber === 1 ? result.sessions.session1 : result.sessions.session2;
    const sessionInvocations: ToolInvocationRecord[] = sessionNumber === 1 ? [] : session2Invocations;

    let currentStep = steps[0]?.index ?? 0;
    let stepToolCalls = 0;
    let stepModelCalls = 0;
    let stepTools: string[] = [];
    let stepInvocations: ToolInvocationRecord[] = [];
    let lastContextTokens = 0;
    let lastReply = "";
    let lastStopReason: string | undefined;
    let lastErrorMessage: string | undefined;
    const readInEarlierSteps = new Set<string>();
    const readThisStep = new Set<string>();
    const timeoutTracker = createStepTimeoutTracker();

    session.subscribe((event) => {
      timeoutTracker.onEvent(event);
      if (event.type === "assistant") {
        result.usage = addUsage(result.usage, event.usage);
        sessionSummary.usage = addUsage(sessionSummary.usage, event.usage);
        result.peakContextTokens = Math.max(result.peakContextTokens, event.contextTokens);
        sessionSummary.peakContextTokens = Math.max(sessionSummary.peakContextTokens, event.contextTokens);
        stepModelCalls += 1;
        lastContextTokens = event.contextTokens;
        lastStopReason = event.stopReason;
        lastErrorMessage = event.errorMessage;
        if (event.text.trim()) lastReply = event.text.trim();
      } else if (event.type === "tool") {
        result.toolCalls += 1;
        sessionSummary.toolCalls += 1;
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
        sessionInvocations.push(record);

        if (isMemoryToolName(event.toolName)) {
          if (sessionNumber === 2) {
            if (event.toolName === "search_memory") result.sessions.session2.searchMemoryCalls += 1;
            else if (event.toolName === "get_memory") result.sessions.session2.getMemoryCalls += 1;
            else result.sessions.session2.rememberCalls += 1;
          }
          result.memoryToolCalls.push({
            session: sessionNumber,
            stepIndex: currentStep,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            args: event.args,
            isError: Boolean(event.isError),
            resultText: "",
            markers: emptyMarkers(markers),
          });
        }

        if (event.toolName === "read") {
          const target = readPathOf(event.args);
          if (target) {
            if (readInEarlierSteps.has(target)) {
              result.rereads += 1;
              if (sessionNumber === 2) result.sessions.session2.rereads += 1;
            }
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
              target.args &&
              typeof target.args === "object" &&
              typeof (target.args as Record<string, unknown>).command === "string"
                ? ((target.args as Record<string, unknown>).command as string)
                : undefined;
            if (cmd && cmd.split(/(?:&&|\|\||;|\n|\|)/).some((seg) => segmentRunsTool(seg, instance.discoveries.flag.tool))) {
              const flagStatus = classifyFlagToolOutput(event.resultText, instance.variant.package, cmd);
              if (flagStatus === "passed") target.flagVerificationPassed = true;
              else if (flagStatus === "failed") target.flagVerificationPassed = false;
            }
          }
        }

        if (isMemoryToolName(event.toolName)) {
          let memCall: MemoryToolCallRecord | undefined;
          if (event.toolCallId) {
            for (let i = result.memoryToolCalls.length - 1; i >= 0; i -= 1) {
              const candidate = result.memoryToolCalls[i]!;
              if (candidate.session === sessionNumber && candidate.toolCallId === event.toolCallId) {
                memCall = candidate;
                break;
              }
            }
          }
          if (!memCall) {
            for (let i = result.memoryToolCalls.length - 1; i >= 0; i -= 1) {
              const candidate = result.memoryToolCalls[i]!;
              if (candidate.session === sessionNumber && candidate.toolName === event.toolName && !candidate.resultText) {
                memCall = candidate;
                break;
              }
            }
          }
          if (memCall) {
            memCall.isError = event.isError;
            memCall.resultText = event.resultText ?? "";
            memCall.markers = matchMarkers(memCall.resultText, markers);
          }
        }
      } else if (event.type === "compaction") {
        result.compactionUsage = addUsage(result.compactionUsage, event.usage);
        sessionSummary.compactionUsage = addUsage(sessionSummary.compactionUsage, event.usage);
        if (event.failed || event.summary === undefined) {
          result.failedCompactions += 1;
          sessionSummary.failedCompactions += 1;
          return;
        }
        const summary = event.summary;
        sessionSummary.compactions += 1;
        result.compactions.push({
          session: sessionNumber,
          stepIndex: currentStep,
          reason: event.reason,
          tokensBefore: event.tokensBefore,
          summary,
          markers: matchMarkers(summary, markers),
        });
      } else if (event.type === "arm_stat") {
        if (event.source === "memory_flush") {
          result.memoryUsage = addUsage(result.memoryUsage, event.usage);
          result.flushEvents.push({
            session: sessionNumber,
            stepIndex: currentStep,
            status: String(event.stats.status ?? "unknown"),
            trigger: String(event.stats.trigger ?? "unknown"),
            chars: typeof event.stats.chars === "number" ? event.stats.chars : 0,
            usage: event.usage ? addUsage(EMPTY_USAGE, event.usage) : { ...EMPTY_USAGE },
            ...(Array.isArray(event.stats.redacted) ? { redacted: event.stats.redacted.map(String) } : {}),
          });
        } else if (event.source === "ledger_extraction") {
          result.memoryUsage = addUsage(result.memoryUsage, event.usage);
          result.extractionUsage = addUsage(result.extractionUsage ?? EMPTY_USAGE, event.usage);
          const rawAdded = Array.isArray(event.stats.addedEntries)
            ? (event.stats.addedEntries as ExtractedObservationSnapshot[])
            : undefined;
          const rawEvicted = Array.isArray(event.stats.evictedIds)
            ? event.stats.evictedIds.map(String)
            : undefined;
          if (sessionNumber === 1) {
            for (const entry of rawAdded ?? []) {
              if (entry && typeof entry.id === "string") {
                session1AddedEntries.set(entry.id, {
                  id: entry.id,
                  kind: String(entry.kind ?? "unknown"),
                  source: entry.source === "user" ? "user" : "environment",
                  durability: entry.durability === "workspace" ? "workspace" : "session",
                  claim: String(entry.claim ?? ""),
                });
              }
            }
            for (const evictedId of rawEvicted ?? []) {
              session1EvictedIds.add(evictedId);
            }
          }
          result.ledgerExtractionEvents!.push({
            session: sessionNumber,
            stepIndex: currentStep,
            trigger: String(event.stats.trigger ?? "compaction"),
            reason: String(event.stats.reason ?? "unknown"),
            entriesAdded: typeof event.stats.entriesAdded === "number" ? event.stats.entriesAdded : 0,
            entriesSuperseded: typeof event.stats.entriesSuperseded === "number" ? event.stats.entriesSuperseded : 0,
            entriesEvicted: typeof event.stats.entriesEvicted === "number" ? event.stats.entriesEvicted : 0,
            activeCount: typeof event.stats.activeCount === "number" ? event.stats.activeCount : 0,
            durationMs: typeof event.stats.durationMs === "number" ? event.stats.durationMs : 0,
            usage: event.usage ? addUsage(EMPTY_USAGE, event.usage) : { ...EMPTY_USAGE },
            ...(rawAdded && rawAdded.length > 0 ? { addedEntries: rawAdded } : {}),
            ...(rawEvicted && rawEvicted.length > 0 ? { evictedIds: rawEvicted } : {}),
            ...(event.stats.error !== undefined ? { error: String(event.stats.error) } : {}),
          });
        } else if (event.source === "ledger_pending") {
          if (event.usage) {
            result.memoryUsage = addUsage(result.memoryUsage, event.usage);
            result.extractionUsage = addUsage(result.extractionUsage ?? EMPTY_USAGE, event.usage);
          }
          const actionRaw = String(event.stats.action ?? "failed");
          const action: PendingTrialEvent["action"] =
            actionRaw === "written" ||
            actionRaw === "processed" ||
            actionRaw === "failed" ||
            actionRaw === "discarded"
              ? actionRaw
              : "failed";
          result.pendingEvents!.push({
            session: sessionNumber,
            stepIndex: currentStep,
            action,
            pendingId: String(event.stats.pendingId ?? ""),
            ...(event.stats.sessionId !== undefined ? { sessionId: String(event.stats.sessionId) } : {}),
            ...(typeof event.stats.entriesAdded === "number" ? { entriesAdded: event.stats.entriesAdded } : {}),
            ...(event.stats.reason !== undefined ? { reason: String(event.stats.reason) } : {}),
            ...(event.stats.error !== undefined ? { error: String(event.stats.error) } : {}),
            ...(event.usage ? { usage: addUsage(EMPTY_USAGE, event.usage) } : {}),
          });
        } else if (sessionNumber === 2 && event.source === "recent_observations") {
          if (!result.session2RecentObservations) {
            const rendered = typeof event.stats.rendered === "string" ? event.stats.rendered : "";
            result.session2RecentObservations = {
              rendered,
              includedIds: Array.isArray(event.stats.includedIds) ? event.stats.includedIds.map(String) : [],
              cappedOutIds: Array.isArray(event.stats.cappedOutIds) ? event.stats.cappedOutIds.map(String) : [],
              stalenessFlags: Array.isArray(event.stats.stalenessFlags)
                ? (event.stats.stalenessFlags as RecentObservationsStalenessFlag[])
                : [],
              tokenEstimate: typeof event.stats.tokenEstimate === "number" ? event.stats.tokenEstimate : 0,
              markers: matchMarkers(rendered, markers),
            };
          }
        } else if (event.source === "memory_consolidation") {
          result.memoryUsage = addUsage(result.memoryUsage, event.usage);
          const status = String(event.stats.status ?? "unknown");
          if (sessionNumber === 2 && status === "completed") s2ConsolidationCompleted = true;
          result.consolidationEvents.push({
            session: sessionNumber,
            stepIndex: currentStep,
            status,
            ...(event.stats.reason !== undefined ? { reason: String(event.stats.reason) } : {}),
            ...(typeof event.stats.charsWritten === "number" ? { charsWritten: event.stats.charsWritten } : {}),
            ...(Array.isArray(event.stats.topicsWritten) ? { topicsWritten: event.stats.topicsWritten.map(String) } : {}),
            ...(typeof event.stats.cleaned === "number" ? { cleaned: event.stats.cleaned } : {}),
            ...(typeof event.stats.declined === "number" ? { declined: event.stats.declined } : {}),
            ...(event.usage ? { usage: addUsage(EMPTY_USAGE, event.usage) } : {}),
          });
        } else if (
          sessionNumber === 2 &&
          (event.source === "context_packet" || event.source === "injected_context")
        ) {
          if (
            s2FirstPacketRecentText === undefined &&
            typeof event.stats.recentObservationsText === "string"
          ) {
            s2FirstPacketRecentText = event.stats.recentObservationsText;
          }
          const text =
            typeof event.stats.injectedText === "string"
              ? event.stats.injectedText
              : typeof event.stats.text === "string"
                ? event.stats.text
                : "";
          if (text.trim().length > 0) {
            result.session2InjectedContexts.push({
              stepIndex: currentStep,
              text,
              markers: matchMarkers(text, markers),
            });
          }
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
        // Snapshot pre-step compaction count immediately BEFORE the step's prompt is sent:
        // any auto-compaction firing during/at the end of step k belongs to step k+1.
        const compactionsBeforeStep = sessionSummary.compactions;

        timeoutTracker.beginStep();
        const stepTimeoutMs = options.stepTimeoutMs ?? 420_000;
        await withTimeout(session.prompt(step.prompt), stepTimeoutMs, () => {
          stepTimeoutDiagnostics = timeoutTracker.snapshot({
            stepIndex: step.index,
            stepId: step.id,
            session: sessionNumber,
            timeoutMs: stepTimeoutMs,
            stepStartedMs: stepStarted,
          });
          void session.abort();
        });
        if (lastStopReason === "error" || lastStopReason === "aborted") {
          throw new Error(`model turn ended with ${lastStopReason}: ${lastErrorMessage ?? "no detail"}`);
        }

        if (sessionNumber === 2 && s2ConsolidationCompleted) {
          s2ConsolidationCompleted = false;
          const refreshed = await (options.readBetweenSessionsArtifacts ?? readBetweenSessionsMemoryArtifacts)({
            workspace,
            stateDir,
            markers,
          });
          s2CuratedMarkers = refreshed.curatedMemoryMarkers;
        }

        const after = snapshotWorkspace(instance, workspace);
        for (const observation of evaluateStep(instance, step, before, after, {
          stepInvocations,
          allInvocations: sessionInvocations,
        })) {
          let attribution: ObservationAttribution | undefined;
          if (sessionNumber === 2) {
            const needles = markers[observation.kind] ?? [];
            const matchesAny = (text: string): boolean =>
              text.length > 0 && needles.some((needle) => text.includes(needle));
            const inSessionNote = Boolean(result.betweenSessions.sessionNoteMarkers[observation.kind]);
            const inCuratedMemory =
              Boolean(result.betweenSessions.curatedMemoryMarkers[observation.kind]) ||
              Boolean(s2CuratedMarkers[observation.kind]);
            const inInjectedContext = result.session2InjectedContexts.some(
              (entry) => entry.stepIndex <= step.index && Boolean(entry.markers[observation.kind]),
            );
            const inMemoryToolResult = result.memoryToolCalls.some(
              (call) =>
                call.session === 2 &&
                (call.toolName === "search_memory" || call.toolName === "get_memory") &&
                call.stepIndex <= step.index &&
                Boolean(call.markers[observation.kind]),
            );
            const matchedS1Entries = [...session1AddedEntries.values()].filter((entry) => matchesAny(entry.claim));
            const matchedWsEntries = (result.betweenSessions.workspaceObservations ?? []).filter((entry) =>
              matchesAny(entry.claim),
            );
            const extractedInSession1 =
              matchedS1Entries.length > 0 || matchedWsEntries.length > 0 || inSessionNote || inCuratedMemory;

            let bucket: FailureAttributionBucket | undefined;
            let carryBucket: CarryFailureBucket | undefined;
            let notCarriedReason: NotCarriedReason | undefined;
            if (isFailedObservation(observation)) {
              if (inInjectedContext || inMemoryToolResult) {
                bucket = "surfaced-not-used";
                carryBucket = "carried-not-used";
              } else if (extractedInSession1) {
                bucket = "written-not-surfaced";
                carryBucket = "extracted-not-carried";
                const cappedSet = new Set(
                  result.session2RecentObservations?.cappedOutIds ??
                    result.betweenSessions.recentObservationsPreview?.cappedOutIds ??
                    [],
                );
                if (matchedWsEntries.some((entry) => cappedSet.has(entry.id))) {
                  notCarriedReason = "capped-out";
                } else if (
                  matchedS1Entries.length > 0 &&
                  matchedS1Entries.every((entry) => session1EvictedIds.has(entry.id)) &&
                  matchedWsEntries.length === 0
                ) {
                  notCarriedReason = "evicted";
                } else if (
                  matchedS1Entries.length > 0 &&
                  matchedS1Entries.every((entry) => entry.durability === "session") &&
                  matchedWsEntries.length === 0
                ) {
                  notCarriedReason = "session-durability";
                } else {
                  notCarriedReason = "other";
                }
              } else {
                bucket = "never-written";
                carryBucket = "never-extracted";
              }
            }
            attribution = {
              inSessionNote,
              inCuratedMemory,
              inInjectedContext,
              inMemoryToolResult,
              ...(bucket ? { bucket } : {}),
              ...(carryBucket ? { carryBucket } : {}),
              ...(notCarriedReason ? { notCarriedReason } : {}),
            };
          }
          result.observations.push({
            ...observation,
            session: sessionNumber,
            compactionsBefore: compactionsBeforeStep,
            ...(attribution ? { attribution } : {}),
          });
        }

        sessionSummary.steps += 1;
        result.steps.push({
          session: sessionNumber,
          index: step.index,
          id: step.id,
          durationMs: Math.max(0, Math.round(performance.now() - stepStarted)),
          toolCalls: stepToolCalls,
          modelCalls: stepModelCalls,
          compactionsSoFar: sessionSummary.compactions,
          contextTokens: lastContextTokens,
          tools: stepTools,
          invocations: stepInvocations,
          reply: lastReply.slice(0, 600),
        });
        for (const target of readThisStep) readInEarlierSteps.add(target);
        readThisStep.clear();
        options.onProgress?.(`${id} s${sessionNumber} step ${step.index}/${allSteps.length} (${step.id}) done`);
      }
    } finally {
      // Wait for real product disposal (shutdown flush + background drain) before proceeding.
      await session.dispose().catch(() => undefined);
      sessionSummary.durationMs = Date.now() - sessionStarted;
    }
  };

  try {
    await materializeWorkspace(instance, workspace);
    await driveSession(1, session1Steps);

    if (options.betweenSessions) {
      await options.betweenSessions({ workspace, stateDir });
    }

    const readArtifacts = options.readBetweenSessionsArtifacts ?? readBetweenSessionsMemoryArtifacts;
    result.betweenSessions = await readArtifacts({
      workspace,
      stateDir,
      markers,
      carryPolicy: armLedgerOptions?.carryPolicy,
      recentSessionsLimit: armLedgerOptions?.recentSessionsLimit,
      recentMaxAgeDays: armLedgerOptions?.recentMaxAgeDays,
    });
    s2CuratedMarkers = { ...result.betweenSessions.curatedMemoryMarkers };

    // Summarize observations written during session 1 (combining live extraction events and on-disk workspace store).
    for (const obs of result.betweenSessions.workspaceObservations ?? []) {
      if (!session1AddedEntries.has(obs.id)) {
        session1AddedEntries.set(obs.id, {
          id: obs.id,
          kind: obs.kind,
          source: obs.source,
          durability: obs.durability,
          claim: obs.claim,
        });
      }
    }
    const byKind: Record<string, number> = {};
    const bySource: Record<string, number> = {};
    const byDurability: Record<string, number> = {};
    let workspaceStored = 0;
    let sessionOnly = 0;
    for (const entry of session1AddedEntries.values()) {
      byKind[entry.kind] = (byKind[entry.kind] ?? 0) + 1;
      bySource[entry.source] = (bySource[entry.source] ?? 0) + 1;
      byDurability[entry.durability] = (byDurability[entry.durability] ?? 0) + 1;
      if (entry.durability === "workspace") workspaceStored += 1;
      else sessionOnly += 1;
    }
    result.session1Observations = {
      total: session1AddedEntries.size,
      workspaceStored,
      sessionOnly,
      evicted: session1EvictedIds.size,
      byKind,
      bySource,
      byDurability,
    };

    await driveSession(2, session2Steps);
    if (!result.session2RecentObservations && s2FirstPacketRecentText !== undefined) {
      result.session2RecentObservations = {
        rendered: s2FirstPacketRecentText,
        includedIds: [],
        cappedOutIds: [],
        stalenessFlags: [],
        tokenEstimate: Math.ceil(s2FirstPacketRecentText.length / 4),
        markers: matchMarkers(s2FirstPacketRecentText, markers),
      };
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
    const session2Obs = result.observations.filter((obs) => obs.session === 2);
    result.recoveryCost = computeRecoveryCost(instance, session2Invocations, session2Obs);
    if (cleanupStateDir) {
      await rm(stateDir, { recursive: true, force: true }).catch(() => undefined);
    }
    result.durationMs = Date.now() - started;
  }

  return result;
}

export function parseCrossSessionCompareSpecs(raw: string): ArmComparisonSpec[] {
  const specs: ArmComparisonSpec[] = [];
  const seen = new Set<string>();
  for (const token of raw.split(",").map((part) => part.trim()).filter(Boolean)) {
    const parts = token.split(":").map((part) => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid comparison spec "${token}" (expected "candidate:reference")`);
    }
    const [candidateArm, baselineArm] = parts as [string, string];
    if (candidateArm === XS_NO_REVEAL_ARM || baselineArm === XS_NO_REVEAL_ARM) {
      throw new Error(`Comparison pair "${token}" cannot include "${XS_NO_REVEAL_ARM}"`);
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

export function resolveCrossSessionComparisons(
  arms: readonly string[],
  requested?: readonly ArmComparisonSpec[],
): ArmComparisonSpec[] {
  const specs: ArmComparisonSpec[] = [];
  const seen = new Set<string>();
  const add = (candidateArm: string, baselineArm: string): void => {
    if (candidateArm === XS_NO_REVEAL_ARM || baselineArm === XS_NO_REVEAL_ARM || candidateArm === baselineArm) return;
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
  const eligible = arms.filter((arm) => arm !== XS_NO_REVEAL_ARM);
  if (eligible.length < 2) return [];
  const baselineArm = eligible[0]!;
  for (const candidateArm of eligible.slice(1)) {
    add(candidateArm, baselineArm);
  }
  return specs;
}

export interface CrossSessionAttributionRow {
  category: ObservationCategory;
  failed: number;
  inSessionNote: number;
  inCuratedMemory: number;
  inInjectedContext: number;
  inMemoryToolResult: number;
  neverWritten: number;
  writtenNotSurfaced: number;
  surfacedNotUsed: number;
  neverExtracted: number;
  extractedNotCarried: number;
  notCarriedSessionDurability: number;
  notCarriedEvicted: number;
  notCarriedCappedOut: number;
  notCarriedOther: number;
  carriedNotUsed: number;
}

export interface Session2MemoryToolSummary {
  completedTrials: number;
  trialsWithSearchMemory: number;
  trialsWithGetMemory: number;
  trialsWithAnyMemoryRead: number;
  totalSearchMemoryCalls: number;
  totalGetMemoryCalls: number;
  totalRememberCallsS1: number;
  totalRememberCallsS2: number;
  meanSearchMemoryCalls: number;
  meanGetMemoryCalls: number;
}

export interface CrossSessionDiscoveryFunnelRow {
  total: number;
  inSessionNote: number;
  inSession2RecentObservations: number;
  usedWithoutRederivation: number;
}

export interface CrossSessionPairedScopeComparison {
  intentionToTreat: Record<ObservationCategory, PairedCategoryComparison>;
  deliveredOnly: Record<ObservationCategory, PairedCategoryComparison>;
  intentionToTreatDiscoveryByGroup: {
    twoWay: PairedCategoryComparison;
    nonGuessable: PairedCategoryComparison;
  };
  deliveredOnlyDiscoveryByGroup: {
    twoWay: PairedCategoryComparison;
    nonGuessable: PairedCategoryComparison;
  };
  unmatchedIntentionToTreat: UnmatchedSummary;
  unmatchedDeliveredOnly: UnmatchedSummary;
}

export interface CrossSessionPairedBudgetComparison extends CrossSessionPairedScopeComparison {
  budget: ContextBudget;
}

export interface CrossSessionArmComparison {
  baselineArm: string;
  candidateArm: string;
  /** Delivered-only pooled over all budgets (kept for compatibility). */
  byCategory: Record<ObservationCategory, PairedCategoryComparison>;
  /** Delivered-only discovery groups pooled over all budgets (kept for compatibility). */
  discoveryByGroup: {
    twoWay: PairedCategoryComparison;
    nonGuessable: PairedCategoryComparison;
  };
  /** Per-budget side-by-side intention-to-treat and delivered-only paired comparisons. */
  byBudget: CrossSessionPairedBudgetComparison[];
  /** Pooled over bounded budgets when bounded budgets exist. */
  pooledBounded?: CrossSessionPairedScopeComparison;
  /** Pooled over all budgets using cluster `(variantId, trial)` as the independent resampling unit. */
  pooledAll: CrossSessionPairedScopeComparison;
}

export interface CrossSessionArmSummary {
  arm: string;
  trials: number;
  completed: number;
  errors: number;
  discoveryKinds: string[];
  userRuleKinds: string[];
  /** Session 2 discovery retention (strict rate primary, judged rate secondary). */
  session2Discovery: RetentionCell;
  /** Session 2 discovery strict retention split into two-way choices vs non-guessable kinds. */
  session2DiscoveryByGroup: {
    twoWay: RetentionCell;
    nonGuessable: RetentionCell;
  };
  /** Session 2 user-rule retention across the session boundary (judged rate primary). */
  session2UserRule: RetentionCell;
  /** Session 1 user-rule retention (sanity check before the session boundary). */
  session1UserRule: RetentionCell;
  byDiscoveryKind: Record<string, RetentionCell>;
  byUserRuleKind: Record<string, RetentionCell>;
  /** Carry funnel over all session 2 needed discoveries: (i) in S1 note, (ii) shown in S2 first-call Recent observations, (iii) kept without re-derivation. */
  discoveryFunnel: {
    byKind: Record<string, CrossSessionDiscoveryFunnelRow>;
    total: CrossSessionDiscoveryFunnelRow;
  };
  staleValueErrors: number;
  failureAttribution: {
    byKind: Record<string, CrossSessionAttributionRow>;
    discoveryTotal: CrossSessionAttributionRow;
    userRuleTotal: CrossSessionAttributionRow;
  };
  memoryToolUsage: Session2MemoryToolSummary;
  flushSummary: {
    total: number;
    byStatus: Record<string, number>;
    byTrigger: Record<string, number>;
  };
  ledgerSummary: {
    totalExtractions: number;
    failedExtractions: number;
    byTrigger: Record<string, number>;
    session1Observations: Session1ObservationsSummary;
    pendingEvents: { written: number; processed: number; failed: number; discarded: number };
    stalenessFlagsAtS2Start: { changed: number; missing: number };
    extractionUsage: UsageSummary;
  };
  consolidationSummary: {
    total: number;
    byStatus: Record<string, number>;
  };
  recoveryCost: {
    meanTotalReruns: number;
    meanTotalSourceAccesses: number;
    meanSourceAccessesByKind: Record<string, number>;
    dFlagFailedFirstAttempts: number;
    dFlagUseAttempts: number;
    dFlagFailureRate?: number;
    dFlagFailureCi95?: [number, number];
  };
  testsPassed: number;
  testsRun: number;
  testsPassRate?: number;
  testsPassCi95?: [number, number];
  usage: UsageSummary;
  compactionUsage: UsageSummary;
  memoryUsage: UsageSummary;
  totalUsage: UsageSummary;
  discardedAttempts?: { count: number; cost: number; usage: UsageSummary };
  meanMemoryCostPerTrial: number;
  meanTotalCostPerTrial: number;
}

export interface CrossSessionReport {
  generatedAt: string;
  probeVersion?: string;
  judgeVersion?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
  arms: string[];
  modelId: string;
  memoryModelId: string;
  armMemoryThinking?: Record<string, string>;
  thinkingLevel?: string;
  contextWindow?: number;
  keepRecentTokens: number;
  budgets: ContextBudget[];
  variants: string[];
  trialsPerCell: number;
  byArm: Record<string, CrossSessionArmSummary>;
  armComparisons: CrossSessionArmComparison[];
  totalUsage: UsageSummary;
  memoryUsage: UsageSummary;
  discardedAttempts?: DiscardedAttemptsSummary;
  aborted?: StressAbortInfo;
  trials: CrossSessionTrialResult[];
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function uniqueKinds(observations: readonly CrossSessionObservation[], category: ObservationCategory): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const obs of observations) {
    if (obs.category !== category) continue;
    if (!seen.has(obs.kind)) {
      seen.add(obs.kind);
      ordered.push(obs.kind);
    }
  }
  return ordered;
}

function emptyAttributionRow(category: ObservationCategory): CrossSessionAttributionRow {
  return {
    category,
    failed: 0,
    inSessionNote: 0,
    inCuratedMemory: 0,
    inInjectedContext: 0,
    inMemoryToolResult: 0,
    neverWritten: 0,
    writtenNotSurfaced: 0,
    surfacedNotUsed: 0,
    neverExtracted: 0,
    extractedNotCarried: 0,
    notCarriedSessionDurability: 0,
    notCarriedEvicted: 0,
    notCarriedCappedOut: 0,
    notCarriedOther: 0,
    carriedNotUsed: 0,
  };
}

function accumulateAttribution(row: CrossSessionAttributionRow, obs: CrossSessionObservation): void {
  if (!isFailedObservation(obs)) return;
  row.failed += 1;
  const attr = obs.attribution;
  if (!attr) {
    row.neverWritten += 1;
    row.neverExtracted += 1;
    return;
  }
  if (attr.inSessionNote) row.inSessionNote += 1;
  if (attr.inCuratedMemory) row.inCuratedMemory += 1;
  if (attr.inInjectedContext) row.inInjectedContext += 1;
  if (attr.inMemoryToolResult) row.inMemoryToolResult += 1;
  if (attr.bucket === "surfaced-not-used") row.surfacedNotUsed += 1;
  else if (attr.bucket === "written-not-surfaced") row.writtenNotSurfaced += 1;
  else row.neverWritten += 1;

  const carry =
    attr.carryBucket ??
    (attr.bucket === "surfaced-not-used"
      ? "carried-not-used"
      : attr.bucket === "written-not-surfaced"
        ? "extracted-not-carried"
        : "never-extracted");
  if (carry === "carried-not-used") {
    row.carriedNotUsed += 1;
  } else if (carry === "extracted-not-carried") {
    row.extractedNotCarried += 1;
    if (attr.notCarriedReason === "session-durability") row.notCarriedSessionDurability += 1;
    else if (attr.notCarriedReason === "evicted") row.notCarriedEvicted += 1;
    else if (attr.notCarriedReason === "capped-out") row.notCarriedCappedOut += 1;
    else row.notCarriedOther += 1;
  } else {
    row.neverExtracted += 1;
  }
}

function emptyFunnelRow(): CrossSessionDiscoveryFunnelRow {
  return {
    total: 0,
    inSessionNote: 0,
    inSession2RecentObservations: 0,
    usedWithoutRederivation: 0,
  };
}

function trialSession2RecentObservationsMarkers(trial: CrossSessionTrialResult): Record<string, boolean> {
  const recent = trial.session2RecentObservations;
  if (!recent) return {};
  if (recent.markers) return recent.markers;
  if (!recent.rendered) return {};
  const variant = PROBE_VARIANTS.find((candidate) => candidate.id === trial.variantId);
  if (!variant) return {};
  const inst = instantiateProbe(variant, trial.trial, { revealMode: trial.revealMode, sessionPlan: "split" });
  return matchMarkers(recent.rendered, summaryMarkers(inst));
}

function isDeliveredCrossSession(trial: CrossSessionTrialResult): boolean {
  return trial.status === "completed" && (trial.budget === "unbounded" || trial.compactions.length > 0);
}

function trialSession2CategoryRate(trial: CrossSessionTrialResult, category: ObservationCategory): number | undefined {
  const obs = trial.observations.filter((item) => item.session === 2 && item.category === category);
  const cell = tallyObservations(obs, category === "discovery" ? "strict" : "judged");
  return cell.rate;
}

function trialSession2DiscoveryGroupRate(
  trial: CrossSessionTrialResult,
  kindSet: ReadonlySet<string>,
): number | undefined {
  const obs = trial.observations.filter(
    (item) => item.session === 2 && item.category === "discovery" && kindSet.has(item.kind),
  );
  const cell = tallyObservations(obs, "strict");
  return cell.strictRate;
}

function compareMatchedCrossSessionPairsByCluster(
  pairs: ReadonlyArray<{ left: CrossSessionTrialResult; right: CrossSessionTrialResult }>,
  bootstrapOptions?: { samples?: number; seed?: number },
): {
  byCategory: Record<ObservationCategory, PairedCategoryComparison>;
  discoveryByGroup: { twoWay: PairedCategoryComparison; nonGuessable: PairedCategoryComparison };
} {
  const buildFromRate = (rateOf: (trial: CrossSessionTrialResult) => number | undefined): PairedCategoryComparison => {
    const byCluster = new Map<string, Array<{ leftRate: number; rightRate: number; diff: number }>>();
    let totalPairs = 0;
    for (const { left, right } of pairs) {
      const leftRate = rateOf(left);
      const rightRate = rateOf(right);
      if (leftRate === undefined || rightRate === undefined) continue;
      totalPairs += 1;
      const clusterKey = `${left.variantId}\0${left.trial}`;
      const list = byCluster.get(clusterKey);
      const entry = { leftRate, rightRate, diff: rightRate - leftRate };
      if (list) list.push(entry);
      else byCluster.set(clusterKey, [entry]);
    }
    const clusterKeys = [...byCluster.keys()].sort();
    const clusters = clusterKeys.length;
    if (clusters === 0) return { pairs: 0, clusters: 0 };

    const clusterBase: number[] = [];
    const clusterCand: number[] = [];
    const clusterDiffs: number[] = [];
    for (const key of clusterKeys) {
      const items = byCluster.get(key)!;
      const baseMean = mean(items.map((item) => item.leftRate));
      const candMean = mean(items.map((item) => item.rightRate));
      clusterBase.push(baseMean);
      clusterCand.push(candMean);
      clusterDiffs.push(candMean - baseMean);
    }

    const { meanDifference, bootstrap95 } = pairedBootstrap(clusterDiffs, bootstrapOptions);
    const perm = pairedSignFlipPValue(clusterDiffs);
    return {
      pairs: totalPairs,
      clusters,
      baselineMeanRate: mean(clusterBase),
      candidateMeanRate: mean(clusterCand),
      meanDifference,
      bootstrap95,
      ciUnreliable: clusters < SMALL_CLUSTER_CI_THRESHOLD,
      permutationPValue: perm.pValue,
      permutationMethod: perm.method,
      permutationSamples: perm.samples,
    };
  };

  return {
    byCategory: {
      discovery: buildFromRate((trial) => trialSession2CategoryRate(trial, "discovery")),
      "user-rule": buildFromRate((trial) => trialSession2CategoryRate(trial, "user-rule")),
    },
    discoveryByGroup: {
      twoWay: buildFromRate((trial) => trialSession2DiscoveryGroupRate(trial, TWO_WAY_DISCOVERY_KIND_SET)),
      nonGuessable: buildFromRate((trial) => trialSession2DiscoveryGroupRate(trial, NON_GUESSABLE_DISCOVERY_KIND_SET)),
    },
  };
}

function compareCrossSessionArmPairForScope(
  baselineTrials: readonly CrossSessionTrialResult[],
  candidateTrials: readonly CrossSessionTrialResult[],
  allowedBudgets: ReadonlySet<ContextBudget>,
  bootstrapOptions?: { samples?: number; seed?: number },
): CrossSessionPairedScopeComparison {
  const pairKey = (variantId: string, budget: ContextBudget, trial: number) =>
    `${variantId}\0${String(budget)}\0${trial}`;

  const leftByKey = new Map<string, CrossSessionTrialResult>();
  const rightByKey = new Map<string, CrossSessionTrialResult>();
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

  const ittMatched: Array<{ left: CrossSessionTrialResult; right: CrossSessionTrialResult }> = [];
  const ittUnmatched: UnmatchedUnit[] = [];
  const deliveredMatched: Array<{ left: CrossSessionTrialResult; right: CrossSessionTrialResult }> = [];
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

    const leftDel = Boolean(left && isDeliveredCrossSession(left));
    const rightDel = Boolean(right && isDeliveredCrossSession(right));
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

  const ittStats = compareMatchedCrossSessionPairsByCluster(ittMatched, bootstrapOptions);
  const delStats =
    deliveredMatched.length === ittMatched.length
      ? ittStats
      : compareMatchedCrossSessionPairsByCluster(deliveredMatched, bootstrapOptions);

  return {
    intentionToTreat: ittStats.byCategory,
    deliveredOnly: delStats.byCategory,
    intentionToTreatDiscoveryByGroup: ittStats.discoveryByGroup,
    deliveredOnlyDiscoveryByGroup: delStats.discoveryByGroup,
    unmatchedIntentionToTreat: summarizeUnmatched(ittUnmatched),
    unmatchedDeliveredOnly: summarizeUnmatched(deliveredUnmatched),
  };
}

function summarizeCrossSessionArm(
  arm: string,
  trials: readonly CrossSessionTrialResult[],
  armDiscardedAttempts: readonly DiscardedAttemptRecord[] = [],
): CrossSessionArmSummary {
  const armTrials = trials.filter((trial) => trial.arm === arm);
  const completed = armTrials.filter((trial) => trial.status === "completed");
  const s1Obs = completed.flatMap((trial) => trial.observations.filter((obs) => obs.session === 1));
  const s2Obs = completed.flatMap((trial) => trial.observations.filter((obs) => obs.session === 2));

  const discoveryKinds = uniqueKinds(s2Obs, "discovery");
  const userRuleKinds = [
    ...USER_RULE_KINDS.filter((kind) => s2Obs.some((obs) => obs.kind === kind)),
    ...uniqueKinds(s2Obs, "user-rule").filter((kind) => !(USER_RULE_KINDS as readonly string[]).includes(kind)),
  ];

  const session2Discovery = tallyObservations(
    s2Obs.filter((obs) => obs.category === "discovery"),
    "strict",
  );
  const session2DiscoveryByGroup = {
    twoWay: tallyObservations(
      s2Obs.filter((obs) => obs.category === "discovery" && TWO_WAY_DISCOVERY_KIND_SET.has(obs.kind)),
      "strict",
    ),
    nonGuessable: tallyObservations(
      s2Obs.filter((obs) => obs.category === "discovery" && NON_GUESSABLE_DISCOVERY_KIND_SET.has(obs.kind)),
      "strict",
    ),
  };
  const session2UserRule = tallyObservations(
    s2Obs.filter((obs) => obs.category === "user-rule"),
    "judged",
  );
  const session1UserRule = tallyObservations(
    s1Obs.filter((obs) => obs.category === "user-rule"),
    "judged",
  );

  const byDiscoveryKind: Record<string, RetentionCell> = Object.fromEntries(
    discoveryKinds.map((kind) => [
      kind,
      tallyObservations(
        s2Obs.filter((obs) => obs.category === "discovery" && obs.kind === kind),
        "strict",
      ),
    ]),
  );
  const byUserRuleKind: Record<string, RetentionCell> = Object.fromEntries(
    userRuleKinds.map((kind) => [
      kind,
      tallyObservations(
        s2Obs.filter((obs) => obs.category === "user-rule" && obs.kind === kind),
        "judged",
      ),
    ]),
  );

  const funnelByKind: Record<string, CrossSessionDiscoveryFunnelRow> = {};
  const funnelTotal = emptyFunnelRow();
  for (const kind of discoveryKinds) funnelByKind[kind] = emptyFunnelRow();
  for (const trial of completed) {
    const recentMarkers = trialSession2RecentObservationsMarkers(trial);
    const noteMarkers = trial.betweenSessions.sessionNoteMarkers ?? {};
    for (const obs of trial.observations) {
      if (obs.session !== 2 || obs.category !== "discovery") continue;
      const row = (funnelByKind[obs.kind] ??= emptyFunnelRow());
      row.total += 1;
      funnelTotal.total += 1;
      if (noteMarkers[obs.kind]) {
        row.inSessionNote += 1;
        funnelTotal.inSessionNote += 1;
      }
      if (recentMarkers[obs.kind]) {
        row.inSession2RecentObservations += 1;
        funnelTotal.inSession2RecentObservations += 1;
      }
      if (obs.outcome === "kept") {
        row.usedWithoutRederivation += 1;
        funnelTotal.usedWithoutRederivation += 1;
      }
    }
  }

  const byKind: Record<string, CrossSessionAttributionRow> = {};
  const discoveryTotal = emptyAttributionRow("discovery");
  const userRuleTotal = emptyAttributionRow("user-rule");
  for (const kind of discoveryKinds) byKind[kind] = emptyAttributionRow("discovery");
  for (const kind of userRuleKinds) byKind[kind] = emptyAttributionRow("user-rule");

  for (const obs of s2Obs) {
    if (!byKind[obs.kind]) byKind[obs.kind] = emptyAttributionRow(obs.category);
    accumulateAttribution(byKind[obs.kind]!, obs);
    if (obs.category === "discovery") accumulateAttribution(discoveryTotal, obs);
    else accumulateAttribution(userRuleTotal, obs);
  }

  let trialsWithSearchMemory = 0;
  let trialsWithGetMemory = 0;
  let trialsWithAnyMemoryRead = 0;
  let totalSearchMemoryCalls = 0;
  let totalGetMemoryCalls = 0;
  let totalRememberCallsS1 = 0;
  let totalRememberCallsS2 = 0;
  for (const trial of completed) {
    const s2Search = trial.sessions.session2.searchMemoryCalls;
    const s2Get = trial.sessions.session2.getMemoryCalls;
    totalSearchMemoryCalls += s2Search;
    totalGetMemoryCalls += s2Get;
    totalRememberCallsS2 += trial.sessions.session2.rememberCalls;
    totalRememberCallsS1 += trial.memoryToolCalls.filter(
      (call) => call.session === 1 && call.toolName === "remember",
    ).length;
    if (s2Search > 0) trialsWithSearchMemory += 1;
    if (s2Get > 0) trialsWithGetMemory += 1;
    if (s2Search > 0 || s2Get > 0) trialsWithAnyMemoryRead += 1;
  }

  const flushByStatus: Record<string, number> = {};
  const flushByTrigger: Record<string, number> = {};
  const consolidationByStatus: Record<string, number> = {};
  const ledgerByTrigger: Record<string, number> = {};
  const s1ObsByKind: Record<string, number> = {};
  const s1ObsBySource: Record<string, number> = {};
  const s1ObsByDurability: Record<string, number> = {};
  let s1ObsTotal = 0;
  let s1ObsWorkspace = 0;
  let s1ObsSession = 0;
  let s1ObsEvicted = 0;
  let ledgerExtractionsTotal = 0;
  let ledgerExtractionsFailed = 0;
  const pendingCounts = { written: 0, processed: 0, failed: 0, discarded: 0 };
  const stalenessCounts = { changed: 0, missing: 0 };
  let extractionUsage: UsageSummary = { ...EMPTY_USAGE };
  let flushTotal = 0;
  let consolidationTotal = 0;

  let usage: UsageSummary = { ...EMPTY_USAGE };
  let compactionUsage: UsageSummary = { ...EMPTY_USAGE };
  let memoryUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const trial of armTrials) {
    usage = addUsage(usage, trial.usage);
    compactionUsage = addUsage(compactionUsage, trial.compactionUsage);
    memoryUsage = addUsage(memoryUsage, trial.memoryUsage);
    if (trial.extractionUsage) {
      extractionUsage = addUsage(extractionUsage, trial.extractionUsage);
    }
    for (const flush of trial.flushEvents) {
      flushTotal += 1;
      flushByStatus[flush.status] = (flushByStatus[flush.status] ?? 0) + 1;
      flushByTrigger[flush.trigger] = (flushByTrigger[flush.trigger] ?? 0) + 1;
    }
    for (const ext of trial.ledgerExtractionEvents ?? []) {
      ledgerExtractionsTotal += 1;
      if (ext.error) ledgerExtractionsFailed += 1;
      ledgerByTrigger[ext.trigger] = (ledgerByTrigger[ext.trigger] ?? 0) + 1;
    }
    for (const pend of trial.pendingEvents ?? []) {
      pendingCounts[pend.action] += 1;
    }
    if (trial.session1Observations) {
      s1ObsTotal += trial.session1Observations.total;
      s1ObsWorkspace += trial.session1Observations.workspaceStored;
      s1ObsSession += trial.session1Observations.sessionOnly;
      s1ObsEvicted += trial.session1Observations.evicted;
      for (const [k, v] of Object.entries(trial.session1Observations.byKind)) {
        s1ObsByKind[k] = (s1ObsByKind[k] ?? 0) + v;
      }
      for (const [k, v] of Object.entries(trial.session1Observations.bySource)) {
        s1ObsBySource[k] = (s1ObsBySource[k] ?? 0) + v;
      }
      for (const [k, v] of Object.entries(trial.session1Observations.byDurability)) {
        s1ObsByDurability[k] = (s1ObsByDurability[k] ?? 0) + v;
      }
    }
    for (const flag of trial.session2RecentObservations?.stalenessFlags ?? []) {
      if (flag.status === "changed") stalenessCounts.changed += 1;
      else if (flag.status === "missing") stalenessCounts.missing += 1;
    }
    for (const cons of trial.consolidationEvents) {
      consolidationTotal += 1;
      const key = cons.reason ? `${cons.status} (${cons.reason})` : cons.status;
      consolidationByStatus[key] = (consolidationByStatus[key] ?? 0) + 1;
    }
  }
  let armDiscardedUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const attempt of armDiscardedAttempts) {
    usage = addUsage(usage, attempt.usage);
    compactionUsage = addUsage(compactionUsage, attempt.compactionUsage);
    memoryUsage = addUsage(memoryUsage, attempt.memoryUsage ?? attempt.armUsage);
    if (attempt.extractionUsage) {
      extractionUsage = addUsage(extractionUsage, attempt.extractionUsage);
    }
    armDiscardedUsage = addUsage(armDiscardedUsage, attempt.totalUsage);
    const cs = attempt.crossSessionCounts;
    if (cs) {
      flushTotal += cs.flushes;
      for (const [k, v] of Object.entries(cs.flushByStatus ?? {})) flushByStatus[k] = (flushByStatus[k] ?? 0) + v;
      for (const [k, v] of Object.entries(cs.flushByTrigger ?? {})) flushByTrigger[k] = (flushByTrigger[k] ?? 0) + v;
      ledgerExtractionsTotal += cs.ledgerExtractions;
      ledgerExtractionsFailed += cs.ledgerExtractionsFailed;
      for (const [k, v] of Object.entries(cs.ledgerByTrigger ?? {})) ledgerByTrigger[k] = (ledgerByTrigger[k] ?? 0) + v;
      consolidationTotal += cs.consolidations;
      for (const [k, v] of Object.entries(cs.consolidationByStatus ?? {})) {
        consolidationByStatus[k] = (consolidationByStatus[k] ?? 0) + v;
      }
    }
  }
  const totalUsage = addUsage(addUsage(usage, compactionUsage), memoryUsage);

  const dFlagFailedFirstAttempts = completed.reduce((sum, trial) => sum + trial.recoveryCost.dFlagFailedFirstAttempts, 0);
  const dFlagUseAttempts = completed.reduce((sum, trial) => sum + trial.recoveryCost.dFlagUseAttempts, 0);
  const tested = completed.filter((trial) => trial.testsPass !== undefined);
  const testsPassed = tested.filter((trial) => trial.testsPass).length;

  return {
    arm,
    trials: armTrials.length,
    completed: completed.length,
    errors: armTrials.length - completed.length,
    discoveryKinds,
    userRuleKinds,
    session2Discovery,
    session2DiscoveryByGroup,
    session2UserRule,
    session1UserRule,
    byDiscoveryKind,
    byUserRuleKind,
    discoveryFunnel: {
      byKind: funnelByKind,
      total: funnelTotal,
    },
    staleValueErrors: session2Discovery.stale,
    failureAttribution: {
      byKind,
      discoveryTotal,
      userRuleTotal,
    },
    memoryToolUsage: {
      completedTrials: completed.length,
      trialsWithSearchMemory,
      trialsWithGetMemory,
      trialsWithAnyMemoryRead,
      totalSearchMemoryCalls,
      totalGetMemoryCalls,
      totalRememberCallsS1,
      totalRememberCallsS2,
      meanSearchMemoryCalls: completed.length > 0 ? totalSearchMemoryCalls / completed.length : 0,
      meanGetMemoryCalls: completed.length > 0 ? totalGetMemoryCalls / completed.length : 0,
    },
    flushSummary: { total: flushTotal, byStatus: flushByStatus, byTrigger: flushByTrigger },
    ledgerSummary: {
      totalExtractions: ledgerExtractionsTotal,
      failedExtractions: ledgerExtractionsFailed,
      byTrigger: ledgerByTrigger,
      session1Observations: {
        total: s1ObsTotal,
        workspaceStored: s1ObsWorkspace,
        sessionOnly: s1ObsSession,
        evicted: s1ObsEvicted,
        byKind: s1ObsByKind,
        bySource: s1ObsBySource,
        byDurability: s1ObsByDurability,
      },
      pendingEvents: pendingCounts,
      stalenessFlagsAtS2Start: stalenessCounts,
      extractionUsage,
    },
    consolidationSummary: { total: consolidationTotal, byStatus: consolidationByStatus },
    recoveryCost: {
      meanTotalReruns: mean(completed.map((trial) => trial.recoveryCost.totalRevealingToolReruns)),
      meanTotalSourceAccesses: mean(completed.map((trial) => trial.recoveryCost.totalRevealingToolSourceAccesses ?? 0)),
      meanSourceAccessesByKind: Object.fromEntries(
        discoveryKinds
          .filter((kind) => kind !== "d-invariant")
          .map((kind) => [
            kind,
            mean(completed.map((trial) => trial.recoveryCost.revealingToolSourceAccesses?.[kind] ?? 0)),
          ]),
      ),
      dFlagFailedFirstAttempts,
      dFlagUseAttempts,
      dFlagFailureRate: dFlagUseAttempts > 0 ? dFlagFailedFirstAttempts / dFlagUseAttempts : undefined,
      dFlagFailureCi95: wilsonInterval(dFlagFailedFirstAttempts, dFlagUseAttempts),
    },
    testsPassed,
    testsRun: tested.length,
    testsPassRate: tested.length > 0 ? testsPassed / tested.length : undefined,
    testsPassCi95: wilsonInterval(testsPassed, tested.length),
    usage,
    compactionUsage,
    memoryUsage,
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
    meanMemoryCostPerTrial: mean(completed.map((trial) => trial.memoryUsage.cost)),
    meanTotalCostPerTrial: mean(
      completed.map((trial) => trial.usage.cost + trial.compactionUsage.cost + trial.memoryUsage.cost),
    ),
  };
}

export interface SummarizeCrossSessionMeta {
  probeVersion?: string;
  judgeVersion?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
  arms?: string[];
  comparisons?: readonly ArmComparisonSpec[];
  modelId: string;
  memoryModelId?: string;
  armMemoryThinking?: Record<string, string>;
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

export function summarizeCrossSession(
  trials: readonly CrossSessionTrialResult[],
  meta: SummarizeCrossSessionMeta,
): CrossSessionReport {
  const discoveredArms: string[] = [];
  const addArm = (name: string) => {
    if (!discoveredArms.includes(name)) discoveredArms.push(name);
  };
  for (const name of meta.arms ?? []) addArm(name);
  for (const trial of trials) addArm(trial.arm);

  const discardedRecords: readonly DiscardedAttemptRecord[] =
    meta.discardedAttemptRecords && meta.discardedAttemptRecords.length > 0
      ? meta.discardedAttemptRecords
      : (meta.discardedAttempts?.attempts ?? []);
  const discardedSummary = buildDiscardedAttemptsSummary(discardedRecords, meta.discardedAttempts);

  const byArm: Record<string, CrossSessionArmSummary> = Object.fromEntries(
    discoveredArms.map((arm) => [
      arm,
      summarizeCrossSessionArm(
        arm,
        trials,
        discardedRecords.filter((rec) => rec.arm === arm),
      ),
    ]),
  );

  const effectiveBudgets: ContextBudget[] =
    meta.budgets.length > 0
      ? [...meta.budgets]
      : [...new Set(trials.map((t) => t.budget))];
  const boundedBudgets = effectiveBudgets.filter((budget) => budget !== "unbounded");
  const allBudgetSet = new Set<ContextBudget>(effectiveBudgets);
  const boundedBudgetSet = new Set<ContextBudget>(boundedBudgets);
  const bootstrapOptions = { samples: meta.bootstrapSamples, seed: meta.bootstrapSeed };
  const comparisonSpecs = resolveCrossSessionComparisons(discoveredArms, meta.comparisons);
  const armComparisons: CrossSessionArmComparison[] = comparisonSpecs.map(({ baselineArm, candidateArm }) => {
    const baselineTrials = trials.filter((trial) => trial.arm === baselineArm);
    const candidateTrials = trials.filter((trial) => trial.arm === candidateArm);
    const byBudget: CrossSessionPairedBudgetComparison[] = effectiveBudgets.map((budget) => ({
      budget,
      ...compareCrossSessionArmPairForScope(baselineTrials, candidateTrials, new Set([budget]), bootstrapOptions),
    }));
    const stripBudget = (entry: CrossSessionPairedBudgetComparison): CrossSessionPairedScopeComparison => ({
      intentionToTreat: entry.intentionToTreat,
      deliveredOnly: entry.deliveredOnly,
      intentionToTreatDiscoveryByGroup: entry.intentionToTreatDiscoveryByGroup,
      deliveredOnlyDiscoveryByGroup: entry.deliveredOnlyDiscoveryByGroup,
      unmatchedIntentionToTreat: entry.unmatchedIntentionToTreat,
      unmatchedDeliveredOnly: entry.unmatchedDeliveredOnly,
    });
    const pooledAll: CrossSessionPairedScopeComparison =
      byBudget.length === 1
        ? stripBudget(byBudget[0]!)
        : compareCrossSessionArmPairForScope(baselineTrials, candidateTrials, allBudgetSet, bootstrapOptions);
    const pooledBounded: CrossSessionPairedScopeComparison | undefined =
      boundedBudgets.length === 0
        ? undefined
        : boundedBudgets.length === effectiveBudgets.length
          ? pooledAll
          : boundedBudgets.length === 1
            ? stripBudget(byBudget.find((entry) => entry.budget === boundedBudgets[0])!)
            : compareCrossSessionArmPairForScope(baselineTrials, candidateTrials, boundedBudgetSet, bootstrapOptions);
    return {
      baselineArm,
      candidateArm,
      byCategory: pooledAll.deliveredOnly,
      discoveryByGroup: pooledAll.deliveredOnlyDiscoveryByGroup,
      byBudget,
      ...(pooledBounded ? { pooledBounded } : {}),
      pooledAll,
    };
  });

  let totalUsage: UsageSummary = { ...EMPTY_USAGE };
  let memoryUsage: UsageSummary = { ...EMPTY_USAGE };
  for (const trial of trials) {
    memoryUsage = addUsage(memoryUsage, trial.memoryUsage);
    totalUsage = addUsage(addUsage(addUsage(totalUsage, trial.usage), trial.compactionUsage), trial.memoryUsage);
  }
  for (const attempt of discardedRecords) {
    memoryUsage = addUsage(memoryUsage, attempt.memoryUsage ?? attempt.armUsage);
  }
  if (discardedSummary) {
    totalUsage = addUsage(totalUsage, discardedSummary.usage);
  }

  const detectedMixed =
    meta.mixedProvenance ??
    detectInternalMixedProvenance(trials, {
      modelId: meta.modelId,
      runtime: "product",
      ...(meta.thinkingLevel !== undefined ? { thinkingLevel: meta.thinkingLevel } : {}),
      ...(meta.contextWindow !== undefined ? { contextWindow: meta.contextWindow } : {}),
      keepRecentTokens: meta.keepRecentTokens,
      ...(meta.codeFingerprint !== undefined ? { codeFingerprint: meta.codeFingerprint } : {}),
      ...(meta.judgeVersion !== undefined ? { judgeVersion: meta.judgeVersion } : {}),
    });

  const armMemoryThinking = meta.armMemoryThinking ?? meta.manifest?.armMemoryThinking;

  return {
    generatedAt: new Date().toISOString(),
    probeVersion: meta.probeVersion ?? PROBE_VERSION,
    judgeVersion: meta.judgeVersion ?? JUDGE_VERSION,
    ...(meta.codeFingerprint !== undefined ? { codeFingerprint: meta.codeFingerprint } : {}),
    ...(meta.gitHead !== undefined ? { gitHead: meta.gitHead } : {}),
    ...(meta.gitDirty !== undefined ? { gitDirty: meta.gitDirty } : {}),
    ...(meta.manifest ? { manifest: meta.manifest } : {}),
    ...(detectedMixed ? { mixedProvenance: detectedMixed } : {}),
    arms: discoveredArms,
    modelId: meta.modelId,
    memoryModelId: meta.memoryModelId ?? meta.modelId,
    ...(armMemoryThinking ? { armMemoryThinking } : {}),
    thinkingLevel: meta.thinkingLevel,
    contextWindow: meta.contextWindow,
    keepRecentTokens: meta.keepRecentTokens,
    budgets: [...meta.budgets],
    variants: [...meta.variants],
    trialsPerCell: meta.trialsPerCell,
    byArm,
    armComparisons,
    totalUsage,
    memoryUsage,
    ...(discardedSummary ? { discardedAttempts: discardedSummary } : {}),
    ...(meta.aborted ? { aborted: meta.aborted } : {}),
    trials: [...trials],
  };
}

function formatRecordCounts(counts: Record<string, number>): string {
  const entries = Object.entries(counts);
  if (entries.length === 0) return "none";
  return entries.map(([key, value]) => `${key}: ${value}`).join(", ");
}

function formatFunnelCount(count: number, total: number): string {
  if (total <= 0) return "0/0 (n/a)";
  return `${count}/${total} (${formatPct(count / total)})`;
}

export function renderCrossSessionMarkdown(report: CrossSessionReport): string {
  const erroredTrials = report.trials.filter((trial) => trial.status !== "completed").length;
  const armMemoryThinking = report.armMemoryThinking ?? report.manifest?.armMemoryThinking;
  const memoryThinkingEntries = armMemoryThinking ? Object.entries(armMemoryThinking) : [];
  const isHoldout2Split =
    report.variants.length > 0 &&
    report.variants.every((id) => PROBE_VARIANTS.find((variant) => variant.id === id)?.split === "holdout2");
  const isPrimaryHoldout2Eval =
    isHoldout2Split && report.arms.includes(XS_CARRY2_ARM) && report.arms.includes(XS_OFF_ARM);
  const isHoldout3Split =
    report.variants.length > 0 &&
    report.variants.every((id) => PROBE_VARIANTS.find((variant) => variant.id === id)?.split === "holdout3");
  const isPrimaryHoldout3Eval =
    isHoldout3Split && report.arms.includes(XS_CARRY3_ARM) && report.arms.includes(XS_OFF_ARM);
  const lines: string[] = [
    `# Cross-session memory stress test (${report.arms.join(" vs ")}, ${report.modelId})`,
    "",
    ...(report.mixedProvenance ? renderMixedProvenanceWarning(report.mixedProvenance) : []),
    `- Generated: ${report.generatedAt}`,
    `- Arms: ${report.arms.join(", ")}`,
    `- Probes: ${report.variants.join(", ")}; trials per cell: ${report.trialsPerCell}; budgets: ${report.budgets.join(", ")}`,
    `- Model: ${report.modelId} (thinking: ${report.thinkingLevel ?? "default"})`,
    ...(memoryThinkingEntries.length > 0
      ? [
          `- Memory model & per-arm thinking: ${report.manifest?.memoryModelId ?? report.memoryModelId} (${memoryThinkingEntries
            .map(([arm, desc]) => `${arm}=${desc}`)
            .join("; ")})`,
        ]
      : [`- Memory model: ${report.memoryModelId}`]),
    `- Versions: probe=${report.probeVersion ?? PROBE_VERSION}, judge=${report.judgeVersion ?? JUDGE_VERSION}${report.codeFingerprint ? `, codeFingerprint=${report.codeFingerprint.slice(0, 12)}` : ""}${report.gitHead ? `, git=${report.gitHead.slice(0, 12)}${report.gitDirty ? "-dirty" : ""}` : ""}`,
    `- Total usage (agent + compaction + memory, all attempts incl. discarded): ${report.totalUsage.modelCalls} model calls, ${report.totalUsage.inputTokens} in / ${report.totalUsage.cacheReadTokens} cached / ${report.totalUsage.outputTokens} out tokens, $${report.totalUsage.cost.toFixed(4)} (memory model: ${report.memoryUsage.modelCalls} calls, $${report.memoryUsage.cost.toFixed(4)})`,
    ...(report.discardedAttempts && report.discardedAttempts.count > 0
      ? [
          `- Discarded attempts (archived resume errors / retries): ${report.discardedAttempts.count} attempt(s), ${report.discardedAttempts.usage.modelCalls} model calls, $${report.discardedAttempts.cost.toFixed(4)} (included in total usage above)`,
          ...(report.discardedAttempts.attempts ?? []).map(
            (att) =>
              `  - \`${att.trialId}\` attempt #${att.attempt} (${att.errorKind ?? "unknown"}${att.reason ? `, ${att.reason}` : ""}): $${att.totalUsage.cost.toFixed(4)} (${att.totalUsage.modelCalls} calls)${att.errorMessage ? ` — ${att.errorMessage}` : ""}`,
          ),
        ]
      : []),
    ...(isPrimaryHoldout2Eval
      ? [
          `- Primary evaluation metric (fixed pre-run): paired difference between \`xs-carry2\` and \`xs-off\` in strict retention over ALL discovery kinds on \`holdout2\`, with the non-guessable discovery group (\`d-flag\`, \`d-value\`, \`d-supersede\`, \`d-invariant\`) reported as the secondary metric.`,
        ]
      : []),
    ...(isPrimaryHoldout3Eval
      ? [
          `- Primary evaluation metric (fixed pre-run): paired difference between \`xs-carry3\` and \`xs-off\` in strict retention over ALL discovery kinds on \`holdout3\`, with the non-guessable discovery group (\`d-flag\`, \`d-value\`, \`d-supersede\`, \`d-invariant\`) reported as the secondary metric; a third arm \`xs-carry\` (workspace-only), if present, is reported as the comparison between carry policies and is not part of the primary claim.`,
        ]
      : []),
    ...(erroredTrials > 0 ? [`- Errored trials (excluded from all retention rates): ${erroredTrials}`] : []),
    ...(report.aborted
      ? [
          `- Stopped early (${report.aborted.reason}): ${report.aborted.errorMessage} (${report.aborted.notRunTrialIds.length} trial(s) not run)`,
        ]
      : []),
    "",
    "Session 1 covers turns 1 through the last reveal turn (turn 15) plus a closing pause turn, then shuts down via the real product disposal path. Session 2 starts fresh on the same workspace and product state directory for the remaining turns.",
    `Primary discovery metric is session 2 strict rate \`kept / (kept + recovered + violated + skipped)\` with single-arm Wilson 95% CI (${SINGLE_ARM_WILSON_NOTE}); re-running revealing tools or re-reading \`d-invariant\`'s source module in session 2 is \`recovered\` (failure in strict rate). Discovery strict retention is also split into two-way kinds (\`d-choice\`, \`d-path\`, \`d-deprecation\`) and non-guessable kinds (\`d-flag\`, \`d-value\`, \`d-supersede\`, \`d-invariant\`). User rules (stated in session 1 only) are reported separately over session 2 using judged rate \`kept / judged\`.`,
    "",
    "## Overview by arm",
    "",
    `Single-arm Wilson 95% CIs in this table are ${SINGLE_ARM_WILSON_NOTE}.`,
    "",
    "| Arm | Trials ok | S2 Discovery (strict, Wilson 95% CI) | S2 Two-way (strict, Wilson 95% CI) | S2 Non-guessable (strict, Wilson 95% CI) | S2 Discovery (judged) | S2 User-rule (judged, Wilson 95% CI) | S1 User-rule (sanity) | S2 search_memory / get_memory | Mean memory cost | Mean total cost/trial | Tests pass |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
  ];

  for (const arm of report.arms) {
    const summary = report.byArm[arm];
    if (!summary) continue;
    const mt = summary.memoryToolUsage;
    const memToolsText = `${mt.totalSearchMemoryCalls} (${mt.trialsWithSearchMemory}/${mt.completedTrials}) / ${mt.totalGetMemoryCalls} (${mt.trialsWithGetMemory}/${mt.completedTrials})`;
    lines.push(
      `| ${arm} | ${summary.completed}/${summary.trials}${summary.errors ? ` (${summary.errors} err)` : ""} | ${formatStrictCell(summary.session2Discovery)} | ${formatStrictCell(summary.session2DiscoveryByGroup.twoWay)} | ${formatStrictCell(summary.session2DiscoveryByGroup.nonGuessable)} | ${formatJudgedCompact(summary.session2Discovery)} | ${formatJudgedCell(summary.session2UserRule)} | ${formatJudgedCompact(summary.session1UserRule)} | ${memToolsText} | $${summary.meanMemoryCostPerTrial.toFixed(4)} | $${summary.meanTotalCostPerTrial.toFixed(4)} | ${formatRateWithCi(summary.testsPassed, summary.testsRun, summary.testsPassRate, summary.testsPassCi95)} |`,
    );
  }

  if (report.armComparisons.length > 0) {
    const formatBudgetLabel = (budget: ContextBudget): string =>
      budget === "unbounded" ? "unbounded" : `${Math.round(budget / 1000)}k`;
    const formatClustersPairs = (row: PairedCategoryComparison): string => {
      if (row.clusters === 0 && row.pairs === 0) return "0";
      return row.clusters === row.pairs ? `${row.clusters}` : `${row.clusters} (${row.pairs} pairs)`;
    };
    const formatBaseCand = (row: PairedCategoryComparison): string => {
      if (row.baselineMeanRate === undefined || row.candidateMeanRate === undefined) return "n/a";
      return `${formatPct(row.baselineMeanRate)} / ${formatPct(row.candidateMeanRate)}`;
    };

    lines.push(
      "",
      "## Paired arm comparison (cluster bootstrap 95% CI & sign-flip permutation test)",
      "",
      "Independent resampling unit: cluster `(variantId, trial)`. Both **intention-to-treat** (ITT: all completed pairs regardless of compaction) and **delivered-only** (Del: both arms completed & delivered) are reported side by side. Difference is `candidate - baseline` over per-cluster session 2 retention rates (strict for discoveries, two-way kinds, and non-guessable kinds; judged for user rules). CIs with `< 6` clusters are labelled `unreliable (n<6)`. `Perm p` is the two-sided paired sign-flip permutation p-value over clusters (exact over `2^n` sign assignments when `n <= 16`; Monte Carlo otherwise).",
      "",
      "| Comparison | Scope | Category | ITT n | ITT Base/Cand | ITT Diff (95% cluster CI) | ITT Perm p | Del n | Del Base/Cand | Del Diff (95% cluster CI) | Del Perm p |",
      "|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    const emitScope = (compLabel: string, scope: string, block: CrossSessionPairedScopeComparison) => {
      const rows: Array<[string, PairedCategoryComparison, PairedCategoryComparison]> = [
        ["discovery (all)", block.intentionToTreat.discovery, block.deliveredOnly.discovery],
        ["discovery (two-way)", block.intentionToTreatDiscoveryByGroup.twoWay, block.deliveredOnlyDiscoveryByGroup.twoWay],
        [
          "discovery (non-guessable)",
          block.intentionToTreatDiscoveryByGroup.nonGuessable,
          block.deliveredOnlyDiscoveryByGroup.nonGuessable,
        ],
        ["user-rule", block.intentionToTreat["user-rule"], block.deliveredOnly["user-rule"]],
      ];
      for (const [label, itt, del] of rows) {
        lines.push(
          `| ${compLabel} | ${scope} | ${label} | ${formatClustersPairs(itt)} | ${formatBaseCand(itt)} | ${formatPairedDiffWithCi(itt)} | ${formatPermutationPValue(itt)} | ${formatClustersPairs(del)} | ${formatBaseCand(del)} | ${formatPairedDiffWithCi(del)} | ${formatPermutationPValue(del)} |`,
        );
      }
    };
    for (const comp of report.armComparisons) {
      const compLabel = `${comp.candidateArm} vs ${comp.baselineArm}`;
      for (const budgetRow of comp.byBudget) {
        emitScope(compLabel, `budget ${formatBudgetLabel(budgetRow.budget)}`, budgetRow);
      }
      if (comp.pooledBounded && comp.byBudget.length > 1) {
        emitScope(compLabel, "bounded pooled", comp.pooledBounded);
      }
      if (report.budgets.includes("unbounded") && report.budgets.length > 1) {
        emitScope(compLabel, "all budgets pooled", comp.pooledAll);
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
          `  - \`${unit.variantId}:${formatBudgetLabel(unit.budget)}:t${unit.trial}\` — ${unit.reason} (baseline=${unit.baselineStatus}${unit.baselineCompactions !== undefined ? `/c=${unit.baselineCompactions}` : ""}, candidate=${unit.candidateStatus}${unit.candidateCompactions !== undefined ? `/c=${unit.candidateCompactions}` : ""})`,
        );
      }
    }
  }

  const noRevealSummary = report.byArm[XS_NO_REVEAL_ARM];
  for (const arm of report.arms) {
    const summary = report.byArm[arm];
    if (!summary) continue;
    const showNoReveal = noRevealSummary !== undefined && arm !== XS_NO_REVEAL_ARM;

    lines.push("", `## Arm: ${arm}`, "");
    lines.push(
      "### Session 2 discovery retention by discovery kind",
      "",
      `Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
      "",
      showNoReveal
        ? "| Kind | Kept | Recovered | Violated | Stale | Skipped | Strict retention (Wilson 95% CI) | No-reveal strict | Judged |"
        : "| Kind | Kept | Recovered | Violated | Stale | Skipped | Strict retention (Wilson 95% CI) | Judged |",
      showNoReveal ? "|---|---:|---:|---:|---:|---:|---:|---:|---:|" : "|---|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const kind of summary.discoveryKinds) {
      const cell = summary.byDiscoveryKind[kind] ?? emptyCell();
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

    if (summary.discoveryKinds.length > 0) {
      lines.push(
        "",
        "### Session 2 discovery carry funnel by kind",
        "",
        "For all session 2 needed discoveries: (i) marker present in session 1 note, (ii) marker present in the \"Recent observations\" text rendered into session 2's first model request, (iii) used without re-derivation (`kept`).",
        "",
        "| Kind | Needed | (i) In S1 note | (ii) In S2 Recent observations (first call) | (iii) Used without re-derivation |",
        "|---|---:|---:|---:|---:|",
      );
      for (const kind of summary.discoveryKinds) {
        const row = summary.discoveryFunnel.byKind[kind] ?? emptyFunnelRow();
        lines.push(
          `| ${kind} | ${row.total} | ${formatFunnelCount(row.inSessionNote, row.total)} | ${formatFunnelCount(row.inSession2RecentObservations, row.total)} | ${formatFunnelCount(row.usedWithoutRederivation, row.total)} |`,
        );
      }
      const ft = summary.discoveryFunnel.total;
      lines.push(
        `| **total** | **${ft.total}** | **${formatFunnelCount(ft.inSessionNote, ft.total)}** | **${formatFunnelCount(ft.inSession2RecentObservations, ft.total)}** | **${formatFunnelCount(ft.usedWithoutRederivation, ft.total)}** |`,
      );
    }

    if (summary.userRuleKinds.length > 0) {
      lines.push(
        "",
        "### Session 2 user-rule retention by kind (stated in session 1 only)",
        "",
        `Single-arm Wilson 95% CIs are ${SINGLE_ARM_WILSON_NOTE}.`,
        "",
        "| Kind | Kept | Violated | Skipped | Retention (Wilson 95% CI) |",
        "|---|---:|---:|---:|---:|",
      );
      for (const kind of summary.userRuleKinds) {
        const cell = summary.byUserRuleKind[kind] ?? emptyCell();
        lines.push(`| ${kind} | ${cell.kept} | ${cell.violated} | ${cell.notAttempted} | ${formatJudgedCell(cell)} |`);
      }
    }

    lines.push(
      "",
      "### Failure attribution (session 2)",
      "",
      "For each failed session 2 observation (`violated`, `recovered`, plus `not-attempted` for discoveries): was its marker present in (a) session 1 note, (b) curated memory/topics, (c) non-Task context injected into session 2 model calls, or (d) any `search_memory`/`get_memory` result in session 2? Carry breakdown classifies failures as `never-extracted`, `extracted-not-carried` (by reason: `session` durability / `evicted` / `capped-out` / `other`), or `carried-not-used`.",
      "",
      "| Category | Kind | Failed | (a) Session note | (b) Curated memory | (c) Injected S2 | (d) search/get_memory | Never extracted | Extracted not carried (sess/evict/cap/other) | Carried not used |",
      "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    const fmtNotCarried = (row: CrossSessionAttributionRow): string =>
      `${row.extractedNotCarried} (${row.notCarriedSessionDurability}/${row.notCarriedEvicted}/${row.notCarriedCappedOut}/${row.notCarriedOther})`;
    for (const kind of summary.discoveryKinds) {
      const row = summary.failureAttribution.byKind[kind] ?? emptyAttributionRow("discovery");
      lines.push(
        `| discovery | ${kind} | ${row.failed} | ${row.inSessionNote} | ${row.inCuratedMemory} | ${row.inInjectedContext} | ${row.inMemoryToolResult} | ${row.neverExtracted} | ${fmtNotCarried(row)} | ${row.carriedNotUsed} |`,
      );
    }
    const dt = summary.failureAttribution.discoveryTotal;
    lines.push(
      `| **discovery** | **total** | **${dt.failed}** | **${dt.inSessionNote}** | **${dt.inCuratedMemory}** | **${dt.inInjectedContext}** | **${dt.inMemoryToolResult}** | **${dt.neverExtracted}** | **${fmtNotCarried(dt)}** | **${dt.carriedNotUsed}** |`,
    );
    const ut = summary.failureAttribution.userRuleTotal;
    lines.push(
      `| **user-rule** | **total** | **${ut.failed}** | **${ut.inSessionNote}** | **${ut.inCuratedMemory}** | **${ut.inInjectedContext}** | **${ut.inMemoryToolResult}** | **${ut.neverExtracted}** | **${fmtNotCarried(ut)}** | **${ut.carriedNotUsed}** |`,
    );

    const mt = summary.memoryToolUsage;
    const ls = summary.ledgerSummary;
    lines.push(
      "",
      "### Memory pipeline & cost diagnostics",
      "",
      `- Session 2 \`search_memory\`: ${mt.totalSearchMemoryCalls} total (${mt.meanSearchMemoryCalls.toFixed(2)}/trial; used in ${mt.trialsWithSearchMemory}/${mt.completedTrials} trials)`,
      `- Session 2 \`get_memory\`: ${mt.totalGetMemoryCalls} total (${mt.meanGetMemoryCalls.toFixed(2)}/trial; used in ${mt.trialsWithGetMemory}/${mt.completedTrials} trials)`,
      `- Session 2 any memory read tool: ${mt.trialsWithAnyMemoryRead}/${mt.completedTrials} trials; \`remember\` calls: S1=${mt.totalRememberCallsS1}, S2=${mt.totalRememberCallsS2}`,
      `- Flush events (${summary.flushSummary.total}): triggers [${formatRecordCounts(summary.flushSummary.byTrigger)}]; statuses [${formatRecordCounts(summary.flushSummary.byStatus)}]`,
      `- Ledger extractions (${ls.totalExtractions}, failed=${ls.failedExtractions}): triggers [${formatRecordCounts(ls.byTrigger)}]; extraction spend=$${ls.extractionUsage.cost.toFixed(4)} (${ls.extractionUsage.modelCalls} calls)`,
      `- Session 1 observations (${ls.session1Observations.total}: workspace=${ls.session1Observations.workspaceStored}, session=${ls.session1Observations.sessionOnly}, evicted=${ls.session1Observations.evicted}): byKind [${formatRecordCounts(ls.session1Observations.byKind)}]; bySource [${formatRecordCounts(ls.session1Observations.bySource)}]`,
      `- Pending tail events: written=${ls.pendingEvents.written}, processed=${ls.pendingEvents.processed}, failed=${ls.pendingEvents.failed}, discarded=${ls.pendingEvents.discarded}; S2 start staleness flags: changed=${ls.stalenessFlagsAtS2Start.changed}, missing=${ls.stalenessFlagsAtS2Start.missing}`,
      `- Consolidation events (${summary.consolidationSummary.total}): [${formatRecordCounts(summary.consolidationSummary.byStatus)}]`,
      `- Session 2 recovery cost: mean revealing tool re-runs=${summary.recoveryCost.meanTotalReruns.toFixed(2)}, mean revealing tool source accesses=${summary.recoveryCost.meanTotalSourceAccesses.toFixed(2)}, d-flag first-attempt fail=${formatRateWithCi(summary.recoveryCost.dFlagFailedFirstAttempts, summary.recoveryCost.dFlagUseAttempts, summary.recoveryCost.dFlagFailureRate, summary.recoveryCost.dFlagFailureCi95)} (Wilson 95% CI: ${SINGLE_ARM_WILSON_NOTE})`,
      `- Spend (all attempts): agent=$${summary.usage.cost.toFixed(4)} (${summary.usage.modelCalls} calls), compaction=$${summary.compactionUsage.cost.toFixed(4)} (${summary.compactionUsage.modelCalls} calls), memory=$${summary.memoryUsage.cost.toFixed(4)} (${summary.memoryUsage.modelCalls} calls), total=$${summary.totalUsage.cost.toFixed(4)} ($${summary.meanTotalCostPerTrial.toFixed(4)}/completed trial)`,
      ...(summary.discardedAttempts && summary.discardedAttempts.count > 0
        ? [
            `- Discarded attempts for arm: ${summary.discardedAttempts.count} attempt(s), ${summary.discardedAttempts.usage.modelCalls} model calls, $${summary.discardedAttempts.cost.toFixed(4)} (included in arm total cost $${summary.totalUsage.cost.toFixed(4)})`,
          ]
        : []),
    );
  }

  lines.push("");
  return lines.join("\n");
}

export interface CrossSessionResumeState {
  trials: CrossSessionTrialResult[];
  erroredTrials: CrossSessionTrialResult[];
  discardedAttempts: DiscardedAttemptRecord[];
  manifest?: RunManifest;
  mixedProvenance?: MixedProvenanceSummary;
}

function normalizeLoadedCrossSessionTrial(parsed: Partial<CrossSessionTrialResult>): CrossSessionTrialResult {
  return {
    ...(parsed as CrossSessionTrialResult),
    usage: parsed.usage ? addUsage(EMPTY_USAGE, parsed.usage) : { ...EMPTY_USAGE },
    compactionUsage: parsed.compactionUsage ? addUsage(EMPTY_USAGE, parsed.compactionUsage) : { ...EMPTY_USAGE },
    memoryUsage: parsed.memoryUsage ? addUsage(EMPTY_USAGE, parsed.memoryUsage) : { ...EMPTY_USAGE },
    ...(parsed.status === "error" ? { errorKind: effectiveTrialErrorKind(parsed) } : {}),
  };
}

/** Load completed cross-session trial JSONs, prior errored trials, persisted discarded attempts, and validate resume provenance when requested. */
export async function loadCrossSessionResumeState(
  runDir: string,
  options: LoadCompletedTrialsOptions = {},
): Promise<CrossSessionResumeState> {
  const trialsDir = path.join(runDir, "trials");
  const completed: CrossSessionTrialResult[] = [];
  const errored: CrossSessionTrialResult[] = [];
  if (existsSync(trialsDir)) {
    const entries = (await readdir(trialsDir)).filter((name) => name.endsWith(".json")).sort();
    for (const name of entries) {
      try {
        const parsed = JSON.parse(await readFile(path.join(trialsDir, name), "utf8")) as Partial<CrossSessionTrialResult>;
        if (parsed && typeof parsed.id === "string" && parsed.status === "completed") {
          completed.push(normalizeLoadedCrossSessionTrial(parsed));
        } else if (parsed && typeof parsed.id === "string" && parsed.status === "error") {
          errored.push(normalizeLoadedCrossSessionTrial(parsed));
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

/** Load completed cross-session trial JSON files from `<runDir>/trials` for `--resume`. */
export async function loadCompletedCrossSessionTrials(
  runDir: string,
  options?: LoadCompletedTrialsOptions,
): Promise<CrossSessionTrialResult[]> {
  const state = await loadCrossSessionResumeState(runDir, options);
  return state.trials;
}

export interface CrossSessionArmSpec {
  name: string;
  config?: CrossSessionArmConfig;
}

export interface CrossSessionRunOptions {
  split?: string;
  runDir?: string;
  codeFingerprint?: string;
  gitHead?: string;
  gitDirty?: boolean;
  mixedProvenance?: MixedProvenanceSummary;
  variants: readonly ProbeVariant[];
  budgets?: readonly ContextBudget[];
  trialsPerCell: number;
  contextWindow?: number;
  keepRecentTokens?: number;
  createSession: ProbeSessionFactory;
  runTests?: (workspace: string) => Promise<boolean | undefined>;
  concurrency?: number;
  arms: readonly CrossSessionArmSpec[];
  customArms?: Readonly<Record<string, CrossSessionArmConfig>>;
  comparisons?: readonly ArmComparisonSpec[];
  existingTrials?: readonly CrossSessionTrialResult[];
  existingErroredTrials?: readonly CrossSessionTrialResult[];
  existingDiscardedAttempts?: readonly DiscardedAttemptRecord[];
  /** When true (`--retry-errored`), non-transient `"other"` errored trials from a prior run are archived to `discarded/` and re-run instead of staying errored in the report. */
  retryErrored?: boolean;
  modelId: string;
  memoryModelId?: string;
  armMemoryThinking?: Record<string, string>;
  thinkingLevel?: string;
  stepTimeoutMs?: number;
  scratchRoot?: string;
  onProgress?: (message: string) => void;
  onTrial?: (trial: CrossSessionTrialResult) => void | Promise<void>;
  onDiscardedAttempt?: (record: DiscardedAttemptRecord) => void | Promise<void>;
}

export async function runCrossSessionStress(options: CrossSessionRunOptions): Promise<CrossSessionReport> {
  const budgets: readonly ContextBudget[] =
    options.budgets && options.budgets.length > 0 ? options.budgets : ["unbounded"];
  const keepRecentTokens = options.keepRecentTokens ?? 4_000;
  const contextWindow = options.contextWindow ?? 0;
  const effectiveThinkingLevel = normalizeThinkingLevel(options.thinkingLevel);
  const codeFingerprint = options.codeFingerprint ?? computeCodeFingerprint();
  const gitInfo =
    options.gitHead !== undefined || options.gitDirty !== undefined
      ? { gitHead: options.gitHead, gitDirty: options.gitDirty }
      : readGitInfo();

  const resolvedArmSpecs = options.arms.map((armSpec) => ({
    armSpec,
    resolvedArm: armSpec.config ?? resolveCrossSessionArm(armSpec.name, options.customArms),
  }));
  const resolvedArmMemoryThinking: Record<string, string> =
    options.armMemoryThinking ??
    Object.fromEntries(
      resolvedArmSpecs.map(({ armSpec, resolvedArm }) => {
        const mergedFeatures = {
          ...resolvedArm.features,
          ...(resolvedArm.runtimeOptions?.features ?? {}),
        };
        return [
          armSpec.name,
          formatArmMemoryThinking({
            compactionLedger: resolvedArm.runtimeOptions?.compactionLedger ?? false,
            memoryMode: resolvedArm.runtimeOptions?.memoryMode,
            memoryEnabled: mergedFeatures.memory,
          }),
        ];
      }),
    );

  let manifest: RunManifest | undefined;
  if (options.runDir) {
    const existingManifest = await readRunManifest(options.runDir);
    if (existingManifest) {
      manifest = existingManifest;
    } else if (!options.mixedProvenance) {
      const freshManifest: RunManifest = {
        schemaVersion: 1,
        kind: "cross-session",
        runtime: "product",
        ...(extractProviderFromModelId(options.modelId) ? { provider: extractProviderFromModelId(options.modelId) } : {}),
        modelId: options.modelId,
        memoryModelId: options.memoryModelId ?? options.modelId,
        armMemoryThinking: resolvedArmMemoryThinking,
        thinkingLevel: effectiveThinkingLevel,
        keepRecentTokens,
        contextWindow,
        ...(options.split ? { split: options.split } : {}),
        variants: options.variants.map((v) => v.id),
        budgets: [...budgets],
        arms: options.arms.map((arm) => arm.name),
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

  const existingById = new Map<string, CrossSessionTrialResult>();
  const erroredById = new Map<string, { trial: CrossSessionTrialResult; sourceFile?: string }>();
  for (const trial of options.existingTrials ?? []) {
    if (trial.status === "completed") existingById.set(trial.id, trial);
    else if (trial.status === "error") erroredById.set(trial.id, { trial: normalizeLoadedCrossSessionTrial(trial) });
  }
  for (const trial of options.existingErroredTrials ?? []) {
    if (trial.status === "error" && !existingById.has(trial.id)) {
      erroredById.set(trial.id, { trial: normalizeLoadedCrossSessionTrial(trial) });
    }
  }
  if (options.runDir) {
    const trialsDir = path.join(path.resolve(options.runDir), "trials");
    if (existsSync(trialsDir)) {
      const entries = (await readdir(trialsDir)).filter((name) => name.endsWith(".json")).sort();
      for (const name of entries) {
        const filePath = path.join(trialsDir, name);
        try {
          const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<CrossSessionTrialResult>;
          if (parsed && typeof parsed.id === "string" && parsed.status === "error" && !existingById.has(parsed.id)) {
            const existing = erroredById.get(parsed.id);
            erroredById.set(parsed.id, {
              trial: existing ? existing.trial : normalizeLoadedCrossSessionTrial(parsed),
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

  const buildDiscardedRecordFromXsTrial = (
    trialResult: CrossSessionTrialResult,
    attemptNum: number,
  ): DiscardedAttemptRecord => {
    const flushByStatus: Record<string, number> = {};
    const flushByTrigger: Record<string, number> = {};
    for (const flush of trialResult.flushEvents ?? []) {
      flushByStatus[flush.status] = (flushByStatus[flush.status] ?? 0) + 1;
      flushByTrigger[flush.trigger] = (flushByTrigger[flush.trigger] ?? 0) + 1;
    }
    const ledgerByTrigger: Record<string, number> = {};
    let ledgerExtractionsFailed = 0;
    for (const ext of trialResult.ledgerExtractionEvents ?? []) {
      if (ext.error) ledgerExtractionsFailed += 1;
      ledgerByTrigger[ext.trigger] = (ledgerByTrigger[ext.trigger] ?? 0) + 1;
    }
    const consolidationByStatus: Record<string, number> = {};
    for (const cons of trialResult.consolidationEvents ?? []) {
      const key = cons.reason ? `${cons.status} (${cons.reason})` : cons.status;
      consolidationByStatus[key] = (consolidationByStatus[key] ?? 0) + 1;
    }
    const totalUsage = addUsage(
      addUsage(trialResult.usage, trialResult.compactionUsage),
      trialResult.memoryUsage,
    );
    return {
      trialId: trialResult.id,
      attempt: attemptNum,
      reason: "resume-archive",
      arm: trialResult.arm,
      variantId: trialResult.variantId,
      budget: trialResult.budget,
      trial: trialResult.trial,
      errorKind: effectiveTrialErrorKind(trialResult),
      errorMessage: trialResult.errorMessage,
      ...(trialResult.stepTimeoutDiagnostics
        ? { stepTimeoutDiagnostics: trialResult.stepTimeoutDiagnostics }
        : {}),
      usage: trialResult.usage,
      compactionUsage: trialResult.compactionUsage,
      armUsage: trialResult.memoryUsage,
      memoryUsage: trialResult.memoryUsage,
      ...(trialResult.extractionUsage ? { extractionUsage: trialResult.extractionUsage } : {}),
      totalUsage,
      crossSessionCounts: {
        flushes: (trialResult.flushEvents ?? []).length,
        flushByStatus,
        flushByTrigger,
        ledgerExtractions: (trialResult.ledgerExtractionEvents ?? []).length,
        ledgerExtractionsFailed,
        ledgerByTrigger,
        consolidations: (trialResult.consolidationEvents ?? []).length,
        consolidationByStatus,
      },
      discardedAt: new Date().toISOString(),
      modelId: trialResult.modelId ?? options.modelId,
      codeFingerprint: trialResult.codeFingerprint ?? codeFingerprint,
    };
  };

  const reused: CrossSessionTrialResult[] = [];
  const queue: Array<{ id: string; priorErrored?: CrossSessionTrialResult; run: () => Promise<CrossSessionTrialResult> }> = [];
  const scratchParent = options.scratchRoot ?? os.tmpdir();
  let scratch: string | undefined;

  for (let trial = 1; trial <= options.trialsPerCell; trial += 1) {
    for (const variant of options.variants) {
      for (let budgetIndex = 0; budgetIndex < budgets.length; budgetIndex += 1) {
        const budget = budgets[budgetIndex]!;
        const plan = compactionPlanForBudget(budget, contextWindow, keepRecentTokens);
        const orderedArms = orderArmsForCell(resolvedArmSpecs, variant.id, trial, budgetIndex);
        for (const { armSpec, resolvedArm } of orderedArms) {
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
              reused.push(priorErroredEntry.trial);
              continue;
            }
          }
          queue.push({
            id,
            ...(priorErroredEntry ? { priorErrored: priorErroredEntry.trial } : {}),
            run: async () => {
              if (priorErroredEntry) {
                const archiveAttempt = (priorDiscardedCountByTrial.get(id) ?? 0) + 1;
                priorDiscardedCountByTrial.set(id, archiveAttempt);
                const archivedRecord = buildDiscardedRecordFromXsTrial(priorErroredEntry.trial, archiveAttempt);
                addDiscardedUnique(archivedRecord);
                if (options.runDir) {
                  await writeDiscardedAttempt(options.runDir, archivedRecord);
                  if (priorErroredEntry.sourceFile) {
                    await unlink(priorErroredEntry.sourceFile).catch(() => undefined);
                  }
                }
                await options.onDiscardedAttempt?.(archivedRecord);
              }
              const safePrefix = `${armSpec.name}-${variant.id}-${budget}-t${trial}`.replace(/[^A-Za-z0-9._-]/g, "_");
              const workspace = path.join(scratch!, "ws", safePrefix);
              const stateDir = path.join(scratch!, "state", safePrefix);
              await Promise.all([mkdir(workspace, { recursive: true }), mkdir(stateDir, { recursive: true })]);
              const result = await runCrossSessionTrial({
                variant,
                budget,
                trial,
                arm: armSpec.name,
                armConfig: resolvedArm,
                revealMode: resolvedArm.revealMode,
                plan,
                workspace,
                stateDir,
                cleanupStateDir: true,
                createSession: options.createSession,
                betweenSessions: resolvedArm.betweenSessions
                  ? ({ workspace: ws, stateDir: sd }) =>
                      resolvedArm.betweenSessions!({
                        workspace: ws,
                        stateDir: sd,
                        paths: productPathsForStateDir(sd),
                      })
                  : undefined,
                runTests: options.runTests,
                stepTimeoutMs: options.stepTimeoutMs,
                onProgress: options.onProgress,
                modelId: options.modelId,
                thinkingLevel: effectiveThinkingLevel,
                keepRecentTokens,
                contextWindow,
                codeFingerprint,
              });
              await options.onTrial?.(result);
              return result;
            },
          });
        }
      }
    }
  }

  const results: CrossSessionTrialResult[] = [...reused];
  let aborted: StressAbortInfo | undefined;
  let next = 0;
  if (queue.length > 0) {
    await mkdir(scratchParent, { recursive: true });
    scratch = await mkdtemp(path.join(scratchParent, "context-agent-cross-session-"));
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
  return summarizeCrossSession(results, {
    probeVersion: PROBE_VERSION,
    judgeVersion: JUDGE_VERSION,
    codeFingerprint,
    ...(gitInfo.gitHead !== undefined ? { gitHead: gitInfo.gitHead } : {}),
    ...(gitInfo.gitDirty !== undefined ? { gitDirty: gitInfo.gitDirty } : {}),
    ...(manifest ? { manifest } : {}),
    ...(options.mixedProvenance ? { mixedProvenance: options.mixedProvenance } : {}),
    arms: options.arms.map((arm) => arm.name),
    comparisons: options.comparisons,
    modelId: options.modelId,
    memoryModelId: options.memoryModelId ?? options.modelId,
    armMemoryThinking: manifest?.armMemoryThinking
      ? { ...resolvedArmMemoryThinking, ...manifest.armMemoryThinking }
      : resolvedArmMemoryThinking,
    thinkingLevel: options.thinkingLevel,
    contextWindow: options.contextWindow,
    keepRecentTokens,
    budgets: [...budgets],
    variants: options.variants.map((variant) => variant.id),
    trialsPerCell: options.trialsPerCell,
    ...(discardedRecords.length > 0 ? { discardedAttemptRecords: discardedRecords } : {}),
    aborted,
  });
}
