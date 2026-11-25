import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type Context,
  type SimpleStreamOptions,
  type ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  buildLedgerExtractionSystemPrompt,
  EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH,
} from "../src/context-engine/compaction/ledger.js";
import {
  computeSpanIdempotencyKey,
  createLedgerExtension,
  drainPendingExtractions,
  type LedgerExtractionRecord,
} from "../src/context-engine/compaction/ledger-extension.js";
import { GREP_FALLTHROUGH_OPEN_TAG } from "../src/context-engine/compaction/output-recall.js";
import { MemoryModelResolver } from "../src/memory/memory-model.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { WorkspaceObservationStore } from "../src/memory/observation-store.js";
import { probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "review9-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePaths(home: string) {
  return resolveProductPaths(
    {
      HOME: home,
      XDG_DATA_HOME: path.join(home, "data"),
      XDG_CONFIG_HOME: path.join(home, "config"),
      XDG_CACHE_HOME: path.join(home, "cache"),
    },
    "linux",
  );
}

async function readEventLog(
  logsDir: string,
): Promise<Array<{ type: string; data?: Record<string, unknown> }>> {
  const eventsDir = path.join(logsDir, "events");
  let files: string[];
  try {
    files = await readdir(eventsDir);
  } catch {
    return [];
  }
  const contents = await Promise.all(files.map((f) => readFile(path.join(eventsDir, f), "utf8")));
  return contents
    .join("\n")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; data?: Record<string, unknown> });
}

function makeMsgEntry(
  id: string,
  parentId: string | null,
  role: "user" | "assistant",
  text: string,
  timestamp?: string,
): SessionEntry {
  return {
    type: "message",
    id,
    parentId,
    ...(timestamp !== undefined ? { timestamp } : {}),
    message:
      role === "user"
        ? { role: "user", content: text, ...(timestamp !== undefined ? { timestamp: Date.parse(timestamp) } : {}) }
        : {
            role: "assistant",
            content: [{ type: "text", text }],
            ...(timestamp !== undefined ? { timestamp: Date.parse(timestamp) } : {}),
          },
  } as unknown as SessionEntry;
}

interface ObservedMemoryCall {
  kind: "flush" | "consolidation" | "ledger_extraction" | "user_instructions" | "summarize" | "main";
  systemPrompt: string;
  reasoning: string | undefined;
}

function classifyPrompt(systemPrompt: string): ObservedMemoryCall["kind"] {
  if (systemPrompt.includes("reflective consolidation pass")) return "consolidation";
  if (systemPrompt.includes("memory assistant")) return "flush";
  if (systemPrompt.includes("user-stated standing instructions")) return "user_instructions";
  if (systemPrompt.includes("observation ledger")) return "ledger_extraction";
  if (systemPrompt.includes("summariz")) return "summarize";
  return "main";
}

async function createReasoningFauxRuntime(options: {
  reasoning: boolean;
  homeDir: string;
  thinkingLevelMap?: ThinkingLevelMap;
}) {
  const observed: ObservedMemoryCall[] = [];
  const provider = fauxProvider({
    provider: `r9-faux-${crypto.randomUUID()}`,
    models: [
      {
        id: options.reasoning ? "faux-reasoning-64k" : "faux-plain-64k",
        name: options.reasoning ? "Faux Reasoning 64k" : "Faux Plain 64k",
        reasoning: options.reasoning,
        input: ["text"],
        cost: { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 1 },
        contextWindow: 64_000,
        maxTokens: 4_096,
      },
    ],
  });

  const handler = (context: Context, streamOptions?: SimpleStreamOptions) => {
    const sys = context.systemPrompt ?? "";
    const kind = classifyPrompt(sys);
    observed.push({ kind, systemPrompt: sys, reasoning: streamOptions?.reasoning });
    if (kind === "flush") return fauxAssistantMessage("NO_REPLY");
    if (kind === "consolidation") return fauxAssistantMessage("NO_REPLY");
    if (kind === "user_instructions") return fauxAssistantMessage("[]");
    if (kind === "ledger_extraction") {
      return fauxAssistantMessage(
        JSON.stringify({
          observations: [
            {
              kind: "env",
              claim: "Captured environment setting port=8443.",
              anchors: [],
              durability: "session",
            },
          ],
        }),
      );
    }
    if (kind === "summarize") return fauxAssistantMessage("## Goal\nCompacted.");
    return fauxAssistantMessage("Reply acknowledged.");
  };

  provider.setResponses(Array.from({ length: 40 }, () => handler) as never);
  const modelRuntime = await createHermeticModelRuntime({ directory: options.homeDir });
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = provider.getModel();
  if (options.thinkingLevelMap) {
    // fauxProvider's model factory omits thinkingLevelMap; attach it on the registered model so
    // Pi's getSupportedThinkingLevels / clampThinkingLevel read the exact map.
    const registered = modelRuntime.getModel(model.provider, model.id);
    if (registered) {
      (registered as unknown as { thinkingLevelMap?: ThinkingLevelMap }).thinkingLevelMap = options.thinkingLevelMap;
    }
    (model as unknown as { thinkingLevelMap?: ThinkingLevelMap }).thinkingLevelMap = options.thinkingLevelMap;
  }
  return { modelRuntime, model, observed };
}

