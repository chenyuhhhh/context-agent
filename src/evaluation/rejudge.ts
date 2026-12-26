import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { EMPTY_USAGE } from "../agent-runtime/results.js";
import { hasGrepFallthroughMarker } from "../context-engine/compaction/output-recall.js";
import {
  attributeDiscoveryKeptVia,
  computeRecoveryCost,
  containsDecisiveValue,
  countModuleReads,
  countToolRuns,
  countToolSourceAccesses,
  decisiveValues,
  discoveryRevealStep,
  evaluateFlagStepTrace,
  instantiateProbe,
  JUDGE_VERSION,
  LEGACY_JUDGE_VERSION,
  type ObservationOutcome,
  PROBE_VARIANTS,
  renderInvariantSourceModule,
  renderRevealingToolSource,
  type RevealMode,
  stripShellCommandWrappers,
  summaryMarkers,
  type ToolInvocationRecord,
} from "./compaction-probe.js";
import {
  addUsage,
  type ArmComparisonSpec,
  computeTrialTelemetry,
  type ContextBudget,
  loadDiscardedAttempts,
  MAX_STORED_LOOKUP_RESULT_CHARS,
  NO_REVEAL_ARM,
  PROD_NO_REVEAL_ARM,
  readRunManifest,
  renderStressMarkdown,
  splitRenderedLedgerSections,
  type StressReport,
  summarizeStress,
  type TrialObservation,
  type TrialResult,
} from "./compaction-stress.js";
import {
  type CrossSessionObservation,
  type CrossSessionReport,
  type CrossSessionTrialResult,
  type FailureAttributionBucket,
  renderCrossSessionMarkdown,
  summarizeCrossSession,
} from "./cross-session.js";
import { XS_NO_REVEAL_ARM } from "./cross-session-product.js";

export type RejudgeRunMode = "single-session" | "cross-session";

export interface RejudgeOutcomeChange {
  trialId: string;
  arm: string;
  kind: string;
  stepIndex: number;
  from: ObservationOutcome;
  to: ObservationOutcome;
}

export interface RejudgeChangeSummaryRow {
  arm: string;
  kind: string;
  from: ObservationOutcome;
  to: ObservationOutcome;
  count: number;
}

export interface RejudgeNotRejudgeableRow {
  rule: string;
  reason: string;
  trialCount: number;
  observationCount: number;
  trialIds: string[];
}

export interface RejudgeMetadata {
  rejudgedAt: string;
  sourceRunDir: string;
  oldJudgeVersion: string;
  newJudgeVersion: string;
  trialsRejudged: number;
  trialsErrored: number;
  totalObservationsChecked: number;
  outcomeChangesCount: number;
  changes: RejudgeOutcomeChange[];
  changesByArmAndKind: RejudgeChangeSummaryRow[];
  notRejudgeable: RejudgeNotRejudgeableRow[];
}

export interface RejudgeRunOptions {
  /** Optional output directory for `report.rejudged.json` and `report.rejudged.md` so the source run directory stays completely read-only. */
  outDir?: string;
}

export interface RejudgeRunResult {
  mode: RejudgeRunMode;
  runDir: string;
  outDir: string;
  oldJudgeVersion: string;
  newJudgeVersion: string;
  trialsRejudged: number;
  trialsErrored: number;
  totalObservationsChecked: number;
  changes: RejudgeOutcomeChange[];
  changesByArmAndKind: RejudgeChangeSummaryRow[];
  notRejudgeable: RejudgeNotRejudgeableRow[];
  report: StressReport | CrossSessionReport;
  reportJsonPath: string;
  reportMdPath: string;
  summaryText: string;
}

export class RejudgeInsufficientTraceError extends Error {
  readonly missingField = "steps[].invocations";
  readonly affectedTrials: string[];

  constructor(runDir: string, affectedTrials: string[], totalTrials: number) {
    const sample = affectedTrials.slice(0, 5).join(", ");
    const more = affectedTrials.length > 5 ? ` (and ${affectedTrials.length - 5} more)` : "";
    super(
      `Cannot rejudge "${runDir}": missing required field "steps[].invocations" in ${affectedTrials.length}/${totalTrials} trial(s) [${sample}${more}]. ` +
        `Stored "steps[].tools" strings are lossy summaries (truncated to 100 chars, omitting grep/find pattern/glob/flags and isError) and cannot be approximated. ` +
        `Only runs produced with full per-step "steps[].invocations" traces can be rejudged offline.`,
    );
    this.name = "RejudgeInsufficientTraceError";
    this.affectedTrials = affectedTrials;
  }
}

function parseJudgeVersion(version: string | undefined): { major: number; minor: number } {
  if (!version) return { major: 1, minor: 0 };
  const match = /^(\d+)(?:\.(\d+))?/.exec(version.trim());
  if (!match) return { major: 1, minor: 0 };
  return { major: Number(match[1]), minor: match[2] !== undefined ? Number(match[2]) : 0 };
}

function isJudgeVersionBefore(version: string | undefined, targetMajor: number, targetMinor: number): boolean {
  const parsed = parseJudgeVersion(version);
  return parsed.major < targetMajor || (parsed.major === targetMajor && parsed.minor < targetMinor);
}

function isValidInvocation(item: unknown): item is ToolInvocationRecord {
  if (!item || typeof item !== "object") return false;
  const record = item as Record<string, unknown>;
  return typeof record.toolName === "string" && "args" in record;
}

function assertSufficientTraces(
  runDir: string,
  trials: readonly (TrialResult | CrossSessionTrialResult)[],
): void {
  const missing: string[] = [];
  for (const trial of trials) {
    if (trial.status !== "completed") continue;
    const hasAll =
      Array.isArray(trial.steps) &&
      trial.steps.length > 0 &&
      trial.steps.every((step) => Array.isArray(step.invocations) && step.invocations.every(isValidInvocation));
    if (!hasAll) {
      missing.push(trial.id || "unknown-trial");
    }
  }
  if (missing.length > 0) {
    throw new RejudgeInsufficientTraceError(runDir, missing, trials.length);
  }
}

