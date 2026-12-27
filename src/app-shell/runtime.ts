import type { Api, Model } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { DelegatedRole } from "../agent-runtime/contracts.js";
import { createLocalRunMeasurement } from "../agent-runtime/local-measurement.js";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import {
  COMPACTION_LEDGER_TIMEOUT_MS,
  createPiRunSessionFactory,
  resolveCompactionLedgerMaxTokens,
  resolveRuntimeRetrySettings,
  type RuntimeRetryOptions,
} from "../agent-runtime/pi-session-factory.js";
import { RoleModelController } from "../agent-runtime/role-models.js";
import { createLocalEvidenceVerifier, RunManager } from "../agent-runtime/run-manager.js";
import type { ContextPacket } from "../context-engine/context-packet.js";
import {
  DEFAULT_LEDGER_MAX_TOKENS,
  MIN_LEDGER_USABLE_CONTEXT_TOKENS,
} from "../context-engine/compaction/ledger.js";
import {
  createLedgerExtension,
  DEFAULT_PENDING_DRAIN_BUDGET_MS,
  drainPendingExtractions,
  type LedgerCompletionDriver,
  type LedgerExtractionRecord,
} from "../context-engine/compaction/ledger-extension.js";
import type {
  GrepFallthroughRecord,
  RecallOutputRecord,
} from "../context-engine/compaction/output-recall.js";
import { DEFAULT_USER_INSTRUCTIONS_MAX_CHARS } from "../context-engine/compaction/span-serializer.js";
import { createProductContextExtension } from "../context-engine/pi-context-extension.js";
import {
  OPENAI_CODEX_MODELS,
  type EvaluationModelConfiguration,
  type EvaluationVariant,
} from "../evaluation/config.js";
import { featuresForVariant, productFeatures, type EvaluationFeatures } from "../evaluation/features.js";
import type { ConsolidationOutcome } from "../memory/consolidate.js";
import { createFlushExtension, type FlushEvent } from "../memory/flush-extension.js";
import { drain, track, waitWithin } from "./runtime-work.js";
import {
  isMemoryModelUnavailableError,
  MemoryModelResolver,
} from "../memory/memory-model.js";
import {
  LEDGER_EXTRACTION_RETRY,
  MemoryRunner,
  type MemoryModelBinding,
} from "../memory/memory-runner.js";
import { MemoryStore } from "../memory/memory-store.js";
import { createMemoryTools } from "../memory/memory-tools.js";
import { createUserRulesExtension, type UserRulesEvent } from "../memory/user-rules-extension.js";
import { DEFAULT_DREAM_CONFIG, dreamMemory, type DreamOutcome } from "../memory/dream.js";
import { TranscriptStore } from "../memory/transcripts.js";
import {
  WorkspaceObservationStore,
  type CarryPolicy,
  type PendingExtractionEvent,
  type RecentObservationsRenderResult,
} from "../memory/observation-store.js";
import { redactSecrets, redactValueDeep } from "../memory/redaction.js";
import { NodeSqliteStore } from "../memory/sqlite.js";
import { EventLog } from "../observability/event-log.js";
import { DelegationScheduler } from "../orchestration/delegation-scheduler.js";
import { createDelegationTools, type DelegationBudgetSnapshot } from "../orchestration/delegation-tools.js";
import { ExecutionLease } from "../orchestration/execution-lease.js";
import { createTaskLifecycleExtension } from "../orchestration/task-lifecycle-extension.js";
import { WorktreeManager } from "../orchestration/worktree-manager.js";
import { BubblewrapSandbox, probeBubblewrap } from "../sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../sandbox/sandbox-tools.js";
import { createGuardedToolDefinitions, type SafetyMode } from "../tool-policy/guarded-tools.js";
import { DEFAULT_MAX_DELEGATIONS_PER_TASK, formatModelSpec, loadProductConfig, type ModelSpec } from "./config.js";
import { ensureProductDirectories } from "./directories.js";
import { resolveProductPaths, type ProductPaths } from "./paths.js";
import { createProductExtension, rememberEvent, type ProductDiagnostic, type ProductUiState } from "./product-extension.js";
import { BASE_SYSTEM_PROMPT, ORCHESTRATION_SKILL_PROMPT, productResourceOptions } from "./resources.js";
import { consolidateWorkspace } from "./memory-maintenance.js";
import { initialSessionModel, selectPlanner } from "./planner-model.js";
import { createProjectTrustExtension } from "./project-trust.js";
import { TrustStore } from "./trust.js";

const CONSOLIDATION_TIMEOUT_MS = 120_000;
const SHUTDOWN_WORK_TIMEOUT_MS = 20_000;
const SHUTDOWN_SETTLE_TIMEOUT_MS = 2_000;
const EVENT_LOG_FLUSH_TIMEOUT_MS = 2_000;
export { COMPACTION_LEDGER_TIMEOUT_MS };

export type ProductMemoryMode = "ledger" | "legacy-flush" | "dream";

export interface ProductLedgerOptions {
  /** Un-extracted transcript character threshold for idle background extraction. Default 40,000. */
  incrementalThresholdChars?: number;
  /** Hard timeout in milliseconds for extraction calls. Default 60,000. */
  timeoutMs?: number;
  /** Hard timeout in milliseconds for shutdown extraction before writing a pending file. Default 15,000. */
  shutdownTimeoutMs?: number;
  /** Total wall-clock budget in milliseconds for draining pending tail files at session start. Default 10,000. */
  pendingDrainTimeoutMs?: number;
  /** Token cap for the "Recent observations" ambient envelope section. Default 800. */
  recentObservationsMaxTokens?: number;
  /** Hard entry-count cap for the "Recent observations" ambient envelope section. Default 20. */
  recentObservationsMaxEntries?: number;
  /** Cross-session carry policy for "Recent observations". Product default in ledger mode: `"workspace-only"`. */
  carryPolicy?: CarryPolicy;
  /** Number of most recent prior sessions whose environment observations carry under `"recent-sessions"` / `"recent-sessions-v2"`. Default 3. */
  recentSessionsLimit?: number;
  /** Maximum age in days for carried session-labelled observations under `"recent-sessions"` / `"recent-sessions-v2"`. Default 14. */
  recentMaxAgeDays?: number;
}

export interface ProductRuntimeObserver {
  onFlush?: (event: FlushEvent) => void;
  onUserRules?: (event: UserRulesEvent) => void;
  onConsolidation?: (outcome: ConsolidationOutcome) => void;
  onDream?: (outcome: DreamOutcome) => void;
  onContextPacket?: (packet: ContextPacket) => void;
  onLedgerExtraction?: (record: LedgerExtractionRecord) => void;
  onRecallOutput?: (record: RecallOutputRecord) => void;
  onGrepFallthrough?: (record: GrepFallthroughRecord) => void;
  onMemoryModelCall?: (event: { kind: "flush" | "ledger_extraction"; phase: "start" | "end" }) => void;
  onPendingEvent?: (event: PendingExtractionEvent) => void;
  onRecentObservations?: (snapshot: RecentObservationsRenderResult) => void;
}

