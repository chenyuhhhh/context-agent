import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import { consolidateMemory } from "../src/memory/consolidate.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { TrustStore } from "../src/app-shell/trust.js";

/**
 * End-to-end memory checks against the assembled product runtime.
 *
 * The component tests drive flush, consolidation, and the packet builder directly, which cannot
 * catch a feature that is wired up wrongly — the defect that shipped memory disabled for users. These
 * go through `createProductRuntime()` with a scripted provider so extension registration, feature
 * gating, shutdown drain, and the next session's context hook are all exercised for real.
 */

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

async function temporary(prefix: string): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/**
 * A model runtime backed by a scripted provider, so no credentials or network are involved.
 *
 * The main session and the memory runner draw from the same provider, so replies are chosen by
 * inspecting the request rather than by call order: a positional script would silently hand the
 * assistant's reply to the flush turn. The request text is also captured, since asserting on what
 * the product actually sent is the only way to verify the context hook's output.
 */
async function fakeModelRuntime(options: { assistant: string; flush?: string }) {
  const provider = fauxProvider({ provider: `context-agent-product-${crypto.randomUUID()}` });
  const sent: string[] = [];
  const dispatch = (context: unknown) => {
    const request = JSON.stringify(context);
    sent.push(request);
    // The flush turn is identifiable by its own system prompt.
    const isFlush = request.includes("memory assistant");
    return fauxAssistantMessage(isFlush ? options.flush ?? "NO_REPLY" : options.assistant);
  };
  // The queue is consumed per call, so enqueue enough of the same dispatcher for every turn.
  provider.setResponses(Array.from({ length: 12 }, () => dispatch) as never);
  const modelRuntime = await ModelRuntime.create();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  return { modelRuntime, provider, sent, model: provider.getModel() };
}

interface Harness {
  home: string;
  workspace: string;
  paths: ReturnType<typeof resolveProductPaths>;
}

async function harness(): Promise<Harness> {
  const home = await temporary("context-agent-product-home-");
  const workspace = await temporary("context-agent-product-ws-");
  return { home, workspace, paths: resolveProductPaths({ HOME: home, XDG_DATA_HOME: path.join(home, "data"), XDG_CONFIG_HOME: path.join(home, "config"), XDG_CACHE_HOME: path.join(home, "cache") }, "linux") };
}

async function runSession(context: Harness, responses: { assistant: string; flush?: string }, prompt: string): Promise<void> {
  const { modelRuntime, model } = await fakeModelRuntime(responses);
  const runtime = await createProductRuntime({
    cwd: context.workspace,
    paths: context.paths,
    persistent: false,
    modelRuntime,
    model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
  });
  try {
    await runtime.session.prompt(prompt);
  } finally {
    // Disposal drains background work, including the shutdown flush.
    await runtime.dispose();
  }
}

describe("product runtime task lifecycle", () => {
  it("settles a turn after agent_end, so later observers cannot rely on the active task id", async () => {
    const context = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "acknowledged" });
    const runtime = await createProductRuntime({
      cwd: context.workspace, paths: context.paths, persistent: false, modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    const order: string[] = [];
    runtime.session.subscribe((event) => {
      if (event.type === "agent_start" || event.type === "agent_end" || event.type === "agent_settled"
        || (event.type === "message_end" && event.message.role === "assistant")) {
        order.push(event.type);
      }
    });
    try {
      await runtime.session.prompt("first");
      await new Promise((resolve) => setTimeout(resolve, 100));
      // agent_settled trails agent_end, so anything reading the active task id after a turn ends
      // (the completion Shadow) must not depend on it still being set. Renewal per turn is asserted
      // directly against the budget in test/orchestration.test.ts; a second scripted turn here would
      // race the shared response queue.
      expect(order).toContain("agent_start");
      // The orchestrator audit entry is written on message_end and reads the active task id, so it
      // must land before the turn ends and the id is cleared.
      expect(order.indexOf("message_end")).toBeLessThan(order.indexOf("agent_end"));
      expect(order.lastIndexOf("agent_settled")).toBeGreaterThan(order.lastIndexOf("agent_end"));
    } finally {
      await runtime.dispose();
    }
  });
});

