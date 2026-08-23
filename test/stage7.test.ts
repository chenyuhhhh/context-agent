import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { MemoryService } from "../src/memory/memory-service.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";
import { EventLog } from "../src/observability/event-log.js";
import { evaluateCompletion } from "../src/orchestration/completion-gate.js";
import { createTaskPlan, TaskPlanController } from "../src/orchestration/task-plan.js";
import type { ShadowReport } from "../src/shadow/reporting.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));
async function temporary(): Promise<string> { const value = await mkdtemp(path.join(os.tmpdir(), "context-agent-stage7-")); directories.push(value); return value; }

function settledPlan() {
  const controller = new TaskPlanController(createTaskPlan({ id: "task", goal: "finish safely", steps: [
    { id: "step", description: "implement", owner: "execution", dependsOn: [], affectedFiles: ["src/a.ts"] },
  ], acceptanceCriteria: [{ id: "accept", description: "tests pass" }] }));
  controller.transitionTask("orchestrator", "approved");
  controller.transitionTask("orchestrator", "running");
  controller.transitionStep("orchestrator", "step", "running");
  return controller.transitionStep("orchestrator", "step", "completed");
}

function review(verdict: ShadowReport["verdict"]): ShadowReport {
  return { id: "report", runId: "run", kind: "completion-review", verdict, summary: verdict, issues: verdict === "issues" ? [{ severity: "blocker", summary: "missing", evidence: [] }] : [], evidence: [], questions: [], patchSuggestions: [], activation: "completion-advisory", projectId: "p", taskId: "task", createdAt: new Date().toISOString(), usage: { ...EMPTY_USAGE }, unavailableReason: verdict === "unavailable" ? "model_unavailable" : undefined };
}

describe("completion gate", () => {
  it("requires deterministic acceptance evidence while keeping Shadow observations advisory", () => {
    const plan = settledPlan();
    const base = { plan, acceptanceEvidence: [{ criterionId: "accept", evidence: [{ kind: "file" as const, source: "src/a.ts", verified: true }] }], validation: [{ check: "test", status: "passed" as const, evidence: [] }], changesRecorded: true, validationRecorded: true, requiredChecks: ["test"] };
    expect(evaluateCompletion({ ...base, review: review("pass") }).allowed).toBe(true);
    expect(evaluateCompletion({ ...base, review: review("issues") })).toMatchObject({ allowed: true, advisories: [{ code: "review_issues" }] });
    expect(evaluateCompletion({ ...base, review: review("unavailable") })).toMatchObject({ allowed: true, advisories: [{ code: "review_unavailable" }] });
  });

  it("separates pre-existing failures while blocking new failures", () => {
    const common = { plan: settledPlan(), acceptanceEvidence: [{ criterionId: "accept", evidence: [{ kind: "file" as const, source: "x", verified: true }] }], changesRecorded: true, validationRecorded: true, review: review("pass") };
    const old = evaluateCompletion({ ...common, validation: [{ check: "legacy", status: "preexisting_failure", evidence: [] }] });
    expect(old).toMatchObject({ allowed: true, preexistingFailures: ["legacy"] });
    expect(evaluateCompletion({ ...common, validation: [{ check: "new", status: "new_failure", evidence: [] }] }).allowed).toBe(false);
  });
});

describe("observability and memory governance", () => {
  it("omits正文 by default, keeps opt-in debug data, and purges debug files", async () => {
    const directory = await temporary();
    const normal = new EventLog({ directory });
    await normal.append({ category: "packet", type: "built", data: { packetId: "p", prompt: "secret", nested: { content: "sensitive" } } });
    const normalText = await readFile(path.join(directory, "events", `${new Date().toISOString().slice(0, 10)}.jsonl`), "utf8");
    expect(normalText).not.toContain("secret"); expect(normalText).toContain("[omitted]");
    const debug = new EventLog({ directory, debug: true });
    await debug.append({ category: "packet", type: "built", data: { prompt: "debug-secret" } });
    const debugFile = path.join(directory, "debug", `${new Date().toISOString().slice(0, 10)}.jsonl`);
    expect(await readFile(debugFile, "utf8")).toContain("debug-secret");
    await debug.purgeDebug();
    await expect(readFile(debugFile, "utf8")).rejects.toThrow();
  });

  it("supports forget, guarded revalidation, and export", () => {
    const store = new NodeSqliteStore(); const service = new MemoryService(store);
    const memory = service.capture({ projectId: "p", sessionId: "s", taskId: "t", verifiedProjectEvidence: true, sourceFingerprints: { "a.ts": "one" }, draft: { kind: "project-fact", statement: "A durable fact", sourceRefs: [{ kind: "file", source: "a.ts" }] } }).memory!;
    service.invalidateSource("a.ts", "two");
    expect(() => service.revalidate(memory.id, { "a.ts": "two" })).toThrow(/not revalidated/);
    expect(service.revalidate(memory.id, { "a.ts": "one" }).status).toBe("valid");
    expect(service.export("p").memories).toHaveLength(1);
    expect(service.forget(memory.id).status).toBe("rejected");
    expect(service.recall("p", "durable fact")).toHaveLength(0);
    store.close();
  });
});
