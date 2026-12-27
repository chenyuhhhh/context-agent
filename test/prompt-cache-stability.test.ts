import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type Context,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import { TrustStore } from "../src/app-shell/trust.js";
import {
  canonicalizeAnchor,
  estimateLedgerTokens,
  LEDGER_BLOCK_END,
  LEDGER_BLOCK_START,
} from "../src/context-engine/compaction/ledger.js";
import { MemoryStore } from "../src/memory/memory-store.js";

/**
 * Regression tests for prompt-cache prefix stability in `createProductRuntime`.
 *
 * Provider prompt caching — and specifically OpenAI Codex WebSocket continuation
 * (`previous_response_id` delta matching in `@earendil-works/pi-ai`) — requires that
 * consecutive model calls within a session share:
 *   1. a non-empty, stable `sessionId` (used as `prompt_cache_key` / WebSocket `session_id`);
 *   2. identical `systemPrompt` and serialized tool schemas; and
 *   3. a strictly append-only `messages` prefix whenever instructions, curated memory,
 *      trust, and grounding have not changed (i.e., call N+1's serialized `messages` begins
 *      with every message call N sent, byte-for-byte, with no transient trailing packet
 *      inserted on call N and removed/rewritten on call N+1).
 */

interface CapturedRequest {
  sessionId?: string;
  systemPrompt?: string;
  toolsJson: string;
  messagesJson: string[];
  messages: Context["messages"];
}

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))));

async function makeTempDir(prefix = "context-agent-cache-"): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

async function makeHarness() {
  const home = await mkdtemp(path.join(tmpdir(), "context-agent-cache-home-"));
  const workspace = await mkdtemp(path.join(tmpdir(), "context-agent-cache-ws-"));
  directories.push(home, workspace);
  const paths = resolveProductPaths(
    {
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
    },
    "linux",
  );
  return { home, workspace, paths };
}

function serializeTools(tools: Context["tools"]): string {
  return JSON.stringify(
    (tools ?? []).map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    })),
  );
}

async function setupFauxRuntime(
  plan: Array<(context: Context) => ReturnType<typeof fauxAssistantMessage>>,
  options: {
    ledgerResponse?: string | ((context: Context) => string);
    compactionSummary?: string;
    contextWindow?: number;
    isolatedDir?: string;
  } = {},
) {
  const provider = fauxProvider({
    provider: `context-agent-cache-${crypto.randomUUID()}`,
    models: options.contextWindow
      ? [
          {
            id: "faux-cache-model",
            name: "Faux Cache Model",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: options.contextWindow,
            maxTokens: 4_096,
          },
        ]
      : undefined,
  });
  const captured: CapturedRequest[] = [];
  let mainCallIndex = 0;

  const dispatch = (context: Context, streamOptions?: SimpleStreamOptions) => {
    const sys = context.systemPrompt ?? "";
    if (sys.includes("memory assistant")) {
      return fauxAssistantMessage("NO_REPLY");
    }
    if (sys.includes("observation ledger")) {
      const reply =
        typeof options.ledgerResponse === "function"
          ? options.ledgerResponse(context)
          : options.ledgerResponse ?? "[]";
      return fauxAssistantMessage(reply);
    }
    if (sys.includes("context summarization assistant") || sys.includes("summariz")) {
      return fauxAssistantMessage(options.compactionSummary ?? "## Goal\nContinue work.\n## Progress\nStep 1 done.");
    }
    captured.push({
      sessionId: streamOptions?.sessionId,
      systemPrompt: context.systemPrompt,
      toolsJson: serializeTools(context.tools),
      messagesJson: context.messages.map((msg) => JSON.stringify(msg)),
      messages: JSON.parse(JSON.stringify(context.messages)) as Context["messages"],
    });
    const handler = plan[mainCallIndex++];
    return handler ? handler(context) : fauxAssistantMessage("done");
  };

  provider.setResponses(Array.from({ length: plan.length + 16 }, () => dispatch) as never);
  const modelRuntime = await createHermeticModelRuntime(
    options.isolatedDir ? { directory: options.isolatedDir } : undefined,
  );
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  return { modelRuntime, model: provider.getModel(), captured };
}

function expectStrictlyAppendOnly(prev: CapturedRequest, next: CapturedRequest, label: string): void {
  expect(prev.sessionId, `${label}: sessionId present`).toBeTruthy();
  expect(next.sessionId, `${label}: sessionId stable`).toBe(prev.sessionId);
  expect(next.systemPrompt, `${label}: systemPrompt identical`).toBe(prev.systemPrompt);
  expect(next.toolsJson, `${label}: tools identical`).toBe(prev.toolsJson);
  expect(next.messagesJson.length, `${label}: message count grew`).toBeGreaterThan(prev.messagesJson.length);
  expect(next.messagesJson.slice(0, prev.messagesJson.length), `${label}: exact byte-identical prefix`).toEqual(
    prev.messagesJson,
  );
}

