import type { ManagedRunResult, ShadowIssue, UsageSummary, VerifiedEvidenceRef } from "../agent-runtime/results.js";
import { EMPTY_USAGE } from "../agent-runtime/results.js";
import type { SessionArchiveIndex } from "../memory/archive-index.js";

export type ShadowReviewKind = "evidence-verification" | "completion-review";
export type ShadowVerdict = "pass" | "issues" | "unavailable";
export type ShadowActivation = "heartbeat" | "completion-advisory";

export interface ShadowReport {
  id: string;
  runId: string;
  kind: ShadowReviewKind;
  verdict: ShadowVerdict;
  summary: string;
  issues: ShadowIssue[];
  evidence: VerifiedEvidenceRef[];
  questions: string[];
  patchSuggestions: string[];
  activation: ShadowActivation;
  projectId: string;
  taskId: string;
  stepId?: string;
  contextPacketId?: string;
  createdAt: string;
  usage: UsageSummary;
  unavailableReason?: string;
}

export interface CreateShadowReportOptions {
  kind: ShadowReviewKind;
  activation: ShadowActivation;
  projectId: string;
  taskId: string;
  stepId?: string;
  contextPacketId?: string;
  result: ManagedRunResult;
  now?: () => Date;
}

/** Converts the generic delegated-run envelope into a strict review report. */
export function createShadowReport(options: CreateShadowReportOptions): ShadowReport {
  const { result } = options;
  const base = {
    id: `shadow-report:${result.runId}`,
    runId: result.runId,
    kind: options.kind,
    activation: options.activation,
    projectId: options.projectId,
    taskId: options.taskId,
    stepId: options.stepId,
    contextPacketId: options.contextPacketId,
    createdAt: (options.now ?? (() => new Date()))().toISOString(),
    usage: result.usage,
  } as const;

  if (result.status === "terminated" || result.status === "incomplete") {
    return {
      ...base,
      verdict: "unavailable",
      summary: result.summary,
      issues: [],
      evidence: "evidence" in result ? [...result.evidence] : [],
      questions: [],
      patchSuggestions: [],
      unavailableReason: result.status === "terminated" ? result.reason : "incomplete",
    };
  }

  if (result.status !== "completed") {
    return {
      ...base,
      verdict: "unavailable",
      summary: result.summary,
      issues: [],
      evidence: [...result.evidence],
      questions: [],
      patchSuggestions: [],
      unavailableReason: `run_${result.status}`,
    };
  }

  const submission = result.shadowReport;
  if (!submission || submission.kind !== options.kind) {
    return {
      ...base,
      verdict: "unavailable",
      summary: "Shadow stopped without submitting a valid report for the requested review kind.",
      issues: [],
      evidence: [...result.evidence],
      questions: [],
      patchSuggestions: [],
      unavailableReason: "invalid_report",
    };
  }
  if ((submission.verdict === "pass" && submission.issues.length > 0)
    || (submission.verdict === "issues" && submission.issues.length === 0)) {
    return {
      ...base,
      verdict: "unavailable",
      summary: "Shadow submitted an inconsistent verdict and issue list.",
      issues: [],
      evidence: [...result.evidence],
      questions: [],
      patchSuggestions: [],
      unavailableReason: "invalid_report",
    };
  }
  return {
    ...base,
    verdict: submission.verdict,
    summary: submission.summary,
    issues: [...submission.issues],
    evidence: [...result.evidence],
    questions: [...submission.questions],
    patchSuggestions: [...submission.patchSuggestions],
  };
}

export function renderShadowReport(report: ShadowReport): string {
  const lines = [
    `# Shadow ${report.kind}`,
    `Verdict: ${report.verdict}`,
    `Summary: ${report.summary}`,
    `Activation: ${report.activation}`,
  ];
  if (report.unavailableReason) lines.push(`Unavailable: ${report.unavailableReason}`);
  if (report.issues.length > 0) {
    lines.push("", "## Issues");
    for (const issue of report.issues) {
      lines.push(`- [${issue.severity}] ${issue.summary}`);
      for (const ref of issue.evidence) lines.push(`  - ${ref.kind}:${ref.source}`);
      if (issue.suggestedFix) lines.push(`  - Suggested fix: ${issue.suggestedFix}`);
    }
  }
  if (report.questions.length > 0) lines.push("", "## Questions", ...report.questions.map((item) => `- ${item}`));
  if (report.patchSuggestions.length > 0) {
    lines.push("", "## Patch suggestions", ...report.patchSuggestions.map((item) => `- ${item}`));
  }
  return lines.join("\n");
}

export interface ShadowReportStoreOptions {
  archive: SessionArchiveIndex;
  sessionId: string;
}

/** Persists only the curated report, never the Shadow prompt, thinking, or raw tool output. */
export class ShadowReportStore {
  constructor(readonly options: ShadowReportStoreOptions) {}

  save(report: ShadowReport): void {
    this.options.archive.add({
      id: report.id,
      projectId: report.projectId,
      sessionId: this.options.sessionId,
      taskId: report.taskId,
      kind: "shadow-report",
      source: `shadow:${report.runId}`,
      content: renderShadowReport(report),
      createdAt: report.createdAt,
    });
  }
}

export function unavailableShadowReport(
  input: Omit<ShadowReport, "verdict" | "summary" | "issues" | "evidence" | "questions" | "patchSuggestions" | "usage"> & {
    summary: string;
    unavailableReason: string;
  },
): ShadowReport {
  return { ...input, verdict: "unavailable", issues: [], evidence: [], questions: [], patchSuggestions: [], usage: { ...EMPTY_USAGE } };
}
