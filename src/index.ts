export { createProductRuntime, type CreateProductRuntimeOptions } from "./app-shell/runtime.js";
export { importPiConfiguration, type ImportPiConfigurationOptions, type ImportPiConfigurationResult } from "./app-shell/pi-config-import.js";
export { ensureProductDirectories } from "./app-shell/directories.js";
export { resolveProductPaths, type ProductPaths } from "./app-shell/paths.js";
export { createFakeSession, type FakeSessionHarness } from "./testing/fake-session.js";

export {
  getRoleContract,
  ROLE_CONTRACTS,
  type CognitiveRole,
  type DelegatedRole,
  type RoleContract,
} from "./agent-runtime/contracts.js";
export {
  ModelBindingError,
  ModelBindingRegistry,
  type ModelBinding,
  type ModelBindingAuditEvent,
  type ModelBindingInput,
  type ThinkingLevel,
} from "./agent-runtime/model-bindings.js";
export { createLocalRunMeasurement } from "./agent-runtime/local-measurement.js";
export { createPiRunSessionFactory, type PiRunSessionFactoryOptions } from "./agent-runtime/pi-session-factory.js";
export {
  createLocalEvidenceVerifier,
  RunManager,
  type EvidenceVerifier,
  type ManagedRunSession,
  type RunLifecycleEvent,
  type RunManagerOptions,
  type RunRequest,
  type RunSessionFactory,
} from "./agent-runtime/run-manager.js";
export {
  EvidenceRefSchema,
  PlanChangeProposalSchema,
  RunSubmissionSchema,
  ShadowIssueSchema,
  ShadowReportSubmissionSchema,
  ValidationClaimSchema,
  WorkingNoteDraftSchema,
  type ManagedRunResult,
  type RunResult,
  type RunSubmission,
  type RunTerminationReason,
  type ShadowIssue,
  type ShadowReportSubmission,
  type UsageSummary,
  type ValidationResult,
} from "./agent-runtime/results.js";
export { RunCancellationCoordinator } from "./agent-runtime/cancellation.js";
export { createRunSubmissionTool, type SubmissionCollector } from "./agent-runtime/submission-tool.js";

export {
  applyCompletionDecision,
  collectCompletionAdvisory,
  evaluateCompletion,
  runCompletionGate,
  type AcceptanceEvidence,
  type CompletionBlocker,
  type CompletionBlockerCode,
  type CompletionGateDecision,
  type CompletionGateInput,
  type CompletionGateRunOptions,
  type CompletionGateRunResult,
} from "./orchestration/completion-gate.js";
export {
  createTaskPlan,
  isNonTrivialTask,
  requiresUserApproval,
  TaskPlanController,
  TaskPlanError,
  type AcceptanceCriterion,
  type CreateTaskPlanInput,
  type PlanActor,
  type PlanRisk,
  type StepOwner,
  type StepStatus,
  type TaskPlan,
  type TaskStatus,
  type TaskStep,
} from "./orchestration/task-plan.js";
export { createDelegationTools, type DelegationToolContext } from "./orchestration/delegation-tools.js";
export { PlanRegistry } from "./orchestration/plan-registry.js";
export { createPlanTools, type PlanToolContext } from "./orchestration/plan-tools.js";
export { createTaskLifecycleExtension } from "./orchestration/task-lifecycle-extension.js";
export { createPlanSettlementExtension, inspectPlanSettlement } from "./orchestration/plan-settlement-extension.js";
export {
  ExecutionLease,
  ExecutionLeaseUnavailableError,
  type ExecutionLeaseOptions,
  type ExecutionLeaseOwner,
} from "./orchestration/execution-lease.js";
export {
  DelegationPolicyError,
  DelegationScheduler,
  type DelegationSchedulerOptions,
  type ScheduledRunRequest,
} from "./orchestration/delegation-scheduler.js";
export {
  DirectOperationBudget,
  type DirectOperationKind,
  type PolicyDecision,
} from "./tool-policy/direct-operation-budget.js";
export {
  applyToolPolicy,
  createGuardedToolDefinitions,
  GuardedToolPolicy,
  type GuardedPolicyContext,
} from "./tool-policy/guarded-tools.js";
export {
  DEFAULT_ISOLATED_IMAGE,
  DockerCliRunner,
  DockerIsolatedBackend,
  DockerUnavailableError,
  type DockerCommandOptions,
  type DockerCommandResult,
  type DockerCommandRunner,
  type DockerIsolatedBackendOptions,
  type DockerSandboxStatus,
} from "./sandbox/docker-backend.js";
export { createIsolatedToolDefinitions } from "./sandbox/isolated-tools.js";

