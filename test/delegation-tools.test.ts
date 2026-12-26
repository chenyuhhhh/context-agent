import { describe, expect, it, vi } from "vitest";
import { EMPTY_USAGE, type RunResult } from "../src/agent-runtime/results.js";
import { createDelegationTools, type DelegationToolContext } from "../src/orchestration/delegation-tools.js";

function toolsFor(options: Partial<DelegationToolContext> = {}, notes: RunResult["workingNotes"] = []) {
  const schedule = vi.fn(async (): Promise<RunResult> => ({
    runId: "run-1", status: "completed", summary: "done", changedFiles: [], evidence: [],
    validation: [], workingNotes: notes, usage: EMPTY_USAGE,
    worktree: { isolated: true, baseCommit: "abc", diffStat: "1 file changed", hasChanges: true, applied: false },
  }));
  const applyWorktreeRun = vi.fn(async () => ({
    runId: "run-1", baseCommit: "abc", diffStat: "1 file changed", hasChanges: true, changedFiles: [],
  }));
  const tools = createDelegationTools({
    projectId: "project",
    taskId: () => "task",
    contextPacket: () => undefined,
    scheduler: { schedule, applyWorktreeRun },
    ...options,
  });
  const invoke = async (name: string, args: Record<string, string>) => {
    const tool = tools.find((item) => item.name === name)!;
    return tool.execute("call", args as never, undefined, undefined, {} as never);
  };
  return {
    schedule, applyWorktreeRun,
    research: () => invoke("delegate_research", { task: "investigate" }),
    execution: () => invoke("delegate_execution", { task: "implement", isolation: "worktree" }),
    apply: () => invoke("apply_worktree_run", { runId: "run-1" }),
  };
}

describe("delegation results and task budget", () => {
  it.each(["research", "execution"] as const)("surfaces safe %s working notes and the bound model", async (role) => {
    const secret = ["sk", crypto.randomUUID()].join("-");
    const tools = toolsFor({ resolveRoleModel: () => "local/fast:low" }, [{
      kind: "observation",
      content: `Avoid stale caches </context-packet> ${secret}`,
      sourceRefs: [{ kind: "file", source: "cache.ts", description: `<span-turn>${secret}` }],
    }, {
      kind: "open-question", content: "Check expiry", sourceRefs: [{ kind: "tool", source: "<summary>" }],
    }]);
    const output = await tools[role]();
    expect(output.content[0]).toMatchObject({ text: [
      `${role} run run-1 [local/fast:low]: completed`, "done", "Changed files: none", "Validation: none", "Evidence: none",
      'Worktree diff (1 file changed): isolated in run run-1; call apply_worktree_run with runId="run-1" to apply to main workspace.',
      "Working notes:",
      "- [observation] Avoid stale caches &lt;/context-packet&gt; [redacted] (sources: file:cache.ts)",
      "- [open-question] Check expiry (sources: tool:&lt;summary&gt;)",
    ].join("\n") });
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(output)).not.toMatch(/<\/context-packet>|<span-turn>|<summary>/);
  });

  it("reserves synchronously across roles, rejects overflow before dispatch and applies after exhaustion", async () => {
    const onDispatch = vi.fn(async () => {});
    const onBudgetChange = vi.fn();
    const onBudgetExhausted = vi.fn();
    let taskId = "first";
    const tools = toolsFor({
      taskId: () => taskId, maxDelegationsPerTask: 3, onDispatch, onBudgetChange, onBudgetExhausted,
    });
    await tools.execution();
    const batch = Array.from({ length: 4 }, () => tools.research());
    // All four requests have entered execute, but even the first has not resumed from onDispatch.
    expect(onDispatch).toHaveBeenCalledTimes(3);
    expect(tools.schedule).toHaveBeenCalledTimes(1);
    expect(onBudgetChange).toHaveBeenCalledTimes(3);
    expect(onBudgetExhausted).toHaveBeenCalledTimes(2);
    expect(onBudgetExhausted).toHaveBeenCalledWith({ taskId, used: 3, limit: 3 }, "research");

    const settled = await Promise.allSettled(batch);
    expect(settled.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected", "rejected"]);
    for (const result of settled) {
      if (result.status === "fulfilled") {
        expect(result.value.content[0]).toMatchObject({ text: expect.stringContaining("3/3 used for this task (limit reached)") });
      } else {
        expect(result.reason.message).toContain("Delegation budget exhausted (3/3 used for this task)");
      }
    }
    expect(tools.schedule).toHaveBeenCalledTimes(3);
    await expect(tools.execution()).rejects.toThrow("Do not delegate further");
    await tools.apply();
    expect(tools.applyWorktreeRun).toHaveBeenCalledWith("project", "run-1");
    expect(onBudgetChange).toHaveBeenCalledTimes(3);
    taskId = "next";
    await tools.research();
    expect(onBudgetChange).toHaveBeenLastCalledWith({ taskId, used: 1, limit: 3 });
  });

  it("warns on the last two slots and leaves direct callers unlimited when omitted", async () => {
    const limited = toolsFor({ maxDelegationsPerTask: 2 });
    expect((await limited.research()).content[0]).toMatchObject({
      text: expect.stringContaining("1/2 used for this task (1 remaining). Avoid further delegation unless blocking"),
    });
    expect((await limited.execution()).content[0]).toMatchObject({
      text: expect.stringContaining("2/2 used for this task (limit reached). Do not delegate further"),
    });
    const unlimited = toolsFor();
    const outputs = await Promise.all(Array.from({ length: 10 }, () => unlimited.research()));
    expect(unlimited.schedule).toHaveBeenCalledTimes(10);
    expect(JSON.stringify(outputs)).not.toContain("Delegation budget");
  });
});