export interface CreateProductRuntimeOptions {
  cwd?: string;
  continueRecent?: boolean;
  persistent?: boolean;
  paths?: ProductPaths;
  signal?: AbortSignal;
  debug?: boolean;
  headless?: boolean;
  /**
   * Execution safety boundary:
   * - `"bwrap"`: Linux bubblewrap mount + network namespace sandbox with `.git/hooks` write-deny.
   * - `"external-isolated"`: externally managed container boundary (Harbor / Terminal-Bench).
   * - `"guarded"`: host policy fallback without OS namespace isolation.
   *
   * When omitted, automatically selects `"bwrap"` if supported on this Linux host, else `"guarded"`.
   */
  safetyMode?: SafetyMode;
  sandbox?: { networkEnabled?: boolean; bwrapExecutable?: string };
  model?: Required<ModelSpec>;
  thinkingLevel?: ThinkingLevel;
  orchestrator?: { executor?: ModelSpec; research?: ModelSpec; maxDelegationsPerTask?: number };
  evaluation?: {
    variant: Exclude<EvaluationVariant, "pi-baseline">;
    seed: number;
    models?: EvaluationModelConfiguration;
  };
  /**
   * Explicit feature override for controlled evaluations (for example disabling delegation while
   * keeping real product memory active). When omitted, features derive from `evaluation.variant`
   * or product defaults.
   */
  features?: Partial<EvaluationFeatures>;
  /**
   * Cross-boundary memory extraction and carry-over mode when `features.memory` is enabled.
   * Default `"legacy-flush"` (free-form flush path). Set `"ledger"` to opt into the observation
   * ledger v2 + workspace observation store + "Recent observations" pipeline (e.g. `xs-carry`).
   *
   * `"dream"` keeps the flush path and adds the layers around it: transcript search tools, notes the
   * model takes itself, a digest of recent unmerged notes, and a background dreaming pass. It is
   * opt-in until a multi-session evaluation shows a gain; `/memory dream` works in every mode.
   */
  memoryMode?: ProductMemoryMode;
  /**
   * Give the rules saved in `RULES.md` to the agent with instruction authority. Needs
   * `features.memory`. Default `true` for normal sessions and `false` when `evaluation` is set.
   */
  userRules?: boolean;
  /**
   * Also let the memory model pick standing rules out of what the user types. Needs `userRules`.
   * Default `false`: in ADR-0038's check it kept saving some one-off requirements as rules.
   * No effect with `memoryMode: "ledger"`, which has its own pass over user instructions.
   */
  collectUserRules?: boolean;
  /**
   * Enable the in-session observation ledger v2 + `recall_output` when `memoryMode` is not
   * `"ledger"` (matching the `ledger2` evaluation arm: version 2, compaction-only, no workspace
   * observation store, no incremental extraction, no user-instruction pass, output index +
   * `recall_output` enabled).
   *
   * Default `true` (on) for normal sessions, and `false` (off) when `evaluation` is set without an
   * explicit `compactionLedger` override. Pass `false` (or `--no-compaction-ledger` in the CLI) to
   * turn it off, or `true` (`--compaction-ledger`) to turn it on explicitly. When `features.memory`
   * is enabled and `memoryMode === "ledger"`, the full cross-session ledger extension already
   * provides this capability so a separate in-session ledger is not registered.
   *
   * Turns itself off automatically when:
   * - no usable memory model can be resolved (`MemoryModelResolver` resolves to `"disabled"`,
   *   pausing ledger work until a usable model is selected and logging `memory_disabled` once), or
   * - the active model's usable context window (`contextWindow - reserveTokens` when compaction is
   *   enabled, else `contextWindow`) is below `MIN_LEDGER_USABLE_CONTEXT_TOKENS` (8,000 tokens),
   *   skipping extraction/injection, hiding `recall_output`, and logging `ledger_disabled` once
   *   (re-evaluated on `/model` switches).
   *
   * When `features.memory === false`, this option still governs the in-session compaction ledger
   * without a `memoryStore` (no workspace memory files, observation store, or forget-epoch
   * filtering).
   */
  compactionLedger?: boolean;
  /** Optional tuning overrides for the observation ledger and "Recent observations" section. */
  ledger?: ProductLedgerOptions;
  /** Optional Pi compaction override (for example `{ enabled: false }` for unbounded context). */
  compaction?: { enabled: boolean; reserveTokens?: number; keepRecentTokens?: number };
  /** Optional Pi auto-retry override applied to the orchestrator and delegated role sessions. */
  retry?: RuntimeRetryOptions;
  /** Read-only lifecycle hooks for evaluation harnesses to record memory and context artifacts. */
  observer?: ProductRuntimeObserver;
  modelRuntime?: ModelRuntime;
  memoryModel?: MemoryModelBinding;
}

function resolveDefaultSafetyMode(requested?: SafetyMode, bwrapExecutable?: string): SafetyMode {
  if (requested) return requested;
  // Scripted unit tests running on non-Linux or restricted environments smoothly fall back unless explicit.
  return probeBubblewrap(bwrapExecutable).available ? "bwrap" : "guarded";
}

