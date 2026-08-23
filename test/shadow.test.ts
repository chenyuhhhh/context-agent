import { describe, expect, it, vi } from "vitest";
import type { ManagedRunResult, RunResult } from "../src/agent-runtime/results.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { createShadowReport, renderShadowReport } from "../src/shadow/reporting.js";
import { BENCHMARK_SHADOW_PROFILE, PRODUCT_SHADOW_PROFILE } from "../src/shadow/profile.js";
import { ShadowRunner } from "../src/shadow/runner.js";
import { ShadowScheduler } from "../src/shadow/scheduler.js";
import { serializeShadowTrajectory } from "../src/shadow/trajectory.js";

function completed(runId: string, kind: "evidence-verification" | "completion-review", verdict: "pass" | "issues" = "pass"): RunResult {
  const issues = verdict === "issues" ? [{
    severity: "blocker" as const,
    summary: "Acceptance evidence is missing",
    evidence: [{ kind: "file" as const, source: "src/index.ts" }],
    suggestedFix: "Record the relevant validation.",
  }] : [];
  return {
    runId,
    status: "completed",
    summary: "review complete",
    evidence: [{ kind: "file", source: "src/index.ts", verified: true }],
    validation: [],
    changedFiles: [],
    workingNotes: [],
    memoryCandidates: [],
    usage: { ...EMPTY_USAGE, modelCalls: 1 },
    shadowReport: { kind, verdict, summary: "independent review", issues, questions: [], patchSuggestions: [] },
  };
}

const baseRequest = {
  projectId: "project-1",
  taskId: "task-1",
  task: "Verify the implementation",
  context: "Accepted plan and measured evidence",
};

describe("Shadow runtime profiles", () => {
  it("keeps product and benchmark limits separate and aligned with pi-shadow-mind", () => {
    expect(PRODUCT_SHADOW_PROFILE).toMatchObject({ shadowTimeoutMs: 300_000, headlessDrainTimeoutMs: 120_000, thinkingLevel: "low", maxParallelShadows: 2 });
    expect(PRODUCT_SHADOW_PROFILE.maxInspectionCalls).toBeUndefined();
    expect(BENCHMARK_SHADOW_PROFILE).toMatchObject({ shadowTimeoutMs: 45_000, headlessDrainTimeoutMs: 240_000, thinkingLevel: "off", maxParallelShadows: 2, maxInspectionCalls: 2 });
    expect(PRODUCT_SHADOW_PROFILE).toMatchObject({ heartbeatProbability: 1 / 3, evidenceActivationProbability: 0.3 });
    expect(BENCHMARK_SHADOW_PROFILE).toMatchObject({ heartbeatProbability: 1 / 3, evidenceActivationProbability: 0.3 });
  });
});

describe("Shadow trajectory", () => {
  it("provides current tool evidence without leaking Main reasoning", () => {
    const trajectory = serializeShadowTrajectory([
      { role: "user", content: [{ type: "text", text: "fix it" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "secret" }, { type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }] },
      { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: "10 tests passed" }] },
    ]);
    expect(trajectory).toContain("bash");
    expect(trajectory).toContain("10 tests passed");
    expect(trajectory).not.toContain("secret");
  });
});

describe("Shadow reporting", () => {
  it("preserves a typed issues verdict and attributable suggestions", () => {
    const report = createShadowReport({
      ...baseRequest,
      kind: "completion-review",
      activation: "completion-advisory",
      result: completed("run-1", "completion-review", "issues"),
      now: () => new Date("2026-08-21T00:00:00.000Z"),
    });
    expect(report.verdict).toBe("issues");
    expect(report.issues[0]?.evidence[0]?.source).toBe("src/index.ts");
    expect(renderShadowReport(report)).toContain("Suggested fix");
  });

  it("fails closed for a missing or inconsistent typed report", () => {
    const result = completed("run-2", "evidence-verification");
    delete result.shadowReport;
    const report = createShadowReport({
      ...baseRequest,
      kind: "completion-review",
      activation: "completion-advisory",
      result,
    });
    expect(report.verdict).toBe("unavailable");
    expect(report.unavailableReason).toBe("invalid_report");
  });
});

describe("ShadowRunner", () => {
  it("keeps every advisory review to one short delegated run", async () => {
    const incomplete: ManagedRunResult = {
      runId: "run-unavailable", status: "incomplete", summary: "no report", evidence: [], validation: [],
      changedFiles: [], usage: { ...EMPTY_USAGE },
    };
    const schedule = vi.fn().mockResolvedValue(incomplete);
    const save = vi.fn();
    const runner = new ShadowRunner({ scheduler: { schedule }, reportStore: { save } });

    const report = await runner.run({ ...baseRequest, kind: "completion-review", activation: "completion-advisory", timeoutMs: 45_000, maxInspectionCalls: 2 });
    expect(report.verdict).toBe("unavailable");
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(schedule.mock.calls[0]?.[0]).toMatchObject({ role: "shadow", requestedBy: "orchestrator", maxAttempts: 1, timeoutMs: 45_000 });
    expect(schedule.mock.calls[0]?.[0].task).toContain("at most 2 read-only inspection tool calls");
    expect(save).toHaveBeenCalledTimes(1);
  });
});

describe("ShadowScheduler", () => {
  it("requires tool activity and deduplicates a selected seeded heartbeat", async () => {
    const run = vi.fn().mockResolvedValue({ verdict: "pass" });
    const scheduler = new ShadowScheduler({ runner: { run }, seed: "fixed", heartbeatProbability: 1, evidenceActivationProbability: 1 });
    const noActivity = await scheduler.evidenceHeartbeat({ ...baseRequest, checkpointId: "before-tools", hadToolActivity: false });
    expect(noActivity.reason).toBe("no_tool_activity");

    const request = { ...baseRequest, checkpointId: "after-tools", hadToolActivity: true };
    const first = await scheduler.evidenceHeartbeat(request);
    const duplicate = await scheduler.evidenceHeartbeat(request);
    expect(first).toMatchObject({ activated: true, reason: "selected" });
    expect(duplicate.reason).toBe("duplicate");
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0]?.[0]).toMatchObject({ kind: "evidence-verification", activation: "heartbeat" });
  });

  it("makes reproducible probability decisions from seed and checkpoint", async () => {
    const request = { ...baseRequest, checkpointId: "checkpoint", hadToolActivity: true };
    const left = new ShadowScheduler({ runner: { run: vi.fn() }, seed: 42, heartbeatProbability: 0 });
    const right = new ShadowScheduler({ runner: { run: vi.fn() }, seed: 42, heartbeatProbability: 0 });
    const [a, b] = await Promise.all([left.evidenceHeartbeat(request), right.evidenceHeartbeat(request)]);
    expect(a.heartbeatSample).toBe(b.heartbeatSample);
    expect(a.reason).toBe("probability_miss");
  });

  it("always dispatches completion review independently of heartbeat probability", async () => {
    const report = { verdict: "pass" } as never;
    const run = vi.fn().mockResolvedValue(report);
    const scheduler = new ShadowScheduler({ runner: { run }, heartbeatProbability: 0 });
    await expect(scheduler.completionReview(baseRequest)).resolves.toBe(report);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: "completion-review", activation: "completion-advisory" }));
  });
});