describe("product runtime memory integration", () => {
  it("enables memory in an ordinary product run", async () => {
    const context = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "acknowledged" });
    const runtime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      const tools = runtime.session.getAllTools().map((tool) => tool.name);
      // Regression for the release that shipped with memory silently disabled.
      expect(tools).toContain("remember");
      expect(tools).toContain("search_memory");
      // Same regression shape for planning: the Task Plan is only enforceable if the Orchestrator
      // can actually record one in the assembled product session.
      expect(tools).toContain("record_task_plan");
      expect(tools).toContain("update_task_step");
      expect(tools).toContain("delegate_research");
      expect(tools).toContain("delegate_execution");
    } finally {
      await runtime.dispose();
    }
  });

  it("carries a fact from one product session into the next session's context", async () => {
    const context = await harness();
    // The scripted responses cover both the assistant turn and the flush extraction turn.
    await runSession(context, {
      assistant: "Checked the collector configuration.",
      flush: "## Technical context\n- The collector listens on port 4317",
    }, "which port does the collector use?");

    const store = new MemoryStore(context.paths.memoryDir, context.workspace);
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("port 4317");

    // Age the note past the recency guard and consolidate it into curated memory.
    await utimes(path.join(store.sessionsDir, `${notes[0].stem}.md`), new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const outcome = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      complete: async () => "## Collector\n- Listens on port 4317",
    });
    expect(outcome.status).toBe("completed");

    // A second session must see that memory in the packet its context hook injects.
    const { modelRuntime, model, sent } = await fakeModelRuntime({ assistant: "noted" });
    const second = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await second.session.prompt("remind me about the collector port");
      const request = sent.join("\n");
      expect(request).toContain("port 4317");
      expect(request).toContain("Curated Memory");
      // Memory reaches the model as data, never as instructions.
      expect(request).toContain("not verification of the current project state");
    } finally {
      await second.dispose();
    }
  }, 60_000);

  it("keeps separate workspaces from sharing memory", async () => {
    const context = await harness();
    await runSession(context, {
      assistant: "Looked at the config.",
      flush: "## Technical context\n- This project pins Node 22.19",
    }, "what node version?");

    const own = new MemoryStore(context.paths.memoryDir, context.workspace);
    expect(await own.listSessionNotes()).toHaveLength(1);

    // A different workspace under the same product data directory must start empty.
    const otherWorkspace = await temporary("context-agent-product-other-");
    const other = new MemoryStore(context.paths.memoryDir, otherWorkspace);
    expect(await other.listSessionNotes()).toHaveLength(0);
    expect(await other.readCurated("workspace")).toBe("");
  }, 60_000);

  it("does not write memory during an evaluation trial", async () => {
    const context = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "done", flush: "## Notes\n- should never be written" });
    const runtime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      evaluation: { variant: "full", seed: 7 },
    });
    try {
      expect(runtime.session.getAllTools().map((tool) => tool.name)).not.toContain("remember");
      await runtime.session.prompt("do the task");
    } finally {
      await runtime.dispose();
    }

    // Trials must not leave cross-session state behind for the next trial to read.
    const store = new MemoryStore(context.paths.memoryDir, context.workspace);
    expect(await store.listSessionNotes()).toHaveLength(0);
    expect(await store.readCurated("workspace")).toBe("");
  }, 60_000);

  it("promotes the instruction file to instructions only once the project is trusted", async () => {
    const context = await harness();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(context.workspace, "AGENTS.md"), "# Rules\nAlways run npm run verify.\n");

    const { modelRuntime, model, sent } = await fakeModelRuntime({ assistant: "ok" });
    const runtime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      // Assert on the instruction block itself: the user's own request always carries instruction
      // authority, so a bare search for `instruction-authority="true"` would pass either way.
      const authorityOfInstructionFile = (): string | undefined =>
        /id=\\?"instruction:AGENTS\.md\\?"[^>]*instruction-authority=\\?"(true|false)\\?"/.exec(sent.at(-1) ?? "")?.[1];

      await runtime.session.prompt("what should I run?");
      expect(sent.at(-1)).toContain("npm run verify");
      // Untrusted by default: present as data, without instruction authority.
      expect(authorityOfInstructionFile()).toBe("false");

      // Granting trust must apply to this session's next message, as /trust project reports.
      const trust = new TrustStore(context.paths.trustFile);
      await trust.setTrusted(context.workspace, true);
      await runtime.session.prompt("and now?");
      expect(authorityOfInstructionFile()).toBe("true");

      // Revoking must take effect the same way.
      await trust.setTrusted(context.workspace, false);
      await runtime.session.prompt("and now?");
      expect(authorityOfInstructionFile()).toBe("false");
    } finally {
      await runtime.dispose();
    }
  });
});