describe("product runtime prompt-cache prefix stability", () => {
  it("keeps consecutive requests strictly append-only when workspace has no instructions or memory", async () => {
    const { workspace, paths } = await makeHarness();
    await writeFile(path.join(workspace, "notes.txt"), "hello world\n");

    const { modelRuntime, model, captured } = await setupFauxRuntime([
      // Turn 1, call 1: read notes.txt
      () => fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" }, { id: "call_1" })]),
      // Turn 1, call 2: run bash (triggers tool_execution_end invalidation hook)
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo ok" }, { id: "call_2" })]),
      // Turn 1, call 3: finish turn 1
      () => fauxAssistantMessage([fauxText("turn 1 done")]),
      // Turn 2, call 4: finish turn 2
      () => fauxAssistantMessage([fauxText("turn 2 done")]),
    ]);

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: false, delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Inspect notes.txt and echo ok.");
      await runtime.session.prompt("Now summarize what you saw.");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(4);
    for (let i = 0; i < captured.length - 1; i++) {
      expectStrictlyAppendOnly(captured[i]!, captured[i + 1]!, `call ${i + 1} -> ${i + 2}`);
    }
    // No empty context-packet wrapper should be injected when there are no instructions or memories.
    expect(captured[0]!.messagesJson.join("\n")).not.toContain("<context-packet>");
  });

  it("preserves instructions and memory with attribution while keeping prefix byte-identical across unrelated tool edits", async () => {
    const { workspace, paths } = await makeHarness();
    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nAlways run npm run verify.\n");
    await writeFile(path.join(workspace, "scratch.txt"), "before\n");

    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.writeMemory("workspace", "# Workspace Memory\n- Cohort token is amber-42.\n");

    const { modelRuntime, model, captured } = await setupFauxRuntime([
      // Turn 1, call 1: read scratch.txt
      () => fauxAssistantMessage([fauxToolCall("read", { path: "scratch.txt" }, { id: "call_1" })]),
      // Turn 1, call 2: edit scratch.txt (triggers tool_execution_end, but does not alter AGENTS.md, memory, trust, or grounding)
      () =>
        fauxAssistantMessage([
          fauxToolCall("edit", { path: "scratch.txt", oldText: "before", newText: "after" }, { id: "call_2" }),
        ]),
      // Turn 1, call 3: finish turn 1
      () => fauxAssistantMessage([fauxText("edited scratch.txt")]),
      // Turn 2, call 4: reply to second user turn
      () => fauxAssistantMessage([fauxText("amber-42")]),
    ]);

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Update scratch.txt.");
      await runtime.session.prompt("What is the cohort token?");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(4);
    const firstJoined = captured[0]!.messagesJson.join("\n");
    expect(firstJoined).toContain("Always run npm run verify.");
    expect(firstJoined).toContain("amber-42");
    expect(firstJoined).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"false\\"/);
    expect(firstJoined).toMatch(/id=\\"memory:workspace\\"[^>]*source-type=\\"memory\\"[^>]*instruction-authority=\\"false\\"/);

    for (let i = 0; i < captured.length - 1; i++) {
      expectStrictlyAppendOnly(captured[i]!, captured[i + 1]!, `call ${i + 1} -> ${i + 2}`);
    }
  });

  it("refreshes the prefix when instructions, memory, trust, or grounding actually change and resumes caching immediately after", async () => {
    const { workspace, paths } = await makeHarness();
    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nInitial rule.\n");
    await mkdir(path.join(workspace, "src"), { recursive: true });
    await writeFile(path.join(workspace, "src", "tracked.py"), "x = 1\n");

    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.writeMemory("workspace", "# Notes\n- Check `src/tracked.py` before deploy.\n");

    const { modelRuntime, model, captured } = await setupFauxRuntime([
      // Turn 1, call 1: delete src/tracked.py via bash -> introduces a grounding warning on MEMORY.md
      () => fauxAssistantMessage([fauxToolCall("bash", { command: "rm src/tracked.py" }, { id: "call_1" })]),
      // Turn 1, call 2: read AGENTS.md (no further change to instructions/memory/grounding)
      () => fauxAssistantMessage([fauxToolCall("read", { path: "AGENTS.md" }, { id: "call_2" })]),
      // Turn 1, call 3: finish turn 1
      () => fauxAssistantMessage([fauxText("done turn 1")]),
      // Turn 2, call 4: after trust is granted
      () => fauxAssistantMessage([fauxText("done turn 2")]),
      // Turn 3, call 5: unchanged after trust grant
      () => fauxAssistantMessage([fauxText("done turn 3")]),
    ]);

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Remove src/tracked.py and inspect AGENTS.md.");

      const trust = new TrustStore(paths.trustFile);
      await trust.setTrusted(workspace, true);
      await runtime.session.prompt("Check trust state.");
      await runtime.session.prompt("Continue without changing anything.");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(5);
    // Call 1: src/tracked.py still exists -> no grounding drift; untrusted -> instruction-authority="false".
    expect(captured[0]!.messagesJson[0]).not.toContain("<grounding-drift>");
    expect(captured[0]!.messagesJson[0]).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"false\\"/);

    // Call 2: after `rm src/tracked.py`, grounding warning appears in the refreshed envelope.
    expect(captured[1]!.messagesJson[0]).toContain("<grounding-drift>");
    expect(captured[1]!.messagesJson[0]).toContain("src/tracked.py");

    // Call 2 -> Call 3: no further source change -> immediately back to strictly append-only.
    expectStrictlyAppendOnly(captured[1]!, captured[2]!, "call 2 -> 3 after grounding refresh");

    // Call 4: after granting trust, instruction-authority flips to "true".
    expect(captured[3]!.messagesJson[0]).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"true\\"/);

    // Call 4 -> Call 5: no further source change -> immediately back to strictly append-only.
    expectStrictlyAppendOnly(captured[3]!, captured[4]!, "call 4 -> 5 after trust refresh");
  });

  it("with the ledger active, stays append-only between compactions, injects ledger into compactionSummary after index-0 envelope, and stabilizes immediately after compaction", async () => {
    const { workspace, paths } = await makeHarness();
    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nUse --lane quartz-19.\n");
    await writeFile(path.join(workspace, "notes.txt"), "hello world\n");

    const ledgerDrafts = JSON.stringify([
      {
        kind: "env",
        claim: "Active replica lag limit is 4173 ms.",
        anchors: [{ type: "command", value: "echo cluster-status" }],
        durability: "workspace",
        source: "environment",
      },
    ]);

    const { modelRuntime, model, captured } = await setupFauxRuntime(
      [
        // Pre-compaction turn 1: tool call + final text
        () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo cluster-status: replica_lag_limit=4173" }, { id: "c1" })]),
        () => fauxAssistantMessage([fauxText(`saw replica lag limit 4173 ${"padding ".repeat(80)}`)]),
        // Pre-compaction turn 2: simple reply
        () => fauxAssistantMessage([fauxText("acknowledged turn 2")]),
        // Post-compaction turn 3: tool call + final text
        () => fauxAssistantMessage([fauxToolCall("read", { path: "notes.txt" }, { id: "c2" })]),
        () => fauxAssistantMessage([fauxText("read notes after compaction")]),
        // Post-compaction turn 4: simple reply
        () => fauxAssistantMessage([fauxText("post-compaction turn 4")]),
      ],
      { ledgerResponse: ledgerDrafts },
    );

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      compaction: { enabled: true, reserveTokens: 8_000, keepRecentTokens: 10 },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Check cluster status.");
      await runtime.session.prompt("Acknowledge.");

      // Trigger a real compaction in the middle of the session.
      await runtime.session.compact();

      await runtime.session.prompt("Read notes.txt.");
      await runtime.session.prompt("Continue after compaction.");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(6);
    // Calls 1 -> 2 -> 3 (pre-compaction): strictly append-only.
    expectStrictlyAppendOnly(captured[0]!, captured[1]!, "pre-compaction call 1 -> 2");
    expectStrictlyAppendOnly(captured[1]!, captured[2]!, "pre-compaction call 2 -> 3");

    // Call 4 (first call after compaction): index 0 is ambient envelope, index 1 contains compaction summary + ledger block.
    const postFirst = captured[3]!;
    expect(postFirst.messagesJson[0]).toContain("<context-packet>");
    expect(postFirst.messagesJson[0]).toContain("Use --lane quartz-19.");
    const summaryMsgJson = postFirst.messagesJson.slice(1).find((item) => item.includes("<session-observation-ledger>"));
    expect(summaryMsgJson, "ledger injected into compaction summary after index-0 envelope").toBeDefined();
    expect(summaryMsgJson).toContain("4173 ms");

    // Calls 4 -> 5 -> 6 (post-compaction): prefix is immediately strictly append-only again.
    expectStrictlyAppendOnly(captured[3]!, captured[4]!, "post-compaction call 4 -> 5");
    expectStrictlyAppendOnly(captured[4]!, captured[5]!, "post-compaction call 5 -> 6");
  }, 60_000);

  it("H7a: enforces the resolved 800-token cap identically with or without explicit options.model and stays byte-stable across post-compaction idle extraction", async () => {
    // 25 entries x ~220 chars (~55 tokens each) -> ~1,375 tokens total (< 1,500 default, >> 800 resolved cap!)
    // So if the 800-token cap were ignored and 1,500 were used, NONE would be evicted and this test MUST fail!
    const manyDrafts = JSON.stringify({
      observations: Array.from({ length: 25 }, (_, i) => ({
        kind: "env",
        claim: `Observed cluster parameter param_${String(i).padStart(2, "0")} = ${"value_segment_".repeat(11)}${i} in config/cluster_${i}.yaml.`,
        anchors: [{ type: "env", value: `PARAM_${String(i).padStart(2, "0")}` }],
        durability: "workspace",
        source: "environment",
      })),
    });

    const extractInjectedLedgerBlock = (req: CapturedRequest): string => {
      const texts = req.messages.map((m) =>
        typeof m.content === "string"
          ? m.content
          : Array.isArray(m.content)
            ? m.content.map((p) => (p.type === "text" ? p.text : "")).join("")
            : "",
      );
      const summaryText = texts.find((t) => t.includes(LEDGER_BLOCK_START));
      expect(summaryText, "expected compaction summary message containing ledger block").toBeDefined();
      const start = summaryText!.indexOf(LEDGER_BLOCK_START);
      const end = summaryText!.indexOf(LEDGER_BLOCK_END);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return summaryText!.slice(start, end + LEDGER_BLOCK_END.length);
    };

    const runScenario = async (explicitModel: boolean) => {
      const { home, workspace, paths } = await makeHarness();
      await writeFile(path.join(workspace, "notes.txt"), "hello world\n");

      // contextWindow (24,000) with reserveTokens (16,000) -> budget = 8,000 -> 10% cap = 800 tokens (< 1,500)!
      const { modelRuntime, model, captured } = await setupFauxRuntime(
        [
          () => fauxAssistantMessage([fauxText(`pre-compaction reply ${"pad ".repeat(90)}`)]),
          () => fauxAssistantMessage([fauxText("pre-compaction turn 2")]),
          () => fauxAssistantMessage([fauxText(`post-compaction turn 3 ${"idle ".repeat(60)}`)]),
          () => fauxAssistantMessage([fauxText("post-compaction turn 4")]),
        ],
        {
          contextWindow: 24_000,
          isolatedDir: home,
          ledgerResponse: (ctx) => {
            if ((ctx.systemPrompt ?? "").includes("user-stated standing instructions")) return "[]";
            const text = JSON.stringify(ctx.messages);
            if (text.includes("pre-compaction reply")) return manyDrafts;
            return JSON.stringify({
              observations: [
                {
                  kind: "warning",
                  claim: "Post-compaction idle observation warning.",
                  anchors: [],
                  durability: "workspace",
                },
              ],
            });
          },
        },
      );

      const idleDone: Array<() => void> = [];
      let idleCount = 0;
      const runtime = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        modelRuntime,
        features: { memory: true, delegation: false },
        memoryMode: "ledger",
        ledger: { incrementalThresholdChars: 50 },
        compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 10 },
        ...(explicitModel ? { model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" as const } } : {}),
        memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
        observer: {
          onLedgerExtraction: (rec) => {
            if (rec.trigger === "idle") {
              idleCount += 1;
              idleDone.splice(0).forEach((fn) => fn());
            }
          },
        },
      });

      try {
        await runtime.session.prompt(`First turn before compaction. ${"pad ".repeat(40)}`);
        await runtime.session.prompt(`Second turn before compaction. ${"pad ".repeat(40)}`);
        await runtime.session.compact();
        idleCount = 0;
        await runtime.session.prompt(`Third turn after compaction. ${"post ".repeat(40)}`);
        if (idleCount === 0) {
          await new Promise<void>((resolve) => {
            idleDone.push(resolve);
            setTimeout(resolve, 2_000);
          });
        }
        await runtime.session.prompt("Fourth turn after post-compaction idle extraction.");
      } finally {
        await runtime.dispose();
      }

      expect(captured).toHaveLength(4);
      expect(idleCount).toBeGreaterThanOrEqual(1);
      expectStrictlyAppendOnly(captured[2]!, captured[3]!, `post-compaction call 3 -> 4 (explicit=${explicitModel})`);
      return extractInjectedLedgerBlock(captured[2]!);
    };

    const implicitBlock = await runScenario(false);
    const explicitBlock = await runScenario(true);

    // Both MUST respect the resolved 800-token cap AND must have evicted entries from the 25-entry batch!
    const implicitTokens = estimateLedgerTokens(implicitBlock);
    const explicitTokens = estimateLedgerTokens(explicitBlock);
    expect(implicitTokens).toBeLessThanOrEqual(800);
    expect(explicitTokens).toBeLessThanOrEqual(800);
    const implicitEntries = implicitBlock.split("\n").filter((l) => l.startsWith("- ["));
    const explicitEntries = explicitBlock.split("\n").filter((l) => l.startsWith("- ["));
    expect(implicitEntries.length).toBeGreaterThan(0);
    expect(implicitEntries.length).toBeLessThan(25);
    // Exact same cap enforcement whether or not options.model was given explicitly!
    expect(implicitEntries.length).toBe(explicitEntries.length);
    expect(implicitTokens).toBe(explicitTokens);
  }, 60_000);

  it("H7c (Invariant 3 + 5): synchronous startup drain runs before the first model call, bounded timeout leaves file without mid-session churn", async () => {
    const { workspace, paths } = await makeHarness();
    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.ensureScaffold();
    const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const epoch = await memoryStore.readEpoch();

    await obsStore.writePendingExtraction({
      sessionId: "prior-session-fast",
      redactedSpan: "Pending fact SYNC_DRAIN_FACT_404.",
      modifiedPaths: [],
      reason: "timeout",
      memoryEpoch: epoch,
    });

    const provider = fauxProvider({ provider: `h7c-sync-${crypto.randomUUID()}` });
    const captured: CapturedRequest[] = [];
    const callOrder: string[] = [];
    const dispatch = async (context: Context, streamOptions?: SimpleStreamOptions) => {
      const sys = context.systemPrompt ?? "";
      if (sys.includes("observation ledger")) {
        callOrder.push("drain");
        return fauxAssistantMessage(
          JSON.stringify({
            observations: [
              {
                kind: "env",
                claim: "Pending fact SYNC_DRAIN_FACT_404.",
                anchors: [],
                durability: "workspace",
              },
            ],
          }),
        );
      }
      callOrder.push("main");
      captured.push({
        sessionId: streamOptions?.sessionId,
        systemPrompt: context.systemPrompt,
        toolsJson: serializeTools(context.tools),
        messagesJson: context.messages.map((msg) => JSON.stringify(msg)),
        messages: JSON.parse(JSON.stringify(context.messages)) as Context["messages"],
      });
      return fauxAssistantMessage([fauxText("ok")]);
    };
    provider.setResponses(Array.from({ length: 12 }, () => dispatch) as never);
    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nKeep prefix stable.\n");

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      // Drain ALREADY completed before createProductRuntime returned!
      expect(callOrder).toEqual(["drain"]);
      await runtime.session.prompt("First turn.");
      await runtime.session.prompt("Second turn.");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(2);
    expect(captured[0]!.messagesJson[0]).toContain("SYNC_DRAIN_FACT_404");
    expectStrictlyAppendOnly(captured[0]!, captured[1]!, "call 1 -> 2 after synchronous startup drain");
  }, 60_000);

  it("H7c (consolidation): background consolidation finishing after the first model call does not invalidate message index 0 mid-session", async () => {
    const { workspace, paths } = await makeHarness();
    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.ensureScaffold();
    const { utimes } = await import("node:fs/promises");
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 1; i <= 5; i += 1) {
      const stem = await memoryStore.writeSessionNote(`cons-s-${i}`, `## Env\n- Fact ${i}`);
      await utimes(path.join(memoryStore.sessionsDir, `${stem}.md`), old, old);
    }

    let releaseConsolidation!: () => void;
    const consGate = new Promise<void>((r) => {
      releaseConsolidation = r;
    });
    let consFinished!: () => void;
    const consFinishedP = new Promise<void>((r) => {
      consFinished = r;
    });

    const provider = fauxProvider({ provider: `h7c-cons-${crypto.randomUUID()}` });
    const captured: CapturedRequest[] = [];
    const dispatch = async (context: Context, streamOptions?: SimpleStreamOptions) => {
      const sys = context.systemPrompt ?? "";
      if (sys.includes("reflective consolidation")) {
        await consGate;
        return fauxAssistantMessage("## Consolidated\n- Consolidated fact MID_SESSION_999.");
      }
      if (sys.includes("observation ledger")) {
        return fauxAssistantMessage("[]");
      }
      captured.push({
        sessionId: streamOptions?.sessionId,
        systemPrompt: context.systemPrompt,
        toolsJson: serializeTools(context.tools),
        messagesJson: context.messages.map((msg) => JSON.stringify(msg)),
        messages: JSON.parse(JSON.stringify(context.messages)) as Context["messages"],
      });
      return fauxAssistantMessage([fauxText("ok")]);
    };
    provider.setResponses(Array.from({ length: 12 }, () => dispatch) as never);
    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nKeep prefix stable.\n");

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      observer: {
        onConsolidation: (outcome) => {
          if (outcome.status === "completed") consFinished();
        },
      },
    });

    try {
      await runtime.session.prompt("First turn before consolidation finishes.");
      releaseConsolidation();
      await consFinishedP;
      await runtime.session.prompt("Second turn after consolidation finished.");
    } finally {
      await runtime.dispose();
    }

    expect(captured).toHaveLength(2);
    expectStrictlyAppendOnly(captured[0]!, captured[1]!, "call 1 -> 2 across background consolidation");
  }, 60_000);

  it("H7b: a model context build occurring during a failing persistence await never sees uncommitted entries", async () => {
    const { workspace, paths } = await makeHarness();
    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.ensureScaffold();
    const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
    const { createLedgerExtension } = await import("../src/context-engine/compaction/ledger-extension.js");
    const obsStore = new WorkspaceObservationStore(memoryStore);

    let persistStarted!: () => void;
    const persistStartedP = new Promise<void>((r) => {
      persistStarted = r;
    });
    let failPersist!: () => void;
    const failPersistGate = new Promise<void>((r) => {
      failPersist = r;
    });

    obsStore.commitExtraction = async () => {
      persistStarted();
      await failPersistGate;
      throw new Error("simulated store failure");
    };

    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    const tracked: Promise<unknown>[] = [];
    const branch = [
      {
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: new Date().toISOString(),
        message: { role: "user", content: `Long turn ${"x".repeat(120)}`, timestamp: 1 },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "m1",
        timestamp: new Date().toISOString(),
        summary: "Existing summary.",
        firstKeptEntryId: "m1",
        tokensBefore: 1000,
      },
    ];

    createLedgerExtension({
      version: 2,
      projectRoot: workspace,
      sessionId: "sess-h7b",
      memoryStore,
      observationStore: obsStore,
      incremental: true,
      incrementalThresholdChars: 20,
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async () => ({
        text: JSON.stringify({
          observations: [
            {
              kind: "env",
              claim: "UNCOMMITTED_GHOST_ENTRY_555",
              anchors: [],
              durability: "workspace",
            },
          ],
        }),
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, modelCalls: 1 },
      }),
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const ctx = { sessionManager: { getBranch: () => [...branch] }, model: { contextWindow: 100_000 } };
    handlers.agent_settled?.({}, ctx);
    await persistStartedP;

    // Context hook runs WHILE commitExtraction is still awaiting!
    const midAwait = (await handlers.context?.(
      { messages: [{ role: "compactionSummary", summary: "Existing summary." }] },
      ctx,
    )) as { messages?: Array<{ summary?: string }> } | undefined;
    expect(midAwait?.messages?.[0]?.summary ?? "Existing summary.").not.toContain("UNCOMMITTED_GHOST_ENTRY_555");

    // Now fail persistence and check context hook again -> identical!
    failPersist();
    await Promise.all(tracked);
    const afterFail = (await handlers.context?.(
      { messages: [{ role: "compactionSummary", summary: "Existing summary." }] },
      ctx,
    )) as { messages?: Array<{ summary?: string }> } | undefined;
    expect(afterFail?.messages?.[0]?.summary ?? "Existing summary.").not.toContain("UNCOMMITTED_GHOST_ENTRY_555");
  });

  it("Invariant 5: /trust project & /trust revoke, delegate_execution edits, and cross-process forget refresh the frozen envelope immediately", async () => {
    const { workspace, paths } = await makeHarness();
    await writeFile(path.join(workspace, "AGENTS.md"), "# Rules\nAlways follow trust rules.\n");
    await writeFile(path.join(workspace, "anchored.ts"), "export const v = 1;\n");

    const memoryStore = new MemoryStore(paths.memoryDir, workspace);
    await memoryStore.ensureScaffold();
    const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
    const obsStore = new WorkspaceObservationStore(memoryStore);
    const anchor = canonicalizeAnchor({ type: "path", value: "anchored.ts" }, workspace)!;
    await obsStore.appendBatch({
      sessionId: "prior-s",
      added: [
        {
          id: "Lprior-01",
          kind: "env",
          claim: "ANCHORED_FACT_INV5 in anchored.ts.",
          anchors: [anchor],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T00:00:00.000Z",
        },
      ],
    });

    // 1. Test /trust project, /trust revoke, and cross-process forget through createProductRuntime!
    const { modelRuntime, model, captured } = await setupFauxRuntime([
      () => fauxAssistantMessage([fauxText("turn 1")]),
      () => fauxAssistantMessage([fauxText("turn 2 trusted")]),
      () => fauxAssistantMessage([fauxText("turn 3 revoked")]),
      () => fauxAssistantMessage([fauxText("turn 4 after cross-process forget")]),
    ]);

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Turn 1 untrusted.");
      expect(captured[0]!.messagesJson[0]).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"false\\"/);
      expect(captured[0]!.messagesJson[0]).toContain("ANCHORED_FACT_INV5");

      // Run /trust project slash command -> must immediately flip instruction-authority to "true"!
      // Pi owns the bare command. Exercise the real input path including extension ordering.
      expect(runtime.session.extensionRunner.getCommand("trust")).toBeUndefined();
      await runtime.session.prompt("/trust project");
      expect(captured).toHaveLength(1);
      await runtime.session.prompt("Turn 2 trusted.");
      expect(captured[1]!.messagesJson[0]).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"true\\"/);

      // Run /trust revoke -> must immediately flip back to "false"!
      await runtime.session.prompt("/trust revoke");
      expect(captured).toHaveLength(2);
      await runtime.session.prompt("Turn 3 revoked.");
      expect(captured[2]!.messagesJson[0]).toMatch(/id=\\"instruction:AGENTS\.md\\"[^>]*instruction-authority=\\"false\\"/);

      // Cross-process forget using a SECOND independent MemoryStore instance!
      const otherProcessStore = new MemoryStore(paths.memoryDir, workspace);
      await otherProcessStore.forget("workspace");

      // Next turn's frozen envelope MUST detect the bumped epoch and drop ANCHORED_FACT_INV5 immediately!
      await runtime.session.prompt("Turn 4 after cross-process forget.");
      expect(captured[3]!.messagesJson[0]).not.toContain("ANCHORED_FACT_INV5");
    } finally {
      await runtime.dispose();
    }

    // 2. Test delegate_execution tool_execution_end immediately refreshes staleness flags on frozen envelope!
    const { createProductContextExtension } = await import("../src/context-engine/pi-context-extension.js");
    const { NodeSqliteStore } = await import("../src/memory/sqlite.js");
    await obsStore.appendBatch({
      sessionId: "prior-s2",
      added: [
        {
          id: "Lprior-02",
          kind: "env",
          claim: "DELEGATED_ANCHOR_FACT in anchored.ts.",
          anchors: [anchor],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T00:00:00.000Z",
        },
      ],
    });
    const retrieval = new NodeSqliteStore();
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createProductContextExtension({
      projectId: workspace,
      root: workspace,
      store: retrieval,
      memoryStore,
      observationStore: obsStore,
      sessionId: "curr-s",
      includeMemory: true,
      includeRecentObservations: true,
      freezeMemorySnapshot: true,
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
    } as never);
    try {
      const ctx = { model: { contextWindow: 64_000 } };
      await handlers.input?.({ text: "Work on anchored.ts", source: "user" }, ctx);
      const before = (await handlers.context?.({ messages: [{ role: "user", content: "Work" }] }, ctx)) as {
        messages: Array<{ content: string }>;
      };
      expect(before.messages[0]!.content).toContain("DELEGATED_ANCHOR_FACT");
      expect(before.messages[0]!.content).not.toContain("file changed since recorded");

      // Shared delegate_execution edits anchored.ts on disk and finishes!
      await writeFile(path.join(workspace, "anchored.ts"), "export const v = 2;\n");
      await handlers.tool_execution_end?.({ toolName: "delegate_execution" }, ctx);

      // Next context call (even within the SAME turn without new input) immediately shows staleness flag!
      const after = (await handlers.context?.({ messages: [{ role: "user", content: "Work" }] }, ctx)) as {
        messages: Array<{ content: string }>;
      };
      expect(after.messages[0]!.content).toContain("file changed since recorded");
      expect(after.messages[0]!.content).toContain("anchored.ts");

      // And a cross-process forget mid-turn (NO new input!) immediately clears the frozen envelope on context!
      const otherStore = new MemoryStore(paths.memoryDir, workspace);
      await otherStore.forget("workspace");
      const afterMidTurnForget = (await handlers.context?.({ messages: [{ role: "user", content: "Work" }] }, ctx)) as {
        messages: Array<{ content: string }>;
      } | undefined;
      expect(afterMidTurnForget?.messages[0]?.content ?? "").not.toContain("DELEGATED_ANCHOR_FACT");
    } finally {
      retrieval.close();
    }
  }, 60_000);

  it("Invariant 5 / Finding 13: cross-process forget('global') invalidates frozen ledger-mode global memory immediately while preserving frozen workspace observations", async () => {
    const { workspace, paths } = await makeHarness();
    const storeA = new MemoryStore(paths.memoryDir, workspace);
    const storeB = new MemoryStore(paths.memoryDir, workspace);
    await storeA.ensureScaffold();
    await storeA.appendMemory("global", "## Global\n- GLOBAL_PREFERENCE_FINDING_13");
    const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
    const obsStore = new WorkspaceObservationStore(storeA);
    await obsStore.appendBatch({
      sessionId: "prior-global-test",
      added: [
        {
          id: "Lglob-01",
          kind: "env",
          claim: "WORKSPACE_STAYS_FROZEN_13.",
          anchors: [],
          durability: "workspace",
          sourceEpoch: 1,
          createdAt: "2026-11-20T00:00:00.000Z",
        },
      ],
    });

    const { createProductContextExtension } = await import("../src/context-engine/pi-context-extension.js");
    const { NodeSqliteStore } = await import("../src/memory/sqlite.js");
    const retrieval = new NodeSqliteStore();
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    createProductContextExtension({
      projectId: workspace,
      root: workspace,
      store: retrieval,
      memoryStore: storeA,
      observationStore: obsStore,
      sessionId: "curr-global-test",
      includeMemory: true,
      includeRecentObservations: true,
      freezeMemorySnapshot: true,
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
    } as never);

    try {
      const ctx = { model: { contextWindow: 64_000 } };
      await handlers.input?.({ text: "Start session", source: "user" }, ctx);
      const turn1 = (await handlers.context?.({ messages: [{ role: "user", content: "Start" }] }, ctx)) as {
        messages: Array<{ content: string }>;
      };
      expect(turn1.messages[0]!.content).toContain("GLOBAL_PREFERENCE_FINDING_13");
      expect(turn1.messages[0]!.content).toContain("WORKSPACE_STAYS_FROZEN_13");

      // Background workspace write while frozen must NOT leak into the frozen workspace snapshot.
      await obsStore.appendBatch({
        sessionId: "other-bg-session",
        added: [
          {
            id: "Lbg-01",
            kind: "env",
            claim: "MID_SESSION_BG_OBS_MUST_STAY_FROZEN",
            anchors: [],
            durability: "workspace",
            sourceEpoch: 1,
            createdAt: "2026-11-20T01:00:00.000Z",
          },
        ],
      });

      // Second process calls forget("global") — NO new input event in process A!
      await storeB.forget("global");
      expect(await storeA.readEpoch("global")).toBe(1);
      expect(await storeA.readEpoch("workspace")).toBe(0);

      // Next context call immediately drops forgotten global memory while keeping workspace frozen!
      const afterGlobalForget = (await handlers.context?.({ messages: [{ role: "user", content: "Continue" }] }, ctx)) as {
        messages: Array<{ content: string }>;
      };
      expect(afterGlobalForget.messages[0]!.content).not.toContain("GLOBAL_PREFERENCE_FINDING_13");
      expect(afterGlobalForget.messages[0]!.content).toContain("WORKSPACE_STAYS_FROZEN_13");
      expect(afterGlobalForget.messages[0]!.content).not.toContain("MID_SESSION_BG_OBS_MUST_STAY_FROZEN");
    } finally {
      retrieval.close();
    }
  });

  it("Invariant 5 / Finding 20: startup pending drain resolves lazy model token cap AND delegate_execution / apply_worktree_run / bash edits refresh own anchor hashes", async () => {
    const { home, workspace, paths } = await makeHarness();
    const store = new MemoryStore(paths.memoryDir, workspace);
    await store.ensureScaffold();
    const { WorkspaceObservationStore } = await import("../src/memory/observation-store.js");
    const obsStore = new WorkspaceObservationStore(store);

    // 1. Lazy model resolution (options.model omitted): model contextWindow = 24_000 with
    //    reserveTokens = 16_000 -> resolveLedgerMaxTokens(24_000) = 800 (< DEFAULT_LEDGER_MAX_TOKENS = 1500!).
    //    25 distinct entries (~1,375 tokens) fit under 1500 but MUST evict under the 800-token cap!
    const epoch = await store.readEpoch("workspace");
    await obsStore.writePendingExtraction({
      sessionId: "lazy-cap-session",
      memoryEpoch: epoch,
      redactedSpan: "Pending span with many distinct cluster parameters.",
      modifiedPaths: [],
      reason: "timeout",
      firstEntryId: "p1",
      lastEntryId: "p1",
    });

    const distinctDrafts = JSON.stringify({
      observations: Array.from({ length: 25 }, (_, i) => ({
        kind: "env",
        claim: `Observed cluster parameter param_${String(i).padStart(2, "0")} = ${"value_segment_".repeat(11)}${i} in config/cluster_${i}.yaml.`,
        anchors: [{ type: "env", value: `PARAM_${String(i).padStart(2, "0")}` }],
        durability: "workspace",
        source: "environment",
      })),
    });

    const { modelRuntime, model } = await setupFauxRuntime([], {
      contextWindow: 24_000,
      isolatedDir: home,
      ledgerResponse: (ctx) =>
        (ctx.systemPrompt ?? "").includes("user-stated standing instructions") ? "[]" : distinctDrafts,
    });

    const drainRecords: Array<{ trigger?: string; entriesEvicted: number; renderedTokenEstimate: number }> = [];
    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 10 },
      // Omit `model` so runtime resolves the 24k model lazily from modelRuntime!
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      observer: {
        onLedgerExtraction: (record) => {
          drainRecords.push({
            trigger: record.trigger,
            entriesEvicted: record.entriesEvicted,
            renderedTokenEstimate: record.renderedTokenEstimate,
          });
        },
      },
    });
    await runtime.dispose();

    const pendingRecord = drainRecords.find((r) => r.trigger === "pending");
    expect(pendingRecord).toBeDefined();
    // Must enforce the lazily resolved 800-token cap (NOT DEFAULT_LEDGER_MAX_TOKENS = 1500)!
    expect(pendingRecord!.entriesEvicted).toBeGreaterThan(0);
    expect(pendingRecord!.renderedTokenEstimate).toBeLessThanOrEqual(800);

    // 2. delegate_execution, apply_worktree_run, and bash edits refresh own anchor hashes
    //    (while an external unrecorded edit stays stale!).
    const ws2 = await makeTempDir("anchor-refresh-ws-");
    const root2 = await makeTempDir("anchor-refresh-mem-");
    const store2 = new MemoryStore(root2, ws2);
    await store2.ensureScaffold();
    const obs2 = new WorkspaceObservationStore(store2);

    for (const f of ["delegated.ts", "worktree.ts", "shell.ts", "external.ts"]) {
      await writeFile(path.join(ws2, f), `export const file = "${f}"; // v1\n`);
    }

    const { createLedgerExtension } = await import("../src/context-engine/compaction/ledger-extension.js");
    const { evaluateObservationStaleness } = await import("../src/memory/observation-store.js");
    const handlers: Record<string, (e: unknown, ctx?: unknown) => Promise<unknown> | unknown> = {};
    const tracked: Promise<unknown>[] = [];
    const branch: import("@earendil-works/pi-coding-agent").SessionEntry[] = [];
    let callNum = 0;

    createLedgerExtension({
      version: 2,
      projectRoot: ws2,
      sessionId: "sess-anchor-20",
      memoryStore: store2,
      observationStore: obs2,
      includeUserInstructions: false,
      incremental: true,
      incrementalThresholdChars: 10,
      track: <T>(p: Promise<T>) => { tracked.push(p); return p; },
      complete: async () => {
        callNum += 1;
        if (callNum === 1) {
          return {
            text: JSON.stringify({
              observations: [
                { kind: "env", claim: "Delegated anchor fact.", anchors: [{ type: "path", value: "delegated.ts" }], durability: "workspace" },
                { kind: "env", claim: "Worktree anchor fact.", anchors: [{ type: "path", value: "worktree.ts" }], durability: "workspace" },
                { kind: "env", claim: "Shell anchor fact.", anchors: [{ type: "path", value: "shell.ts" }], durability: "workspace" },
                { kind: "env", claim: "External anchor fact.", anchors: [{ type: "path", value: "external.ts" }], durability: "workspace" },
              ],
            }),
            usage: { ...EMPTY_USAGE, modelCalls: 1 },
          };
        }
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
    })({
      on: (event: string, handler: (e: unknown, ctx?: unknown) => Promise<unknown> | unknown) => {
        handlers[event] = handler;
      },
      registerTool: () => {},
      appendEntry: () => {},
    } as never);

    const ctx = { sessionManager: { getBranch: () => [...branch] }, model: { contextWindow: 64_000 } };
    branch.push({
      type: "message",
      id: "e1",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: { role: "user", content: "Inspect all four files.", timestamp: 1 },
    } as import("@earendil-works/pi-coding-agent").SessionEntry);
    handlers.agent_settled?.({}, ctx);
    await Promise.all(tracked.splice(0));

    // Edit delegated.ts via shared delegate_execution, worktree.ts via apply_worktree_run,
    // shell.ts via bash (snapshotted on tool_execution_start/end), and external.ts externally!
    await writeFile(path.join(ws2, "delegated.ts"), `export const file = "delegated.ts"; // v2\n`);
    await handlers.tool_execution_end?.({
      toolName: "delegate_execution",
      toolCallId: "tc-del",
      isError: false,
      result: { details: { isolation: "shared", result: { changedFiles: [{ path: "delegated.ts", status: "modified" }] } } },
    });

    await writeFile(path.join(ws2, "worktree.ts"), `export const file = "worktree.ts"; // v2\n`);
    await handlers.tool_execution_end?.({
      toolName: "apply_worktree_run",
      toolCallId: "tc-wt",
      isError: false,
      result: { details: { artifact: { changedFiles: [{ path: "worktree.ts", status: "modified" }] } } },
    });

    await handlers.tool_execution_start?.({
      toolName: "bash",
      toolCallId: "tc-sh",
      args: { command: "echo v2 > shell.ts" },
    });
    await writeFile(path.join(ws2, "shell.ts"), `export const file = "shell.ts"; // v2\n`);
    await handlers.tool_execution_end?.({
      toolName: "bash",
      toolCallId: "tc-sh",
      isError: false,
      result: { content: [{ type: "text", text: "ok" }] },
    });

    // External unrecorded edit (no tool hook!)
    await writeFile(path.join(ws2, "external.ts"), `export const file = "external.ts"; // v2-external\n`);

    handlers.session_shutdown?.({ reason: "quit" }, ctx);
    await Promise.all(tracked.splice(0));

    const stored = await obs2.listActiveObservations({ excludeConsolidated: false });
    const statusFor = (file: string) => {
      const obs = stored.find((o) => o.entry.anchors.some((a) => a.value === file))!;
      return evaluateObservationStaleness(obs.entry, ws2)[0]!.status;
    };
    expect(statusFor("delegated.ts")).toBe("unchanged");
    expect(statusFor("worktree.ts")).toBe("unchanged");
    expect(statusFor("shell.ts")).toBe("unchanged");
    expect(statusFor("external.ts")).toBe("changed");
  }, 60_000);

  it("keeps request prefix byte-identical across pre-compaction, compaction, and post-compaction turns when legacy-flush and compactionLedger: true are BOTH active", async () => {
    const { workspace, paths } = await makeHarness();
    const longOutput = Array.from({ length: 45 }, (_, i) => `entry_${i + 1}=val_${i + 1}_padding_payload_data`).join("\n");
    await writeFile(path.join(workspace, "report.log"), longOutput);

    const { modelRuntime, model, captured } = await setupFauxRuntime(
      [
        // Turn 1 (pre-compaction): bash reads long output, then finishes
        () => fauxAssistantMessage([fauxToolCall("bash", { command: "cat report.log" }, { id: "call_coexist_1" })]),
        () => fauxAssistantMessage([fauxText(`Turn 1 done. ${"details ".repeat(55)}`)]),
        // Turn 2 (pre-compaction): prefix must be strictly append-only over Turn 1
        () => fauxAssistantMessage([fauxText(`Turn 2 done. ${"details ".repeat(55)}`)]),
        // Turn 3 (post-compaction): calls recall_output on O01, then replies
        () => fauxAssistantMessage([fauxToolCall("recall_output", { id: "O01", query: "entry_20=" }, { id: "call_coexist_2" })]),
        () => fauxAssistantMessage([fauxText("Recalled entry_20.")]),
        // Turn 4 (post-compaction): prefix must remain byte-identical over Turn 3!
        () => fauxAssistantMessage([fauxText("All done.")]),
      ],
      {
        contextWindow: 32_000,
        isolatedDir: workspace,
        ledgerResponse: JSON.stringify({
          observations: [
            {
              kind: "constraint",
              claim: "COEXIST_STABLE_PREFIX_RULE_99",
              anchors: [{ type: "command", value: "cat report.log" }],
              durability: "session",
            },
          ],
          output_descriptions: { O01: "Report log entries" },
        }),
      },
    );

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      memoryMode: "legacy-flush",
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 16_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });

    try {
      await runtime.session.prompt("Inspect report.log.");
      await runtime.session.prompt("Summarize what you saw before compaction.");
      expect(captured).toHaveLength(3);
      expectStrictlyAppendOnly(captured[0]!, captured[1]!, "pre-compaction call 1 -> 2");
      expectStrictlyAppendOnly(captured[1]!, captured[2]!, "pre-compaction call 2 -> 3");

      await runtime.session.compact();

      await runtime.session.prompt("Recall entry_20 from O01.");
      await runtime.session.prompt("Final confirmation.");
      expect(captured).toHaveLength(6);

      // Post-compaction summary contains injected ledger + Compacted outputs
      const postSummaryJson = captured[3]!.messagesJson[0]!;
      expect(postSummaryJson).toContain(LEDGER_BLOCK_START);
      expect(postSummaryJson).toContain(LEDGER_BLOCK_END);
      expect(postSummaryJson).toContain("COEXIST_STABLE_PREFIX_RULE_99");
      expect(postSummaryJson).toContain("[O01]");

      // Every post-compaction request MUST share a strictly byte-identical append-only prefix
      expectStrictlyAppendOnly(captured[3]!, captured[4]!, "post-compaction call 4 -> 5");
      expectStrictlyAppendOnly(captured[4]!, captured[5]!, "post-compaction call 5 -> 6");
    } finally {
      await runtime.dispose();
    }
  }, 60_000);
});