export async function createProductRuntime(
  options: CreateProductRuntimeOptions = {},
): Promise<AgentSessionRuntime> {
  const cwd = options.cwd ?? process.cwd();
  const paths = options.paths ?? resolveProductPaths();
  await ensureProductDirectories(paths);
  const eventLog = new EventLog({ directory: paths.logsDir, debug: options.debug });
  await eventLog.enforceRetention();

  const safetyMode = resolveDefaultSafetyMode(options.safetyMode, options.sandbox?.bwrapExecutable);
  const baseFeatures: EvaluationFeatures = options.evaluation
    ? featuresForVariant(options.evaluation.variant)
    : productFeatures();
  const runtimeFeatures: EvaluationFeatures = options.features
    ? { ...baseFeatures, ...options.features }
    : baseFeatures;

  const backgroundRuns = new Set<Promise<unknown>>();
  /** Shutdown-critical runs across sessions (flush/ledger extraction); consolidation NEVER enters this set (Finding 19). */
  const shutdownCriticalRuns = new Set<Promise<unknown>>();
  const memoryShutdown = new AbortController();
  const trackBackground = <T>(work: Promise<T>): Promise<T> => track(work, backgroundRuns);

  const modelRuntime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: paths.authFile,
      modelsPath: paths.modelsFile,
      modelsStorePath: paths.modelsStoreFile,
      signal: options.signal,
    }));

  const { main: mainRetrySettings, delegated: delegatedRetrySettings } = resolveRuntimeRetrySettings(options.retry);
  const modelConfig = options.evaluation?.models ?? OPENAI_CODEX_MODELS;
  const loadedConfig = options.evaluation ? undefined : await loadProductConfig(paths.configFile);
  const configured = loadedConfig?.config.orchestrator;
  const maxDelegationsPerTask = options.orchestrator?.maxDelegationsPerTask ??
    (options.evaluation ? undefined : configured?.maxDelegationsPerTask ?? DEFAULT_MAX_DELEGATIONS_PER_TASK);
  const configuredMemory = options.memoryModel ? undefined : configured?.memory;
  const defaultMemoryModel = configuredMemory ?? modelConfig.memory;
  let activeMainModel: Model<Api> | undefined;
  let currentSession: AgentSession | undefined;
  const memoryModelResolver = new MemoryModelResolver({
    modelRuntime,
    explicitMemoryModel: options.memoryModel,
    defaultMemoryModel,
    authFilePath: paths.authFile,
    getMainModel: () => currentSession?.model ?? activeMainModel,
  });

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: effectiveCwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    const settingsManager = SettingsManager.inMemory({
      ...(options.compaction ? { compaction: options.compaction } : {}),
      retry: mainRetrySettings,
    });
    const compactionSettings = settingsManager.getCompactionSettings();
    const runtimeDiagnostics: ProductDiagnostic[] = [];
    const warn = (warning: string, missingCredentials?: ProductDiagnostic["missingCredentials"]): void => {
      const message = redactSecrets(warning).content;
      if (runtimeDiagnostics.some((entry) => entry.type === "warning" && entry.message === message)) return;
      const credentialHint = missingCredentials && {
        role: missingCredentials.role, provider: redactSecrets(missingCredentials.provider).content,
      };
      runtimeDiagnostics.push({ type: "warning", message, missingCredentials: credentialHint });
    };
    loadedConfig?.warnings.forEach(message => warn(message));

    const { model: selectedModel, thinkingLevel } = await selectPlanner(modelRuntime, options, configured?.planner, warn);
    activeMainModel = selectedModel ?? initialSessionModel(modelRuntime, sessionManager, settingsManager);
    currentSession = undefined;

    const memoryMode: ProductMemoryMode = options.memoryMode ?? "legacy-flush";
    const useLedgerMemory = runtimeFeatures.memory && memoryMode === "ledger";
    const useDreamMemory = runtimeFeatures.memory && memoryMode === "dream";
    const useUserRules = runtimeFeatures.memory && (options.userRules ?? !options.evaluation);
    const collectUserRules = useUserRules && options.collectUserRules === true;
    const useInSessionCompactionLedger =
      !useLedgerMemory && (options.compactionLedger ?? !options.evaluation);
    const carryPolicy: CarryPolicy = options.ledger?.carryPolicy ?? "workspace-only";
    let activeContextWindow: number | undefined = activeMainModel?.contextWindow;
    const resolveLedgerMaxTokens = (contextWindow?: number): number => {
      // Once the session exists, its active model is authoritative: an unknown (`undefined` or
      // non-positive) window after a model switch must never fall back to a previous model's window.
      const effectiveWindow =
        contextWindow ?? (currentSession?.model ? currentSession.model.contextWindow : activeContextWindow);
      return resolveCompactionLedgerMaxTokens(effectiveWindow, compactionSettings);
    };
    const maskedDirectories = [paths.configDir, paths.dataDir];
    const maskedFiles = [paths.authFile];

    const mainSandbox =
      safetyMode === "bwrap"
        ? new BubblewrapSandbox({
            projectRoot: effectiveCwd,
            mode: "workspace-write",
            networkEnabled: options.sandbox?.networkEnabled ?? false,
            executable: options.sandbox?.bwrapExecutable,
            maskedDirectories,
            maskedFiles,
          })
        : undefined;

    if (mainSandbox) {
      const probe = mainSandbox.ensureAvailable();
      await eventLog.append({
        category: "policy",
        type: "bwrap_sandbox_active",
        projectId: effectiveCwd,
        sessionId: sessionManager.getSessionId(),
        data: {
          version: probe.version,
          networkEnabled: mainSandbox.networkEnabled,
          hookWriteDeny: true,
        },
      });
    }

    let budget: DelegationBudgetSnapshot | undefined;
    const activeDelegatedRuns = new Map<string, DelegatedRole>();
    const uiState: ProductUiState = {
      get activeRoles() { return new Set(activeDelegatedRuns.values()); },
      recentEvents: [],
      safetyMode,
      networkEnabled: mainSandbox?.networkEnabled,
      sandboxStatus: mainSandbox
        ? `Bubblewrap kernel sandbox active (network=${mainSandbox.networkEnabled ? "enabled" : "unshared"}, .git & existing protected paths read-only)`
        : safetyMode === "external-isolated"
          ? "Harbor task container: externally managed isolation boundary"
          : undefined,
    };

    const memoryStore = new MemoryStore(paths.memoryDir, effectiveCwd);
    await memoryStore.ensureScaffold();
    const observationStore = useLedgerMemory
      ? new WorkspaceObservationStore(memoryStore, {
          onTornTail: (repair) => {
            void eventLog.append({
              category: "memory",
              type: "observation_store_torn_tail_repaired",
              projectId: effectiveCwd,
              sessionId: sessionManager.getSessionId(),
              data: {
                file: repair.file,
                droppedBytes: repair.droppedBytes,
                preview: repair.preview,
              },
            });
          },
        })
      : undefined;
    const transcripts = new TranscriptStore({
      sessionsDir: paths.sessionsDir,
      cwd: effectiveCwd,
      excludeSessionId: sessionManager.getSessionId(),
      forgottenThroughMs: async () => (await memoryStore.readEpochInfo("workspace")).lastForgetMs,
    });

    const evaluationUsesCustomModels =
      Boolean(options.evaluation) &&
      !options.evaluation?.models &&
      Boolean(
        options.orchestrator?.executor ||
          options.orchestrator?.research ||
          (options.model && options.model.provider !== OPENAI_CODEX_MODELS.orchestrator.provider),
      );
    const roleModels = new RoleModelController({
      modelRuntime,
      explicit: { execution: options.orchestrator?.executor, research: options.orchestrator?.research },
      configured: configured && { execution: configured.executor, research: configured.research },
      evaluationModels: options.evaluation && !evaluationUsesCustomModels ? modelConfig : undefined,
      getMainModel: () => currentSession?.model ?? activeMainModel,
      getMainThinkingLevel: () => currentSession?.thinkingLevel ?? options.model?.thinkingLevel ?? options.thinkingLevel,
    });
    // Seed the registry now, but report warnings only once Pi has selected the actual session model.
    await roleModels.sync();
    const syncRoleModels = async (): Promise<void> => {
      const { resolved } = await roleModels.sync();
      if (options.evaluation) return;
      for (const { warning, missingCredentials, provider, role } of Object.values(resolved)) {
        if (warning) warn(warning, missingCredentials ? { provider, role } : undefined);
      }
    };
    const runManager = new RunManager({
      bindings: roleModels.registry,
      cwd: effectiveCwd,
      createSession: createPiRunSessionFactory({
        modelRuntime,
        cwd: effectiveCwd,
        agentDir: paths.configDir,
        safetyMode,
        sandboxNetwork: options.sandbox?.networkEnabled,
        bwrapExecutable: options.sandbox?.bwrapExecutable,
        maskedDirectories,
        maskedFiles,
        memoryStore: runtimeFeatures.memory ? memoryStore : undefined,
        memoryLedgerMode: useLedgerMemory,
        ...(useDreamMemory ? { transcripts } : {}),
        retry: delegatedRetrySettings,
        // Delegates start after runtime initialization. Resolve availability afresh for each execution.
        ...(useInSessionCompactionLedger || useLedgerMemory
          ? {
              compactionLedger: {
                complete: (...args) => ledgerComplete(...args),
                isEnabled: async () => (await memoryModelResolver.resolve()).source !== "disabled",
                resolveMaxSpanChars: () => memoryModelResolver.peek()?.maxSpanChars ?? resolvedMemoryModel.maxSpanChars,
                timeoutMs: options.ledger?.timeoutMs ?? COMPACTION_LEDGER_TIMEOUT_MS,
                memoryStore: runtimeFeatures.memory ? memoryStore : undefined,
                onExtraction: (record) => recordLedgerExtraction(record),
                onRecallOutput: (record) => options.observer?.onRecallOutput?.(record),
                onGrepFallthrough: (record) => options.observer?.onGrepFallthrough?.(record),
              },
            }
          : {}),
      }),
      measurement: createLocalRunMeasurement(effectiveCwd, {
        includeTaskAbsolutePaths: safetyMode === "external-isolated",
      }),
      verifyEvidence: createLocalEvidenceVerifier(effectiveCwd, {
        allowOutsideProject: safetyMode === "external-isolated",
      }),
    });

    const unsubscribeRuns = runManager.subscribe(({ runId, role, state }) => {
      if (state === "starting") activeDelegatedRuns.set(runId, role);
      else if (state === "settled") activeDelegatedRuns.delete(runId);
      else return; // Retrying or cancelling a run does not change its active status.
      uiState.refreshRoles?.();
    });

    const worktrees = new WorktreeManager({
      projectRoot: effectiveCwd,
      worktreesRoot: paths.worktreesDir,
    });
    const scheduler = new DelegationScheduler({
      runManager,
      lease: { directory: paths.leasesDir },
      worktrees,
    });

    const trustStore = new TrustStore(paths.trustFile);
    /** Shutdown-critical work owned by this session (ledger/flush extraction only — never consolidation). */
    const sessionShutdownWork = new Set<Promise<unknown>>();
    const sessionShutdown = new AbortController();
    const sessionSignal = AbortSignal.any([memoryShutdown.signal, sessionShutdown.signal]);
    const trackSessionShutdownWork = <T>(work: Promise<T>): Promise<T> =>
      track(work, sessionShutdownWork, shutdownCriticalRuns, backgroundRuns);

    let sessionActive = true;
    let invalidateContextSources: (() => void) | undefined;
    let invalidateLedgerHydration: (() => void) | undefined;
    let syncLedgerBudget: ((contextWindow?: number) => void) | undefined;
    const safeInvalidate = (): void => {
      if (sessionActive) {
        invalidateContextSources?.();
      }
    };

    const contextExtension = createProductContextExtension({
      projectId: effectiveCwd,
      root: effectiveCwd,
      trusted: () => trustStore.isTrusted(effectiveCwd),
      store: retrievalStore,
      memoryStore,
      observationStore,
      sessionId: sessionManager.getSessionId(),
      contextWindow: selectedModel?.contextWindow,
      includeMemory: runtimeFeatures.memory,
      includeUserRules: useUserRules,
      includeRecentObservations: useLedgerMemory,
      includeRecentNotes: useDreamMemory,
      freezeMemorySnapshot: useLedgerMemory,
      recentObservationsMaxTokens: options.ledger?.recentObservationsMaxTokens,
      recentObservationsMaxEntries: options.ledger?.recentObservationsMaxEntries,
      carryPolicy,
      recentObservationsRecentSessions: options.ledger?.recentSessionsLimit,
      recentObservationsMaxAgeDays: options.ledger?.recentMaxAgeDays,
      state: uiState,
      currentTask: () => uiState,
      registerInvalidate: (fn) => {
        invalidateContextSources = fn;
      },
      onRecentObservations: (snapshot) => {
        options.observer?.onRecentObservations?.(snapshot);
      },
      onPacket: (packet) => {
        options.observer?.onContextPacket?.(packet);
        void eventLog.append({
          category: "packet",
          type: "packet_built",
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
          taskId: packet.taskId,
          data: {
            packetId: packet.id,
            selectedCount: Object.values(packet.sections).flat().length,
            excludedCount: packet.excluded.length,
            tokenEstimate: packet.budget.tokenEstimate,
            tokenBudget: packet.budget.tokenBudget,
          },
        });
      },
    });

    const wantsMemoryWork = runtimeFeatures.memory || useInSessionCompactionLedger;
    let resolvedMemoryModel = await memoryModelResolver.resolve();
    const memoryWorkEnabled = () => (memoryModelResolver.peek() ?? resolvedMemoryModel).source !== "disabled";
    const reportMissingMemoryCredentials = (): void => {
      const { source, unavailableReason } = resolvedMemoryModel;
      if (!wantsMemoryWork || source !== "disabled" || !unavailableReason) return;
      const main = currentSession?.model ?? activeMainModel;
      warn(unavailableReason, main && modelRuntime.getModel(main.provider, main.id)
        ? { provider: main.provider, role: "memory" }
        : undefined);
    };
    if (wantsMemoryWork && resolvedMemoryModel.unavailableReason) {
      const safeReason = redactSecrets(resolvedMemoryModel.unavailableReason).content;
      if (resolvedMemoryModel.source === "explicit") runtimeDiagnostics.push({ type: "error", message: safeReason });
      if (resolvedMemoryModel.source === "disabled") {
        reportMissingMemoryCredentials();
        const disabledEvent = await eventLog.append({
          category: "memory",
          type: "memory_disabled",
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
          status: "disabled",
          data: {
            reason: safeReason,
            defaultMemoryModel: redactSecrets(`${defaultMemoryModel.provider}/${defaultMemoryModel.modelId}`).content,
            ...(activeMainModel
              ? { mainModel: redactSecrets(`${activeMainModel.provider}/${activeMainModel.id}`).content }
              : {}),
            remediation: "Configure credentials for a supported provider or pass --memory-model <provider>/<modelId>[:thinking].",
          },
        });
        uiState.recentEvents.push(disabledEvent);
      }
    }

    const productExtension = createProductExtension({
      projectId: effectiveCwd,
      sessionId: sessionManager.getSessionId(),
      store: retrievalStore,
      memoryStore,
      observationStore,
      eventLog,
      exportsDirectory: `${paths.logsDir}/exports`,
      state: uiState,
      ledgerMode: useLedgerMemory,
      userRules: useUserRules,
      startupNotifications: runtimeDiagnostics,
      getAgentStatus: () => {
        const main = currentSession?.model ?? activeMainModel;
        const taskId = uiState.taskId ?? "adhoc-task";
        return {
          planner: main && { provider: main.provider, modelId: main.id, thinkingLevel: currentSession?.thinkingLevel },
          roles: roleModels.snapshot(),
          memory: memoryModelResolver.peek() ?? resolvedMemoryModel,
          activeRuns: activeDelegatedRuns,
          budget: maxDelegationsPerTask === undefined ? undefined : {
            used: budget?.taskId === taskId ? budget.used : 0,
            limit: maxDelegationsPerTask,
          },
        };
      },
      dream: runtimeFeatures.memory
        ? async (preview) => {
            if ((await memoryModelResolver.resolve()).source === "disabled") {
              throw new Error("Dreaming needs a memory model; configure one or pass --memory-model.");
            }
            return runDream({ force: true, preview });
          }
        : undefined,
      onMemoryChanged: () => {
        safeInvalidate();
      },
      onMemoryForget: () => {
        safeInvalidate();
      },
      onModelSelect: async (model) => {
        activeContextWindow = model?.contextWindow;
        if (model && modelRuntime.getModel(model.provider, model.id)) {
          activeMainModel = model;
        }
        await syncRoleModels();
        resolvedMemoryModel = await memoryModelResolver.resolve();
        reportMissingMemoryCredentials();
        syncLedgerBudget?.(activeContextWindow);
      },
      onSessionShutdown: async () => {
        sessionActive = false;
        invalidateContextSources = undefined;
        unsubscribeRuns();
        activeDelegatedRuns.clear();
        await runManager.cancelAll("session_replaced");
        // Invariant 9: session replacement (/new, /resume, /fork) waits ONLY for shutdown-critical
        // extraction work, never for workspace consolidation, and closes per-session resources.
        await drain(sessionShutdownWork, SHUTDOWN_WORK_TIMEOUT_MS);
        sessionShutdown.abort();
        await drain(sessionShutdownWork, SHUTDOWN_SETTLE_TIMEOUT_MS);
      },
    });

    const reportedUnavailableMemoryModelSessions = new Set<string>();
    const reportedUnavailableFlushSessions = new Set<string>();

    const memoryRunner = new MemoryRunner({
      modelRuntime,
      binding: resolvedMemoryModel.binding,
      resolveBinding: async () => (await memoryModelResolver.resolve()).binding,
      cwd: effectiveCwd,
      agentDir: paths.configDir,
    });

    const completeMaintenance = (systemPrompt: string, userMessage: string) =>
      memoryRunner.complete(systemPrompt, userMessage, memoryShutdown.signal, CONSOLIDATION_TIMEOUT_MS);

    const runDream = async (mode: { force?: boolean; preview?: boolean }): Promise<DreamOutcome> => {
      const outcome = await trackBackground(
        dreamMemory({
          store: memoryStore,
          transcripts,
          projectRoot: effectiveCwd,
          ...mode,
          signal: memoryShutdown.signal,
          config: { maxInputChars: Math.min(DEFAULT_DREAM_CONFIG.maxInputChars, resolvedMemoryModel.maxSpanChars) },
          complete: completeMaintenance,
        }),
      );
      const safe: DreamOutcome =
        "reason" in outcome ? { ...outcome, reason: redactSecrets(outcome.reason).content } : outcome;
      options.observer?.onDream?.(safe);
      await eventLog
        .append({
          category: "memory",
          type: "memory_dream",
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
          data: redactValueDeep(safe) as Record<string, unknown>,
        })
        .catch(() => undefined);
      return safe;
    };

    const ledgerComplete: LedgerCompletionDriver = async (
      systemPrompt,
      userMessage,
      signal,
      timeoutMs,
      driverOptions,
    ) => {
      options.observer?.onMemoryModelCall?.({ kind: "ledger_extraction", phase: "start" });
      try {
        const purpose = driverOptions?.purpose ?? "ledger_extraction";
        let thinkingLevelOverride: ThinkingLevel | undefined;
        if (purpose === "ledger_extraction") {
          const resolved = await memoryModelResolver.resolve();
          // The runner clamps this downward per attempt for models without a `medium` level.
          if (!resolved.thinkingLevelExplicit) thinkingLevelOverride = "medium";
        }
        return await memoryRunner.complete(systemPrompt, userMessage, signal, timeoutMs, {
          retry: LEDGER_EXTRACTION_RETRY,
          ...(thinkingLevelOverride ? { thinkingLevel: thinkingLevelOverride } : {}),
          ...(driverOptions?.onUsage ? { onUsage: driverOptions.onUsage } : {}),
        });
      } finally {
        options.observer?.onMemoryModelCall?.({ kind: "ledger_extraction", phase: "end" });
      }
    };

    const recordLedgerExtraction = (record: LedgerExtractionRecord): void => {
      const safeError = record.error ? redactSecrets(record.error).content : undefined;
      options.observer?.onLedgerExtraction?.(
        safeError !== undefined ? { ...record, error: safeError } : record,
      );
      const currentSessionId = sessionManager.getSessionId();
      const currentBinding = memoryModelResolver.peek()?.binding ?? resolvedMemoryModel.binding;
      if (isMemoryModelUnavailableError(safeError, currentBinding)) {
        memoryModelResolver.invalidate();
        if (reportedUnavailableMemoryModelSessions.has(currentSessionId)) {
          return;
        }
        reportedUnavailableMemoryModelSessions.add(currentSessionId);
      } else if (!safeError) {
        reportedUnavailableMemoryModelSessions.delete(currentSessionId);
      }
      void eventLog.append({
        category: "memory",
        type: safeError ? "ledger_extraction_failed" : "ledger_extraction",
        projectId: effectiveCwd,
        sessionId: currentSessionId,
        status: safeError ? "failed" : "completed",
        durationMs: record.durationMs,
        usage: {
          inputTokens: record.usage.inputTokens,
          outputTokens: record.usage.outputTokens,
          cacheReadTokens: record.usage.cacheReadTokens,
          cacheWriteTokens: record.usage.cacheWriteTokens,
          cost: record.usage.cost,
          modelCalls: record.usage.modelCalls,
        },
        data: {
          trigger: record.trigger ?? "compaction",
          reason: record.reason,
          compactionIndex: record.compactionIndex,
          ...(record.thinkingLevel ? { thinkingLevel: record.thinkingLevel } : {}),
          entriesAdded: record.entriesAdded,
          entriesSuperseded: record.entriesSuperseded,
          entriesEvicted: record.entriesEvicted,
          activeCount: record.activeCount,
          renderedTokenEstimate: record.renderedTokenEstimate,
          ...(record.extractionRetries ? { extractionRetries: record.extractionRetries } : {}),
          ...(record.spansCarriedOver ? { spansCarriedOver: record.spansCarriedOver } : {}),
          ...(record.spansRecoveredViaCarryOver ? { spansRecoveredViaCarryOver: record.spansRecoveredViaCarryOver } : {}),
          ...(record.spansLost ? { spansLost: record.spansLost } : {}),
          ...(safeError ? { error: safeError } : {}),
        },
      });
    };

    const recordPendingEvent = (event: PendingExtractionEvent): void => {
      const safeReason = event.reason ? redactSecrets(event.reason).content : undefined;
      const safeError = event.error ? redactSecrets(event.error).content : undefined;
      const cleanEvent: PendingExtractionEvent = {
        ...event,
        ...(safeReason !== undefined ? { reason: safeReason } : {}),
        ...(safeError !== undefined ? { error: safeError } : {}),
      };
      options.observer?.onPendingEvent?.(cleanEvent);
      void eventLog.append({
        category: "memory",
        type: `ledger_pending_${cleanEvent.action}`,
        projectId: effectiveCwd,
        sessionId: sessionManager.getSessionId(),
        status: cleanEvent.action === "failed" ? "failed" : cleanEvent.action,
        ...(cleanEvent.usage
          ? {
              usage: {
                inputTokens: cleanEvent.usage.inputTokens,
                outputTokens: cleanEvent.usage.outputTokens,
                cacheReadTokens: cleanEvent.usage.cacheReadTokens,
                cacheWriteTokens: cleanEvent.usage.cacheWriteTokens,
                cost: cleanEvent.usage.cost,
                modelCalls: cleanEvent.usage.modelCalls,
              },
            }
          : {}),
        data: {
          pendingId: cleanEvent.pendingId,
          targetSessionId: cleanEvent.sessionId,
          ...(cleanEvent.entriesAdded !== undefined ? { entriesAdded: cleanEvent.entriesAdded } : {}),
          ...(cleanEvent.attempts !== undefined ? { attempts: cleanEvent.attempts } : {}),
          ...(cleanEvent.quarantinePath ? { quarantinePath: cleanEvent.quarantinePath } : {}),
          ...(cleanEvent.action === "quarantined" ? { retryCommand: "/memory retry" } : {}),
          ...(safeReason ? { reason: safeReason } : {}),
          ...(safeError ? { error: safeError } : {}),
        },
      });
    };

    const recordUserRules = (event: UserRulesEvent): void => {
      const safe = redactValueDeep(event) as UserRulesEvent;
      options.observer?.onUserRules?.(safe);
      void eventLog.append({
        category: "memory",
        type: "memory_user_rules",
        projectId: effectiveCwd,
        sessionId: sessionManager.getSessionId(),
        status: safe.status,
        data: { ...safe },
      });
    };

    const recordLedgerDisabled = (event: { reason: string; contextWindow?: number }): void => {
      const effectiveWindow =
        event.contextWindow ?? (currentSession?.model ? currentSession.model.contextWindow : activeContextWindow);
      const usableTokens =
        typeof effectiveWindow === "number" && Number.isFinite(effectiveWindow)
          ? compactionSettings.enabled
            ? effectiveWindow - compactionSettings.reserveTokens
            : effectiveWindow
          : undefined;
      void eventLog.append({
        category: "memory",
        type: "ledger_disabled",
        projectId: effectiveCwd,
        sessionId: sessionManager.getSessionId(),
        status: "skipped",
        data: {
          reason: event.reason,
          ...(effectiveWindow !== undefined ? { contextWindow: effectiveWindow } : {}),
          ...(compactionSettings.enabled ? { reserveTokens: compactionSettings.reserveTokens } : {}),
          ...(usableTokens !== undefined ? { usableTokens } : {}),
          minUsableTokens: MIN_LEDGER_USABLE_CONTEXT_TOKENS,
        },
      });
    };

    const extensionFactories = [
      {
        name: "context-agent-project-trust",
        hidden: true,
        factory: createProjectTrustExtension({
          projectId: effectiveCwd,
          store: trustStore,
          onChanged: safeInvalidate,
          record: async (action, trusted) => {
            rememberEvent(uiState, await eventLog.append({
              category: "policy",
              projectId: effectiveCwd,
              sessionId: sessionManager.getSessionId(),
              type: `trust_${action}`,
              data: { trusted },
            }));
          },
        }),
      },
      {
        name: "context-agent-task-lifecycle",
        hidden: true,
        factory: createTaskLifecycleExtension({
          sessionId: sessionManager.getSessionId(),
          state: uiState,
        }),
      },
      ...(runtimeFeatures.contextPacket === false
        ? []
        : [{ name: "context-agent-envelope", factory: contextExtension, hidden: true }]),
      ...(runtimeFeatures.memory
        ? useLedgerMemory
          ? [
              {
                name: "context-agent-ledger",
                hidden: true,
                factory: createLedgerExtension({
                  version: 2,
                  complete: ledgerComplete,
                  projectRoot: effectiveCwd,
                  resolveMaxSpanChars: () =>
                    memoryModelResolver.peek()?.maxSpanChars ?? resolvedMemoryModel.maxSpanChars,
                  maxTokens: DEFAULT_LEDGER_MAX_TOKENS,
                  isEnabled: memoryWorkEnabled,
                  resolveMaxTokens: resolveLedgerMaxTokens,
                  recentObservationsMaxTokens: options.ledger?.recentObservationsMaxTokens,
                  recentObservationsMaxEntries: options.ledger?.recentObservationsMaxEntries,
                  carryPolicy,
                  recentObservationsRecentSessions: options.ledger?.recentSessionsLimit,
                  recentObservationsMaxAgeDays: options.ledger?.recentMaxAgeDays,
                  includeUserInstructions: true,
                  incremental: true,
                  incrementalThresholdChars: options.ledger?.incrementalThresholdChars,
                  timeoutMs: options.ledger?.timeoutMs,
                  shutdownTimeoutMs: options.ledger?.shutdownTimeoutMs,
                  pendingDrainTimeoutMs: options.ledger?.pendingDrainTimeoutMs,
                  sessionId: sessionManager.getSessionId(),
                  memoryStore,
                  observationStore,
                  track: trackSessionShutdownWork,
                  signal: sessionSignal,
                  onExtraction: recordLedgerExtraction,
                  onRecallOutput: (record) => options.observer?.onRecallOutput?.(record),
                  onGrepFallthrough: (record) => options.observer?.onGrepFallthrough?.(record),
                  onPendingEvent: recordPendingEvent,
                  onDisabled: recordLedgerDisabled,
                  registerInvalidateHydration: (fn) => {
                    invalidateLedgerHydration = fn;
                  },
                  registerSyncBudget: (fn) => {
                    syncLedgerBudget = fn;
                  },
                }),
              },
            ]
          : [
              // Ahead of the flush, whose compaction hook waits for its model call.
              ...(collectUserRules
                ? [
                    {
                      name: "context-agent-user-rules",
                      hidden: true,
                      factory: createUserRulesExtension({
                        store: memoryStore,
                        runner: memoryRunner,
                        sessionId: sessionManager.getSessionId(),
                        resolveMaxChars: () =>
                          memoryModelResolver.peek()?.maxSpanChars ?? resolvedMemoryModel.maxSpanChars,
                        isEnabled: async () => (await memoryModelResolver.resolve()).source !== "disabled",
                        track: trackSessionShutdownWork,
                        signal: sessionSignal,
                        onCompactionRules: safeInvalidate,
                        onEvent: recordUserRules,
                      }),
                    },
                  ]
                : []),
              {
                name: "context-agent-memory-flush",
                hidden: true,
                factory: createFlushExtension({
                  store: memoryStore,
                  runner: memoryRunner,
                  sessionId: sessionManager.getSessionId(),
                  reserveTokens: compactionSettings.reserveTokens,
                  maxSpanChars: resolvedMemoryModel.maxSpanChars,
                  resolveMaxSpanChars: () =>
                    memoryModelResolver.peek()?.maxSpanChars ?? resolvedMemoryModel.maxSpanChars,
                  isEnabled: async () => (await memoryModelResolver.resolve()).source !== "disabled",
                  onModelCall: (phase) => options.observer?.onMemoryModelCall?.({ kind: "flush", phase }),
                  track: trackSessionShutdownWork,
                  signal: sessionSignal,
                  onFlush: (event) => {
                    options.observer?.onFlush?.(event);
                    const currentSessionId = sessionManager.getSessionId();
                    const currentBinding = memoryModelResolver.peek()?.binding ?? resolvedMemoryModel.binding;
                    if (event.status.startsWith("failed:")) {
                      const errDetail = event.status.slice("failed:".length);
                      if (isMemoryModelUnavailableError(errDetail, currentBinding)) {
                        memoryModelResolver.invalidate();
                        if (reportedUnavailableFlushSessions.has(currentSessionId)) {
                          return;
                        }
                        reportedUnavailableFlushSessions.add(currentSessionId);
                      }
                    } else if (event.status === "accepted" || event.status === "nothing-to-store") {
                      reportedUnavailableFlushSessions.delete(currentSessionId);
                    }
                    void eventLog.append({
                      category: "memory",
                      type: "memory_flush",
                      projectId: effectiveCwd,
                      sessionId: currentSessionId,
                      data: {
                        status: event.status,
                        chars: event.chars,
                        trigger: event.trigger,
                        usage: event.usage,
                        ...(event.redacted ? { redacted: event.redacted } : {}),
                      },
                    });
                  },
                }),
              },
            ]
        : []),
      ...(useInSessionCompactionLedger
        ? [
            {
              name: "context-agent-compaction-ledger",
              hidden: true,
              factory: createLedgerExtension({
                version: 2,
                complete: ledgerComplete,
                projectRoot: effectiveCwd,
                resolveMaxSpanChars: () =>
                  memoryModelResolver.peek()?.maxSpanChars ?? resolvedMemoryModel.maxSpanChars,
                maxTokens: DEFAULT_LEDGER_MAX_TOKENS,
                isEnabled: memoryWorkEnabled,
                resolveMaxTokens: resolveLedgerMaxTokens,
                timeoutMs: options.ledger?.timeoutMs ?? COMPACTION_LEDGER_TIMEOUT_MS,
                ...(runtimeFeatures.memory ? { memoryStore } : {}),
                track: trackSessionShutdownWork,
                signal: sessionSignal,
                onExtraction: recordLedgerExtraction,
                onRecallOutput: (record) => options.observer?.onRecallOutput?.(record),
                onGrepFallthrough: (record) => options.observer?.onGrepFallthrough?.(record),
                onDisabled: recordLedgerDisabled,
                registerSyncBudget: (fn) => {
                  syncLedgerBudget = fn;
                },
              }),
            },
          ]
        : []),
      { name: "context-agent-product", factory: productExtension, hidden: true },
    ];

    const services = await createAgentSessionServices({
      cwd: effectiveCwd,
      agentDir: paths.configDir,
      modelRuntime,
      settingsManager,
      resourceLoaderOptions: productResourceOptions(
        extensionFactories,
        runtimeFeatures.delegation ? ORCHESTRATION_SKILL_PROMPT : BASE_SYSTEM_PROMPT,
      ),
    });

    const policyContext = {
      role: "orchestrator" as const,
      projectRoot: effectiveCwd,
      externalIsolated: safetyMode === "external-isolated",
      acquireMutationLease: async () => {
        const lease = new ExecutionLease(effectiveCwd, { directory: paths.leasesDir });
        await lease.acquire();
        return lease;
      },
    };
    const baseTools = mainSandbox
      ? createSandboxedToolDefinitions(policyContext, mainSandbox)
      : createGuardedToolDefinitions(policyContext);

    const delegationTools = runtimeFeatures.delegation
      ? createDelegationTools({
          scheduler,
          projectId: effectiveCwd,
          taskId: () => uiState.taskId,
          resolveRoleModel: (role) => {
            const binding = roleModels.registry.get(role);
            return binding && formatModelSpec(binding);
          },
          maxDelegationsPerTask,
          onBudgetChange: (snapshot) => { budget = snapshot; },
          onBudgetExhausted: async ({ taskId, used, limit }, role) => {
            await eventLog.append({
              category: "run",
              type: "delegation_budget_exhausted",
              projectId: effectiveCwd,
              sessionId: sessionManager.getSessionId(),
              taskId,
              role,
              status: "blocked",
              data: { used, limit },
            });
          },
          contextPacket: () =>
            uiState.packet ? { id: uiState.packet.id, rendered: uiState.packet.rendered } : undefined,
          onDispatch: async (role, exchange) => {
            await eventLog.append({
              category: "run",
              type: "delegation_requested",
              projectId: effectiveCwd,
              sessionId: sessionManager.getSessionId(),
              taskId: exchange.taskId,
              role,
              data: {
                contextPacketId: exchange.contextPacketId,
                isolation: exchange.isolation,
                content: eventLog.debug ? redactValueDeep(exchange) : undefined,
              },
            });
          },
          onRun: async (role, result, taskId) => {
            await eventLog.append({
              category: "run",
              type: "delegated_run_settled",
              projectId: effectiveCwd,
              sessionId: sessionManager.getSessionId(),
              taskId,
              runId: result.runId,
              role,
              status: result.status,
              usage: {
                inputTokens: result.usage.inputTokens,
                outputTokens: result.usage.outputTokens,
                cacheReadTokens: result.usage.cacheReadTokens,
                cacheWriteTokens: result.usage.cacheWriteTokens,
                cost: result.usage.cost,
                modelCalls: result.usage.modelCalls,
              },
              data: { content: eventLog.debug ? redactValueDeep(result) : undefined },
            });
          },
        })
      : [];

    const memoryTools = runtimeFeatures.memory
      ? createMemoryTools({
          store: memoryStore,
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
          ledgerMode: useLedgerMemory,
          ...(useDreamMemory ? { transcripts } : {}),
        })
      : [];

    const extensionToolNames = services.resourceLoader
      .getExtensions()
      .extensions.flatMap((extension) => Array.from(extension.tools.keys()));
    const tools = [...baseTools, ...delegationTools, ...memoryTools];
    const allowedToolNames = [...new Set([...tools.map((tool) => tool.name), ...extensionToolNames])];
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      tools: allowedToolNames,
      noTools: "builtin",
      customTools: tools,
      model: selectedModel,
      thinkingLevel,
    });
    currentSession = created.session;
    if (created.session.model && modelRuntime.getModel(created.session.model.provider, created.session.model.id)) {
      activeMainModel = created.session.model;
    }
    await syncRoleModels();
    resolvedMemoryModel = await memoryModelResolver.resolve();
    reportMissingMemoryCredentials();
    if (wantsMemoryWork && configuredMemory && resolvedMemoryModel.source === "main") {
      warn(
        `Configured memory model ${configuredMemory.provider}/${configuredMemory.modelId} is unavailable. ` +
        "Falling back to the main model. Check registration and provider credentials.",
      );
    }
    activeContextWindow = created.session.model ? created.session.model.contextWindow : activeContextWindow;
    syncLedgerBudget?.(activeContextWindow);

    // Reconcile any behind-the-store session notes on session start (Design decision 3) and
    // synchronously drain pending tail extractions AFTER the active model's context window is
    // resolved so startup drain enforces the exact same token cap under lazy model resolution
    // (Finding 20), STILL before the first model call and before background consolidation (Invariant 3).
    const startupLedgerMaxTokens = resolveLedgerMaxTokens(activeContextWindow);
    if (useLedgerMemory && observationStore && !options.evaluation) {
      // Reconciling notes from the store needs no model call, so it does not depend on the cap.
      await memoryStore.reconcileSessionNotesFromStore().catch(() => undefined);
      if (memoryWorkEnabled() && startupLedgerMaxTokens > 0) {
        const drainRes = await drainPendingExtractions({
          complete: ledgerComplete,
          memoryStore,
          observationStore,
          projectRoot: effectiveCwd,
          version: 2,
          includeUserInstructions: true,
          maxTokens: startupLedgerMaxTokens,
          maxUserChars: Math.min(DEFAULT_USER_INSTRUCTIONS_MAX_CHARS, resolvedMemoryModel.maxSpanChars),
          recentObservationsMaxTokens: options.ledger?.recentObservationsMaxTokens,
          recentObservationsMaxEntries: options.ledger?.recentObservationsMaxEntries,
          carryPolicy,
          recentObservationsRecentSessions: options.ledger?.recentSessionsLimit,
          recentObservationsMaxAgeDays: options.ledger?.recentMaxAgeDays,
          budgetMs: options.ledger?.pendingDrainTimeoutMs ?? DEFAULT_PENDING_DRAIN_BUDGET_MS,
          timeoutMs: options.ledger?.timeoutMs,
          signal: sessionSignal,
          onPendingEvent: recordPendingEvent,
          onExtraction: recordLedgerExtraction,
        }).catch((error) => {
          const errMsg = redactSecrets(error instanceof Error ? error.message : String(error)).content;
          recordPendingEvent({
            action: "failed",
            pendingId: "drain",
            sessionId: sessionManager.getSessionId(),
            error: errMsg,
          });
          return undefined;
        });
        if (drainRes && drainRes.processed > 0) {
          invalidateLedgerHydration?.();
          safeInvalidate();
        }
      }
    }

    if (runtimeFeatures.memory && memoryWorkEnabled() && !options.evaluation) {
      // No session-level drain or envelope refresh for background consolidation.
      trackBackground(
        consolidateWorkspace({
          store: memoryStore,
          projectRoot: effectiveCwd,
          ledgerMode: useLedgerMemory,
          maxInputChars: resolvedMemoryModel.maxSpanChars,
          complete: completeMaintenance,
        }, eventLog, sessionManager.getSessionId(), outcome => options.observer?.onConsolidation?.(outcome))
          // After consolidation, so the two never race for the same revision.
          .then(() => (useDreamMemory && !memoryShutdown.signal.aborted ? runDream({}) : undefined))
          .catch(() => undefined),
      );
    }

    created.session.subscribe((event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const usage = event.message.usage;
      const exchange: Array<Record<string, unknown>> = [];
      for (const part of eventLog.debug ? event.message.content : []) {
        // Redact assistant text and tool-call arguments BEFORE writing to debug event logs (Finding 15).
        if (part.type === "text") {
          exchange.push({ type: "text", text: redactSecrets(part.text).content });
        } else if (part.type === "toolCall") {
          exchange.push({
            type: "toolCall",
            name: redactSecrets(part.name).content,
            arguments: redactValueDeep(part.arguments),
          });
        }
      }
      void eventLog.append({
        category: "run",
        type: "orchestrator_model_call",
        projectId: effectiveCwd,
        sessionId: sessionManager.getSessionId(),
        taskId: uiState.taskId,
        role: "orchestrator",
        status: event.message.stopReason,
        usage: {
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          cost: usage.cost.total,
          modelCalls: 1,
        },
        data: { messageTimestamp: event.message.timestamp, content: exchange },
      });
    });

    // Keep later model_select warnings visible through runtime.diagnostics.
    runtimeDiagnostics.unshift(...services.diagnostics);
    return { ...created, services, diagnostics: runtimeDiagnostics };
  };

  const persistent = options.persistent ?? true;
  const sessionManager = !persistent
    ? SessionManager.inMemory(cwd)
    : options.continueRecent
      ? SessionManager.continueRecent(cwd, paths.sessionsDir)
      : SessionManager.create(cwd, paths.sessionsDir);

  // Open the audit store only once the configuration, model catalog and session path are ready.
  const retrievalStore = new NodeSqliteStore(paths.databaseFile);
  let runtime: AgentSessionRuntime;
  try {
    runtime = await createAgentSessionRuntime(createRuntime, {
      cwd,
      agentDir: paths.configDir,
      sessionManager,
    });
  } catch (error) {
    memoryShutdown.abort();
    try {
      currentSession?.dispose();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Session initialization and cleanup failed");
    } finally {
      retrievalStore.close();
    }
    throw error;
  }

  const dispose = runtime.dispose.bind(runtime);
  let disposePromise: Promise<void> | undefined;
  const shutdown = async (): Promise<void> => {
    try {
      await dispose();
      await drain(shutdownCriticalRuns, SHUTDOWN_WORK_TIMEOUT_MS);
    } finally {
      // Consolidation is cancellable. Never make shutdown wait for a full model timeout.
      memoryShutdown.abort();
      try {
        await drain(backgroundRuns, SHUTDOWN_SETTLE_TIMEOUT_MS);
        await waitWithin(eventLog.flush(), EVENT_LOG_FLUSH_TIMEOUT_MS);
      } finally {
        retrievalStore.close();
      }
    }
  };
  runtime.dispose = () => disposePromise ??= shutdown();
  return runtime;
}
