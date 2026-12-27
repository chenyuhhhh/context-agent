import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import { consolidateMemory } from "../src/memory/consolidate.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { addUserRule } from "../src/memory/user-rules.js";
import { TrustStore } from "../src/app-shell/trust.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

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
async function fakeModelRuntime(options: { assistant: string; flush?: string; ledger?: string }) {
  const provider = fauxProvider({ provider: `context-agent-product-${crypto.randomUUID()}` });
  const sent: string[] = [];
  const dispatch = (context: unknown) => {
    const request = JSON.stringify(context);
    sent.push(request);
    // Distinguish legacy flush vs observation ledger extraction by their system prompts.
    if (request.includes("memory assistant")) {
      return fauxAssistantMessage(options.flush ?? "NO_REPLY");
    }
    if (request.includes("observation ledger")) {
      return fauxAssistantMessage(options.ledger ?? "[]");
    }
    return fauxAssistantMessage(options.assistant);
  };
  // The queue is consumed per call, so enqueue enough of the same dispatcher for every turn.
  provider.setResponses(Array.from({ length: 12 }, () => dispatch) as never);
  const modelRuntime = await createHermeticModelRuntime();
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

async function runSession(context: Harness, responses: { assistant: string; flush?: string; ledger?: string }, prompt: string): Promise<void> {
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
    // Disposal drains background work, including the shutdown extraction.
    await runtime.dispose();
  }
}

describe("product runtime task lifecycle", () => {
  it("emits agent_settled after low-level agent_end", async () => {
    const context = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "acknowledged" });
    const runtime = await createProductRuntime({
      cwd: context.workspace, paths: context.paths, persistent: false, modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    const order: string[] = [];
    let resolveSettled!: () => void;
    const settledP = new Promise<void>((resolve) => { resolveSettled = resolve; });
    runtime.session.subscribe((event) => {
      if (event.type === "agent_start" || event.type === "agent_end" || event.type === "agent_settled"
        || (event.type === "message_end" && event.message.role === "assistant")) {
        order.push(event.type);
      }
      if (event.type === "agent_settled") {
        resolveSettled();
      }
    });
    try {
      await runtime.session.prompt("first");
      await settledP;
      // Task identity now survives both events; retry/follow-up continuity is exercised through
      // real tool calls in delegation-integration.test.ts.
      expect(order).toContain("agent_start");
      expect(order.indexOf("message_end")).toBeLessThan(order.indexOf("agent_end"));
      expect(order.lastIndexOf("agent_settled")).toBeGreaterThan(order.lastIndexOf("agent_end"));
    } finally {
      await runtime.dispose();
    }
  });
});

