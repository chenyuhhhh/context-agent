export { createProductRuntime, type CreateProductRuntimeOptions } from "./app-shell/runtime.js";
export {
  importPiConfiguration,
  type ImportPiConfigurationOptions,
  type ImportPiConfigurationResult,
} from "./app-shell/pi-config-import.js";
export { ensureProductDirectories } from "./app-shell/directories.js";
export { resolveProductPaths, type ProductPaths } from "./app-shell/paths.js";
export { BASE_SYSTEM_PROMPT, ORCHESTRATION_SKILL_PROMPT, productResourceOptions } from "./app-shell/resources.js";
export { TrustStore } from "./app-shell/trust.js";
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
  RunSubmissionSchema,
  ValidationClaimSchema,
  WorkingNoteDraftSchema,
  type ChangedFile,
  type ManagedRunResult,
  type RunResult,
  type RunSubmission,
  type RunTerminationReason,
  type UsageSummary,
  type ValidationResult,
  type WorktreeRunMetadata,
} from "./agent-runtime/results.js";
export { RunCancellationCoordinator } from "./agent-runtime/cancellation.js";
export { createRunSubmissionTool, type SubmissionCollector } from "./agent-runtime/submission-tool.js";

export { createDelegationTools, type DelegationToolContext } from "./orchestration/delegation-tools.js";
export { createTaskLifecycleExtension } from "./orchestration/task-lifecycle-extension.js";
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
  type ExecutionIsolationMode,
  type ScheduledRunRequest,
} from "./orchestration/delegation-scheduler.js";
export {
  WorktreeManager,
  type ManagedWorktreeHandle,
  type WorktreeManagerOptions,
  type WorktreeRunArtifact,
} from "./orchestration/worktree-manager.js";

export {
  applyToolPolicy,
  createGuardedToolDefinitions,
  GuardedToolPolicy,
  type GuardedPolicyContext,
  type PolicyDecision,
  type SafetyMode,
} from "./tool-policy/guarded-tools.js";
export {
  BubblewrapSandbox,
  captureProtectedPathIdentity,
  probeBubblewrap,
  revalidateProtectedPathIdentity,
  SandboxUnavailableError,
  SandboxViolationError,
  type BubblewrapProbeResult,
  type BubblewrapSandboxOptions,
  type PathIdentitySnapshot,
  type SandboxAccessMode,
  type SandboxExecOptions,
  type SandboxExecResult,
} from "./sandbox/bwrap-sandbox.js";
export { createSandboxedToolDefinitions } from "./sandbox/sandbox-tools.js";

export {
  NodeSqliteStore,
  type ArchiveArtifactKind,
  type ArchiveArtifactRecord,
  type MemorySourceRef,
  type PacketAuditRecord,
  type RetrievalStore,
} from "./memory/sqlite.js";
export { SessionArchiveIndex, type ArchiveArtifactInput } from "./memory/archive-index.js";
export { createMemoryTools, type MemoryToolContext } from "./memory/memory-tools.js";
export {
  chunkMarkdownDocument,
  MemorySearchIndex,
  type MemoryChunk,
  type MemoryChunkSource,
  type MemorySearchHit,
  type SearchMemoryOptions,
} from "./memory/memory-index.js";
export {
  extractCodeReferences,
  formatGroundingNotice,
  verifyMemoryGrounding,
  type BrokenIdentifierReference,
  type ExtractedCodeReference,
  type MemoryGroundingReport,
} from "./memory/grounding.js";
export {
  WorkingNoteManager,
  WORKING_NOTE_ENTRY,
  type AcceptWorkingNoteOptions,
  type SessionEntryWriter,
  type WorkingNoteRecord,
} from "./memory/working-notes.js";
export {
  MemoryStore,
  MemoryConflictError,
  contentHash,
  type MemoryScope,
  type MemoryState,
  type SessionNote,
  type TopicDocument,
} from "./memory/memory-store.js";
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
  MAX_INLINE_CONSOLIDATED_CHARS,
  buildConsolidationMessage,
  consolidateMemory,
  evaluateGates,
  partitionConsolidatedTopics,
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
} from "./context-engine/context-packet.js";
export { gatherContext, type GatherContextOptions } from "./context-engine/gather.js";
export {
  createProductContextExtension,
  type ProductContextExtensionOptions,
  type ProductContextRuntimeState,
} from "./context-engine/pi-context-extension.js";

export { EventLog, type EventLogOptions, type ProductEvent, type ProductEventCategory } from "./observability/event-log.js";

export {
  featuresForVariant,
  productFeatures,
  PRODUCT_FEATURES,
  parseProductEvaluationVariant,
  type EvaluationFeatures,
} from "./evaluation/features.js";
export {
  createEvaluationBindings,
  createEvaluationManifest,
  EVALUATION_VARIANTS,
  OPENAI_CODEX_MODELS,
  type EvaluationManifest,
  type EvaluationManifestInput,
  type EvaluationModel,
  type EvaluationModelConfiguration,
  type EvaluationTask,
  type EvaluationVariant,
} from "./evaluation/config.js";
export {
  createEvaluationCommand,
  evaluationMatrix,
  type EvaluationCommand,
  type EvaluationCommandOptions,
} from "./evaluation/adapter.js";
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
  runCrossSessionMemoryBenchmark,
  renderMemoryBenchmarkMarkdown,
  type MemoryBenchmarkReport,
  type MemoryScenarioOutcome,
} from "./evaluation/memory-eval.js";
export {
  runGroundingAblationBenchmark,
  renderGroundingAblationMarkdown,
  type GroundingAblationCaseResult,
  type GroundingAblationReport,
  type GroundingArmSummary,
} from "./evaluation/grounding-ablation.js";