describe("Part 1 — ledger extraction thinking policy: explicit vs defaulted thinking, call scoping, SDK clamping, and telemetry", () => {
  it("tracks thinkingLevelExplicit in MemoryModelResolver across explicit-with-level, explicit-without-level, default, main fallback, and disabled", async () => {
    const home = await makeTempDir("r9-resolver-explicit-");
    const prov = fauxProvider({ provider: `r9-res-${crypto.randomUUID()}` });
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(prov.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = prov.getModel();

    const withExplicitLevel = new MemoryModelResolver({
      modelRuntime,
      explicitMemoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      getMainModel: () => model,
    });
    const rExplicitLevel = await withExplicitLevel.resolve();
    expect(rExplicitLevel.source).toBe("explicit");
    expect(rExplicitLevel.thinkingLevelExplicit).toBe(true);
    expect(rExplicitLevel.binding?.thinkingLevel).toBe("low");

    const withoutExplicitLevel = new MemoryModelResolver({
      modelRuntime,
      explicitMemoryModel: { provider: model.provider, modelId: model.id },
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      getMainModel: () => model,
    });
    const rExplicitNoLevel = await withoutExplicitLevel.resolve();
    expect(rExplicitNoLevel.source).toBe("explicit");
    expect(rExplicitNoLevel.thinkingLevelExplicit).toBe(false);
    expect(rExplicitNoLevel.binding?.thinkingLevel).toBe("low");

    const defaultSource = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
      getMainModel: () => undefined,
    });
    const rDefault = await defaultSource.resolve();
    expect(rDefault.source).toBe("default");
    expect(rDefault.thinkingLevelExplicit).toBe(false);
    expect(rDefault.binding?.thinkingLevel).toBe("low");

    const mainFallback = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      getMainModel: () => model,
    });
    const rMain = await mainFallback.resolve();
    expect(rMain.source).toBe("main");
    expect(rMain.thinkingLevelExplicit).toBe(false);
    expect(rMain.binding?.thinkingLevel).toBe("low");

    const disabled = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      getMainModel: () => undefined,
    });
    const rDisabled = await disabled.resolve();
    expect(rDisabled.source).toBe("disabled");
    expect(rDisabled.thinkingLevelExplicit).toBe(false);
    expect(rDisabled.binding).toBeUndefined();
  });

  it("uses shipped v2 prompt and medium thinking ONLY for ledger extraction (not flush, consolidation, or user-instructions) when thinking is defaulted", async () => {
    const workspace = await makeTempDir("r9-default-ws-");
    const home = await makeTempDir("r9-default-home-");
    const paths = makePaths(home);

    // Seed 5 aged session notes so startup consolidation runs and its thinking level is observed.
    const seedStore = new MemoryStore(paths.memoryDir, workspace);
    await seedStore.ensureScaffold();
    const oldTime = new Date(Date.now() - 3_600_000);
    for (let i = 1; i <= 5; i += 1) {
      const stem = await seedStore.writeSessionNote(`old-${i}`, `## Notes\n- Fact ${i}`);
      await utimes(path.join(seedStore.sessionsDir, `${stem}.md`), oldTime, oldTime);
    }

    const { modelRuntime, model, observed } = await createReasoningFauxRuntime({ reasoning: true, homeDir: home });
    const extractionRecords: LedgerExtractionRecord[] = [];
    let consolidationDone!: () => void;
    const consolidationPromise = new Promise<void>((r) => {
      consolidationDone = r;
    });

    // Case A: legacy-flush + in-session compactionLedger with memoryModel carrying NO explicit thinking level.
    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      headless: true,
      safetyMode: "guarded",
      modelRuntime,
      features: { memory: true, delegation: false },
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
      memoryModel: { provider: model.provider, modelId: model.id },
      observer: {
        onLedgerExtraction: (rec) => extractionRecords.push(rec),
        onConsolidation: () => consolidationDone(),
      },
    });
    try {
      await rt.session.prompt("Turn 1: check config.");
      await rt.session.prompt("Turn 2: continue.");
      await rt.session.compact();
      await consolidationPromise;
    } finally {
      await rt.dispose();
    }

    const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
    const flushCalls = observed.filter((c) => c.kind === "flush");
    const consolidationCalls = observed.filter((c) => c.kind === "consolidation");

    expect(ledgerCalls.length).toBeGreaterThanOrEqual(1);
    expect(flushCalls.length).toBeGreaterThanOrEqual(1);
    expect(consolidationCalls.length).toBeGreaterThanOrEqual(1);

    // Ledger extraction used exact shipped v2 prompt (with both added paragraphs) AND medium thinking (Pi appends "\nCurrent working directory: <cwd>").
    const expectedPrompt = buildLedgerExtractionSystemPrompt({ version: 2 });
    const stripPiCwdFooter = (prompt: string, dir: string): string =>
      prompt.endsWith(`\nCurrent working directory: ${dir}`)
        ? prompt.slice(0, -`\nCurrent working directory: ${dir}`.length)
        : prompt;
    for (const call of ledgerCalls) {
      expect(stripPiCwdFooter(call.systemPrompt, workspace)).toBe(expectedPrompt);
      expect(call.systemPrompt).toContain(FOCUS_UNLABELLED_PARAGRAPH);
      expect(call.systemPrompt).toContain(EXACT_VALUES_PARAGRAPH);
      expect(call.reasoning).toBe("medium");
    }
    // Legacy flush and consolidation stayed at low thinking (NOT medium).
    for (const call of flushCalls) {
      expect(call.reasoning).toBe("low");
    }
    for (const call of consolidationCalls) {
      expect(call.reasoning).toBe("low");
    }

    // Telemetry records and event log carry thinkingLevel="medium" (and no extractionProfile field).
    expect(extractionRecords.length).toBeGreaterThanOrEqual(1);
    expect(extractionRecords[0]!.thinkingLevel).toBe("medium");
    expect("extractionProfile" in extractionRecords[0]!).toBe(false);
    const events = await readEventLog(paths.logsDir);
    const ledgerEvents = events.filter((e) => e.type === "ledger_extraction");
    expect(ledgerEvents.length).toBeGreaterThanOrEqual(1);
    expect(ledgerEvents[0]!.data?.thinkingLevel).toBe("medium");
    expect("extractionProfile" in (ledgerEvents[0]!.data ?? {})).toBe(false);

    // Case B: memoryMode="ledger" (separate user-instructions call) + fallback to active main model (no memoryModel option).
    const workspaceB = await makeTempDir("r9-ledger-mode-ws-");
    const homeB = await makeTempDir("r9-ledger-mode-home-");
    const pathsB = makePaths(homeB);
    const fauxB = await createReasoningFauxRuntime({ reasoning: true, homeDir: homeB });
    const recordsB: LedgerExtractionRecord[] = [];
    const rtB = await createProductRuntime({
      cwd: workspaceB,
      paths: pathsB,
      persistent: false,
      headless: true,
      safetyMode: "guarded",
      modelRuntime: fauxB.modelRuntime,
      features: { memory: true, delegation: false },
      memoryMode: "ledger",
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      model: { provider: fauxB.model.provider, modelId: fauxB.model.id, thinkingLevel: "high" },
      // No memoryModel supplied -> falls back to active main model with defaulted thinking!
      observer: { onLedgerExtraction: (rec) => recordsB.push(rec) },
    });
    try {
      await rtB.session.prompt("Always use strict YAML formatting in config files.");
      await rtB.session.prompt("Now inspect the service configuration.");
      await rtB.session.compact();
    } finally {
      await rtB.dispose();
    }

    const envCallsB = fauxB.observed.filter((c) => c.kind === "ledger_extraction");
    const userInstrCallsB = fauxB.observed.filter((c) => c.kind === "user_instructions");
    expect(envCallsB.length).toBeGreaterThanOrEqual(1);
    expect(userInstrCallsB.length).toBeGreaterThanOrEqual(1);
    for (const call of envCallsB) {
      expect(stripPiCwdFooter(call.systemPrompt, workspaceB)).toBe(expectedPrompt);
      expect(call.reasoning).toBe("medium");
    }
    // Separate user-instructions extraction call stays at low thinking (NOT bumped to medium).
    for (const call of userInstrCallsB) {
      expect(call.reasoning).toBe("low");
    }
    expect(recordsB.some((r) => r.thinkingLevel === "medium")).toBe(true);
  }, 60_000);

  it("explicit thinking level always wins, non-reasoning models clamp cleanly via Pi SDK, and pending-tail drain applies medium thinking only to env extraction", async () => {
    // 1. Explicit thinking level "low" MUST win over ledger extraction's default "medium".
    {
      const workspace = await makeTempDir("r9-explicit-ws-");
      const home = await makeTempDir("r9-explicit-home-");
      const paths = makePaths(home);
      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({ reasoning: true, homeDir: home });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      try {
        await rt.session.prompt("Turn 1.");
        await rt.session.prompt("Turn 2.");
        await rt.session.compact();
      } finally {
        await rt.dispose();
      }

      const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
      expect(ledgerCalls).toHaveLength(1);
      expect(ledgerCalls[0]!.systemPrompt).toBe(
        `${buildLedgerExtractionSystemPrompt({ version: 2 })}\nCurrent working directory: ${workspace}`,
      );
      expect(ledgerCalls[0]!.reasoning).toBe("low");
      expect(records[0]!.thinkingLevel).toBe("low");
    }

    // 2. Non-reasoning model: Pi SDK clamps "medium" -> "off", and telemetry reports "off".
    {
      const workspace = await makeTempDir("r9-clamp-ws-");
      const home = await makeTempDir("r9-clamp-home-");
      const paths = makePaths(home);
      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({ reasoning: false, homeDir: home });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
        memoryModel: { provider: model.provider, modelId: model.id },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      try {
        await rt.session.prompt("Turn 1.");
        await rt.session.prompt("Turn 2.");
        await rt.session.compact();
      } finally {
        await rt.dispose();
      }

      const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
      expect(ledgerCalls).toHaveLength(1);
      expect(ledgerCalls[0]!.reasoning).toBeUndefined();
      expect(records[0]!.thinkingLevel).toBe("off");
    }

    // 3. Startup pending-tail drain under memoryMode="ledger" uses shipped prompt + medium thinking for env extraction and low for user-instructions.
    {
      const workspace = await makeTempDir("r9-drain-ws-");
      const home = await makeTempDir("r9-drain-home-");
      const paths = makePaths(home);
      const seedStore = new MemoryStore(paths.memoryDir, workspace);
      await seedStore.ensureScaffold();
      const seedObs = new WorkspaceObservationStore(seedStore);
      const epoch = await seedStore.readEpoch("workspace");
      await seedObs.writePendingExtraction({
        sessionId: "prior-sess-drain",
        memoryEpoch: epoch,
        idempotencyKey: computeSpanIdempotencyKey({
          sessionId: "prior-sess-drain",
          memoryEpoch: epoch,
          firstEntryId: "p1",
          lastEntryId: "p2",
        }),
        redactedSpan: "[User]: Always format tables cleanly.\n[Tool result (bash)]: port=8443",
        redactedTurns: [
          { role: "user", content: "Always format tables cleanly." },
          { role: "tool-result", content: "[Tool result (bash)]: port=8443" },
        ],
        userTexts: ["Always format tables cleanly."],
        modifiedPaths: [],
        reason: "shutdown timeout",
        firstEntryId: "p1",
        lastEntryId: "p2",
        watermarkEntryId: "p2",
      });

      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({ reasoning: true, homeDir: home });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        memoryMode: "ledger",
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        memoryModel: { provider: model.provider, modelId: model.id },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      await rt.dispose();

      const envCalls = observed.filter((c) => c.kind === "ledger_extraction");
      const userCalls = observed.filter((c) => c.kind === "user_instructions");
      expect(envCalls).toHaveLength(1);
      expect(userCalls).toHaveLength(1);
      expect(envCalls[0]!.systemPrompt).toBe(
        `${buildLedgerExtractionSystemPrompt({ version: 2 })}\nCurrent working directory: ${workspace}`,
      );
      expect(envCalls[0]!.reasoning).toBe("medium");
      expect(userCalls[0]!.reasoning).toBe("low");
      expect(records.some((r) => r.trigger === "pending" && r.thinkingLevel === "medium")).toBe(true);
    }
  }, 60_000);

  it("Finding 1 (Review 10): applies default medium thinking only when the resolved memory model supports medium, keeping binding level instead of clamping upward to high", async () => {
    const noMediumMap: ThinkingLevelMap = {
      off: null,
      minimal: null,
      low: "low",
      medium: null,
      high: "high",
    };
    const withMediumMap: ThinkingLevelMap = {
      off: null,
      minimal: null,
      low: "low",
      medium: "medium",
      high: "high",
    };

    // 1. Reasoning model without `medium` + defaulted thinking -> stays at binding level ("low"), NOT escalated to "high".
    {
      const workspace = await makeTempDir("r10-f1-nomed-ws-");
      const home = await makeTempDir("r10-f1-nomed-home-");
      const paths = makePaths(home);
      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({
        reasoning: true,
        homeDir: home,
        thinkingLevelMap: noMediumMap,
      });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        memoryModel: { provider: model.provider, modelId: model.id },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      try {
        await rt.session.prompt("Turn 1: check config.");
        await rt.session.prompt("Turn 2: continue.");
        await rt.session.compact();
      } finally {
        await rt.dispose();
      }

      const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
      expect(ledgerCalls).toHaveLength(1);
      expect(ledgerCalls[0]!.reasoning).toBe("low");
      expect(records).toHaveLength(1);
      expect(records[0]!.thinkingLevel).toBe("low");
    }

    // 2. Explicit thinking level on the same no-medium model is left untouched.
    {
      const workspace = await makeTempDir("r10-f1-explicit-ws-");
      const home = await makeTempDir("r10-f1-explicit-home-");
      const paths = makePaths(home);
      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({
        reasoning: true,
        homeDir: home,
        thinkingLevelMap: noMediumMap,
      });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "high" },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      try {
        await rt.session.prompt("Turn 1: check config.");
        await rt.session.prompt("Turn 2: continue.");
        await rt.session.compact();
      } finally {
        await rt.dispose();
      }

      const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
      expect(ledgerCalls).toHaveLength(1);
      expect(ledgerCalls[0]!.reasoning).toBe("high");
      expect(records).toHaveLength(1);
      expect(records[0]!.thinkingLevel).toBe("high");
    }

    // 3. Reasoning model whose map supports `medium` still runs defaulted ledger extraction at "medium".
    {
      const workspace = await makeTempDir("r10-f1-withmed-ws-");
      const home = await makeTempDir("r10-f1-withmed-home-");
      const paths = makePaths(home);
      const { modelRuntime, model, observed } = await createReasoningFauxRuntime({
        reasoning: true,
        homeDir: home,
        thinkingLevelMap: withMediumMap,
      });
      const records: LedgerExtractionRecord[] = [];
      const rt = await createProductRuntime({
        cwd: workspace,
        paths,
        persistent: false,
        headless: true,
        safetyMode: "guarded",
        modelRuntime,
        features: { memory: true, delegation: false },
        compactionLedger: true,
        compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
        model: { provider: model.provider, modelId: model.id, thinkingLevel: "low" },
        memoryModel: { provider: model.provider, modelId: model.id },
        observer: { onLedgerExtraction: (r) => records.push(r) },
      });
      try {
        await rt.session.prompt("Turn 1: check config.");
        await rt.session.prompt("Turn 2: continue.");
        await rt.session.compact();
      } finally {
        await rt.dispose();
      }

      const ledgerCalls = observed.filter((c) => c.kind === "ledger_extraction");
      expect(ledgerCalls).toHaveLength(1);
      expect(ledgerCalls[0]!.reasoning).toBe("medium");
      expect(records).toHaveLength(1);
      expect(records[0]!.thinkingLevel).toBe("medium");
    }
  }, 60_000);
});