describe("product runtime memory integration", () => {
  it.each(["legacy-flush", "dream"] as const)("drops forgotten %s memory on the next model call mid-turn", async (memoryMode) => {
    const { workspace, paths } = await harness();
    const other = new MemoryStore(paths.memoryDir, workspace);
    await other.ensureScaffold();
    await other.appendMemory("global", "Global fact marker");
    await other.appendMemory("workspace", "Workspace fact marker");
    await addUserRule(other, "global", { text: "Keep the global rule marker." });
    await addUserRule(other, "workspace", { text: "Keep the workspace rule marker." });
    await other.writeSessionNote("prior", "## Prior\n- Recent note marker");
    await writeFile(path.join(workspace, "check.txt"), "ok");

    const { modelRuntime, provider, model } = await fakeModelRuntime({ assistant: "Done" });
    const calls: string[] = [];
    const read = () => fauxAssistantMessage(fauxToolCall("read", { path: "check.txt" }));
    // Read-only tools keep the same cached context. No new input or workspace edit forces a reload.
    provider.setResponses([
      async ({ messages }) => {
        calls.push(JSON.stringify(messages));
        await other.forget("global");
        return read();
      },
      async ({ messages }) => {
        calls.push(JSON.stringify(messages));
        await other.forget("workspace");
        return read();
      },
      ({ messages }) => {
        calls.push(JSON.stringify(messages));
        return fauxAssistantMessage("Done");
      },
      fauxAssistantMessage("NO_REPLY"),
    ]);
    const runtime = await createProductRuntime({
      cwd: workspace, paths, modelRuntime, memoryMode, safetyMode: "guarded", persistent: false,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await runtime.session.prompt("Read check.txt twice.");
      expect(calls).toHaveLength(3);
      expect(calls[0]).toContain("Global fact marker");
      expect(calls[0]).toContain("global rule marker");
      expect(calls[1]).not.toContain("Global fact marker");
      expect(calls[1]).not.toContain("global rule marker");
      expect(calls[1]).toContain("Workspace fact marker");
      expect(calls[1]).toContain("workspace rule marker");
      if (memoryMode === "dream") expect(calls[1]).toContain("Recent note marker");
      expect(calls[2]).not.toContain("Workspace fact marker");
      expect(calls[2]).not.toContain("workspace rule marker");
      expect(calls[2]).not.toContain("Recent note marker");
    } finally {
      await runtime.dispose();
    }
  });

  it("rejects malformed destructive commands and clears only the confirmed scope in a TUI", async () => {
    const { workspace, paths } = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "Done" });
    const runtime = await createProductRuntime({
      cwd: workspace, paths, modelRuntime, persistent: false,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      const store = new MemoryStore(paths.memoryDir, workspace);
      await store.appendMemory("workspace", "workspace marker");
      await store.appendMemory("global", "global marker");
      const command = runtime.session.extensionRunner.getCommand("memory")!;
      const select = vi.fn().mockResolvedValueOnce("Cancel").mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce("Clear global memory");
      const notify = vi.fn();
      const invoke = (args: string) => command.handler(args, { mode: "tui", hasUI: true, ui: { notify, select } } as never);
      for (const input of ["forget globla", "forget workspace extra", "forget global extra", "dream previw"]) {
        await invoke(input);
        expect(notify).toHaveBeenLastCalledWith(expect.stringMatching(/Usage:/), "error");
      }
      expect(select).not.toHaveBeenCalled();
      await invoke("forget");
      expect(select).toHaveBeenLastCalledWith(expect.stringContaining("this project's"), ["Cancel", "Clear workspace memory"]);
      await invoke("forget workspace");
      expect(await store.readCurated("workspace")).toContain("workspace marker");
      expect(await store.readCurated("global")).toContain("global marker");
      await invoke("forget global");
      expect(select).toHaveBeenLastCalledWith(expect.stringContaining("all projects"), ["Cancel", "Clear global memory"]);
      expect(await store.readCurated("workspace")).toContain("workspace marker");
      expect(await store.readCurated("global")).toBe("");
    } finally {
      await runtime.dispose();
    }
  });

  it("reports grounding drift by topic and counts shared paths and symbols once", async () => {
    const { workspace, paths } = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "Done" });
    const runtime = await createProductRuntime({
      cwd: workspace, paths, modelRuntime, safetyMode: "guarded", persistent: false,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      const store = new MemoryStore(paths.memoryDir, workspace);
      const command = runtime.session.extensionRunner.getCommand("memory")!;
      const grounding = async () => {
        let output = "";
        const notify = (text: string) => { output = text; };
        await command.handler("grounding", { hasUI: true, ui: { notify } } as never);
        return output;
      };
      await mkdir(store.topicsDir, { recursive: true });
      await writeFile(path.join(store.topicsDir, "empty.md"), "  ");
      expect(await grounding()).toBe("Workspace memory is empty; nothing to verify.");

      await mkdir(path.join(workspace, "src"));
      await writeFile(path.join(workspace, "src/live.ts"), "export const presentSymbol = true;");
      const clean = "See `src/live.ts` for `presentSymbol`.";
      const stale = "See `src/live.ts` for `removedSymbol`.";
      await writeFile(path.join(store.topicsDir, "clean.md"), clean);
      await writeFile(path.join(store.topicsDir, "api.md"), stale);
      await writeFile(path.join(store.topicsDir, "old.md"), "See `src/gone.ts`.");
      await writeFile(path.join(store.topicsDir, "both.md"), stale + "\nSee `src/gone.ts`.");
      const summary = [
        "Checked 2 code reference(s) in workspace memory:",
        "Verified paths: src/live.ts",
        "Missing paths: src/gone.ts",
        "Missing symbols: src/live.ts#removedSymbol",
        "Topics with drift: topics/api.md, topics/both.md, topics/old.md",
      ].join("\n");
      expect(await grounding()).toBe(summary);
      await writeFile(store.consolidatedFile, clean);
      expect(await grounding()).toBe(summary);
    } finally {
      await runtime.dispose();
    }
  });

  it("enables memory in an ordinary product run", async () => {
    const context = await harness();
    const { modelRuntime, model } = await fakeModelRuntime({ assistant: "acknowledged" });
    const runtime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      const tools = runtime.session.getAllTools().map((tool) => tool.name);
      // Regression for the release that shipped with memory silently disabled.
      expect(tools).toContain("remember");
      expect(tools).toContain("search_memory");
      expect(tools).toContain("get_memory");
      expect(tools).toContain("recall_output");
      expect(tools).toContain("delegate_research");
      expect(tools).toContain("delegate_execution");
      expect(tools).toContain("apply_worktree_run");
      expect(tools).not.toContain("record_task_plan");
    } finally {
      await runtime.dispose();
    }
  });

  it("registers the compaction ledger extension and exposes recall_output by default, and omits both when compactionLedger is false", async () => {
    const context = await harness();
    const { modelRuntime } = await fakeModelRuntime({ assistant: "acknowledged" });

    // Default options (no compactionLedger, memoryMode, features, model, or memoryModel overrides):
    // falls back to the active faux model for memory work and enables the in-session compaction ledger.
    const defaultRuntime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
    });
    try {
      const extensionPaths = defaultRuntime.services.resourceLoader
        .getExtensions()
        .extensions.map((ext) => ext.path);
      expect(extensionPaths.some((p) => p.includes("context-agent-compaction-ledger"))).toBe(true);
      expect(defaultRuntime.session.getAllTools().map((tool) => tool.name)).toContain("recall_output");
      expect(defaultRuntime.session.getActiveToolNames()).toContain("recall_output");
    } finally {
      await defaultRuntime.dispose();
    }

    // Explicit opt-out (`compactionLedger: false`): neither ledger extension nor recall_output is registered.
    const disabledRuntime = await createProductRuntime({
      cwd: context.workspace,
      paths: context.paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: false,
    });
    try {
      const extensionPaths = disabledRuntime.services.resourceLoader
        .getExtensions()
        .extensions.map((ext) => ext.path);
      expect(extensionPaths.some((p) => p.includes("context-agent-compaction-ledger"))).toBe(false);
      expect(extensionPaths.some((p) => p.endsWith("context-agent-ledger"))).toBe(false);
      expect(disabledRuntime.session.getAllTools().map((tool) => tool.name)).not.toContain("recall_output");
      expect(disabledRuntime.session.getActiveToolNames()).not.toContain("recall_output");
    } finally {
      await disabledRuntime.dispose();
    }
  });

  it("carries a fact from one product session into the next session's context", async () => {
    const context = await harness();
    // The scripted responses cover both the assistant turn and the default legacy-flush turn.
    await runSession(context, {
      assistant: "Checked the collector configuration.",
      flush: "## Collector\n- The collector listens on port 4317.",
      ledger: JSON.stringify([
        {
          kind: "env",
          claim: "The collector listens on port 4317.",
          anchors: [],
          durability: "workspace",
          source: "environment",
        },
      ]),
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
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await second.session.prompt("remind me about the collector port");
      const request = sent.join("\n");
      expect(request).toContain("port 4317");
      expect(request).toContain("Curated Memory");
      // Once consolidated, it should not be duplicated in Recent observations.
      expect(request).not.toContain("## Recent observations");
      // Memory reaches the model as data, never as instructions.
      expect(request).toContain("no instruction authority");
    } finally {
      await second.dispose();
    }
  }, 60_000);

  it("keeps separate workspaces from sharing memory", async () => {
    const context = await harness();
    await runSession(context, {
      assistant: "Looked at the config.",
      flush: "## Environment\n- This project pins Node 22.19.",
      ledger: JSON.stringify([
        {
          kind: "env",
          claim: "This project pins Node 22.19.",
          anchors: [],
          durability: "workspace",
          source: "environment",
        },
      ]),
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
