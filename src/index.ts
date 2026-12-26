export {
  createProductRuntime,
  type CreateProductRuntimeOptions,
  type ProductLedgerOptions,
  type ProductMemoryMode,
  type ProductRuntimeObserver,
} from "./app-shell/runtime.js";
export {
  listProviderAuth,
  removeProviderAuth,
  setProviderApiKey,
  type ProviderAuthStatus,
  type StoredProviderAuthSummary,
} from "./app-shell/auth.js";
export {
  importPiConfiguration,
  type ImportPiConfigurationOptions,
  type ImportPiConfigurationResult,
} from "./app-shell/pi-config-import.js";
export {
  DEFAULT_MAX_DELEGATIONS_PER_TASK,
  MAX_ALLOWED_DELEGATIONS_PER_TASK,
  THINKING_LEVELS,
  formatModelSpec,
  loadProductConfig,
  parseModelSpec,
  saveProductConfig,
  type LoadedProductConfig,
  type ModelSpec,
  type OrchestratorConfig,
  type ProductConfig,
} from "./app-shell/config.js";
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
export {
  DEFAULT_EXECUTOR_THINKING_LEVEL,
  DEFAULT_RESEARCH_THINKING_LEVEL,
  RoleModelController,
  type DelegatedRoleModelSource,
  type ResolvedRoleModel,
  type RoleModelResolutionOptions,
} from "./agent-runtime/role-models.js";
export { createLocalRunMeasurement } from "./agent-runtime/local-measurement.js";
export {
  COMPACTION_LEDGER_TIMEOUT_MS,
  createPiRunSessionFactory,
  DEFAULT_DELEGATED_SESSION_RETRY,
  DEFAULT_SESSION_RETRY,
  resolveCompactionLedgerMaxTokens,
  resolveRuntimeRetrySettings,
  type PiRunSessionFactoryOptions,
  type ResolvedSessionRetrySettings,
  type RuntimeRetryOptions,
  type SessionRetryOptions,
} from "./agent-runtime/pi-session-factory.js";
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
  type WorkingNoteDraft,
  type WorktreeRunMetadata,
} from "./agent-runtime/results.js";
export { RunCancellationCoordinator } from "./agent-runtime/cancellation.js";
export { createRunSubmissionTool, type SubmissionCollector } from "./agent-runtime/submission-tool.js";

