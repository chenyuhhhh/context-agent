import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import type { RunSubmission, UsageSummary } from "../src/agent-runtime/results.js";
import type { ManagedRunSession, RunSessionFactory } from "../src/agent-runtime/run-manager.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { ExecutionLease, ExecutionLeaseUnavailableError } from "../src/orchestration/execution-lease.js";
import { GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";

const temporaryDirectories: string[] = [];
afterEach(async () =>
  Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))),
);

describe("Tool policy and Hook Write-Deny invariants", () => {
  it("enforces role boundaries, workspace confinement, credential exclusions, and .git/hooks write-deny", () => {
    const root = path.join(os.tmpdir(), "project");
    const unsandboxedResearch = new GuardedToolPolicy({ role: "research", projectRoot: root });
    expect(unsandboxedResearch.authorize("bash", { command: "git log -n 5" }).allowed).toBe(false);
    expect(unsandboxedResearch.authorize("write", { path: "src/a.ts" }).allowed).toBe(false);
    expect(unsandboxedResearch.authorize("read", { path: "../secret" }).allowed).toBe(false);
    expect(unsandboxedResearch.authorize("read", { path: ".env" }).allowed).toBe(false);
    expect(unsandboxedResearch.authorize("read", { path: ".env.example" }).allowed).toBe(true);
    expect(unsandboxedResearch.authorize("read", { path: "src/a.ts" }).allowed).toBe(true);

    // Kernel-sandboxed read-only Research safely unlocks read-only `bash`!
    const sandboxedResearch = new GuardedToolPolicy({
      role: "research",
      projectRoot: root,
      kernelSandboxed: true,
      sandboxMode: "read-only",
    });
    expect(sandboxedResearch.authorize("bash", { command: "git log -n 5" }).allowed).toBe(true);
    expect(sandboxedResearch.authorize("write", { path: "src/a.ts" }).allowed).toBe(false);

    const execution = new GuardedToolPolicy({ role: "execution", projectRoot: root });
    expect(execution.authorize("bash", { command: "sudo rm -rf /" }).allowed).toBe(false);
    expect(execution.authorize("write", { path: ".git/config" }).allowed).toBe(false);
    expect(execution.authorize("write", { path: ".git/hooks/pre-commit" }).allowed).toBe(false);
    expect(execution.authorize("write", { path: ".husky/pre-commit" }).allowed).toBe(false);
    expect(execution.authorize("write", { path: "src/feature.ts" }).allowed).toBe(true);

    const externalIsolated = new GuardedToolPolicy({
      role: "execution",
      projectRoot: root,
      externalIsolated: true,
    });
    expect(externalIsolated.authorize("read", { path: "/git/server/hooks/post-receive" }).allowed).toBe(true);
    expect(externalIsolated.authorize("read", { path: "/tmp/auth.json" }).allowed).toBe(false);
  });
});

describe("Execution Lease", () => {
  it("serializes owners and only reclaims a stale lease whose process is dead", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-lease-"));
    temporaryDirectories.push(directory);
    let time = new Date("2026-01-01T00:00:00Z");
    const first = new ExecutionLease("project-1", { directory, heartbeatMs: 60_000, now: () => time });
    await first.acquire();
    const blocked = new ExecutionLease("project-1", { directory, processAlive: () => true, now: () => time });
    await expect(blocked.acquire()).rejects.toBeInstanceOf(ExecutionLeaseUnavailableError);

    time = new Date("2026-01-01T00:01:00Z");
    const recovered = new ExecutionLease("project-1", {
      directory,
      heartbeatMs: 60_000,
      staleAfterMs: 1_000,
      processAlive: () => false,
      now: () => time,
    });
    await recovered.acquire();
    expect(recovered.owner?.projectId).toBe("project-1");
    await recovered.release();
    await first.release();
  });
});

const usage: UsageSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  modelCalls: 0,
};
const submission: RunSubmission = {
  status: "completed",
  summary: "done",
  evidence: [],
  validation: [],
  workingNotes: [],
};

function controlledFactory(
  events: string[],
  releases: Map<string, () => void>,
  onStart?: (task: string) => void,
): RunSessionFactory {
  return async ({ request, submissionTool }) => {
    const session: ManagedRunSession = {
      async prompt() {
        events.push(`start:${request.task}`);
        onStart?.(request.task);
        await new Promise<void>((resolve) => releases.set(request.task, resolve));
        await submissionTool.execute(`submit-${request.task}`, submission, undefined, undefined, {} as never);
        events.push(`end:${request.task}`);
      },
      async abort() {},
      dispose() {},
      usage: () => usage,
      activity: () => ({ calls: new Map() }),
    };
    return session;
  };
}

describe("Delegation Scheduler", () => {
  it("runs Research in parallel up to capacity and establishes a reader/writer barrier for shared Execution", async () => {
    const leaseDirectory = await mkdtemp(path.join(os.tmpdir(), "context-agent-scheduler-"));
    temporaryDirectories.push(leaseDirectory);
    const events: string[] = [];
    const releases = new Map<string, () => void>();
    const startWaiters = new Map<string, Array<() => void>>();
    const startedTasks = new Set<string>();
    const waitForStart = (task: string): Promise<void> => {
      if (startedTasks.has(task)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const list = startWaiters.get(task) ?? [];
        list.push(resolve);
        startWaiters.set(task, list);
      });
    };
    const bindings = new ModelBindingRegistry(
      (["research", "execution"] as const).map((role) => ({
        role,
        provider: "fake",
        modelId: role,
        thinkingLevel: "off" as const,
      })),
    );
    const manager = new RunManager({
      bindings,
      createSession: controlledFactory(events, releases, (task) => {
        startedTasks.add(task);
        startWaiters.get(task)?.splice(0).forEach((fn) => fn());
      }),
    });
    const scheduler = new DelegationScheduler({
      runManager: manager,
      lease: { directory: leaseDirectory },
      maxResearch: 2,
    });
    const base = { requestedBy: "orchestrator" as const, projectId: "project-1", taskId: "task-1" };

    const r1 = scheduler.schedule({ ...base, role: "research", task: "r1" });
    const r2 = scheduler.schedule({ ...base, role: "research", task: "r2" });
    const r3 = scheduler.schedule({ ...base, role: "research", task: "r3" });
    await Promise.all([waitForStart("r1"), waitForStart("r2")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).toEqual(["start:r1", "start:r2"]);

    const execution = scheduler.schedule({ ...base, role: "execution", isolation: "shared", task: "exec" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).not.toContain("start:exec");

    releases.get("r1")?.();
    releases.get("r2")?.();
    await Promise.all([r1, r2]);
    await waitForStart("exec");
    expect(events).toContain("start:exec");
    expect(events).not.toContain("start:r3");

    releases.get("exec")?.();
    await execution;
    await waitForStart("r3");
    expect(events).toContain("start:r3");
    releases.get("r3")?.();
    await r3;
  });

  it("rejects recursive delegation from non-Orchestrator roles", async () => {
    const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-scheduler-"));
    temporaryDirectories.push(directory);
    const manager = new RunManager({
      bindings: new ModelBindingRegistry(),
      createSession: controlledFactory([], new Map()),
    });
    const scheduler = new DelegationScheduler({ runManager: manager, lease: { directory } });
    await expect(
      scheduler.schedule({
        requestedBy: "research",
        role: "research",
        task: "nested",
        projectId: "p",
        taskId: "t",
      }),
    ).rejects.toThrow(/Only the Orchestrator/);
  });
});
