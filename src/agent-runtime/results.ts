import { type Static, Type } from "typebox";

const NonEmptyString = Type.String({ minLength: 1 });

export const EvidenceRefSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("file"),
      Type.Literal("tool"),
      Type.Literal("run"),
      Type.Literal("other"),
    ], { description: "Evidence source type." }),
    source: Type.String({ minLength: 1, description: "For tool/run evidence, use the exact toolCallId or exact command/path argument from an observed successful call. For file evidence, use the exact path." }),
    description: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
export type EvidenceRef = Static<typeof EvidenceRefSchema>;

export const ValidationClaimSchema = Type.Object(
  {
    check: NonEmptyString,
    status: Type.Union([Type.Literal("passed"), Type.Literal("failed"), Type.Literal("not_run")]),
    evidence: Type.Array(EvidenceRefSchema),
  },
  { additionalProperties: false },
);
export type ValidationClaim = Static<typeof ValidationClaimSchema>;

export const PlanChangeProposalSchema = Type.Object(
  {
    reason: NonEmptyString,
    proposedChanges: Type.Array(NonEmptyString, { minItems: 1 }),
  },
  { additionalProperties: false },
);
export type PlanChangeProposal = Static<typeof PlanChangeProposalSchema>;

export const WorkingNoteDraftSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("observation"),
      Type.Literal("hypothesis"),
      Type.Literal("result"),
      Type.Literal("open-question"),
    ]),
    content: NonEmptyString,
    sourceRefs: Type.Array(EvidenceRefSchema),
  },
  { additionalProperties: false },
);
export type WorkingNoteDraft = Static<typeof WorkingNoteDraftSchema>;

export const MemoryCandidateDraftSchema = Type.Object(
  {
    kind: Type.Union([
      Type.Literal("project-fact"),
      Type.Literal("user-preference"),
      Type.Literal("constraint"),
      Type.Literal("decision"),
    ]),
    statement: NonEmptyString,
    sourceRefs: Type.Array(EvidenceRefSchema, { minItems: 1 }),
  },
  { additionalProperties: false },
);
export type MemoryCandidateDraft = Static<typeof MemoryCandidateDraftSchema>;

export const ShadowIssueSchema = Type.Object(
  {
    severity: Type.Union([Type.Literal("blocker"), Type.Literal("warning")]),
    summary: NonEmptyString,
    evidence: Type.Array(EvidenceRefSchema),
    suggestedFix: Type.Optional(NonEmptyString),
  },
  { additionalProperties: false },
);
export type ShadowIssue = Static<typeof ShadowIssueSchema>;

export const ShadowReportSubmissionSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal("evidence-verification"), Type.Literal("completion-review")]),
    verdict: Type.Union([Type.Literal("pass"), Type.Literal("issues")]),
    summary: NonEmptyString,
    issues: Type.Array(ShadowIssueSchema),
    questions: Type.Array(NonEmptyString),
    patchSuggestions: Type.Array(NonEmptyString),
  },
  { additionalProperties: false },
);
export type ShadowReportSubmission = Static<typeof ShadowReportSubmissionSchema>;

export const RunSubmissionSchema = Type.Object(
  {
    status: Type.Union([Type.Literal("completed"), Type.Literal("blocked"), Type.Literal("failed")]),
    summary: NonEmptyString,
    evidence: Type.Array(EvidenceRefSchema),
    validation: Type.Array(ValidationClaimSchema),
    planChangeProposal: Type.Optional(PlanChangeProposalSchema),
    workingNotes: Type.Array(WorkingNoteDraftSchema),
    memoryCandidates: Type.Array(MemoryCandidateDraftSchema),
    shadowReport: Type.Optional(ShadowReportSubmissionSchema),
  },
  { additionalProperties: false },
);
export type RunSubmission = Static<typeof RunSubmissionSchema>;

export interface VerifiedEvidenceRef extends EvidenceRef {
  verified: boolean;
  issue?: string;
}

export interface ChangedFile {
  path: string;
  change: "added" | "modified" | "deleted";
}

export type ValidationStatus =
  | "passed"
  | "new_failure"
  | "not_run"
  | "preexisting_failure"
  | "unavailable";

export interface ValidationResult {
  check: string;
  status: ValidationStatus;
  evidence: VerifiedEvidenceRef[];
}

export interface UsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cost: number;
  modelCalls: number;
}

export interface RunResult extends Omit<RunSubmission, "evidence" | "validation"> {
  runId: string;
  evidence: VerifiedEvidenceRef[];
  validation: ValidationResult[];
  changedFiles: ChangedFile[];
  usage: UsageSummary;
}

export interface IncompleteRunResult {
  runId: string;
  status: "incomplete";
  summary: string;
  evidence: VerifiedEvidenceRef[];
  validation: ValidationResult[];
  changedFiles: ChangedFile[];
  usage: UsageSummary;
}

export type RunTerminationReason =
  | "timed_out"
  | "user_cancelled"
  | "session_replaced"
  | "process_exit"
  | "model_unavailable"
  | "infrastructure_error";

export interface TerminatedRunResult {
  runId: string;
  status: "terminated";
  reason: RunTerminationReason;
  summary: string;
  usage: UsageSummary;
}

export type ManagedRunResult = RunResult | IncompleteRunResult | TerminatedRunResult;

export const EMPTY_USAGE: UsageSummary = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  modelCalls: 0,
});