export {
  createDelegationTools,
  type DelegationBudgetSnapshot,
  type DelegationToolContext,
} from "./orchestration/delegation-tools.js";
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
export {
  DEFAULT_DREAM_CONFIG,
  DREAM_SYSTEM_PROMPT,
  dreamMemory,
  type DreamConfig,
  type DreamOutcome,
} from "./memory/dream.js";
export { addUserRule, dropUserRule, readUserRules, type UserRule } from "./memory/user-rules.js";
export {
  createUserRulesExtension,
  type UserRulesEvent,
  type UserRulesExtensionOptions,
} from "./memory/user-rules-extension.js";
export { TranscriptStore, type TranscriptEntry, type TranscriptHit, type TranscriptSession } from "./memory/transcripts.js";
export { backlinksTo, linksIn, repairLinks, type LinkRepair } from "./memory/wiki.js";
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
  isCurrentMemoryEpoch,
  type MemoryScope,
  type MemoryState,
  type SessionNote,
  type TopicDocument,
} from "./memory/memory-store.js";
export {
  DEFAULT_MAX_PENDING_SPAN_CHARS,
  DEFAULT_MAX_UNKNOWN_PENDING_ATTEMPTS,
  DEFAULT_OBSERVATIONS_COMPACT_THRESHOLD_BYTES,
  DEFAULT_RECENT_OBSERVATIONS_MAX_AGE_DAYS,
  DEFAULT_RECENT_OBSERVATIONS_MAX_ENTRIES,
  DEFAULT_RECENT_OBSERVATIONS_MAX_TOKENS,
  DEFAULT_RECENT_OBSERVATIONS_RECENT_SESSIONS,
  evaluateObservationStaleness,
  renderRecentObservations,
  selectVisibleWorkspaceObservations,
  WorkspaceObservationStore,
  type CarryPolicy,
  type CompactObservationsResult,
  type ObservationAnchorStaleness,
  type PendingExtractionEvent,
  type PendingExtractionRecord,
  type RecentObservationsRenderResult,
  type RecentObservationsStalenessFlag,
  type StoredWorkspaceObservation,
  type WorkspaceObservationAnchorRefreshRecord,
  type WorkspaceObservationBatchRecord,
  type WorkspaceObservationRecord,
  type WorkspaceObservationTombstoneRecord,
} from "./memory/observation-store.js";
export {
  checkProviderUsableOffline,
  computeMemoryMaxSpanChars,
  isMemoryModelUnavailableError,
  MEMORY_DEFAULT_OUTPUT_RESERVE_TOKENS,
  MEMORY_MAX_OUTPUT_RESERVE_TOKENS,
  MEMORY_MIN_SPAN_CHARS,
  MEMORY_PROMPT_RESERVE_TOKENS,
  MEMORY_SPAN_CHARS_PER_TOKEN,
  MemoryModelResolver,
  type MemoryModelResolverOptions,
  type ResolvedMemoryModel,
  type ResolvedMemoryModelSource,
} from "./memory/memory-model.js";
export {
  clampThinkingLevelDown,
  DEFAULT_MEMORY_THINKING_LEVEL,
  type MemoryModelBinding,
} from "./memory/memory-runner.js";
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
  buildConsolidationSystemPrompt,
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
export {
  chunkToolOutput,
  condenseMessages,
  condenseToolResult,
  DEFAULT_CONDENSE_OPTIONS,
  emptyCondenseStats,
  extractSignalLines,
  isEphemeralToolResult,
  isSignalLine,
  mergeCondenseStats,
  resolveCondenseOptions,
  STOCK_TOOL_RESULT_MAX_CHARS,
  type CompactionMessage,
  type CondenseMode,
  type CondenseOptions,
  type CondenseStats,
  type CondenseToolResultOutcome,
  type ResolvedCondenseOptions,
  type SignalExtractionResult,
} from "./context-engine/compaction/observation-condenser.js";
export {
  createCondenseExtension,
  type CompactionCondenseRecord,
  type CondenseExtensionOptions,
} from "./context-engine/compaction/condense-extension.js";
export {
  DEFAULT_SPAN_MAX_CHARS,
  isCondenserChunkText,
  serializeCompactionSpan,
  type SerializedSpan,
  type SpanSerializerOptions,
} from "./context-engine/compaction/span-serializer.js";
export {
  buildLedgerExtractionSystemPrompt,
  buildLedgerExtractionUserMessage,
  buildUserInstructionsExtractionUserMessage,
  canonicalizeAnchor,
  canonicalizePathValue,
  collectModifiedPathsFromMessages,
  collectModifiedPathsFromSessionEntries,
  COMPACTED_OUTPUTS_HEADING,
  COMPACTED_OUTPUTS_INSTRUCTION,
  DEFAULT_LEDGER_MAX_ENTRIES,
  DEFAULT_LEDGER_MAX_TOKENS,
  emptyLedgerDropCounts,
  estimateLedgerTokens,
  EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH,
  formatSessionLedgerPrefix,
  isValidLedgerId,
  LEDGER_BLOCK_END,
  LEDGER_BLOCK_INTRO,
  LEDGER_BLOCK_START,
  LEDGER_ENTRY_TYPE,
  LEDGER_EXTRACTION_SYSTEM_PROMPT,
  LEDGER_V2_EVICTION_ORDER,
  LEDGER_V2_EXTRACTION_SYSTEM_PROMPT,
  MAX_LEDGER_CLAIM_CHARS,
  MIN_LEDGER_USABLE_CONTEXT_TOKENS,
  mergeLedgerDropCounts,
  normalizeClaimForDedup,
  ObservationLedger,
  parseLedgerDrafts,
  parseLedgerDraftsWithTelemetry,
  parseLedgerIdNumber,
  parseUserInstructionDrafts,
  parseUserInstructionDraftsWithTelemetry,
  rebuildLedgerFromSessionEntries,
  renderLedger,
  renderLedgerSessionNote,
  renderLedgerWithinBudget,
  unionAnchors,
  USER_INSTRUCTIONS_EXTRACTION_SYSTEM_PROMPT,
  type LedgerAnchor,
  type LedgerDeltaRecord,
  type LedgerEntry,
  type LedgerEntryDraft,
  type LedgerPrecisionTelemetry,
  type LedgerVersion,
} from "./context-engine/compaction/ledger.js";
export {
  buildOutputIndex,
  createIncrementalOutputIndex,
  createRecallOutputTool,
  DEFAULT_GREP_FALLTHROUGH_MAX_CHARS,
  DEFAULT_MAX_INDEXED_OUTPUTS,
  DEFAULT_OUTPUT_INDEX_THRESHOLD_CHARS,
  DEFAULT_RECALL_OUTPUT_MAX_CHARS,
  extractGrepFallthroughSection,
  formatIndexedOutputLine,
  formatToolCallSummary,
  GREP_FALLTHROUGH_OPEN_TAG,
  grepFallthroughFromIndex,
  hasGrepFallthroughMarker,
  RECALL_OUTPUT_DESCRIPTION,
  RECALL_OUTPUT_PROMPT_GUIDELINES,
  RECALL_OUTPUT_PROMPT_SNIPPET,
  RECALL_OUTPUT_TOOL_NAME,
  recallOutputFromIndex,
  type GrepFallthroughRecord,
  type IndexedOutput,
  type OutputIndex,
  type RecallOutputRecord,
} from "./context-engine/compaction/output-recall.js";
export {
  computeSpanIdempotencyKey,
  createLedgerExtension,
  DEFAULT_LEDGER_TIMEOUT_MS,
  DEFAULT_PENDING_DRAIN_BUDGET_MS,
  drainPendingExtractions,
  type LedgerCompletionDriver,
  type LedgerCompletionPurpose,
  type LedgerExtensionOptions,
  type LedgerExtractionRecord,
} from "./context-engine/compaction/ledger-extension.js";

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
