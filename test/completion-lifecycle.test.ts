import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { createPlanSettlementExtension, inspectPlanSettlement } from "../src/orchestration/plan-settlement-extension.js";
import { createTaskLifecycleExtension } from "../src/orchestration/task-lifecycle-extension.js";
import { createCompletionReviewExtension } from "../src/shadow/completion-extension.js";
import { createTaskPlan, type TaskPlan } from "../src/orchestration/task-plan.js";
import { PlanRegistry } from "../src/orchestration/plan-registry.js";
import { DirectOperationBudget } from "../src/tool-policy/direct-operation-budget.js";
import type { ProductContextRuntimeState } from "../src/context-engine/pi-context-extension.js";
import type { EventLog } from "../src/observability/event-log.js";
import type { ShadowReport } from "../src/shadow/reporting.js";

function plan(): TaskPlan {
  return { ...createTaskPlan({ id: "t1", goal: "inspect", steps: [
    { id: "s", owner: "research", description: "inspect", dependsOn: [], affectedFiles: [] },
  ], acceptanceCriteria: [{ id: "a", description: "answer" }] }), status: "running" };
}
async function harness(factory: ExtensionFactory) {
  const callbacks = new Map<string, (event: never, ctx: ExtensionContext) => unknown>();
  const sendMessage = vi.fn();
  await factory({ on: (name: string, callback: unknown) => callbacks.set(name, callback as never), sendMessage } as unknown as ExtensionAPI);
  const ctx = { isIdle: () => true, sessionManager: { getEntries: () => [], getLeafId: () => null } } as unknown as ExtensionContext;
  return { sendMessage, emit: async (type: string, fields = {}) => { await callbacks.get(type)?.({ type, ...fields } as never, ctx); } };
}
const report: ShadowReport = {
  id: "report", runId: "run", kind: "completion-review", activation: "completion-advisory", projectId: "p", taskId: "t1",
  verdict: "unavailable", summary: "offline", unavailableReason: "offline", issues: [], evidence: [], questions: [], patchSuggestions: [], createdAt: "now",
  usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 },
};

describe("task boundaries", () => {
  it("never resets for retry, compaction, extension input or queued user refinements", async () => {
    const state: ProductContextRuntimeState = {};
    const plans = new PlanRegistry();
    const directBudget = new DirectOperationBudget();
    const h = await harness(createTaskLifecycleExtension({ sessionId: "session", state, plans, directBudget }));
    await h.emit("input", { source: "interactive", text: "first" });
    const first = state.taskId!;
    plans.adopt({ goal: "first", steps: [{ id: "s", owner: "research", description: "s", dependsOn: [], affectedFiles: [] }], acceptanceCriteria: [{ id: "a", description: "answer" }] });
    directBudget.authorizeMutation(first, "write", "a.md");
    const original = plans.snapshot();
    for (const event of ["agent_start", "agent_end", "session_before_compact", "session_compact", "agent_start", "agent_settled"]) await h.emit(event);
    await h.emit("input", { source: "extension", text: "advisory" });
    await h.emit("input", { source: "interactive", streamingBehavior: "steer", text: "refine" });
    await h.emit("input", { source: "interactive", streamingBehavior: "followUp", text: "also check" });
    expect(state.taskId).toBe(first);
    expect(plans.snapshot()).toEqual(original);
    expect(directBudget.authorizeMutation(first, "write", "b.md").allowed).toBe(false);
    await h.emit("input", { source: "interactive", text: "new task" });
    expect(state.taskId).not.toBe(first);
    expect(plans.snapshot()).toBeUndefined();
    expect(directBudget.authorizeMutation(state.taskId!, "write", "b.md").allowed).toBe(true);
  });
});