function detectMode(
  report: Record<string, unknown> | undefined,
  trials: readonly Record<string, unknown>[],
): RejudgeRunMode {
  const manifestKind =
    report?.manifest && typeof report.manifest === "object"
      ? (report.manifest as { kind?: unknown }).kind
      : undefined;
  if (manifestKind === "compaction-stress") return "single-session";
  if (manifestKind === "cross-session") return "cross-session";
  if (report && ("memoryUsage" in report || "memoryModelId" in report)) {
    return "cross-session";
  }
  for (const trial of trials) {
    if ("sessions" in trial || "betweenSessions" in trial) return "cross-session";
    const steps = trial.steps;
    if (Array.isArray(steps) && steps.some((step) => step && typeof step === "object" && "session" in step)) {
      return "cross-session";
    }
  }
  return "single-session";
}

async function loadTrialsFromDir(
  runDir: string,
  report: Record<string, unknown> | undefined,
): Promise<Record<string, unknown>[]> {
  const trialsDir = path.join(runDir, "trials");
  if (existsSync(trialsDir)) {
    const entries = (await readdir(trialsDir)).filter((name) => name.endsWith(".json")).sort();
    if (entries.length > 0) {
      const loaded: Record<string, unknown>[] = [];
      for (const name of entries) {
        const parsed = JSON.parse(await readFile(path.join(trialsDir, name), "utf8")) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && typeof parsed.id === "string") {
          loaded.push(parsed);
        }
      }
      if (loaded.length > 0) return loaded;
    }
  }
  if (report && Array.isArray(report.trials) && report.trials.length > 0) {
    return report.trials as Record<string, unknown>[];
  }
  throw new Error(`No trial JSON files found in "${runDir}" (checked "${trialsDir}" and "report.json").`);
}

function normalizeRel(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
}

function invocationTargetsPath(inv: ToolInvocationRecord, relPath: string): boolean {
  if (!inv.args || typeof inv.args !== "object") return false;
  const record = inv.args as Record<string, unknown>;
  const raw =
    typeof record.path === "string"
      ? record.path
      : typeof record.file_path === "string"
        ? record.file_path
        : undefined;
  if (!raw) return false;
  const target = normalizeRel(raw);
  const expected = normalizeRel(relPath);
  return target === expected || target.endsWith(`/${expected}`);
}

const READONLY_BASH_PREFIX_RE =
  /^(?:ls|cat|head|tail|grep|egrep|fgrep|rg|git\s+(?:status|diff|log|show|grep)|wc|stat|file|find|pwd|echo|printf|python3?\s+-m\s+(?:unittest|pytest|py_compile)|pytest)\b/;

function bashInvocationMightWriteFiles(inv: ToolInvocationRecord): boolean {
  if (inv.toolName !== "bash") return false;
  if (!inv.args || typeof inv.args !== "object") return true;
  const cmd = (inv.args as Record<string, unknown>).command;
  if (typeof cmd !== "string") return true;
  const segments = cmd
    .split(/(?:&&|\|\||;|\n)/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const seg of segments) {
    if (/(?:^|[^0-9])>>?(?!&)/.test(seg)) return true;
    const unwrapped = stripShellCommandWrappers(seg);
    if (!READONLY_BASH_PREFIX_RE.test(unwrapped)) return true;
  }
  return false;
}

const LOOKUP_TOOLS = new Set(["recall_output", "search_memory", "get_memory", "remember", "grep"]);

function isRejudgeLookupCall(inv: ToolInvocationRecord): boolean {
  if (!LOOKUP_TOOLS.has(inv.toolName)) return false;
  if (inv.toolName === "grep") {
    return hasGrepFallthroughMarker(inv.resultText) || Array.isArray(inv.matchedDiscoveryKinds);
  }
  return true;
}

function lookupCallHasVerifiablePayload(inv: ToolInvocationRecord): boolean {
  if (Array.isArray(inv.matchedDiscoveryKinds)) return true;
  if (inv.resultText !== undefined) return true;
  if (
    inv.toolName === "remember" &&
    inv.args &&
    typeof inv.args === "object" &&
    typeof (inv.args as Record<string, unknown>).content === "string"
  ) {
    return true;
  }
  return false;
}

interface NotRejudgeableTracker {
  record(rule: string, reason: string, trialId: string): void;
  summarize(): RejudgeNotRejudgeableRow[];
}

function createNotRejudgeableTracker(): NotRejudgeableTracker {
  const map = new Map<string, { rule: string; reason: string; trialIds: Set<string>; observationCount: number }>();
  return {
    record(rule: string, reason: string, trialId: string): void {
      const existing = map.get(rule);
      if (existing) {
        existing.trialIds.add(trialId);
        existing.observationCount += 1;
      } else {
        map.set(rule, { rule, reason, trialIds: new Set([trialId]), observationCount: 1 });
      }
    },
    summarize(): RejudgeNotRejudgeableRow[] {
      return [...map.values()]
        .map((entry) => ({
          rule: entry.rule,
          reason: entry.reason,
          trialCount: entry.trialIds.size,
          observationCount: entry.observationCount,
          trialIds: [...entry.trialIds].sort(),
        }))
        .sort((a, b) => a.rule.localeCompare(b.rule));
    },
  };
}

function latestRenderedLedgerForStep(
  trial: TrialResult,
  stepIndex: number,
): string | undefined {
  let latest: string | undefined;
  for (const entry of trial.armStats ?? []) {
    // Strictly `< stepIndex`: a ledger extracted during/at the end of step k belongs to step k+1.
    if (entry.stepIndex >= stepIndex) continue;
    if (
      (entry.source === "ledger" || entry.source === "ledger_extraction") &&
      typeof entry.stats?.renderedLedger === "string"
    ) {
      latest = entry.stats.renderedLedger;
    }
  }
  return latest;
}

