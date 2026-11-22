import {
  type AgentSessionRuntime,
  type CreateAgentSessionRuntimeFactory,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createLocalRunMeasurement } from "../agent-runtime/local-measurement.js";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { createPiRunSessionFactory } from "../agent-runtime/pi-session-factory.js";
import { createLocalEvidenceVerifier, RunManager } from "../agent-runtime/run-manager.js";
import { createProductContextExtension } from "../context-engine/pi-context-extension.js";
import {
  createEvaluationBindings,
  OPENAI_CODEX_MODELS,
  type EvaluationModelConfiguration,
  type EvaluationVariant,
} from "../evaluation/config.js";
import { featuresForVariant, productFeatures, type EvaluationFeatures } from "../evaluation/features.js";
import { consolidateMemory, MAX_GLOBAL_CHARS } from "../memory/consolidate.js";
import { createFlushExtension } from "../memory/flush-extension.js";
import { MemorySearchIndex } from "../memory/memory-index.js";
import { MemoryRunner } from "../memory/memory-runner.js";
import { MemoryStore } from "../memory/memory-store.js";
import { createMemoryTools } from "../memory/memory-tools.js";
import { NodeSqliteStore } from "../memory/sqlite.js";
import { EventLog } from "../observability/event-log.js";
import { DelegationScheduler } from "../orchestration/delegation-scheduler.js";
import { createDelegationTools } from "../orchestration/delegation-tools.js";
import { ExecutionLease } from "../orchestration/execution-lease.js";
import { createTaskLifecycleExtension } from "../orchestration/task-lifecycle-extension.js";
import { WorktreeManager } from "../orchestration/worktree-manager.js";
import { BubblewrapSandbox, probeBubblewrap } from "../sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../sandbox/sandbox-tools.js";
import { createGuardedToolDefinitions, type SafetyMode } from "../tool-policy/guarded-tools.js";
import { ensureProductDirectories } from "./directories.js";
import { resolveProductPaths, type ProductPaths } from "./paths.js";
import { createProductExtension, type ProductUiState } from "./product-extension.js";
import { BASE_SYSTEM_PROMPT, ORCHESTRATION_SKILL_PROMPT, productResourceOptions } from "./resources.js";
import { TrustStore } from "./trust.js";

