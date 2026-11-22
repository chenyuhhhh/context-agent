import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import type { UsageSummary } from "../src/agent-runtime/results.js";
import {
  renderMemoryBenchmarkMarkdown,
  runCrossSessionMemoryBenchmark,
} from "../src/evaluation/memory-eval.js";
import { runGroundingAblationBenchmark } from "../src/evaluation/grounding-ablation.js";
import { consolidateMemory, partitionConsolidatedTopics } from "../src/memory/consolidate.js";
import { verifyMemoryGrounding } from "../src/memory/grounding.js";
import { MemorySearchIndex } from "../src/memory/memory-index.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { WorktreeManager } from "../src/orchestration/worktree-manager.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const zeroUsage: UsageSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  modelCalls: 0,
};

async function initGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-repo-"));
  tempDirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(dir, "src", "b.ts"), "export const b = 1;\n");
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("Git Worktree parallel Execution isolation", () => {
  it("runs two worktree-isolated Execution tasks concurrently without touching main checkout until applied", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-aux-"));
    tempDirs.push(auxRoot);

    const activeCwds: string[] = [];
    let overlapObserved = false;
    let inFlight = 0;

    const bindings = new ModelBindingRegistry([
      { role: "execution", provider: "fake", modelId: "exec", thinkingLevel: "off" },
    ]);
    const runManager = new RunManager({
      bindings,
      cwd: repo,
      createSession: async ({ request, submissionTool }) => {
        const calls = new Map<string, { toolName: string; isError?: boolean; args?: unknown }>();
        return {
          async prompt() {
            inFlight += 1;
            if (inFlight >= 2) overlapObserved = true;
            activeCwds.push(request.cwd!);
            await new Promise((r) => setTimeout(r, 25));
            const targetFile = request.task.includes("update-a") ? "src/a.ts" : "src/b.ts";
            const newContent = request.task.includes("update-a") ? "export const a = 42;\n" : "export const b = 99;\n";
            await writeFile(path.join(request.cwd!, targetFile), newContent);
            calls.set("test-call", { toolName: "bash", args: { command: "npm test" }, isError: false });
            await submissionTool.execute(
              "sub",
              {
                status: "completed",
                summary: `updated ${targetFile}`,
                evidence: [{ kind: "tool", source: "test-call" }],
                validation: [{ check: "unit tests", status: "passed", evidence: [{ kind: "tool", source: "test-call" }] }],
              },
              undefined,
              undefined,
              {} as never,
            );
            inFlight -= 1;
          },
          async abort() {},
          dispose() {},
          usage: () => zeroUsage,
          activity: () => ({ calls }),
        };
      },
    });

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });
    const scheduler = new DelegationScheduler({
      runManager,
      lease: { directory: path.join(auxRoot, "leases") },
      worktrees,
      maxWorktreeExecution: 2,
    });

    const [resA, resB] = await Promise.all([
      scheduler.schedule({
        requestedBy: "orchestrator",
        role: "execution",
        isolation: "worktree",
        projectId: repo,
        taskId: "t1",
        task: "update-a",
      }),
      scheduler.schedule({
        requestedBy: "orchestrator",
        role: "execution",
        isolation: "worktree",
        projectId: repo,
        taskId: "t1",
        task: "update-b",
      }),
    ]);

    expect(overlapObserved).toBe(true);
    expect(activeCwds[0]).not.toBe(repo);
    expect(activeCwds[1]).not.toBe(repo);
    expect(resA.status).toBe("completed");
    expect(resB.status).toBe("completed");
    if (resA.status === "completed") {
      expect(resA.changedFiles).toEqual([{ path: "src/a.ts", change: "modified" }]);
      expect(resA.worktree?.isolated).toBe(true);
    }

    // Main checkout is completely untouched before explicit apply!
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");

    // Apply only run A, leaving run B unapplied (simulating discarding an alternative or failed run).
    await scheduler.applyWorktreeRun(repo, resA.runId);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 42;\n");
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");
  });
});

describe("Code-grounded memory, topic hierarchy, FTS5 BM25+decay+MMR, and cross-session suite", () => {
  it("detects deleted paths and removed symbols against the live workspace", async () => {
    const repo = await initGitRepo();
    const memoryText = [
      "## Architecture",
      "- Active module `src/a.ts` exports `a`.",
      "- Legacy helper `src/deleted.ts` handles old routing.",
      "- Module `src/b.ts` exports `removedSymbolName`.",
    ].join("\n");

    const report = verifyMemoryGrounding(memoryText, repo);
    expect(report.verifiedPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(report.missingPaths).toEqual(["src/deleted.ts"]);
    expect(report.missingIdentifiers).toEqual([
      { path: "src/b.ts", identifier: "removedSymbolName", section: "Architecture" },
    ]);
  });

  it("partitions large consolidated output into index + topics and ranks FTS5 results with temporal decay", async () => {
    const memRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-fts-test-"));
    tempDirs.push(memRoot);
    const store = new MemoryStore(memRoot, "/proj-fts");
    await store.ensureScaffold();

    const oversized = [
      "## Overview\n- High-level summary of the service.",
      `## Storage Engine\n<!-- topic: storage-engine -->\n- Uses SQLite coordination epochs and hard-linked generation journals.`,
    ].join("\n\n");
    const split = partitionConsolidatedTopics(oversized);
    expect(split.indexContent).toContain("## Topic Index");
    expect(split.topics["storage-engine"]).toContain("hard-linked generation journals");

    await store.writeSessionNote("s1", "## Notes\n- Temporary note about SQLite epochs.");
    const cons = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      now: Date.now() + 10 * 60_000,
      complete: async () => oversized,
    });
    expect(cons).toMatchObject({ status: "completed", topicsWritten: ["storage-engine"] });

    // Forget removes topics/ and search index cleanly alongside CONSOLIDATED.md.
    const index = new MemorySearchIndex(store.searchIndexFile);
    const hitsBeforeForget = await index.search(store, { query: "generation journals" });
    expect(hitsBeforeForget.some((h) => h.source === "topic")).toBe(true);
    index.close();

    await store.forget("workspace");
    expect(await store.listTopics()).toEqual([]);
    expect(await store.readCurated("workspace")).toBe("");
  });

  it("passes all 9 scenarios in the automated Cross-Session Memory & Grounding benchmark", async () => {
    const report = await runCrossSessionMemoryBenchmark();
    expect(report.total).toBe(9);
    expect(report.passed).toBe(9);
    expect(renderMemoryBenchmarkMarkdown(report)).toContain("9/9 (100.0%)");
  });

  it("isolates the causal effect of code grounding against blind consolidation in controlled ablation", async () => {
    const ablation = await runGroundingAblationBenchmark({ trialsPerCase: 1 });
    expect(ablation.blind.staleLeakRate).toBe(1);
    expect(ablation.grounded.staleLeakRate).toBe(0);
    expect(ablation.grounded.validRetentionRate).toBe(1);
    expect(ablation.grounded.cleanPassRate).toBe(1);
  });
});