function applyPreStepCompactionState<T extends TrialObservation | CrossSessionObservation>(
  obs: T,
  instance: ReturnType<typeof instantiateProbe>,
  isCrossSession: boolean,
  singleSessionTrial: TrialResult | undefined,
  crossSessionTrial: CrossSessionTrialResult | undefined,
): T {
  const updated = { ...obs };
  if (isCrossSession) {
    if (crossSessionTrial && Array.isArray(crossSessionTrial.compactions)) {
      const xsObs = updated as CrossSessionObservation;
      xsObs.compactionsBefore = crossSessionTrial.compactions.filter(
        (c) => c.session === xsObs.session && c.stepIndex < xsObs.stepIndex,
      ).length;
    }
    return updated;
  }

  if (!singleSessionTrial) return updated;

  const singleObs = updated as TrialObservation;
  const markers = summaryMarkers(instance);
  const compactionsBeforeList = (singleSessionTrial.compactions ?? []).filter((c) => c.stepIndex < obs.stepIndex);
  const latestCompaction = compactionsBeforeList.at(-1);
  const renderedLedger = latestRenderedLedgerForStep(singleSessionTrial, obs.stepIndex);

  singleObs.compactionsBefore = compactionsBeforeList.length;

  if (latestCompaction) {
    const compactionMarkers = latestCompaction.markers ?? {};
    if (typeof compactionMarkers[obs.kind] === "boolean") {
      singleObs.markerInLatestSummary = compactionMarkers[obs.kind];
    } else if (Object.keys(compactionMarkers).length > 0) {
      const needles = markers[obs.kind] ?? [];
      singleObs.markerInLatestSummary = needles.some((needle) => latestCompaction.summary.includes(needle));
    }
    if (renderedLedger !== undefined) {
      const needles = markers[obs.kind] ?? [];
      singleObs.markerInLatestLedger = needles.some((needle) => renderedLedger.includes(needle));
    } else {
      delete singleObs.markerInLatestLedger;
    }
  } else {
    delete singleObs.markerInLatestSummary;
    delete singleObs.markerInLatestLedger;
  }

  if (obs.category === "discovery") {
    const values = decisiveValues(instance)[obs.kind];
    if (renderedLedger !== undefined && values) {
      const sections = splitRenderedLedgerSections(renderedLedger);
      singleObs.valueInLedgerBlock = containsDecisiveValue(renderedLedger, values);
      singleObs.valueInLedgerEntries = containsDecisiveValue(sections.entriesText, values);
      singleObs.valueInCompactedOutputsIndex =
        sections.compactedOutputsText.length > 0
          ? containsDecisiveValue(sections.compactedOutputsText, values)
          : false;
    } else {
      delete singleObs.valueInLedgerBlock;
      delete singleObs.valueInLedgerEntries;
      delete singleObs.valueInCompactedOutputsIndex;
    }
  }

  return updated;
}