export {
  NodeSqliteStore,
  type ArchiveArtifactKind,
  type ArchiveArtifactRecord,
  type MemorySourceRef,
  type PacketAuditRecord,
  type RetrievalStore,
  type SearchHit,
} from "./memory/sqlite.js";
export { SessionArchiveIndex, type ArchiveArtifactInput } from "./memory/archive-index.js";
export { createMemoryTools, type MemoryToolContext } from "./memory/memory-tools.js";
export {
  WorkingNoteManager,
  WORKING_NOTE_ENTRY,
  type AcceptWorkingNoteOptions,
  type SessionEntryWriter,
  type WorkingNoteRecord,
} from "./memory/working-notes.js";
export { MemoryStore, MemoryConflictError, contentHash, type MemoryScope, type MemoryState, type SessionNote } from "./memory/memory-store.js";
export { redactSecrets, type RedactionResult } from "./memory/redaction.js";
export {
  DEFAULT_FLUSH_CONFIG,
  FLUSH_SYSTEM_PROMPT,
  FLUSH_DELTA_SYSTEM_PROMPT,
  buildFlushSystemPrompt,
  isNoReply,
  processFlushResponse,
  shouldFlush,
  type FlushConfig,
  type FlushOutcome,
} from "./memory/flush.js";
export {
  CONSOLIDATION_SYSTEM_PROMPT,
  DEFAULT_CONSOLIDATION_CONFIG,
  buildConsolidationMessage,
  consolidateMemory,
  evaluateGates,
  type ConsolidationConfig,
  type ConsolidationOutcome,
} from "./memory/consolidate.js";
export {
  ContextPacketBuilder,
  contextTokenBudget,
  createContextCandidate,
  estimateTokens,
  type BuildPacketOptions,
  type CandidateInput,
  type CandidateStatus,
  type ContextBudget,
  type ContextCandidate,
  type ContextPacket,
  type ContextSection,
  type ContextSourceType,
  type ExcludedCandidate,
  type ScoreBreakdown,
  type SelectedCandidate,
  type SemanticRetriever,
} from "./context-engine/context-packet.js";
export { gatherContext, type GatherContextOptions } from "./context-engine/gather.js";
export {
  createProductContextExtension,
  type ProductContextExtensionOptions,
  type ProductContextRuntimeState,
} from "./context-engine/pi-context-extension.js";

export { EventLog, type EventLogOptions, type ProductEvent, type ProductEventCategory } from "./observability/event-log.js";

export { featuresForVariant, productFeatures, PRODUCT_FEATURES, parseProductEvaluationVariant, type EvaluationFeatures } from "./evaluation/features.js";
export {
  createEvaluationBindings,
  createEvaluationManifest,
  EVALUATION_VARIANTS,
  OPENAI_CODEX_EVALUATION_MODELS,
  OPENAI_CODEX_PRODUCT_MODELS,
  type EvaluationManifest,
  type EvaluationManifestInput,
  type EvaluationModel,
  type EvaluationModelConfiguration,
  type EvaluationTask,
  type EvaluationVariant,
} from "./evaluation/config.js";
export { createEvaluationCommand, evaluationMatrix, type EvaluationCommand, type EvaluationCommandOptions } from "./evaluation/adapter.js";
export { EvaluationArtifactStore, type EvaluationSummary } from "./evaluation/artifacts.js";
export {
  comparePaired,
  summarizeVariant,
  type EvaluationUsage,
  type PairedComparison,
  type TrialOutcome,
  type TrialResult,
  type VariantSummary,
} from "./evaluation/metrics.js";

export {
  createShadowReport,
  renderShadowReport,
  ShadowReportStore,
  unavailableShadowReport,
  type CreateShadowReportOptions,
  type ShadowActivation,
  type ShadowReport,
  type ShadowReportStoreOptions,
  type ShadowReviewKind,
  type ShadowVerdict,
} from "./shadow/reporting.js";
export { createCompletionReviewExtension, type CompletionReviewExtensionOptions } from "./shadow/completion-extension.js";
export { createEvidenceReviewExtension, type EvidenceReviewExtensionOptions } from "./shadow/evidence-extension.js";
export { BENCHMARK_SHADOW_PROFILE, PRODUCT_SHADOW_PROFILE, type ShadowRuntimeProfile } from "./shadow/profile.js";
export { buildCurrentShadowContext, serializeShadowTrajectory } from "./shadow/trajectory.js";
export { ShadowRunner, type ShadowRunnerOptions, type ShadowRunRequest } from "./shadow/runner.js";
export {
  OPTIONAL_SHADOW_TEMPLATES,
  ShadowScheduler,
  type EvidenceHeartbeatRequest,
  type ShadowScheduleReason,
  type ShadowScheduleResult,
  type ShadowSchedulerOptions,
} from "./shadow/scheduler.js";
