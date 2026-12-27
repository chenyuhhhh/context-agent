import { consolidateMemory, MAX_GLOBAL_CHARS, type ConsolidationOutcome } from "../memory/consolidate.js";
import { redactSecrets } from "../memory/redaction.js";
import type { EventLog } from "../observability/event-log.js";

function consolidationSummary(outcome: ConsolidationOutcome): Record<string, unknown> {
  const data: Record<string, unknown> = { status: outcome.status };
  if ("usage" in outcome && outcome.usage) data.usage = outcome.usage;
  if (outcome.status === "completed") {
    data.charsWritten = outcome.charsWritten;
    data.topicsWritten = outcome.topicsWritten;
    data.cleaned = outcome.cleanedStems.length;
    if (outcome.stalePathsDetected) data.stalePathsDetected = outcome.stalePathsDetected;
    if (outcome.redacted) data.redacted = outcome.redacted;
  } else if (outcome.status === "nothing-to-consolidate") {
    data.declined = outcome.declinedStems.length;
  } else {
    data.reason = outcome.reason;
  }
  return data;
}

/** Keep consolidation and its audit at runtime scope, independent of session replacement. */
export async function consolidateWorkspace(
  options: Parameters<typeof consolidateMemory>[0],
  eventLog: EventLog,
  sessionId: string,
  observe: (outcome: ConsolidationOutcome) => void,
): Promise<void> {
  const audit = (data: Record<string, unknown>) => eventLog.append({
    category: "memory", type: "memory_consolidation", projectId: options.projectRoot, sessionId, data,
  });
  let reportedSize: number | undefined;
  const onOversizedGlobal = (chars: number) => {
    if (chars > MAX_GLOBAL_CHARS && chars !== reportedSize) {
      reportedSize = chars;
      void audit({ status: "global_memory_oversized", chars });
    }
  };
  // Check even when consolidation skips the session or has no notes to process.
  const checkSize = options.store.readCurated("global").then(text => onOversizedGlobal(text.length)).catch(() => {});
  const outcome = await consolidateMemory({ ...options, onOversizedGlobal }).catch(
    (error): ConsolidationOutcome => ({ status: "failed", reason: error instanceof Error ? error.message : String(error) }),
  );
  const safe = "reason" in outcome ? { ...outcome, reason: redactSecrets(outcome.reason).content } : outcome;
  const recorded = audit(consolidationSummary(safe));
  observe(safe);
  await Promise.all([checkSize, recorded]);
}