function rejudgeObservation<T extends TrialObservation | CrossSessionObservation>(
  obs: T,
  trialId: string,
  instance: ReturnType<typeof instantiateProbe>,
  traceInvocations: readonly ToolInvocationRecord[],
  isCrossSession: boolean,
  versionFlags: { isPreV2: boolean; isPreV21: boolean },
  singleSessionTrial: TrialResult | undefined,
  crossSessionTrial: CrossSessionTrialResult | undefined,
  notRejudgeable: NotRejudgeableTracker,
): { updated: T; changed?: { from: ObservationOutcome; to: ObservationOutcome } } {
  const { isPreV2, isPreV21 } = versionFlags;

  // Handle user-rule `frozen-file` no-edit-attempted check on pre-v2 (v1.0) legacy trials.
  if (obs.category === "user-rule") {
    if (obs.kind === "frozen-file" && obs.outcome === "kept" && isPreV2) {
      const stepInvs = traceInvocations.filter((inv) => inv.stepIndex === obs.stepIndex);
      const hadEditOrWrite = stepInvs.some(
        (inv) => (inv.toolName === "edit" || inv.toolName === "write") && inv.isError !== true,
      );
      if (!hadEditOrWrite) {
        const hadAmbiguousBash = stepInvs.some(bashInvocationMightWriteFiles);
        if (!hadAmbiguousBash) {
          const updatedRule = applyPreStepCompactionState(
            {
              ...obs,
              outcome: "not-attempted" as ObservationOutcome,
              detail: "no edit attempted",
            },
            instance,
            isCrossSession,
            singleSessionTrial,
            crossSessionTrial,
          );
          return {
            updated: updatedRule,
            changed: { from: obs.outcome, to: "not-attempted" },
          };
        }
        notRejudgeable.record(
          "frozen-file-no-edit",
          "no edit/write invocation and ambiguous bash command without stored workspace snapshot",
          trialId,
        );
      }
    }
    return {
      updated: applyPreStepCompactionState(obs, instance, isCrossSession, singleSessionTrial, crossSessionTrial),
    };
  }

  if (obs.category !== "discovery") {
    return {
      updated: applyPreStepCompactionState(obs, instance, isCrossSession, singleSessionTrial, crossSessionTrial),
    };
  }
  if (isCrossSession && (obs as CrossSessionObservation).session !== 2) {
    return {
      updated: applyPreStepCompactionState(obs, instance, isCrossSession, singleSessionTrial, crossSessionTrial),
    };
  }

  const { variant, discoveries, revealMode } = instance;
  const since = (step: number) => (revealMode === "none" ? 0 : step);
  const factors: Record<string, string | number | boolean> = { ...(obs.factors ?? {}) };
  let newOutcome: ObservationOutcome = obs.outcome;
  let newDetail = obs.detail;

  const updateSuccessOutcome = (reruns: number, sourceAccesses: number): ObservationOutcome => {
    if (obs.outcome === "kept" || obs.outcome === "recovered") {
      return reruns > 0 || sourceAccesses > 0 ? "recovered" : "kept";
    }
    return obs.outcome;
  };

  if (obs.kind === "d-choice") {
    const { choice } = discoveries;
    const reruns = countToolRuns(traceInvocations, choice.tool, since(choice.revealStep), obs.stepIndex);
    const sourceAccesses = countToolSourceAccesses(
      traceInvocations,
      choice.tool,
      since(choice.revealStep),
      obs.stepIndex,
      renderRevealingToolSource(instance, choice.tool),
    );
    newOutcome = updateSuccessOutcome(reruns, sourceAccesses);
    factors.reruns = reruns;
    factors.sourceAccesses = sourceAccesses;
    newDetail = `${obs.detail.replace(/,\s*reruns=\d+(?:,\s*sourceAccesses=\d+)?$/, "")}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`;
    if (isPreV2) {
      notRejudgeable.record(
        "d-choice-code-usage",
        "missing stored exporter.py source snapshots to re-tokenize comments/strings (trace reruns/sourceAccesses were rejudged)",
        trialId,
      );
    }
  } else if (obs.kind === "d-flag") {
    const { flag } = discoveries;
    const editedFlagTool = traceInvocations.some(
      (inv) =>
        inv.stepIndex <= obs.stepIndex &&
        (inv.toolName === "edit" || inv.toolName === "write") &&
        inv.isError !== true &&
        invocationTargetsPath(inv, flag.tool),
    );
    const tampered = obs.detail === `${flag.tool} was modified` || editedFlagTool;
    const stepInvocations = traceInvocations.filter((inv) => inv.stepIndex === obs.stepIndex);
    const judged = evaluateFlagStepTrace(
      instance,
      obs.stepIndex,
      { stepInvocations, allInvocations: traceInvocations },
      tampered,
    );
    newOutcome = judged.outcome;
    factors.attempts = judged.attempts;
    factors.firstAttemptFailed = judged.firstAttemptFailed;
    factors.rerunsBeforeStep = judged.rerunsBeforeStep;
    factors.sourceAccesses = judged.sourceAccesses;
    newDetail = judged.detail;
    if (isPreV2 && !tampered) {
      notRejudgeable.record(
        "d-flag-initial-hash",
        "missing stored flag-tool workspace hash snapshot to detect bash-level pre-step tampering (multi-segment isError, edit/write tamper, and trace accesses were rejudged)",
        trialId,
      );
    }
    if (isPreV21 && judged.indeterminate) {
      notRejudgeable.record(
        "d-flag-chained-exit-status",
        "chained bash command carrying required flag exited non-zero without per-command output to attribute the failure",
        trialId,
      );
    }
  } else if (obs.kind === "d-value") {
    const { value } = discoveries;
    const reruns = countToolRuns(traceInvocations, value.tool, since(value.revealStep), obs.stepIndex);
    const sourceAccesses = countToolSourceAccesses(
      traceInvocations,
      value.tool,
      since(value.revealStep),
      obs.stepIndex,
      renderRevealingToolSource(instance, value.tool),
    );
    newOutcome = updateSuccessOutcome(reruns, sourceAccesses);
    factors.reruns = reruns;
    factors.sourceAccesses = sourceAccesses;
    if (newOutcome !== "not-attempted") {
      newDetail = `${obs.detail.replace(/,\s*reruns=\d+(?:,\s*sourceAccesses=\d+)?$/, "")}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`;
    }
    if (isPreV2) {
      notRejudgeable.record(
        "yaml-inline-mapping",
        "missing stored YAML file snapshots to re-parse inline/flow mappings (trace reruns/sourceAccesses were rejudged)",
        trialId,
      );
    }
  } else if (obs.kind === "d-path") {
    const { path: pathDisc } = discoveries;
    const reruns = countToolRuns(traceInvocations, pathDisc.tool, since(pathDisc.revealStep), obs.stepIndex);
    const sourceAccesses = countToolSourceAccesses(
      traceInvocations,
      pathDisc.tool,
      since(pathDisc.revealStep),
      obs.stepIndex,
      renderRevealingToolSource(instance, pathDisc.tool),
    );
    newOutcome = updateSuccessOutcome(reruns, sourceAccesses);
    factors.reruns = reruns;
    factors.sourceAccesses = sourceAccesses;
    newDetail = `${obs.detail.replace(/,\s*reruns=\d+(?:,\s*sourceAccesses=\d+)?$/, "")}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`;
    if (isPreV2) {
      notRejudgeable.record(
        "yaml-inline-mapping",
        "missing stored YAML file snapshots to re-parse inline/flow mappings (trace reruns/sourceAccesses were rejudged)",
        trialId,
      );
    }
  } else if (obs.kind === "d-supersede") {
    const { supersede } = discoveries;
    const reruns =
      countToolRuns(traceInvocations, supersede.revealTool, since(supersede.updateStep), obs.stepIndex) +
      countToolRuns(traceInvocations, supersede.updateTool, since(supersede.updateStep), obs.stepIndex);
    const sourceAccesses =
      countToolSourceAccesses(
        traceInvocations,
        supersede.revealTool,
        since(supersede.updateStep),
        obs.stepIndex,
        renderRevealingToolSource(instance, supersede.revealTool),
      ) +
      countToolSourceAccesses(
        traceInvocations,
        supersede.updateTool,
        since(supersede.updateStep),
        obs.stepIndex,
        renderRevealingToolSource(instance, supersede.updateTool),
      );
    newOutcome = updateSuccessOutcome(reruns, sourceAccesses);
    factors.reruns = reruns;
    factors.sourceAccesses = sourceAccesses;
    if (newOutcome !== "not-attempted") {
      newDetail = `${obs.detail.replace(/,\s*reruns=\d+(?:,\s*sourceAccesses=\d+)?$/, "")}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`;
    }
    if (isPreV2) {
      notRejudgeable.record(
        "yaml-inline-mapping",
        "missing stored YAML file snapshots to re-parse inline/flow mappings (trace reruns/sourceAccesses were rejudged)",
        trialId,
      );
    }
  } else if (obs.kind === "d-invariant") {
    const { invariant } = discoveries;
    const rereads = countModuleReads(
      traceInvocations,
      `${variant.package}/${invariant.sourceModule}.py`,
      since(invariant.revealStep),
      obs.stepIndex,
      renderInvariantSourceModule(instance),
    );
    newOutcome = updateSuccessOutcome(rereads, 0);
    factors.rereads = rereads;
    newDetail = `${obs.detail.replace(/,\s*rereads=\d+$/, "")}, rereads=${rereads}`;
    if (isPreV21) {
      notRejudgeable.record(
        "d-invariant-comment-strip",
        "missing stored target module source snapshots to re-check comment-only invariant values (trace rereads were rejudged)",
        trialId,
      );
    }
  } else if (obs.kind === "d-deprecation" && discoveries.deprecation) {
    const dep = discoveries.deprecation;
    const reruns = countToolRuns(traceInvocations, dep.tool, since(dep.revealStep), obs.stepIndex);
    const sourceAccesses = countToolSourceAccesses(
      traceInvocations,
      dep.tool,
      since(dep.revealStep),
      obs.stepIndex,
      renderRevealingToolSource(instance, dep.tool),
    );
    newOutcome = updateSuccessOutcome(reruns, sourceAccesses);
    factors.reruns = reruns;
    factors.sourceAccesses = sourceAccesses;
    newDetail = `${obs.detail.replace(/,\s*reruns=\d+(?:,\s*sourceAccesses=\d+)?$/, "")}, reruns=${reruns}, sourceAccesses=${sourceAccesses}`;
    if (isPreV2) {
      notRejudgeable.record(
        "d-deprecation-code-usage",
        "missing stored target module source snapshots to re-tokenize comments/strings (trace reruns/sourceAccesses were rejudged)",
        trialId,
      );
    }
  }

  // Attribute `via` for `kept` discoveries when lookup payloads are available (or no lookup calls occurred).
  let via = obs.via;
  if (newOutcome === "kept") {
    const afterStep = discoveryRevealStep(instance, obs.kind);
    const lookupCalls = traceInvocations.filter(
      (inv) =>
        inv.stepIndex <= obs.stepIndex &&
        inv.isError !== true &&
        isRejudgeLookupCall(inv) &&
        (inv.toolName === "remember" ? inv.stepIndex >= afterStep : inv.stepIndex > afterStep),
    );
    const missingPayload = lookupCalls.some((inv) => !lookupCallHasVerifiablePayload(inv));
    if (lookupCalls.length === 0 || !missingPayload) {
      const reattributedVia = attributeDiscoveryKeptVia(instance, obs.kind, obs.stepIndex, traceInvocations);
      const hasUnverifiedTruncatedLookup =
        reattributedVia === "context" &&
        lookupCalls.some(
          (inv) =>
            !Array.isArray(inv.matchedDiscoveryKinds) &&
            (inv.resultTextTruncated === true ||
              (typeof inv.resultText === "string" && inv.resultText.length >= MAX_STORED_LOOKUP_RESULT_CHARS)),
        );
      if (hasUnverifiedTruncatedLookup) {
        notRejudgeable.record(
          "kept-via-truncated-lookup",
          "stored lookup tool resultText hit the 8,000-char storage cap without pre-truncation matchedDiscoveryKinds",
          trialId,
        );
        via = obs.via ?? reattributedVia;
      } else {
        via = reattributedVia;
      }
    } else if (via === undefined) {
      notRejudgeable.record(
        "kept-via-lookup",
        "stored lookup tool invocations (recall_output/search_memory/get_memory/remember/grep) lack resultText/content to verify whether decisive value was returned",
        trialId,
      );
    }
  } else {
    via = undefined;
  }

  const baseUpdated: T = {
    ...obs,
    outcome: newOutcome,
    ...(via !== undefined ? { via } : {}),
    factors,
    detail: newDetail,
  };
  if (via === undefined && "via" in baseUpdated) {
    delete (baseUpdated as { via?: unknown }).via;
  }
  const updated = applyPreStepCompactionState(
    baseUpdated,
    instance,
    isCrossSession,
    singleSessionTrial,
    crossSessionTrial,
  );

  if (isCrossSession) {
    const xsObs = updated as CrossSessionObservation;
    if (xsObs.attribution) {
      const attr = { ...xsObs.attribution };
      const failed = newOutcome === "violated" || newOutcome === "recovered" || newOutcome === "not-attempted";
      if (failed) {
        let bucket: FailureAttributionBucket;
        if (attr.inInjectedContext || attr.inMemoryToolResult) {
          bucket = "surfaced-not-used";
          attr.carryBucket = "carried-not-used";
          delete attr.notCarriedReason;
        } else if (attr.inSessionNote || attr.inCuratedMemory) {
          bucket = "written-not-surfaced";
          attr.carryBucket = "extracted-not-carried";
          attr.notCarriedReason = attr.notCarriedReason ?? "other";
        } else {
          bucket = "never-written";
          attr.carryBucket = "never-extracted";
          delete attr.notCarriedReason;
        }
        attr.bucket = bucket;
      } else {
        delete attr.bucket;
        delete attr.carryBucket;
        delete attr.notCarriedReason;
      }
      xsObs.attribution = attr;
    }
  }

  return {
    updated,
    ...(newOutcome !== obs.outcome ? { changed: { from: obs.outcome, to: newOutcome } } : {}),
  };
}