const CONSOLIDATION_TIMEOUT_MS = 120_000;
const SHUTDOWN_WORK_TIMEOUT_MS = 20_000;
const SHUTDOWN_SETTLE_TIMEOUT_MS = 2_000;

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
  model?: { provider: string; modelId: string; thinkingLevel: ThinkingLevel };
  evaluation?: {
    variant: Exclude<EvaluationVariant, "pi-baseline">;
    seed: number;
    models?: EvaluationModelConfiguration;
  };
  modelRuntime?: ModelRuntime;
  memoryModel?: { provider: string; modelId: string; thinkingLevel: ThinkingLevel };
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
  const retrievalStore = new NodeSqliteStore(paths.databaseFile);
  const eventLog = new EventLog({ directory: paths.logsDir, debug: options.debug });
  await eventLog.enforceRetention();

  const safetyMode = resolveDefaultSafetyMode(options.safetyMode, options.sandbox?.bwrapExecutable);
  const runtimeFeatures: EvaluationFeatures = options.evaluation
    ? featuresForVariant(options.evaluation.variant)
    : productFeatures();

  const backgroundRuns = new Set<Promise<unknown>>();
  const memoryIndexes = new Set<MemorySearchIndex>();
  const memoryShutdown = new AbortController();
  const trackBackground = <T>(promise: Promise<T>): Promise<T> => {
    backgroundRuns.add(promise);
    void promise.then(
      () => backgroundRuns.delete(promise),
      () => backgroundRuns.delete(promise),
    );
    return promise;
  };

  const modelRuntime =
    options.modelRuntime ??
    (await ModelRuntime.create({
      authPath: paths.authFile,
      modelsPath: paths.modelsFile,
      modelsStorePath: paths.modelsStoreFile,
      signal: options.signal,
    }));

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: effectiveCwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    const settingsManager = SettingsManager.inMemory();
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

    const uiState: ProductUiState = {
      activeRoles: new Set(),
      recentEvents: [],
      safetyMode,
      sandboxStatus: mainSandbox
        ? `Bubblewrap kernel sandbox active (network=${mainSandbox.networkEnabled ? "enabled" : "unshared"}, .git/hooks write-deny=enforced)`
        : safetyMode === "external-isolated"
          ? "Harbor task container: externally managed isolation boundary"
          : undefined,
    };

    const memoryStore = new MemoryStore(paths.memoryDir, effectiveCwd);
    await memoryStore.ensureScaffold();
    const memoryIndex = new MemorySearchIndex(memoryStore.searchIndexFile);
    memoryIndexes.add(memoryIndex);

    const modelConfig = options.evaluation?.models ?? OPENAI_CODEX_MODELS;
    const bindings = createEvaluationBindings(modelConfig);
    const runManager = new RunManager({
      bindings,
      cwd: effectiveCwd,
      createSession: createPiRunSessionFactory({
        modelRuntime,
        cwd: effectiveCwd,
        agentDir: paths.configDir,
        safetyMode,
        sandboxNetwork: options.sandbox?.networkEnabled,
        maskedDirectories,
        maskedFiles,
        memoryStore: runtimeFeatures.memory ? memoryStore : undefined,
        memoryIndex: runtimeFeatures.memory ? memoryIndex : undefined,
      }),
      measurement: createLocalRunMeasurement(effectiveCwd, {
        includeTaskAbsolutePaths: safetyMode === "external-isolated",
      }),
      verifyEvidence: createLocalEvidenceVerifier(effectiveCwd, {
        allowOutsideProject: safetyMode === "external-isolated",
      }),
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
    const contextExtension = createProductContextExtension({
      projectId: effectiveCwd,
      root: effectiveCwd,
      trusted: () => trustStore.isTrusted(effectiveCwd),
      store: retrievalStore,
      memoryStore,
      includeMemory: runtimeFeatures.memory,
      state: uiState,
      currentTask: () => uiState,
      onPacket: (packet) => {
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

    const productExtension = createProductExtension({
      projectId: effectiveCwd,
      sessionId: sessionManager.getSessionId(),
      store: retrievalStore,
      memoryStore,
      eventLog,
      exportsDirectory: `${paths.logsDir}/exports`,
      state: uiState,
      trust: {
        root: effectiveCwd,
        isTrusted: () => trustStore.isTrusted(effectiveCwd),
        setTrusted: (trusted) => trustStore.setTrusted(effectiveCwd, trusted),
      },
      onSessionShutdown: async () => {
        await runManager.cancelAll("session_replaced");
      },
    });

    const memoryRunner = new MemoryRunner({
      modelRuntime,
      binding: options.memoryModel ?? modelConfig.memory,
      cwd: effectiveCwd,
      agentDir: paths.configDir,
    });

    const extensionFactories = [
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
        ? [
            {
              name: "context-agent-memory-flush",
              hidden: true,
              factory: createFlushExtension({
                store: memoryStore,
                runner: memoryRunner,
                sessionId: sessionManager.getSessionId(),
                track: trackBackground,
                signal: memoryShutdown.signal,
                onFlush: (event) => {
                  void eventLog.append({
                    category: "memory",
                    type: "memory_flush",
                    projectId: effectiveCwd,
                    sessionId: sessionManager.getSessionId(),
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

    const selectedModel = options.model
      ? modelRuntime.getModel(options.model.provider, options.model.modelId)
      : undefined;
    if (options.model && !selectedModel) {
      throw new Error(`Configured model ${options.model.provider}/${options.model.modelId} is unavailable`);
    }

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
                content: exchange,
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
              data: { content: result },
            });
          },
        })
      : [];

    const memoryTools = runtimeFeatures.memory
      ? createMemoryTools({
          store: memoryStore,
          index: memoryIndex,
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
        })
      : [];

    const tools = [...baseTools, ...delegationTools, ...memoryTools];
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      tools: tools.map((tool) => tool.name),
      noTools: "builtin",
      customTools: tools,
      model: selectedModel,
      thinkingLevel: options.model?.thinkingLevel,
    });

    if (runtimeFeatures.memory && !options.evaluation) {
      trackBackground(
        memoryStore
          .readCurated("global")
          .then((content) =>
            content.length > MAX_GLOBAL_CHARS
              ? eventLog.append({
                  category: "memory",
                  type: "memory_consolidation",
                  projectId: effectiveCwd,
                  sessionId: sessionManager.getSessionId(),
                  data: { status: "global_memory_oversized", chars: content.length },
                })
              : undefined,
          )
          .catch(() => undefined),
      );

      const auditConsolidation = (data: Record<string, unknown>): Promise<unknown> =>
        eventLog.append({
          category: "memory",
          type: "memory_consolidation",
          projectId: effectiveCwd,
          sessionId: sessionManager.getSessionId(),
          data,
        });

      trackBackground(
        consolidateMemory({
          store: memoryStore,
          projectRoot: effectiveCwd,
          complete: (systemPrompt, userMessage) =>
            memoryRunner.complete(systemPrompt, userMessage, memoryShutdown.signal, CONSOLIDATION_TIMEOUT_MS),
          onOversizedGlobal: (chars) => {
            void auditConsolidation({ status: "global_memory_oversized", chars });
          },
        })
          .then((outcome) =>
            auditConsolidation({
              status: outcome.status,
              ...(outcome.status === "completed"
                ? {
                    charsWritten: outcome.charsWritten,
                    topicsWritten: outcome.topicsWritten,
                    cleaned: outcome.cleanedStems.length,
                    ...(outcome.stalePathsDetected ? { stalePathsDetected: outcome.stalePathsDetected } : {}),
                    ...(outcome.redacted ? { redacted: outcome.redacted } : {}),
                  }
                : outcome.status === "nothing-to-consolidate"
                  ? { declined: outcome.declinedStems.length }
                  : { reason: outcome.reason }),
              ...("usage" in outcome && outcome.usage ? { usage: outcome.usage } : {}),
            }),
          )
          .catch((error) =>
            auditConsolidation({
              status: "failed",
              reason: error instanceof Error ? error.message : String(error),
            }).catch(() => undefined),
          ),
      );
    }

    created.session.subscribe((event) => {
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const usage = event.message.usage;
      const exchange: Array<Record<string, unknown>> = [];
      for (const part of event.message.content) {
        if (part.type === "text") exchange.push({ type: "text", text: part.text });
        else if (part.type === "toolCall") exchange.push({ type: "toolCall", name: part.name, arguments: part.arguments });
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

    return {
      ...created,
      services,
      diagnostics: services.diagnostics,
    };
  };

  const persistent = options.persistent ?? true;
  const sessionManager = !persistent
    ? SessionManager.inMemory(cwd)
    : options.continueRecent
      ? SessionManager.continueRecent(cwd, paths.sessionsDir)
      : SessionManager.create(cwd, paths.sessionsDir);

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir: paths.configDir,
    sessionManager,
  });

  const dispose = runtime.dispose.bind(runtime);
  let disposePromise: Promise<void> | undefined;
  runtime.dispose = () => {
    if (disposePromise) return disposePromise;
    disposePromise = (async () => {
      try {
        await dispose();
        if (backgroundRuns.size > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled([...backgroundRuns]),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, SHUTDOWN_WORK_TIMEOUT_MS);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        memoryShutdown.abort();
        if (backgroundRuns.size > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              Promise.allSettled([...backgroundRuns]),
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, SHUTDOWN_SETTLE_TIMEOUT_MS);
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
      } finally {
        for (const index of memoryIndexes) {
          try {
            index.close();
          } catch {
            // Ignore close errors during teardown.
          }
        }
        memoryIndexes.clear();
        retrievalStore.close();
      }
    })();
    return disposePromise;
  };
  return runtime;
}
