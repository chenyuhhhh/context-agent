import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ROLE_CONTRACTS } from "../src/agent-runtime/contracts.js";
import { createLocalRunMeasurement } from "../src/agent-runtime/local-measurement.js";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import { createPiRunSessionFactory } from "../src/agent-runtime/pi-session-factory.js";
import type { RunSubmission, UsageSummary } from "../src/agent-runtime/results.js";
import type { ManagedRunSession, RunSessionFactory } from "../src/agent-runtime/run-manager.js";
import { createLocalEvidenceVerifier, RunManager } from "../src/agent-runtime/run-manager.js";

const submission: RunSubmission = {
  status: "completed",
  summary: "done",
  evidence: [{ kind: "tool", source: "submit-call" }],
  validation: [{ check: "deterministic check", status: "passed", evidence: [{ kind: "tool", source: "submit-call" }] }],
  workingNotes: [],
};

const zeroUsage: UsageSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  modelCalls: 0,
};

function bindings(role: "research" | "execution" = "research") {
  return new ModelBindingRegistry([
    { role, provider: "fake", modelId: "model", thinkingLevel: "off" },
  ]);
}

function sessionFactory(options: {
  submission?: RunSubmission;
  waitForAbort?: boolean;
  throwError?: boolean;
  activity?: boolean;
  calls?: { count: number };
}): RunSessionFactory {
  return async ({ submissionTool }) => {
    options.calls && (options.calls.count += 1);
    let resolveAbort!: () => void;
    const aborted = new Promise<void>((resolve) => (resolveAbort = resolve));
    const calls = new Map<string, { toolName: string; isError?: boolean }>();
    const session: ManagedRunSession = {
      async prompt() {
        if (options.throwError) {
          if (options.activity) calls.set("write-call", { toolName: "write" });
          throw new Error("transient provider failure");
        }
        if (options.waitForAbort) return aborted;
        if (options.submission) {
          calls.set("submit-call", { toolName: "submit_run_result", isError: false });
          await submissionTool.execute("submit-call", options.submission, undefined, undefined, {} as never);
        }
      },
      async abort() {
        resolveAbort();
      },
      dispose() {},
      usage: () => zeroUsage,
      activity: () => ({ calls }),
    };
    return session;
  };
}

const request = {
  role: "research" as const,
  task: "inspect the repository",
  projectId: "project-1",
  taskId: "task-1",
};

describe("role contracts and model bindings", () => {
  it("keeps immutable, independent role contracts without write access on research", () => {
    expect(Object.isFrozen(ROLE_CONTRACTS)).toBe(true);
    expect(Object.isFrozen(ROLE_CONTRACTS.research.toolNames)).toBe(true);
    expect(ROLE_CONTRACTS.research.toolNames).not.toContain("write");
    expect(ROLE_CONTRACTS.research.toolNames).not.toContain("edit");
  });

  it("replaces bindings with an auditable revision", () => {
    const registry = bindings();
    registry.set({ role: "research", provider: "other", modelId: "new", thinkingLevel: "low" });
    expect(registry.require("research")).toMatchObject({ provider: "other", revision: 2 });
    expect(registry.auditLog()).toHaveLength(2);
    expect(registry.auditLog()[1].previous?.provider).toBe("fake");
  });
});