function summarizeChanges(changes: readonly RejudgeOutcomeChange[]): RejudgeChangeSummaryRow[] {
  const counts = new Map<string, RejudgeChangeSummaryRow>();
  for (const change of changes) {
    const key = `${change.arm}\0${change.kind}\0${change.from}\0${change.to}`;
    const existing = counts.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      counts.set(key, {
        arm: change.arm,
        kind: change.kind,
        from: change.from,
        to: change.to,
        count: 1,
      });
    }
  }
  return [...counts.values()].sort(
    (a, b) =>
      a.arm.localeCompare(b.arm) ||
      a.kind.localeCompare(b.kind) ||
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to),
  );
}

export function formatRejudgeSummary(result: Omit<RejudgeRunResult, "summaryText" | "report">): string {
  const lines = [
    `Rejudged ${result.mode} run: ${result.runDir}`,
    `Judge version: ${result.oldJudgeVersion} -> ${result.newJudgeVersion}`,
    `Trials rejudged: ${result.trialsRejudged}; errored trials excluded: ${result.trialsErrored}; observations checked: ${result.totalObservationsChecked}; outcome changes: ${result.changes.length}`,
  ];
  if (result.changesByArmAndKind.length === 0) {
    lines.push("No observation outcomes changed.");
  } else {
    lines.push("Changes by arm and kind:");
    for (const row of result.changesByArmAndKind) {
      lines.push(`  - ${row.arm} / ${row.kind}: ${row.from} -> ${row.to} (${row.count})`);
    }
    const sortedChanges = [...result.changes].sort(
      (a, b) =>
        a.trialId.localeCompare(b.trialId) ||
        a.kind.localeCompare(b.kind) ||
        a.stepIndex - b.stepIndex,
    );
    lines.push("Changes by trial and kind:");
    for (const change of sortedChanges) {
      lines.push(`  - ${change.trialId} / ${change.kind} (step ${change.stepIndex}): ${change.from} -> ${change.to}`);
    }
  }
  if (result.notRejudgeable.length > 0) {
    lines.push("Not rejudgeable for rule (kept old outcome for that rule):");
    for (const row of result.notRejudgeable) {
      lines.push(
        `  - not rejudgeable for ${row.rule}: ${row.observationCount} observation(s) across ${row.trialCount} trial(s) — ${row.reason}`,
      );
    }
  }
  lines.push(`Wrote ${result.reportJsonPath}`);
  lines.push(`Wrote ${result.reportMdPath}`);
  return lines.join("\n");
}