describe("independent structural settlement", () => {
  it("checks without a Shadow model, does not fabricate evidence blockers and only nudges once", async () => {
    let current = plan();
    const append = vi.fn(async () => ({}));
    const h = await harness(createPlanSettlementExtension({ projectId: "p", sessionId: "session", plan: () => structuredClone(current), eventLog: { append } as unknown as EventLog }));
    await h.emit("agent_settled");
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ type: "plan_settlement", taskId: "t1", status: "unsettled",
      data: expect.objectContaining({ scope: "plan_structure_only", unsettledSteps: ["s"] }) }));
    expect(JSON.stringify(append.mock.calls)).not.toContain("missing_acceptance_evidence");
    await h.emit("agent_settled");
    current.revision += 1;
    await h.emit("agent_settled");
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    current = { ...current, id: "t2" };
    await h.emit("agent_settled");
    expect(h.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("asks for explicit acceptance after steps settle, but respects blocked tasks", () => {
    const current = plan();
    current.steps[0].status = "completed";
    expect(inspectPlanSettlement(current)).toMatchObject({ settled: false, unsettledSteps: [] });
    expect(inspectPlanSettlement(current).text).toContain("acceptance");
    current.status = "blocked";
    expect(inspectPlanSettlement(current)).toMatchObject({ settled: true });
    expect(inspectPlanSettlement(current).text).toBeUndefined();
  });

  it("does not send a stale nudge after asynchronous audit finishes", async () => {
    let current = plan();
    const append = vi.fn(async () => { current = { ...current, id: "t2" }; });
    const h = await harness(createPlanSettlementExtension({ projectId: "p", sessionId: "session", plan: () => structuredClone(current), eventLog: { append } as unknown as EventLog }));
    await h.emit("agent_settled");
    expect(h.sendMessage).not.toHaveBeenCalled();
  });
});

describe("asynchronous Completion Shadow attribution", () => {
  it.each(["new task", "new revision", "shutdown"])("discards delivery after %s without evaluating another plan", async (change) => {
    let current = plan();
    const state = { taskId: "t1" };
    let resolve!: (value: ShadowReport) => void;
    const completionReview = vi.fn(() => new Promise<ShadowReport>(r => { resolve = r; }));
    const background: Promise<unknown>[] = [];
    const append = vi.fn(async () => ({}));
    const h = await harness(createCompletionReviewExtension({ projectId: "p", sessionId: "session", state,
      reviewer: { completionReview }, plan: () => structuredClone(current), eventLog: { append } as unknown as EventLog,
      track: p => { background.push(p); return p; } }));
    await h.emit("input", { source: "interactive", text: "original task" });
    await h.emit("agent_settled");
    if (change === "new task") {
      state.taskId = "t2"; current = { ...current, id: "t2" };
      await h.emit("input", { source: "interactive", text: "replacement task" });
    } else if (change === "new revision") current.revision += 1;
    else await h.emit("session_shutdown");
    resolve(report);
    await Promise.all(background);
    expect(h.sendMessage).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1", type: "completion_review",
      data: expect.objectContaining({ stale: true, planRevision: 1,
        content: expect.objectContaining({ target: "original task", delivery: "silent" }) }) }));
    expect(JSON.stringify(append.mock.calls)).not.toContain("completion_gate");
  });

  it("delivers an unavailable review as advice only and keeps pass silent", async () => {
    const current = plan();
    const background: Promise<unknown>[] = [];
    const reviewer = { completionReview: vi.fn(async () => report) };
    const h = await harness(createCompletionReviewExtension({ projectId: "p", sessionId: "session", state: { taskId: "t1" },
      reviewer, plan: () => current, track: p => { background.push(p); return p; } }));
    await h.emit("input", { source: "interactive", text: "task" });
    await h.emit("agent_settled");
    await Promise.all(background);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
    expect(h.sendMessage.mock.calls[0][0].content).toContain("unavailable");
    expect(current.status).toBe("running");
    reviewer.completionReview.mockResolvedValue({ ...report, verdict: "pass" });
    await h.emit("input", { source: "interactive", text: "next review" });
    await h.emit("agent_settled");
    await Promise.all(background);
    expect(h.sendMessage).toHaveBeenCalledTimes(1);
  });
});
