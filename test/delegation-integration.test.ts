import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import type { RunManager } from "../src/agent-runtime/run-manager.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import type { ProductEvent } from "../src/observability/event-log.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import { createFakeSession } from "../src/testing/fake-session.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
const tool = (name: string, args: Record<string, unknown>) => fauxAssistantMessage(fauxToolCall(name, args));
const done = () => fauxAssistantMessage("done");

describe("Task lifecycle & direct Orchestrator autonomy", () => {
  it("preserves task identity across provider retry, allows multi-file direct edits without plan ceremony, and renews taskId on next prompt", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "context-agent-delegation-"));
    directories.push(home);
    const paths = resolveProductPaths(
      {
        HOME: home,
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
      },
      "linux",
    );
    const provider = fauxProvider({ provider: `routing-${crypto.randomUUID()}` });
    provider.setResponses([
      tool("write", { path: "a.md", content: "first" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      tool("write", { path: "b.md", content: "second-file-in-same-task" }),
      done(),
    ]);
    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const runtime = await createProductRuntime({
      cwd: home,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      evaluation: { variant: "single-agent", seed: 0 },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    runtime.session.settingsManager.applyOverrides({
      retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 },
      compaction: { enabled: false },
    });

    try {
      await runtime.session.prompt("write two notes");
      await runtime.session.waitForIdle();
      expect(await readFile(path.join(home, "a.md"), "utf8")).toBe("first");
      expect(await readFile(path.join(home, "b.md"), "utf8")).toBe("second-file-in-same-task");

      provider.appendResponses([tool("write", { path: "c.md", content: "next-task" }), done()]);
      await runtime.session.prompt("second user task");
      await runtime.session.waitForIdle();
      expect(await readFile(path.join(home, "c.md"), "utf8")).toBe("next-task");

      await expect
        .poll(async () => {
          const files = await readdir(path.join(paths.logsDir, "events"));
          const events = (
            await Promise.all(files.map((file) => readFile(path.join(paths.logsDir, "events", file), "utf8")))
          ).flatMap((text) =>
            text
              .trim()
              .split("\n")
              .filter(Boolean)
              .map((line) => JSON.parse(line) as ProductEvent),
          );
          const callTaskIds = [...new Set(events.filter((e) => e.type === "orchestrator_model_call").map((e) => e.taskId))];
          const packetTaskIds = [...new Set(events.filter((e) => e.type === "packet_built").map((e) => e.taskId))];
          return { callTaskIds, packetTaskIds };
        })
        .toEqual({
          callTaskIds: [`${runtime.session.sessionId}:1`, `${runtime.session.sessionId}:2`],
          packetTaskIds: [`${runtime.session.sessionId}:1`, `${runtime.session.sessionId}:2`],
        });
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it("starts multiple Research runs concurrently in a single parallel tool batch without plan ceremony", async () => {
    const started: string[] = [];
    const releases = new Map<string, () => void>();
    const run = vi.fn(async (request: { task: string; signal?: AbortSignal }) => {
      started.push(request.task);
      await new Promise<void>((resolve) => {
        releases.set(request.task, resolve);
        if (request.signal?.aborted) resolve();
        else request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return {
        runId: `run-${request.task}`,
        status: "completed",
        summary: "done",
        changedFiles: [],
        evidence: [],
        validation: [],
        workingNotes: [],
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 0 },
      };
    });

    const scheduler = new DelegationScheduler({
      runManager: { run } as unknown as RunManager,
      lease: { directory: "/unused" },
    });
    const tools = createDelegationTools({
      scheduler,
      projectId: "p",
      taskId: () => "t1",
      contextPacket: () => undefined,
    });
    const harness = await createFakeSession(
      [
        fauxAssistantMessage([
          fauxToolCall("delegate_research", { task: "r1" }),
          fauxToolCall("delegate_research", { task: "r2" }),
        ]),
        done(),
      ],
      { tools },
    );

    const prompt = harness.session.prompt("inspect both modules");
    try {
      await expect.poll(() => started).toEqual(["r1", "r2"]);
      releases.forEach((release) => release());
      await prompt;
      expect(harness.session.messages.filter((m) => m.role === "toolResult").every((r) => !r.isError)).toBe(true);
    } finally {
      releases.forEach((release) => release());
      await harness.session.abort();
      await prompt;
      harness.dispose();
    }
  });
});