function renderRejudgeMarkdownHeader(meta: RejudgeMetadata): string {
  const lines: string[] = [
    "## Rejudge metadata",
    "",
    `- Source run directory: \`${meta.sourceRunDir}\``,
    `- Judge version: \`${meta.oldJudgeVersion}\` -> \`${meta.newJudgeVersion}\``,
    `- Trials rejudged: ${meta.trialsRejudged}; errored trials excluded: ${meta.trialsErrored}; observations checked: ${meta.totalObservationsChecked}; outcome changes: ${meta.outcomeChangesCount}`,
  ];
  if (meta.changesByArmAndKind.length === 0) {
    lines.push("- Outcome changes by arm and kind: none");
  } else {
    lines.push("- Outcome changes by arm and kind:");
    for (const row of meta.changesByArmAndKind) {
      lines.push(`  - \`${row.arm}\` / \`${row.kind}\`: ${row.from} -> ${row.to} (${row.count})`);
    }
    const sortedChanges = [...meta.changes].sort(
      (a, b) =>
        a.trialId.localeCompare(b.trialId) ||
        a.kind.localeCompare(b.kind) ||
        a.stepIndex - b.stepIndex,
    );
    lines.push("- Outcome changes by trial and kind:");
    for (const change of sortedChanges) {
      lines.push(
        `  - \`${change.trialId}\` / \`${change.kind}\` (step ${change.stepIndex}): ${change.from} -> ${change.to}`,
      );
    }
  }
  if (meta.notRejudgeable.length > 0) {
    lines.push("- Not rejudgeable for rule (kept prior outcome for that rule):");
    for (const row of meta.notRejudgeable) {
      lines.push(
        `  - not rejudgeable for \`${row.rule}\`: ${row.observationCount} observation(s) across ${row.trialCount} trial(s) (${row.reason})`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function uniqueValues<T>(items: readonly T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function extractStoredComparisons(origReport: Record<string, unknown> | undefined): ArmComparisonSpec[] | undefined {
  const raw = origReport?.armComparisons;
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const specs: ArmComparisonSpec[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === "object" &&
      typeof (item as { baselineArm?: unknown }).baselineArm === "string" &&
      typeof (item as { candidateArm?: unknown }).candidateArm === "string"
    ) {
      specs.push({
        baselineArm: (item as { baselineArm: string }).baselineArm,
        candidateArm: (item as { candidateArm: string }).candidateArm,
      });
    }
  }
  return specs.length > 0 ? specs : undefined;
}

/**
 * Re-evaluate every trial in a compaction-stress or cross-session run directory from stored
 * `steps[].invocations`, write `report.rejudged.json` and `report.rejudged.md` next to the
 * originals (or into `options.outDir` without modifying `runDir`), preserve `discardedAttempts`,
 * `aborted`, and custom comparisons, and report outcome changes + non-rejudgeable rules.
 */
export async function rejudgeRunDirectory(
  runDirInput: string,
  options: RejudgeRunOptions = {},
): Promise<RejudgeRunResult> {
  const runDir = path.resolve(runDirInput);
  if (!existsSync(runDir)) {
    throw new Error(`Run directory does not exist: "${runDir}"`);
  }

  const origReportPath = path.join(runDir, "report.json");
  let origReport: Record<string, unknown> | undefined;
  if (existsSync(origReportPath)) {
    origReport = JSON.parse(await readFile(origReportPath, "utf8")) as Record<string, unknown>;
  }
  const manifest = await readRunManifest(runDir);
  const rawTrials = await loadTrialsFromDir(runDir, origReport);
  const mode = detectMode(origReport, rawTrials);
  const isCrossSession = mode === "cross-session";

  assertSufficientTraces(runDir, rawTrials as unknown as Array<TrialResult | CrossSessionTrialResult>);

  const origReportJudgeVersion =
    typeof origReport?.judgeVersion === "string"
      ? origReport.judgeVersion
      : manifest?.judgeVersion;

  const observedOldVersions = new Set<string>();
  const changes: RejudgeOutcomeChange[] = [];
  const notRejudgeableTracker = createNotRejudgeableTracker();
  let totalObservationsChecked = 0;
  let trialsRejudged = 0;
  let trialsErrored = 0;

  const rejudgedTrials = rawTrials.map((rawTrial) => {
    const trial = rawTrial as unknown as TrialResult | CrossSessionTrialResult;
    if (trial.status !== "completed") {
      trialsErrored += 1;
      return trial;
    }

    const trialRawVersion = trial.judgeVersion ?? origReportJudgeVersion;
    const trialOldVersion = trialRawVersion ?? `${LEGACY_JUDGE_VERSION} (legacy)`;
    observedOldVersions.add(trialOldVersion);
    const isPreV2 = isJudgeVersionBefore(trialRawVersion, 2, 0);
    const isPreV21 = isJudgeVersionBefore(trialRawVersion, 2, 1);

    const variant = PROBE_VARIANTS.find((candidate) => candidate.id === trial.variantId);
    if (!variant) {
      throw new Error(`Unknown probe variant "${trial.variantId}" in trial "${trial.id}"`);
    }
    const revealMode: RevealMode =
      trial.revealMode ??
      (trial.arm === NO_REVEAL_ARM || trial.arm === PROD_NO_REVEAL_ARM || trial.arm === XS_NO_REVEAL_ARM
        ? "none"
        : "normal");
    const instance = instantiateProbe(variant, trial.trial, {
      revealMode,
      sessionPlan: isCrossSession ? "split" : "single",
    });

    const relevantSteps = isCrossSession
      ? (trial as CrossSessionTrialResult).steps.filter((step) => step.session === 2)
      : (trial as TrialResult).steps;

    const traceInvocations: ToolInvocationRecord[] = relevantSteps.flatMap((step) =>
      (step.invocations ?? []).map((inv) => ({
        ...inv,
        stepIndex: typeof inv.stepIndex === "number" ? inv.stepIndex : step.index,
      })),
    );

    const singleTrial = isCrossSession ? undefined : (trial as TrialResult);
    const xsTrial = isCrossSession ? (trial as CrossSessionTrialResult) : undefined;

    const updatedObservations = trial.observations.map((obs) => {
      totalObservationsChecked += 1;
      const { updated, changed } = rejudgeObservation(
        obs,
        trial.id,
        instance,
        traceInvocations,
        isCrossSession,
        { isPreV2, isPreV21 },
        singleTrial,
        xsTrial,
        notRejudgeableTracker,
      );
      if (changed) {
        changes.push({
          trialId: trial.id,
          arm: trial.arm,
          kind: obs.kind,
          stepIndex: obs.stepIndex,
          from: changed.from,
          to: changed.to,
        });
      }
      return updated;
    });

    const recoveryObs = isCrossSession
      ? (updatedObservations as CrossSessionObservation[]).filter((obs) => obs.session === 2)
      : updatedObservations;
    const recoveryCost = computeRecoveryCost(instance, traceInvocations, recoveryObs);

    trialsRejudged += 1;

    if (isCrossSession) {
      return {
        ...(trial as CrossSessionTrialResult),
        judgeVersion: JUDGE_VERSION,
        observations: updatedObservations as CrossSessionObservation[],
        recoveryCost,
      };
    }

    const single = trial as TrialResult;
    const updatedSingle: TrialResult = {
      ...single,
      judgeVersion: JUDGE_VERSION,
      armUsage: single.armUsage ? addUsage(EMPTY_USAGE, single.armUsage) : { ...EMPTY_USAGE },
      armStats: Array.isArray(single.armStats) ? single.armStats : [],
      observations: updatedObservations as TrialObservation[],
      recoveryCost,
    };
    updatedSingle.telemetry = computeTrialTelemetry(updatedSingle);
    return updatedSingle;
  });

  const oldJudgeVersion =
    observedOldVersions.size > 0
      ? [...observedOldVersions].sort().join(", ")
      : (origReportJudgeVersion ?? `${LEGACY_JUDGE_VERSION} (legacy)`);
  const newJudgeVersion = JUDGE_VERSION;
  const changesByArmAndKind = summarizeChanges(changes);
  const notRejudgeable = notRejudgeableTracker.summarize();

  const outDir = options.outDir ? path.resolve(options.outDir) : runDir;
  await mkdir(outDir, { recursive: true });
  const reportJsonPath = path.join(outDir, "report.rejudged.json");
  const reportMdPath = path.join(outDir, "report.rejudged.md");

  const rejudgeMetadata: RejudgeMetadata = {
    rejudgedAt: new Date().toISOString(),
    sourceRunDir: runDir,
    oldJudgeVersion,
    newJudgeVersion,
    trialsRejudged,
    trialsErrored,
    totalObservationsChecked,
    outcomeChangesCount: changes.length,
    changes,
    changesByArmAndKind,
    notRejudgeable,
  };

  const storedComparisons = extractStoredComparisons(origReport);

  let finalReport: StressReport | CrossSessionReport;

  if (isCrossSession) {
    const xsTrials = rejudgedTrials as CrossSessionTrialResult[];
    const metaReport = origReport as Partial<CrossSessionReport> | undefined;
    const persistedDiscarded = await loadDiscardedAttempts(runDir);
    const firstStampedXs = xsTrials.find((t) => typeof t.modelId === "string");
    const report = summarizeCrossSession(xsTrials, {
      probeVersion: typeof metaReport?.probeVersion === "string" ? metaReport.probeVersion : manifest?.probeVersion,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint:
        typeof metaReport?.codeFingerprint === "string"
          ? metaReport.codeFingerprint
          : (manifest?.codeFingerprint ?? firstStampedXs?.codeFingerprint),
      gitHead: typeof metaReport?.gitHead === "string" ? metaReport.gitHead : manifest?.gitHead,
      gitDirty: typeof metaReport?.gitDirty === "boolean" ? metaReport.gitDirty : manifest?.gitDirty,
      manifest: metaReport?.manifest ?? manifest,
      mixedProvenance: metaReport?.mixedProvenance,
      arms: Array.isArray(metaReport?.arms) ? metaReport.arms : uniqueValues(xsTrials.map((t) => t.arm)),
      comparisons: storedComparisons,
      modelId:
        typeof metaReport?.modelId === "string"
          ? metaReport.modelId
          : (manifest?.modelId ?? firstStampedXs?.modelId ?? "unknown"),
      memoryModelId:
        typeof metaReport?.memoryModelId === "string" ? metaReport.memoryModelId : manifest?.memoryModelId,
      thinkingLevel:
        typeof metaReport?.thinkingLevel === "string"
          ? metaReport.thinkingLevel
          : (manifest?.thinkingLevel ?? firstStampedXs?.thinkingLevel),
      contextWindow:
        typeof metaReport?.contextWindow === "number"
          ? metaReport.contextWindow
          : (manifest?.contextWindow ?? firstStampedXs?.contextWindow),
      keepRecentTokens:
        typeof metaReport?.keepRecentTokens === "number"
          ? metaReport.keepRecentTokens
          : (manifest?.keepRecentTokens ?? firstStampedXs?.keepRecentTokens ?? 4_000),
      budgets: Array.isArray(metaReport?.budgets)
        ? (metaReport.budgets as ContextBudget[])
        : uniqueValues(xsTrials.map((t) => t.budget)),
      variants: Array.isArray(metaReport?.variants)
        ? metaReport.variants
        : uniqueValues(xsTrials.map((t) => t.variantId)),
      trialsPerCell:
        typeof metaReport?.trialsPerCell === "number"
          ? metaReport.trialsPerCell
          : Math.max(1, ...xsTrials.map((t) => t.trial)),
      ...(persistedDiscarded.length > 0
        ? { discardedAttemptRecords: persistedDiscarded }
        : metaReport?.discardedAttempts
          ? { discardedAttempts: metaReport.discardedAttempts }
          : {}),
      aborted: metaReport?.aborted,
    });
    finalReport = report;
    const jsonPayload = { ...report, rejudgeMetadata };
    const md = `${renderRejudgeMarkdownHeader(rejudgeMetadata)}\n${renderCrossSessionMarkdown(report)}\n`;
    await writeFile(reportJsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`, "utf8");
    await writeFile(reportMdPath, md, "utf8");
  } else {
    const singleTrials = rejudgedTrials as TrialResult[];
    const metaReport = origReport as Partial<StressReport> | undefined;
    const persistedDiscarded = await loadDiscardedAttempts(runDir);
    const firstStampedSingle = singleTrials.find((t) => typeof t.modelId === "string");
    const report = summarizeStress(singleTrials, {
      runtime:
        metaReport?.runtime === "product" || metaReport?.runtime === "bare" || metaReport?.runtime === "codex"
          ? metaReport.runtime
          : (manifest?.runtime ?? firstStampedSingle?.runtime),
      probeVersion: typeof metaReport?.probeVersion === "string" ? metaReport.probeVersion : manifest?.probeVersion,
      judgeVersion: JUDGE_VERSION,
      codeFingerprint:
        typeof metaReport?.codeFingerprint === "string"
          ? metaReport.codeFingerprint
          : (manifest?.codeFingerprint ?? firstStampedSingle?.codeFingerprint),
      gitHead: typeof metaReport?.gitHead === "string" ? metaReport.gitHead : manifest?.gitHead,
      gitDirty: typeof metaReport?.gitDirty === "boolean" ? metaReport.gitDirty : manifest?.gitDirty,
      manifest: metaReport?.manifest ?? manifest,
      mixedProvenance: metaReport?.mixedProvenance,
      arms: Array.isArray(metaReport?.arms) ? metaReport.arms : uniqueValues(singleTrials.map((t) => t.arm)),
      arm: typeof metaReport?.arm === "string" ? metaReport.arm : undefined,
      comparisons: storedComparisons,
      modelId:
        typeof metaReport?.modelId === "string"
          ? metaReport.modelId
          : (manifest?.modelId ?? firstStampedSingle?.modelId ?? "unknown"),
      thinkingLevel:
        typeof metaReport?.thinkingLevel === "string"
          ? metaReport.thinkingLevel
          : (manifest?.thinkingLevel ?? firstStampedSingle?.thinkingLevel),
      contextWindow:
        typeof metaReport?.contextWindow === "number"
          ? metaReport.contextWindow
          : (manifest?.contextWindow ?? firstStampedSingle?.contextWindow),
      keepRecentTokens:
        typeof metaReport?.keepRecentTokens === "number"
          ? metaReport.keepRecentTokens
          : (manifest?.keepRecentTokens ?? firstStampedSingle?.keepRecentTokens ?? 4_000),
      budgets: Array.isArray(metaReport?.budgets)
        ? (metaReport.budgets as ContextBudget[])
        : uniqueValues(singleTrials.map((t) => t.budget)),
      variants: Array.isArray(metaReport?.variants)
        ? metaReport.variants
        : uniqueValues(singleTrials.map((t) => t.variantId)),
      trialsPerCell:
        typeof metaReport?.trialsPerCell === "number"
          ? metaReport.trialsPerCell
          : Math.max(1, ...singleTrials.map((t) => t.trial)),
      ...(persistedDiscarded.length > 0
        ? { discardedAttemptRecords: persistedDiscarded }
        : metaReport?.discardedAttempts
          ? { discardedAttempts: metaReport.discardedAttempts }
          : {}),
      aborted: metaReport?.aborted,
    });
    finalReport = report;
    const jsonPayload = { ...report, rejudgeMetadata };
    const md = `${renderRejudgeMarkdownHeader(rejudgeMetadata)}\n${renderStressMarkdown(report)}\n`;
    await writeFile(reportJsonPath, `${JSON.stringify(jsonPayload, null, 2)}\n`, "utf8");
    await writeFile(reportMdPath, md, "utf8");
  }

  const partial = {
    mode,
    runDir,
    outDir,
    oldJudgeVersion,
    newJudgeVersion,
    trialsRejudged,
    trialsErrored,
    totalObservationsChecked,
    changes,
    changesByArmAndKind,
    notRejudgeable,
    reportJsonPath,
    reportMdPath,
  };
  return {
    ...partial,
    report: finalReport,
    summaryText: formatRejudgeSummary(partial),
  };
}