describe("Part 2 — Review 9 regression fixes", () => {
  it("Finding 1a (port of repro_f4_stalled_shutdown): stalled shutdown fails closed and persists nothing when /tree branch is not hydrated", async () => {
    const work = await makeTempDir("r9-f1-repro-");
    const memDir = path.join(work, "mem");
    const ws = path.join(work, "ws");
    await mkdir(ws, { recursive: true });
    const store = new MemoryStore(memDir, ws);
    await store.ensureScaffold();
    const obs = new WorkspaceObservationStore(store);

    await store.forget("workspace");
    const { epoch: epoch1, lastForgetMs } = await store.readEpochInfo("workspace");
    const tsAhead = new Date(lastForgetMs! + 5_000).toISOString();
    const tsPre = new Date(lastForgetMs! - 2_000).toISOString();

    const e1 = makeMsgEntry("e1", null, "user", "Shared", tsAhead);
    const e2 = makeMsgEntry("e2", "e1", "assistant", "Shared ack", tsAhead);
    const b1 = makeMsgEntry("b1", "e2", "user", `Branch B post-forget ${"b".repeat(80)}`, tsAhead);
    const a1 = makeMsgEntry("a1", "e2", "user", `STALLED_TREE_PRE_FORGET_SECRET=topsecret ${"a".repeat(80)}`, tsPre);
    const a2 = makeMsgEntry("a2", "a1", "assistant", `Confirmed STALLED_TREE_PRE_FORGET_SECRET ${"c".repeat(80)}`, tsPre);

    await obs.commitExtraction({
      sessionId: "sess-f4b",
      memoryEpoch: epoch1,
      idempotencyKey: computeSpanIdempotencyKey({
        sessionId: "sess-f4b",
        memoryEpoch: epoch1,
        firstEntryId: "e1",
        lastEntryId: "e2",
      }),
      firstEntryId: "e1",
      lastEntryId: "e2",
      watermarkEntryId: "e2",
      added: [],
    });

    let currentBranch: SessionEntry[] = [e1, e2, b1];
    let releaseStalledStep!: () => void;
    const stalledStep = new Promise<void>((r) => {
      releaseStalledStep = r;
    });
    let stepReached!: () => void;
    const reachedPromise = new Promise<void>((r) => {
      stepReached = r;
    });

    const tracked: Promise<unknown>[] = [];
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();

    createLedgerExtension({
      version: 2,
      projectRoot: ws,
      sessionId: "sess-f4b",
      memoryStore: store,
      observationStore: obs,
      includeUserInstructions: false,
      incremental: true,
      incrementalThresholdChars: 10,
      shutdownTimeoutMs: 200,
      onBeforeExtractionStep: async (step) => {
        if (step === "after_max_sequence") {
          stepReached();
          await stalledStep;
        }
      },
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async () => ({ text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
    })({
      on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: () => {},
      appendEntry: () => {},
    } as unknown as ExtensionAPI);

    const ctx = { sessionManager: { getBranch: () => currentBranch }, model: { contextWindow: 128_000 } };
    await handlers.get("session_start")![0]!({ reason: "resume" }, ctx);

    // Start idle extraction on Branch B and stall inside controller.chain.
    handlers.get("agent_settled")![0]!({}, ctx);
    await reachedPromise;

    // Switch /tree to sibling Branch A while syncEpoch fails transiently (branch remains unhydrated).
    currentBranch = [e1, e2, a1, a2];
    const origReadState = obs.readSessionState.bind(obs);
    let failOnce = true;
    (obs as unknown as { readSessionState: typeof origReadState }).readSessionState = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient store read error during session_tree");
      }
      return origReadState(...args);
    };
    try {
      await handlers.get("session_tree")![0]!({}, ctx);
    } catch {
      // Pi's ExtensionRunner catches handler errors and continues.
    }

    // session_shutdown fires while controller.chain is STILL stalled and Branch A is NOT hydrated!
    handlers.get("session_shutdown")![0]!({ reason: "quit" }, ctx);
    await new Promise((r) => setTimeout(r, 250));
    releaseStalledStep();
    await Promise.all(tracked);

    const pending = await obs.listPendingExtractions({ currentEpoch: epoch1, sessionId: "sess-f4b" });
    expect(pending).toHaveLength(0);

    const drainedPrompts: string[] = [];
    await drainPendingExtractions({
      complete: async (_sys, userMsg) => {
        drainedPrompts.push(userMsg);
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
      memoryStore: store,
      observationStore: obs,
      projectRoot: ws,
      version: 2,
      includeUserInstructions: false,
    });
    expect(drainedPrompts).toEqual([]);
  });

  it("Finding 1a-isolated (Review 10 Finding 7): un-hydrated /tree branch with all post-forget timestamps still persists nothing on stalled shutdown", async () => {
    const work = await makeTempDir("r10-f7-unhydrated-postforget-");
    const memDir = path.join(work, "mem");
    const ws = path.join(work, "ws");
    await mkdir(ws, { recursive: true });
    const store = new MemoryStore(memDir, ws);
    await store.ensureScaffold();
    const obs = new WorkspaceObservationStore(store);

    await store.forget("workspace");
    const { epoch: epoch1, lastForgetMs } = await store.readEpochInfo("workspace");
    const tsAhead = new Date(lastForgetMs! + 5_000).toISOString();

    // Every entry on the un-hydrated branch has a timestamp strictly AFTER lastForgetMs, so
    // liveCutoff alone would let a1/a2 through if !controller.hydrated were removed.
    const e1 = makeMsgEntry("e1", null, "user", "Shared post-forget root", tsAhead);
    const e2 = makeMsgEntry("e2", "e1", "assistant", "Shared post-forget ack", tsAhead);
    const b1 = makeMsgEntry("b1", "e2", "user", `Branch B post-forget ${"b".repeat(80)}`, tsAhead);
    const a1 = makeMsgEntry("a1", "e2", "user", `UNHYDRATED_POST_FORGET_BRANCH_A_1 ${"a".repeat(80)}`, tsAhead);
    const a2 = makeMsgEntry("a2", "a1", "assistant", `UNHYDRATED_POST_FORGET_BRANCH_A_2 ${"c".repeat(80)}`, tsAhead);

    await obs.commitExtraction({
      sessionId: "sess-f7-postforget",
      memoryEpoch: epoch1,
      idempotencyKey: computeSpanIdempotencyKey({
        sessionId: "sess-f7-postforget",
        memoryEpoch: epoch1,
        firstEntryId: "e1",
        lastEntryId: "e2",
      }),
      firstEntryId: "e1",
      lastEntryId: "e2",
      watermarkEntryId: "e2",
      added: [],
    });

    let currentBranch: SessionEntry[] = [e1, e2, b1];
    let releaseStalledStep!: () => void;
    const stalledStep = new Promise<void>((r) => {
      releaseStalledStep = r;
    });
    let stepReached!: () => void;
    const reachedPromise = new Promise<void>((r) => {
      stepReached = r;
    });

    const tracked: Promise<unknown>[] = [];
    const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();

    createLedgerExtension({
      version: 2,
      projectRoot: ws,
      sessionId: "sess-f7-postforget",
      memoryStore: store,
      observationStore: obs,
      includeUserInstructions: false,
      incremental: true,
      incrementalThresholdChars: 10,
      shutdownTimeoutMs: 200,
      onBeforeExtractionStep: async (step) => {
        if (step === "after_max_sequence") {
          stepReached();
          await stalledStep;
        }
      },
      track: <T>(p: Promise<T>) => {
        tracked.push(p);
        return p;
      },
      complete: async () => ({ text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
    })({
      on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
      registerTool: () => {},
      appendEntry: () => {},
    } as unknown as ExtensionAPI);

    const ctx = { sessionManager: { getBranch: () => currentBranch }, model: { contextWindow: 128_000 } };
    // Hydrates Branch B (observedMemoryEpoch === epoch1).
    await handlers.get("session_start")![0]!({ reason: "resume" }, ctx);

    // Stall controller.chain on Branch B.
    handlers.get("agent_settled")![0]!({}, ctx);
    await reachedPromise;

    // Switch /tree to post-forget Branch A while syncEpoch fails transiently so controller.hydrated stays false
    // (observedMemoryEpoch remains epoch1, matching disk).
    currentBranch = [e1, e2, a1, a2];
    const origReadState = obs.readSessionState.bind(obs);
    let failOnce = true;
    (obs as unknown as { readSessionState: typeof origReadState }).readSessionState = async (...args) => {
      if (failOnce) {
        failOnce = false;
        throw new Error("transient store read error during session_tree");
      }
      return origReadState(...args);
    };
    try {
      await handlers.get("session_tree")![0]!({}, ctx);
    } catch {
      // Pi's ExtensionRunner catches handler errors and continues.
    }

    handlers.get("session_shutdown")![0]!({ reason: "quit" }, ctx);
    await new Promise((r) => setTimeout(r, 250));
    releaseStalledStep();
    await Promise.all(tracked);

    const pending = await obs.listPendingExtractions({ currentEpoch: epoch1, sessionId: "sess-f7-postforget" });
    expect(pending).toHaveLength(0);

    const drainedPrompts: string[] = [];
    await drainPendingExtractions({
      complete: async (_sys, userMsg) => {
        drainedPrompts.push(userMsg);
        return { text: "[]", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
      },
      memoryStore: store,
      observationStore: obs,
      projectRoot: ws,
      version: 2,
      includeUserInstructions: false,
    });
    expect(drainedPrompts).toEqual([]);
  });

  it("Finding 1b: hydrated stalled shutdown applies pre-forget cutoff (keeps post-forget tail only) and fails closed on cross-process epoch bump", async () => {
    // 1. Hydrated branch with mixed pre-forget / missing-ts + post-forget entries while chain is stalled.
    {
      const work = await makeTempDir("r9-f1-cutoff-");
      const memDir = path.join(work, "mem");
      const ws = path.join(work, "ws");
      await mkdir(ws, { recursive: true });
      const store = new MemoryStore(memDir, ws);
      await store.ensureScaffold();
      const obs = new WorkspaceObservationStore(store);

      await store.forget("workspace");
      const { epoch: epoch1, lastForgetMs } = await store.readEpochInfo("workspace");
      const tsPre = new Date(lastForgetMs! - 2_000).toISOString();
      const tsPost = new Date(lastForgetMs! + 5_000).toISOString();

      const mPre = makeMsgEntry("m1", null, "user", `PRE_FORGET_SECRET_CUTOFF ${"x".repeat(60)}`, tsPre);
      const mPost1 = makeMsgEntry("m2", "m1", "assistant", `Post-forget initial ${"y".repeat(60)}`, tsPost);
      const branch: SessionEntry[] = [mPre, mPost1];

      let releaseStall!: () => void;
      const stall = new Promise<void>((r) => {
        releaseStall = r;
      });
      let reached!: () => void;
      const reachedP = new Promise<void>((r) => {
        reached = r;
      });
      const tracked: Promise<unknown>[] = [];
      const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();

      createLedgerExtension({
        version: 2,
        projectRoot: ws,
        sessionId: "sess-f1-cutoff",
        memoryStore: store,
        observationStore: obs,
        includeUserInstructions: false,
        incremental: true,
        incrementalThresholdChars: 10,
        shutdownTimeoutMs: 200,
        onBeforeExtractionStep: async (step) => {
          if (step === "after_max_sequence") {
            reached();
            await stall;
          }
        },
        track: <T>(p: Promise<T>) => {
          tracked.push(p);
          return p;
        },
        complete: async () => ({ text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
      })({
        on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
        registerTool: () => {},
        appendEntry: () => {},
      } as unknown as ExtensionAPI);

      const ctx = { sessionManager: { getBranch: () => branch }, model: { contextWindow: 128_000 } };
      await handlers.get("session_start")![0]!({ reason: "resume" }, ctx);
      handlers.get("agent_settled")![0]!({}, ctx);
      await reachedP;

      // Append a missing-timestamp message (treated as pre-forget when before any current-epoch delta)
      // followed by a legitimate post-forget message before shutdown fires.
      branch.push(makeMsgEntry("m3", "m2", "user", `MISSING_TS_SECRET_CUTOFF ${"m".repeat(60)}`));
      branch.push(makeMsgEntry("m4", "m3", "assistant", `POST_FORGET_KEPT_TAIL ${"z".repeat(60)}`, tsPost));

      handlers.get("session_shutdown")![0]!({ reason: "quit" }, ctx);
      await new Promise((r) => setTimeout(r, 250));
      releaseStall();
      await Promise.all(tracked);

      const pending = await obs.listPendingExtractions({ currentEpoch: epoch1, sessionId: "sess-f1-cutoff" });
      expect(pending).toHaveLength(1);
      expect(pending[0]!.record.redactedSpan).toContain("POST_FORGET_KEPT_TAIL");
      expect(pending[0]!.record.redactedSpan).not.toContain("PRE_FORGET_SECRET_CUTOFF");
      expect(pending[0]!.record.redactedSpan).not.toContain("MISSING_TS_SECRET_CUTOFF");
    }

    // 2. Cross-process forget bumps epoch while chain is stalled -> persistStalledShutdownPendingTail fails closed.
    {
      const work = await makeTempDir("r9-f1-epochbump-");
      const memDir = path.join(work, "mem");
      const ws = path.join(work, "ws");
      await mkdir(ws, { recursive: true });
      const store = new MemoryStore(memDir, ws);
      await store.ensureScaffold();
      const obs = new WorkspaceObservationStore(store);

      const branch: SessionEntry[] = [
        makeMsgEntry("e1", null, "user", `BEFORE_CROSS_FORGET_SECRET ${"q".repeat(60)}`, new Date().toISOString()),
      ];
      let releaseStall!: () => void;
      const stall = new Promise<void>((r) => {
        releaseStall = r;
      });
      let reached!: () => void;
      const reachedP = new Promise<void>((r) => {
        reached = r;
      });
      const tracked: Promise<unknown>[] = [];
      const handlers = new Map<string, Array<(...a: unknown[]) => unknown>>();

      createLedgerExtension({
        version: 2,
        projectRoot: ws,
        sessionId: "sess-f1-epochbump",
        memoryStore: store,
        observationStore: obs,
        includeUserInstructions: false,
        incremental: true,
        incrementalThresholdChars: 10,
        shutdownTimeoutMs: 200,
        onBeforeExtractionStep: async (step) => {
          if (step === "after_max_sequence") {
            reached();
            await stall;
          }
        },
        track: <T>(p: Promise<T>) => {
          tracked.push(p);
          return p;
        },
        complete: async () => ({ text: JSON.stringify({ observations: [] }), usage: { ...EMPTY_USAGE, modelCalls: 1 } }),
      })({
        on: (ev: string, fn: (...a: unknown[]) => unknown) => handlers.set(ev, [...(handlers.get(ev) ?? []), fn]),
        registerTool: () => {},
        appendEntry: () => {},
      } as unknown as ExtensionAPI);

      const ctx = { sessionManager: { getBranch: () => branch }, model: { contextWindow: 128_000 } };
      await handlers.get("session_start")![0]!({ reason: "startup" }, ctx);
      handlers.get("agent_settled")![0]!({}, ctx);
      await reachedP;

      // External forget advances disk epoch from 0 -> 1 while controller.chain is stalled.
      await store.forget("workspace");
      const epochAfterForget = await store.readEpoch("workspace");

      handlers.get("session_shutdown")![0]!({ reason: "quit" }, ctx);
      await new Promise((r) => setTimeout(r, 250));
      releaseStall();
      await Promise.all(tracked);

      const pending = await obs.listPendingExtractions({
        currentEpoch: epochAfterForget,
        sessionId: "sess-f1-epochbump",
      });
      expect(pending).toHaveLength(0);
    }
  });

  it("Finding 2: isGrepScopedToRegularFile resolves paths without trimming so a leading-space regular file skips compacted-output fall-through", async () => {
    const workspace = await makeTempDir("r9-f2-ws-");
    const home = await makeTempDir("r9-f2-home-");
    const paths = makePaths(home);
    const safetyMode = probeBubblewrap().available ? "bwrap" : "guarded";

    await writeFile(path.join(workspace, " spaced.yaml"), "present_key: value_in_spaced_file\n", "utf8");
    await writeFile(
      path.join(workspace, "probe.py"),
      [
        "for i in range(1, 90):",
        "    print(f'row-{i:03d} filler={i} status=nominal')",
        "print('row-090 ' + 'spaced_' + 'compacted_needle=9876')",
        "for i in range(91, 130):",
        "    print(f'row-{i:03d} filler={i} status=nominal')",
      ].join("\n"),
      "utf8",
    );

    const results: Record<string, string> = {};
    let turn = 0;
    const provider = fauxProvider({
      provider: `r9-f2-${crypto.randomUUID()}`,
      models: [
        {
          id: "faux-r9-f2",
          name: "Faux R9 F2",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 2_048,
        },
      ],
    });
    const lastMsgText = (ctx: { messages?: Array<{ content?: unknown }> }) => {
      const last = ctx.messages?.[ctx.messages.length - 1];
      if (!last) return "";
      if (typeof last.content === "string") return last.content;
      if (Array.isArray(last.content)) {
        return last.content
          .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
          .join("\n");
      }
      return "";
    };
    provider.setResponses(
      Array.from({ length: 16 }, () => (ctx: { systemPrompt?: string; messages?: Array<{ content?: unknown }> }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) return fauxAssistantMessage(JSON.stringify({ observations: [] }));
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nContinue.");
        turn += 1;
        if (turn === 1) return fauxAssistantMessage([fauxToolCall("bash", { command: "python3 probe.py" }, { id: "tc-1" })]);
        if (turn === 2) return fauxAssistantMessage([fauxText(`Pad ${"p ".repeat(100)}`)]);
        if (turn === 3) {
          return fauxAssistantMessage([
            fauxToolCall("grep", { pattern: "spaced_compacted_needle", path: " spaced.yaml" }, { id: "tc-spaced" }),
          ]);
        }
        if (turn === 4) {
          results.spacedFile = lastMsgText(ctx);
          return fauxAssistantMessage([
            fauxToolCall("grep", { pattern: "spaced_compacted_needle" }, { id: "tc-unscoped" }),
          ]);
        }
        if (turn === 5) {
          results.unscoped = lastMsgText(ctx);
          return fauxAssistantMessage([fauxText("Done.")]);
        }
        return fauxAssistantMessage([fauxText("Done.")]);
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const rt = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      headless: true,
      safetyMode,
      modelRuntime,
      features: { memory: true, delegation: false },
      compactionLedger: true,
      compaction: { enabled: false, reserveTokens: 500, keepRecentTokens: 200 },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      memoryModel: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      await rt.session.prompt("Run probe.");
      await rt.session.compact();
      await rt.session.prompt("Check leading-space file grep.");
    } finally {
      await rt.dispose();
    }

    expect(results.spacedFile).toBe("No matches found");
    expect(results.unscoped).toContain(GREP_FALLTHROUGH_OPEN_TAG);
    expect(results.unscoped).toContain("spaced_compacted_needle=9876");
  }, 60_000);
});