describe("RunManager", () => {
  it.each(["completed", "blocked", "failed"] as const)("accepts a typed %s result", async (status) => {
    const manager = new RunManager({
      bindings: bindings(),
      createSession: sessionFactory({ submission: { ...submission, status } }),
      createRunId: () => `run-${status}`,
      verifyEvidence: (item) => ({ ...item, verified: true }),
    });
    const result = await manager.run(request);
    expect(result.status).toBe(status);
    expect(result.runId).toBe(`run-${status}`);
    if (result.status !== "terminated") expect(result.usage).toEqual(zeroUsage);
    if (result.status === status) expect(result.validation[0].status).toBe("passed");
  });

  it("verifies tool evidence by an exact observed command argument and downgrades failed commands", async () => {
    const commandSubmission: RunSubmission = {
      ...submission,
      evidence: [{ kind: "tool", source: "npm test" }],
      validation: [{ check: "tests", status: "passed", evidence: [{ kind: "tool", source: "npm test" }] }],
    };
    const manager = new RunManager({
      bindings: bindings(),
      createSession: async ({ submissionTool }) => {
        const calls = new Map([["bash-call", { toolName: "bash", args: { command: "npm test" }, isError: false }]]);
        return {
          prompt: async () => {
            await submissionTool.execute("submit-call", commandSubmission, undefined, undefined, {} as never);
          },
          abort: async () => {},
          dispose: () => {},
          usage: () => zeroUsage,
          activity: () => ({ calls }),
        };
      },
    });
    await expect(manager.run(request)).resolves.toMatchObject({
      status: "completed",
      validation: [{ status: "passed" }],
    });

    // Subagent claiming passed when observed tool call actually failed is downgraded to new_failure!
    const failingManager = new RunManager({
      bindings: bindings(),
      createSession: async ({ submissionTool }) => {
        const calls = new Map([["bash-call", { toolName: "bash", args: { command: "npm test" }, isError: true }]]);
        return {
          prompt: async () => {
            await submissionTool.execute("submit-call", commandSubmission, undefined, undefined, {} as never);
          },
          abort: async () => {},
          dispose: () => {},
          usage: () => zeroUsage,
          activity: () => ({ calls }),
        };
      },
    });
    await expect(failingManager.run(request)).resolves.toMatchObject({
      status: "completed",
      validation: [{ status: "new_failure" }],
    });
  });

  it("accepts observed run evidence and external-isolated file evidence without exposing credentials", async () => {
    const verifier = createLocalEvidenceVerifier("/app", { allowOutsideProject: true });
    const calls = new Map([
      ["bash-call", { toolName: "bash", args: { command: "set -e; nginx -t; service nginx status" }, isError: false }],
    ]);
    await expect(verifier({ kind: "run", source: "nginx -t" }, { cwd: "/app", activity: { calls } })).resolves.toMatchObject({
      verified: true,
    });
    await expect(verifier({ kind: "file", source: "/etc/passwd" }, { cwd: "/app", activity: { calls } })).resolves.toMatchObject({
      verified: true,
    });
    await expect(verifier({ kind: "file", source: "/tmp/auth.json" }, { cwd: "/app", activity: { calls } })).resolves.toMatchObject({
      verified: false,
      issue: "sensitive file evidence is excluded",
    });
  });

  it("measures added, modified, deleted, and explicit external task files", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "context-agent-measure-"));
    const external = await mkdtemp(path.join(tmpdir(), "context-agent-external-"));
    const existing = path.join(root, "existing.txt");
    const removed = path.join(root, "removed.txt");
    await writeFile(existing, "before");
    await writeFile(removed, "remove");
    const measurement = createLocalRunMeasurement(root, { includeTaskAbsolutePaths: true });
    const snapshot = await measurement.begin("run", { ...request, task: `change ${external}/state.txt` });
    await writeFile(existing, "after-value");
    await rm(removed);
    await writeFile(path.join(root, "added.txt"), "add");
    await writeFile(path.join(external, "state.txt"), "external");
    await expect(measurement.changedFiles(snapshot, "run", request)).resolves.toEqual(
      expect.arrayContaining([
        { path: "added.txt", change: "added" },
        { path: "existing.txt", change: "modified" },
        { path: "removed.txt", change: "deleted" },
        { path: path.join(external, "state.txt"), change: "added" },
      ]),
    );
    await rm(root, { recursive: true, force: true });
    await rm(external, { recursive: true, force: true });
  });

  it("classifies natural-language termination as incomplete", async () => {
    const manager = new RunManager({ bindings: bindings(), createSession: sessionFactory({}) });
    await expect(manager.run(request)).resolves.toMatchObject({ status: "incomplete" });
  });

  it("propagates external cancellation into the active session", async () => {
    const controller = new AbortController();
    const manager = new RunManager({ bindings: bindings(), createSession: sessionFactory({ waitForAbort: true }) });
    const pending = manager.run({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    await expect(pending).resolves.toMatchObject({ status: "terminated", reason: "user_cancelled" });
    expect(manager.activeRunIds()).toHaveLength(0);
  });

  it("times out and aborts a run", async () => {
    const manager = new RunManager({ bindings: bindings(), createSession: sessionFactory({ waitForAbort: true }) });
    await expect(manager.run({ ...request, timeoutMs: 5 })).resolves.toMatchObject({
      status: "terminated",
      reason: "timed_out",
    });
  });

  it("retries a Research run once before tool activity and never after tool activity", async () => {
    const calls = { count: 0 };
    const manager = new RunManager({
      bindings: bindings(),
      createSession: sessionFactory({ throwError: true, calls }),
    });
    await expect(manager.run(request)).resolves.toMatchObject({ status: "terminated", reason: "infrastructure_error" });
    expect(calls.count).toBe(2);

    const activeCalls = { count: 0 };
    const activeManager = new RunManager({
      bindings: bindings(),
      createSession: sessionFactory({ throwError: true, activity: true, calls: activeCalls }),
    });
    await activeManager.run(request);
    expect(activeCalls.count).toBe(1);
  });
});

describe("Pi delegated session adapter", () => {
  it("uses the faux provider and terminating submission tool", async () => {
    const provider = fauxProvider({ provider: `run-fake-${crypto.randomUUID()}` });
    provider.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "submit_run_result",
          {
            ...submission,
            evidence: [],
            validation: [],
          },
          { id: "submit-call" },
        ),
      ),
    ]);
    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const registry = new ModelBindingRegistry([
      {
        role: "research",
        provider: provider.getModel().provider,
        modelId: provider.getModel().id,
        thinkingLevel: "off",
      },
    ]);
    const manager = new RunManager({
      bindings: registry,
      createSession: createPiRunSessionFactory({ modelRuntime }),
    });

    const result = await manager.run(request);
    expect(result).toMatchObject({ status: "completed", summary: "done" });
    expect(provider.state.callCount).toBe(1);
  });
});
