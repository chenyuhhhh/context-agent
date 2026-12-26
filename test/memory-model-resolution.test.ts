import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import type { LedgerExtractionRecord } from "../src/context-engine/compaction/ledger-extension.js";
import { DEFAULT_SPAN_MAX_CHARS } from "../src/context-engine/compaction/span-serializer.js";
import { buildConsolidationMessage } from "../src/memory/consolidate.js";
import { DEFAULT_FLUSH_CONFIG } from "../src/memory/flush.js";
import { createFlushExtension, type FlushEvent } from "../src/memory/flush-extension.js";
import {
  computeMemoryMaxSpanChars,
  isMemoryModelUnavailableError,
  MemoryModelResolver,
} from "../src/memory/memory-model.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "memory-model-res-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function pathsForHome(home: string) {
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

async function readEventLog(logsDir: string): Promise<Array<{ type: string; sessionId?: string; status?: string; data?: Record<string, unknown> }>> {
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
    .map((line) => JSON.parse(line) as { type: string; sessionId?: string; status?: string; data?: Record<string, unknown> });
}

describe("H1 — Memory model resolution, offline usability, deduplication, and maxSpanChars", () => {
  it("computes conservative maxSpanChars from contextWindow and never exceeds 400,000", () => {
    expect(computeMemoryMaxSpanChars(undefined)).toBe(DEFAULT_SPAN_MAX_CHARS);
    expect(computeMemoryMaxSpanChars(0)).toBe(DEFAULT_SPAN_MAX_CHARS);
    expect(computeMemoryMaxSpanChars(4_096, 2_048)).toBe((4_096 - 819 - 1_024) * 3); // 6,759
    expect(computeMemoryMaxSpanChars(16_000, 4_096)).toBe((16_000 - 3_200 - 4_000) * 3); // 26,400
    expect(computeMemoryMaxSpanChars(32_000, 4_096)).toBe((32_000 - 4_096 - 4_096) * 3); // 71,424
    expect(computeMemoryMaxSpanChars(64_000, 8_192)).toBe((64_000 - 4_096 - 8_192) * 3); // 155,136
    expect(computeMemoryMaxSpanChars(128_000, 16_384)).toBe((128_000 - 4_096 - 16_384) * 3); // 322,560
    expect(computeMemoryMaxSpanChars(128_000, 64_000)).toBe((128_000 - 4_096 - 16_384) * 3); // output reserve capped at 16,384
    expect(computeMemoryMaxSpanChars(200_000, 16_384)).toBe(DEFAULT_SPAN_MAX_CHARS);
    expect(computeMemoryMaxSpanChars(1_000_000, 32_768)).toBe(DEFAULT_SPAN_MAX_CHARS);
  });

  it("classifies both missing-model and missing-API-key errors for once-per-session deduplication", () => {
    const binding = { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" as const };
    expect(isMemoryModelUnavailableError("Memory model openai-codex/gpt-5.6-luna is unavailable", binding)).toBe(true);
    expect(
      isMemoryModelUnavailableError("Memory model call failed: No API key found for openai-codex.", binding),
    ).toBe(true);
    expect(
      isMemoryModelUnavailableError('Authentication failed for "openai-codex". Run /login.', binding),
    ).toBe(true);
    expect(isMemoryModelUnavailableError("Provider is not configured: openai-codex", binding)).toBe(true);
    expect(isMemoryModelUnavailableError("malformed_extraction_json", binding)).toBe(false);
    expect(isMemoryModelUnavailableError("503 Service unavailable", binding)).toBe(false);
  });

  it("caches resolution once per runtime and re-evaluates only when credentials or active main model change", async () => {
    const home = await makeTempDir("resolver-cache-");
    const authPath = path.join(home, "auth.json");
    const mainProv = fauxProvider({ provider: `main-${crypto.randomUUID()}` });
    const defaultProv = fauxProvider({ provider: `default-mem-${crypto.randomUUID()}` });

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(mainProv.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const mainModel = mainProv.getModel();

    const checkAuthSpy = vi.spyOn(modelRuntime, "checkAuth");
    const resolver = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      authFilePath: authPath,
      getMainModel: () => mainModel,
    });

    // 1st resolve: openai-codex has no credentials -> falls back to active main model at low thinking.
    const r1 = await resolver.resolve();
    expect(r1.source).toBe("main");
    expect(r1.usable).toBe(true);
    expect(r1.binding).toEqual({ provider: mainModel.provider, modelId: mainModel.id, thinkingLevel: "low" });
    const checksAfterFirst = checkAuthSpy.mock.calls.length;
    expect(checksAfterFirst).toBeGreaterThanOrEqual(1);

    // Subsequent resolves with unchanged snapshot & auth.json must hit cache (0 additional checkAuth calls).
    const r2 = await resolver.resolve();
    const r3 = await resolver.resolve();
    expect(r2).toBe(r1);
    expect(r3).toBe(r1);
    expect(checkAuthSpy.mock.calls.length).toBe(checksAfterFirst);

    // Writing an offline OAuth credential for openai-codex into auth.json updates its stat ->
    // re-evaluates to step 2 (default openai-codex/gpt-5.6-luna) with zero network!
    const checksBeforeFileChange = checkAuthSpy.mock.calls.length;
    await writeFile(
      authPath,
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "offline-test-access-token",
          refresh: "offline-test-refresh-token",
          expires: Date.now() + 3_600_000,
        },
      }),
      "utf8",
    );
    const r4 = await resolver.resolve();
    expect(checkAuthSpy.mock.calls.length).toBeGreaterThan(checksBeforeFileChange);
    expect(r4.source).toBe("default");
    expect(r4.usable).toBe(true);
    expect(r4.binding).toEqual({ provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" });

    // Adding a runtime API key for an API-key provider updates getAvailableSnapshot() ->
    // invalidates the resolver cache even when auth.json is untouched.
    const openaiModel = modelRuntime.getModels("openai")[0];
    expect(openaiModel).toBeDefined();
    const apiKeyResolver = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: openaiModel!.provider, modelId: openaiModel!.id, thinkingLevel: "low" },
      authFilePath: authPath,
      getMainModel: () => mainModel,
    });
    const rApi1 = await apiKeyResolver.resolve();
    expect(rApi1.source).toBe("main");
    await modelRuntime.setRuntimeApiKey(openaiModel!.provider, "sk-test-openai-offline-key");
    const rApi2 = await apiKeyResolver.resolve();
    expect(rApi2.source).toBe("default");
    expect(rApi2.binding).toEqual({ provider: openaiModel!.provider, modelId: openaiModel!.id, thinkingLevel: "low" });

    // Cleanly supports a registered default memory provider as well.
    modelRuntime.registerNativeProvider(defaultProv.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const defaultModel = defaultProv.getModel();
    const defaultResolver = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: defaultModel.provider, modelId: defaultModel.id, thinkingLevel: "low" },
      authFilePath: authPath,
      getMainModel: () => mainModel,
    });
    const rDefault = await defaultResolver.resolve();
    expect(rDefault.source).toBe("default");
    expect(rDefault.binding).toEqual({ provider: defaultModel.provider, modelId: defaultModel.id, thinkingLevel: "low" });
  });

  it("resolves to an equal binding across harmless getAvailableSnapshot() refreshes while taking effect on real credential changes", async () => {
    const home = await makeTempDir("resolver-snapshot-churn-");
    const authPath = path.join(home, "auth.json");
    const mainProv = fauxProvider({ provider: `churn-main-${crypto.randomUUID()}` });
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(mainProv.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const mainModel = mainProv.getModel();

    // Simulate Pi's overlapping fire-and-forget refresh: getAvailableSnapshot() returns a brand-new
    // array reference between resolve() calls even though candidate registration and configured auth are unchanged.
    let snapshotVersion = 0;
    const origGetAvailableSnapshot = modelRuntime.getAvailableSnapshot.bind(modelRuntime);
    vi.spyOn(modelRuntime, "getAvailableSnapshot").mockImplementation(() => {
      const base = origGetAvailableSnapshot();
      return snapshotVersion === 0 ? base : [...base];
    });

    const resolver = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      authFilePath: authPath,
      getMainModel: () => mainModel,
    });

    const r1 = await resolver.resolve();
    expect(r1.source).toBe("main");
    expect(r1.usable).toBe(true);

    // Bump snapshot array reference twice without changing credentials: resolved binding stays equal.
    snapshotVersion += 1;
    const r2 = await resolver.resolve();
    snapshotVersion += 1;
    const r3 = await resolver.resolve();
    for (const r of [r2, r3]) {
      expect(r.source).toBe(r1.source);
      expect(r.usable).toBe(r1.usable);
      expect(r.binding).toEqual(r1.binding);
    }

    // Real credential change (runtime API key on candidate provider) STILL takes effect immediately.
    const openaiModel = modelRuntime.getModels("openai")[0]!;
    const openaiResolver = new MemoryModelResolver({
      modelRuntime,
      defaultMemoryModel: { provider: openaiModel.provider, modelId: openaiModel.id, thinkingLevel: "low" },
      authFilePath: authPath,
      getMainModel: () => mainModel,
    });
    const a1 = await openaiResolver.resolve();
    expect(a1.source).toBe("main");
    await modelRuntime.setRuntimeApiKey(openaiModel.provider, "sk-test-churn-real-change");
    snapshotVersion += 1;
    const a2 = await openaiResolver.resolve();
    expect(a2.source).toBe("default");
    expect(a2.binding).toEqual({ provider: openaiModel.provider, modelId: openaiModel.id, thinkingLevel: "low" });
  });

  it("H1 regression (Review 6a Repro 12): falls back to active main model at low thinking when default openai-codex has no credentials", async () => {
    const workspace = await makeTempDir("h1-repro12-ws-");
    const home = await makeTempDir("h1-repro12-home-");
    const paths = pathsForHome(home);

    let ledgerCalls = 0;
    const seenLedgerPrompts: string[] = [];
    const provider = fauxProvider({
      provider: `anthropic-like-${crypto.randomUUID()}`,
      models: [
        {
          id: "claude-like-32k",
          name: "Claude-like 32k",
          reasoning: true,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32_000,
          maxTokens: 4_096,
        },
      ],
    });
    provider.setResponses(
      Array.from({ length: 20 }, () => (ctx: { systemPrompt?: string; messages?: Array<{ content?: unknown }> }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (sys.includes("observation ledger")) {
          ledgerCalls += 1;
          seenLedgerPrompts.push(JSON.stringify(ctx.messages ?? []));
          return fauxAssistantMessage(
            JSON.stringify({
              observations: [
                { kind: "env", claim: "Fallback memory call used active provider.", anchors: [], durability: "session" },
              ],
            }),
          );
        }
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted summary.");
        return fauxAssistantMessage("Reply.");
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const records: LedgerExtractionRecord[] = [];
    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "high" },
      // No memoryModel supplied — must fall back to active main model instead of failing on openai-codex!
      observer: { onLedgerExtraction: (r) => records.push(r) },
    });
    try {
      await runtime.session.prompt("Turn 1");
      await runtime.session.prompt("Turn 2");
      await runtime.session.compact();
      await runtime.session.prompt("Turn 3");
      await runtime.session.compact();
    } finally {
      await runtime.dispose();
    }

    expect(ledgerCalls).toBeGreaterThanOrEqual(2);
    expect(records.length).toBeGreaterThanOrEqual(2);
    expect(records.every((r) => !r.error)).toBe(true);

    const logged = await readEventLog(paths.logsDir);
    expect(logged.filter((e) => e.type === "ledger_extraction_failed")).toHaveLength(0);
    expect(logged.filter((e) => e.type === "memory_disabled")).toHaveLength(0);
  });

  it("H1 explicit unusable memoryModel (missing API key): does not silently fall back, surfaces error diagnostic once, and deduplicates eventLog errors per session", async () => {
    const workspace = await makeTempDir("h1-explicit-nokey-ws-");
    const home = await makeTempDir("h1-explicit-nokey-home-");
    const paths = pathsForHome(home);

    const provider = fauxProvider({
      provider: `healthy-main-${crypto.randomUUID()}`,
      models: [
        {
          id: "main-64k",
          name: "Main 64k",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 64_000,
          maxTokens: 4_096,
        },
      ],
    });
    provider.setResponses(
      Array.from({ length: 20 }, () => (ctx: { systemPrompt?: string }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted.");
        return fauxAssistantMessage("Reply.");
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const records: LedgerExtractionRecord[] = [];
    const flushEvents: FlushEvent[] = [];
    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      // Explicit registered model whose provider (openai-codex) has NO API key!
      memoryModel: { provider: "openai-codex", modelId: "gpt-5.6-luna", thinkingLevel: "low" },
      observer: {
        onLedgerExtraction: (r) => records.push(r),
        onFlush: (e) => flushEvents.push(e),
      },
    });
    const sid = runtime.session.sessionManager.getSessionId();
    try {
      // Diagnostic surfaces the explicit unusable choice once with --memory-model remediation.
      expect(runtime.diagnostics.some((d) => d.type === "error" && d.message.includes("--memory-model"))).toBe(true);

      await runtime.session.prompt("Turn 1");
      await runtime.session.prompt("Turn 2");
      await runtime.session.compact();
      await runtime.session.prompt("Turn 3");
      await runtime.session.compact();
    } finally {
      await runtime.dispose();
    }

    // Never fell back to main model: both compactions failed with missing API key for openai-codex.
    expect(records).toHaveLength(2);
    expect(records[0]!.error).toContain("No API key found for openai-codex");
    expect(records[1]!.error).toContain("No API key found for openai-codex");
    expect(flushEvents.length).toBeGreaterThanOrEqual(2);

    const logged = await readEventLog(paths.logsDir);
    const ledgerFailLogs = logged.filter((e) => e.type === "ledger_extraction_failed" && e.sessionId === sid);
    const flushFailLogs = logged.filter(
      (e) => e.type === "memory_flush" && e.sessionId === sid && String(e.data?.status ?? "").startsWith("failed:"),
    );
    expect(ledgerFailLogs).toHaveLength(1);
    expect(flushFailLogs).toHaveLength(1);
  });

  it("H1 step 4 (no usable memory or main model): disables memory work quietly with exactly ONE user-visible event naming --memory-model", async () => {
    const workspace = await makeTempDir("h1-disabled-ws-");
    const home = await makeTempDir("h1-disabled-home-");
    const paths = pathsForHome(home);

    // Seed 5 old session notes so consolidation WOULD run if not disabled.
    const store = new MemoryStore(paths.memoryDir, workspace);
    await store.ensureScaffold();
    const old = new Date(Date.now() - 3_600_000);
    for (let i = 1; i <= 5; i += 1) {
      const stem = await store.writeSessionNote(`old-s-${i}`, `## Notes\n- fact ${i}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), old, old);
    }

    // Hermetic runtime with NO credentials for any provider (neither openai-codex nor anthropic).
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    const records: LedgerExtractionRecord[] = [];
    const flushEvents: FlushEvent[] = [];
    const consolidationEvents: unknown[] = [];

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      features: { delegation: false, memory: true },
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinkingLevel: "off" },
      observer: {
        onLedgerExtraction: (r) => records.push(r),
        onFlush: (e) => flushEvents.push(e),
        onConsolidation: (o) => consolidationEvents.push(o),
      },
    });
    const sid = runtime.session.sessionManager.getSessionId();
    try {
      const memWarnings = runtime.diagnostics.filter(
        (d) => d.type === "warning" && d.message.includes("--memory-model"),
      );
      expect(memWarnings).toHaveLength(1);
    } finally {
      await runtime.dispose();
    }

    // All three memory pipelines skipped quietly with zero failures.
    expect(records).toHaveLength(0);
    expect(flushEvents).toHaveLength(0);
    expect(consolidationEvents).toHaveLength(0);

    const logged = await readEventLog(paths.logsDir);
    const disabledEvents = logged.filter((e) => e.type === "memory_disabled" && e.sessionId === sid);
    expect(disabledEvents).toHaveLength(1);
    expect(String(disabledEvents[0]!.data?.reason ?? "")).toContain("--memory-model");
    expect(logged.filter((e) => e.type === "ledger_extraction_failed")).toHaveLength(0);
    expect(logged.filter((e) => e.type === "memory_flush")).toHaveLength(0);
    expect(logged.filter((e) => e.type === "memory_consolidation")).toHaveLength(0);
  });

  it.each(["legacy-flush", "ledger"] as const)("recovers %s memory work after selecting an authenticated model", async (memoryMode) => {
    const workspace = await makeTempDir();
    const home = await makeTempDir();
    const paths = pathsForHome(home);
    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    const onLedgerExtraction = vi.fn();
    const onFlush = vi.fn();
    const onUserRules = vi.fn();
    const onDream = vi.fn();
    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      memoryMode,
      collectUserRules: true,
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      features: { delegation: false, memory: true },
      model: { provider: "anthropic", modelId: "claude-sonnet-4-5", thinkingLevel: "off" },
      observer: { onLedgerExtraction, onFlush, onUserRules, onDream },
    });
    const { session } = runtime;
    try {
      await session.bindExtensions({});
      expect(session.getActiveToolNames()).not.toContain("recall_output");
      const notify = vi.fn();
      const dream = () => session.extensionRunner.getCommand("memory")!.handler(
        "dream preview", { ui: { notify }, hasUI: true } as never,
      );
      await dream();
      expect(notify).toHaveBeenLastCalledWith("Dreaming needs a memory model; configure one or pass --memory-model.", "error");
      expect(onDream).not.toHaveBeenCalled();

      const provider = fauxProvider({ provider: `recovered-${crypto.randomUUID()}` });
      provider.setResponses(Array.from({ length: 20 }, () => ({ systemPrompt = "" }: { systemPrompt?: string }) => {
        if (systemPrompt.includes("memory while it is idle")) return fauxAssistantMessage('{"edits":[]}');
        if (systemPrompt.includes("standing rules") || systemPrompt.includes("standing instructions")) {
          return fauxAssistantMessage("[]");
        }
        if (systemPrompt.includes("memory assistant")) return fauxAssistantMessage("NO_REPLY");
        if (systemPrompt.includes("observation ledger")) {
          return fauxAssistantMessage(JSON.stringify({
            observations: [{ kind: "env", claim: "Recovery works.", anchors: [], durability: "session" }],
          }));
        }
        return fauxAssistantMessage("Reply.");
      }));
      modelRuntime.registerNativeProvider(provider.provider);
      await modelRuntime.refresh({ allowNetwork: false });
      await session.setModel(provider.getModel());
      expect(session.getActiveToolNames()).toContain("recall_output");
      await session.prompt("First turn after switching.");
      await session.prompt("Second turn after switching.");
      await session.compact();
      expect(onLedgerExtraction).toHaveBeenCalledWith(expect.objectContaining({ entriesAdded: 1 }));
      if (memoryMode === "legacy-flush") {
        expect(onFlush).toHaveBeenCalledWith(expect.objectContaining({ trigger: "compaction", status: "nothing-to-store" }));
        expect(onUserRules).toHaveBeenCalledWith(expect.objectContaining({ trigger: "compaction", status: "completed" }));
      }

      const timestamp = new Date().toISOString();
      await writeFile(path.join(paths.sessionsDir, "prior.jsonl"), [
        JSON.stringify({ type: "session", version: 3, id: "prior", timestamp, cwd: workspace }),
        JSON.stringify({ type: "message", id: "msg", timestamp, message: { role: "user", content: "Prior turn" } }),
      ].join("\n") + "\n");
      await dream();
      expect(onDream).toHaveBeenCalledWith(expect.objectContaining({ status: "unchanged" }));
    } finally {
      await runtime.dispose();
    }
    const log = await readEventLog(paths.logsDir);
    expect(log.filter((event) => event.type === "memory_disabled")).toHaveLength(1);
    expect(log.filter((event) => event.type === "ledger_disabled")).toHaveLength(0);
  });

  it("H1 maxSpanChars scaling: caps ledger extraction, legacy flush, and consolidation payloads to the resolved memory model's window", async () => {
    const workspace = await makeTempDir("h1-maxspan-ws-");
    const home = await makeTempDir("h1-maxspan-home-");
    const paths = pathsForHome(home);

    const smallMemWindow = 8_192;
    const smallMemMaxOut = 2_048;
    const expectedMaxSpan = computeMemoryMaxSpanChars(smallMemWindow, smallMemMaxOut);
    expect(expectedMaxSpan).toBe((8_192 - 1_638 - 2_048) * 3); // 13,518

    const mainProv = fauxProvider({
      provider: `main-big-${crypto.randomUUID()}`,
      models: [
        {
          id: "big-200k",
          name: "Big 200k",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 200_000,
          maxTokens: 8_192,
        },
      ],
    });
    mainProv.setResponses(
      Array.from({ length: 10 }, () => (ctx: { systemPrompt?: string }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("summariz")) return fauxAssistantMessage("## Goal\nCompacted.");
        return fauxAssistantMessage(`Big reply ${"R".repeat(25_000)}`);
      }) as never,
    );

    const seenLedgerSpans: string[] = [];
    const seenFlushInputs: string[] = [];
    const memProv = fauxProvider({
      provider: `mem-small-${crypto.randomUUID()}`,
      models: [
        {
          id: "small-8k",
          name: "Small 8k",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: smallMemWindow,
          maxTokens: smallMemMaxOut,
        },
      ],
    });
    memProv.setResponses(
      Array.from({ length: 10 }, () => (ctx: { systemPrompt?: string; messages?: Array<{ content?: unknown }> }) => {
        const sys = ctx.systemPrompt ?? "";
        const userText = JSON.stringify(ctx.messages ?? []);
        if (sys.includes("observation ledger")) {
          seenLedgerSpans.push(userText);
          return fauxAssistantMessage(JSON.stringify({ observations: [] }));
        }
        if (sys.includes("memory assistant")) {
          seenFlushInputs.push(userText);
          return fauxAssistantMessage("NO_REPLY");
        }
        return fauxAssistantMessage("NO_REPLY");
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime({ directory: home });
    modelRuntime.registerNativeProvider(mainProv.provider);
    modelRuntime.registerNativeProvider(memProv.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const mainModel = mainProv.getModel();
    const memModel = memProv.getModel();

    const runtime = await createProductRuntime({
      cwd: workspace,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      compactionLedger: true,
      compaction: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1 },
      features: { delegation: false },
      model: { provider: mainModel.provider, modelId: mainModel.id, thinkingLevel: "off" },
      memoryModel: { provider: memModel.provider, modelId: memModel.id, thinkingLevel: "off" },
    });
    try {
      await runtime.session.prompt(`Large prompt ${"P".repeat(25_000)}`);
      await runtime.session.prompt("Follow-up");
      await runtime.session.compact();
    } finally {
      await runtime.dispose();
    }

    // 1. Ledger extraction span was capped to <= expectedMaxSpan.
    expect(seenLedgerSpans.length).toBeGreaterThanOrEqual(1);
    const rawLedgerMsg = JSON.parse(seenLedgerSpans[0]!) as Array<{ content: Array<{ text: string }> }>;
    const ledgerText = rawLedgerMsg[0]!.content[0]!.text;
    const discardedBody = ledgerText.split("<discarded-span>\n")[1]!.split("\n</discarded-span>")[0]!;
    expect(discardedBody.length).toBeLessThanOrEqual(expectedMaxSpan);

    // 2. Legacy flush payload was also capped to <= expectedMaxSpan (+ XML wrapper) and redacts before truncation.
    const flushRoot = await makeTempDir("h1-flush-cap-");
    const flushStore = new MemoryStore(flushRoot, workspace);
    await flushStore.ensureScaffold();
    let capturedFlushUser = "";
    const handlers: Record<string, (e: unknown, c?: unknown) => unknown> = {};
    createFlushExtension({
      store: flushStore,
      sessionId: "s-cap",
      config: { ...DEFAULT_FLUSH_CONFIG, idleTimeoutMs: undefined },
      maxSpanChars: expectedMaxSpan,
      runner: {
        complete: async (_sys: string, user: string) => {
          capturedFlushUser = user;
          return { text: "NO_REPLY", usage: { ...EMPTY_USAGE, modelCalls: 1 } };
        },
      } as never,
    })({ on: (e: string, h: (ev: unknown, c?: unknown) => unknown) => { handlers[e] = h; } } as never);

    await handlers.session_before_compact?.({
      preparation: {
        messagesToSummarize: [
          { role: "user", content: `sk-ant-api03-SECRETTOKEN1234567890ABCDEF ${"A".repeat(40_000)}`, timestamp: 1 },
        ],
        turnPrefixMessages: [],
      },
      signal: undefined,
    });
    const innerConversation = capturedFlushUser.replace(/^<conversation>\n/, "").replace(/\n<\/conversation>$/, "");
    expect(innerConversation.length).toBeLessThanOrEqual(expectedMaxSpan);
    expect(innerConversation).not.toContain("SECRETTOKEN1234567890ABCDEF");

    // 3. Consolidation message respects smaller maxInputChars when memory model window < 32,000.
    const consolidatedMsg = buildConsolidationMessage(
      [{ stem: "s1", content: `## Notes\n${"x".repeat(25_000)}`, mtimeMs: 0, hash: "h1", consumedThrough: 0 }],
      undefined,
      undefined,
      undefined,
      expectedMaxSpan,
    );
    expect(consolidatedMsg).toBeDefined();
    expect(consolidatedMsg!.content.length).toBeLessThanOrEqual(expectedMaxSpan);
  });
});
