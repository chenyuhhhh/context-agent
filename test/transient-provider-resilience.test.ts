import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { createHermeticModelRuntime } from "./helpers/hermetic-model-runtime.js";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import {
  createPiRunSessionFactory,
  DEFAULT_DELEGATED_SESSION_RETRY,
  DEFAULT_SESSION_RETRY,
  resolveRuntimeRetrySettings,
} from "../src/agent-runtime/pi-session-factory.js";
import { EMPTY_USAGE, type UsageSummary } from "../src/agent-runtime/results.js";
import { RunManager } from "../src/agent-runtime/run-manager.js";
import { resolveProductPaths } from "../src/app-shell/paths.js";
import { createProductRuntime } from "../src/app-shell/runtime.js";
import {
  createLedgerExtension,
  type LedgerExtractionRecord,
} from "../src/context-engine/compaction/ledger-extension.js";
import { PROBE_VARIANTS } from "../src/evaluation/compaction-probe.js";
import {
  computeTrialTelemetry,
  preflightProviderBindingWithRetry,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
  renderStressMarkdown,
  runCompactionStress,
  type TrialResult,
} from "../src/evaluation/compaction-stress.js";
import {
  renderCrossSessionMarkdown,
  runCrossSessionStress,
} from "../src/evaluation/cross-session.js";
import {
  createProductStressSessionFactory,
  PROD_BASELINE_ARM,
} from "../src/evaluation/compaction-stress-product.js";
import {
  MemoryRunner,
  MemoryRunnerCancelledError,
  MemoryRunnerError,
} from "../src/memory/memory-runner.js";
import {
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
} from "../src/memory/provider-errors.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "context-agent-resilience-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const STUB_USAGE: UsageSummary = {
  inputTokens: 120,
  outputTokens: 30,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0.002,
  modelCalls: 1,
};

async function makeFauxRuntime(responses: Array<ReturnType<typeof fauxAssistantMessage>>) {
  const provider = fauxProvider({ provider: `resilience-test-${crypto.randomUUID()}` });
  provider.setResponses(responses);
  const modelRuntime = await createHermeticModelRuntime();
  modelRuntime.registerNativeProvider(provider.provider);
  await modelRuntime.refresh({ allowNetwork: false });
  const model = provider.getModel();
  return {
    provider,
    modelRuntime,
    model,
    binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" as const },
  };
}

describe("Shared provider error classifier (src/memory/provider-errors.ts)", () => {
  it.each([
    ["Codex error: Our servers are currently overloaded. Please try again later.", "transient"],
    ["Codex error: The usage limit has been reached", "quota"],
    ["You have hit your ChatGPT usage limit (plus).", "quota"],
    ["HTTP 429: too many requests", "quota"],
    ["503 Service unavailable", "transient"],
    [{ status: 503, message: "upstream unavailable" }, "transient"],
    [{ statusCode: 502, message: "bad gateway" }, "transient"],
    ["ECONNRESET: socket hang up", "transient"],
    [{ code: "ECONNRESET", message: "connection reset" }, "transient"],
    ["fetch failed: ETIMEDOUT", "transient"],
    ["Anthropic stream ended before message_stop", "transient"],
    ["Memory model call timed out after 30000ms", "transient"],
    ["SyntaxError: Unexpected token < in JSON at position 503", "other"],
    ["malformed_extraction_json", "other"],
    ["400 Bad Request: invalid_request_error", "other"],
    ["Model openai/missing is unavailable", "other"],
    [new MemoryRunnerCancelledError("Memory model call was cancelled", { ...EMPTY_USAGE }), "other"],
    // Review 6a M3: authoritative structured HTTP status + HTTP-context-only text heuristics
    [{ status: 400, message: "Invalid parameter 'timeout': must be <= 600" }, "other"],
    [{ status: 401, message: "Unauthorized: token timeout expired" }, "other"],
    [{ status: 403, message: "Forbidden: rate limit policy" }, "other"],
    [{ status: 404, message: "Not found: server_error route" }, "other"],
    [{ status: 422, message: "Unprocessable: timeout must be positive" }, "other"],
    [{ statusCode: 400, message: "overloaded parameter name" }, "other"],
    [{ $metadata: { httpStatusCode: 403 }, message: "timeout" }, "other"],
    [{ status: 408, message: "Request Timeout" }, "transient"],
    [{ status: 429, message: "rate_limit_error: per-minute RPM limit exceeded" }, "quota"],
    [{ status: 500, message: "Internal Server Error" }, "transient"],
    ["400 Bad Request: messages[0].content too long (max 500)", "other"],
    ["400 Bad Request: expected value in range (500-1000)", "other"],
    ["400 Bad Request: invalid_request_error at byte 429", "other"],
    ["400 Bad Request: Invalid parameter 'timeout': must be <= 600", "other"],
    ["401 Unauthorized: token timeout expired", "other"],
    // Review 7a F6: string-only permanent 4xx errors mentioning quota/rate/credit limits classify as "other"
    ["403 Forbidden: rate limit policy forbids this endpoint", "other"],
    ["400 Bad Request: invalid parameter 'rate_limit'", "other"],
    ["HTTP 403: credit limit setting cannot be modified", "other"],
    ["openai (403): rate limit policy", "other"],
    ["messages[0].content too long (max 500)", "other"],
    ["expected value in range (500-1000)", "other"],
    ["invalid_request_error at byte 429", "other"],
    ["Invalid parameter 'timeout': must be <= 600", "other"],
    ["openai (429): slow down", "quota"],
    ["openai (503): overloaded", "transient"],
    ["HTTP 408: Request Timeout", "transient"],
    // Codex CLI provider error messages
    ["You've hit your usage limit. Upgrade to Pro or try again in 3 hours.", "quota"],
    ["usage_limit_reached", "quota"],
    ["stream disconnected before completion: connection reset by peer", "transient"],
    ["stream disconnected before completion: idle timeout", "transient"],
    ["exceeded retry limit, last status: 503 Service Unavailable", "transient"],
    ["Our servers are currently overloaded. Please try again later.", "transient"],
    ["error sending request for url (https://chatgpt.com/backend-api/codex/responses)", "transient"],
    ["error sending request for url", "transient"],
    // Ordinary task text mentioning similar words must stay "other"
    ["The helper parses a stream of records and writes them to a url field.", "other"],
    ["Sending a request object to the mock router failed validation.", "other"],
  ] as const)("classifies %j as %s", (input, expected) => {
    expect(classifyProviderError(input)).toBe(expected);
    expect(isQuotaError(input)).toBe(expected === "quota");
    expect(isTransientProviderError(input)).toBe(expected === "transient");
  });
});

describe("MemoryRunner opt-in transient retry", () => {
  it("succeeds on the 2nd attempt with exponential backoff and reports attempts + summed usage", async () => {
    const cwd = await makeTempDir("runner-retry-ok-");
    const { modelRuntime, binding, provider } = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Codex error: Our servers are currently overloaded. Please try again later.",
      }),
      fauxAssistantMessage("RECOVERED"),
    ]);

    const sleeps: number[] = [];
    const runner = new MemoryRunner({ modelRuntime, binding, cwd });
    const result = await runner.complete("Extract", "input", undefined, 30_000, {
      retry: {
        maxAttempts: 3,
        baseDelayMs: 1_500,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    expect(result.text).toBe("RECOVERED");
    expect(result.attempts).toBe(2);
    expect(result.usage.modelCalls).toBe(2);
    expect(provider.state.callCount).toBe(2);
    expect(sleeps).toEqual([1_500]);
  });

  it("gives up at maxAttempts with exponential backoff delays and reports attempts on the error", async () => {
    const cwd = await makeTempDir("runner-retry-max-");
    const { modelRuntime, binding, provider } = await makeFauxRuntime([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
    ]);

    const sleeps: number[] = [];
    const runner = new MemoryRunner({ modelRuntime, binding, cwd });
    let caught: unknown;
    try {
      await runner.complete("Extract", "input", undefined, 30_000, {
        retry: {
          maxAttempts: 3,
          baseDelayMs: 1_500,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(MemoryRunnerError);
    const err = caught as MemoryRunnerError;
    expect(err.attempts).toBe(3);
    expect(err.usage.modelCalls).toBe(3);
    expect(provider.state.callCount).toBe(3);
    expect(sleeps).toEqual([1_500, 3_000]);
  });

  it("does not retry 'other' errors, 'quota' errors, or when retry option is omitted", async () => {
    const cwd = await makeTempDir("runner-no-retry-");
    const { modelRuntime, binding, provider } = await makeFauxRuntime([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "400 Bad Request: invalid schema" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Codex error: The usage limit has been reached" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
    ]);

    const sleeps: number[] = [];
    const runner = new MemoryRunner({ modelRuntime, binding, cwd });

    await expect(
      runner.complete("Extract", "a", undefined, 30_000, {
        retry: { maxAttempts: 3, baseDelayMs: 500, sleep: async (ms) => void sleeps.push(ms) },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MemoryRunnerError && err.attempts === 1);

    await expect(
      runner.complete("Extract", "b", undefined, 30_000, {
        retry: { maxAttempts: 3, baseDelayMs: 500, sleep: async (ms) => void sleeps.push(ms) },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MemoryRunnerError && err.attempts === 1 && isQuotaError(err));

    // Default behaviour without retry option: single attempt even for transient 503.
    await expect(runner.complete("Extract", "c", undefined, 30_000)).rejects.toSatisfy(
      (err: unknown) => err instanceof MemoryRunnerError && err.attempts === 1,
    );

    expect(sleeps).toEqual([]);
    expect(provider.state.callCount).toBe(3);
  });

  it("aborts promptly during retry backoff and never sleeps past the overall timeout deadline", async () => {
    const cwd = await makeTempDir("runner-abort-deadline-");
    const { modelRuntime, binding } = await makeFauxRuntime([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
    ]);
    const runner = new MemoryRunner({ modelRuntime, binding, cwd });

    // 1. Abort during backoff sleep cancels promptly with MemoryRunnerCancelledError.
    const controller = new AbortController();
    const abortStart = Date.now();
    setTimeout(() => controller.abort(), 30);
    await expect(
      runner.complete("Extract", "abort-test", controller.signal, 30_000, {
        retry: { maxAttempts: 3, baseDelayMs: 10_000 },
      }),
    ).rejects.toBeInstanceOf(MemoryRunnerCancelledError);
    expect(Date.now() - abortStart).toBeLessThan(1_000);

    // 2. Deadline guard: baseDelayMs (5000ms) >= remaining timeoutMs (150ms) -> never sleeps past deadline.
    const sleeps: number[] = [];
    const deadlineStart = Date.now();
    await expect(
      runner.complete("Extract", "deadline-test", undefined, 150, {
        retry: {
          maxAttempts: 3,
          baseDelayMs: 5_000,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof MemoryRunnerError && err.attempts === 1);
    expect(sleeps).toEqual([]);
    expect(Date.now() - deadlineStart).toBeLessThan(1_000);
  });
});

describe("Ledger extraction carry-over across failed compactions", () => {
  const LONG_OUT_1 = Array.from({ length: 45 }, (_, i) => `alpha-row-${i + 1}: port=7101 token=SAFE_VAL_${i}`).join("\n");
  const LONG_OUT_2 = Array.from({ length: 45 }, (_, i) => `beta-row-${i + 1}: port=7202 token=SAFE_VAL_${i}`).join("\n");

  async function buildLedgerSession(opts: {
    maxSpanChars?: number;
    complete: (sys: string, user: string) => Promise<{ text: string; usage: UsageSummary; attempts?: number }>;
    onExtraction: (record: LedgerExtractionRecord) => void;
    providerResponses: Array<ReturnType<typeof fauxAssistantMessage> | ((ctx: unknown) => ReturnType<typeof fauxAssistantMessage>)>;
  }) {
    const plan = { enabled: true, keepRecentTokens: 180, reserveTokens: 1_000 };
    const fakeBash: ToolDefinition = {
      name: "bash",
      label: "bash",
      description: "Deterministic tool",
      parameters: Type.Object({ command: Type.String() }),
      async execute(_id, params) {
        const cmd = (params as { command: string }).command;
        const text = cmd.includes("beta") ? LONG_OUT_2 : LONG_OUT_1;
        return { content: [{ type: "text", text }], details: {} };
      },
    };
    const provider = fauxProvider({ provider: `carry-test-${crypto.randomUUID()}` });
    provider.setResponses(opts.providerResponses as never);

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });

    const settingsManager = SettingsManager.inMemory({ compaction: plan, retry: { enabled: false } });
    const ledgerExt = createLedgerExtension({
      version: 2,
      projectRoot: process.cwd(),
      ...(opts.maxSpanChars !== undefined ? { resolveMaxSpanChars: () => opts.maxSpanChars } : {}),
      complete: (sys, user) => opts.complete(sys, user),
      onExtraction: opts.onExtraction,
    });
    const resourceLoader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: process.cwd(),
      settingsManager,
      noExtensions: true,
      extensionFactories: [ledgerExt],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: "Test prompt.",
    });
    await resourceLoader.reload();

    const extTools = resourceLoader.getExtensions().extensions.flatMap((e) => Array.from(e.tools.keys()));
    const { session } = await createAgentSession({
      cwd: process.cwd(),
      model: provider.getModel(),
      thinkingLevel: "off",
      modelRuntime,
      resourceLoader,
      noTools: "builtin",
      tools: [...new Set(["bash", ...extTools])],
      customTools: [fakeBash],
      sessionManager: SessionManager.inMemory(process.cwd()),
      settingsManager,
    });
    return { session, provider };
  }

  it("carries over a transiently failed compaction span into the next extraction, recovers both observations + O-index descriptions without duplicates, and reports telemetry", async () => {
    const records: LedgerExtractionRecord[] = [];
    const seenInputs: string[] = [];
    let callNum = 0;

    const { session } = await buildLedgerSession({
      complete: async (_sys, user) => {
        callNum += 1;
        seenInputs.push(user);
        if (callNum === 1) {
          throw new MemoryRunnerError(
            "Memory model call failed: Codex error: Our servers are currently overloaded. Please try again later.",
            { ...STUB_USAGE, modelCalls: 3 },
            { stopReason: "error", providerErrorMessage: "Codex error: Our servers are currently overloaded. Please try again later.", attempts: 3 },
          );
        }
        return {
          text: JSON.stringify({
            observations: [
              { kind: "env", claim: "Alpha shard uses port 7101.", anchors: [{ type: "command", value: "alpha" }], durability: "workspace" },
              { kind: "env", claim: "Beta shard uses port 7202.", anchors: [{ type: "command", value: "beta" }], durability: "workspace" },
            ],
            output_descriptions: {
              O01: "Alpha shard metrics on port 7101.",
              O02: "Beta shard metrics on port 7202.",
            },
          }),
          usage: { ...STUB_USAGE, modelCalls: 2 },
          attempts: 2,
        };
      },
      onExtraction: (r) => records.push(r),
      providerResponses: [
        fauxAssistantMessage(fauxToolCall("bash", { command: "alpha" }, { id: "tc-alpha" })),
        fauxAssistantMessage("Alpha done."),
        fauxAssistantMessage(`Filler 1. ${"pad ".repeat(70)}`),
        fauxAssistantMessage("## Goal\nCompaction 1 summary."),
        fauxAssistantMessage(fauxToolCall("bash", { command: "beta" }, { id: "tc-beta" })),
        fauxAssistantMessage("Beta done."),
        fauxAssistantMessage(`Filler 2. ${"pad ".repeat(70)}`),
        fauxAssistantMessage("## Goal\nCompaction 2 summary."),
        fauxAssistantMessage("Final reply."),
      ],
    });

    try {
      await session.prompt("Run alpha.");
      await session.prompt(`Continue alpha. ${"pad ".repeat(90)}`);
      await session.compact();

      await session.prompt("Run beta.");
      await session.prompt(`Continue beta. ${"pad ".repeat(90)}`);
      await session.compact();

      await session.prompt("Done.");
    } finally {
      session.dispose();
    }

    expect(records).toHaveLength(2);
    // Compaction 1: failed transiently after 3 attempts (2 retries), carried over 1 span.
    expect(records[0]!.error).toContain("overloaded");
    expect(records[0]!.extractionRetries).toBe(2);
    expect(records[0]!.spansCarriedOver).toBe(1);
    expect(records[0]!.spansLost ?? 0).toBe(0);

    // Compaction 2: received both spans clearly delimited, recovered carried span, 1 retry used.
    expect(seenInputs[1]).toContain("--- Earlier span (carried over after prior extraction failure) ---");
    expect(seenInputs[1]).toContain("alpha-row-1");
    expect(seenInputs[1]).toContain("--- Current span ---");
    expect(seenInputs[1]).toContain("beta-row-1");

    expect(records[1]!.error).toBeUndefined();
    expect(records[1]!.extractionRetries).toBe(1);
    expect(records[1]!.spansRecoveredViaCarryOver).toBe(1);
    expect(records[1]!.spansLost ?? 0).toBe(0);
    expect(records[1]!.entriesAdded).toBe(2);
    expect(records[1]!.renderedLedger).toContain("[L01] Alpha shard uses port 7101.");
    expect(records[1]!.renderedLedger).toContain("[L02] Beta shard uses port 7202.");
    // Both O01 and O02 appear exactly once with recovered descriptions (no duplicates or dangling ids).
    expect(records[1]!.renderedLedger.match(/\[O01\]/g)).toHaveLength(1);
    expect(records[1]!.renderedLedger.match(/\[O02\]/g)).toHaveLength(1);
    expect(records[1]!.renderedLedger).toContain("Alpha shard metrics on port 7101.");
    expect(records[1]!.renderedLedger).toContain("Beta shard metrics on port 7202.");

    // Verify telemetry aggregator surfaces all four new counters.
    const telemetry = computeTrialTelemetry({
      usage: { ...EMPTY_USAGE },
      compactionUsage: { ...EMPTY_USAGE },
      armUsage: { ...EMPTY_USAGE },
      armStats: records.map((r, idx) => ({
        stepIndex: idx + 1,
        source: "ledger_extraction",
        usage: r.usage,
        stats: { ...r },
      })),
    });
    expect(telemetry.ledger.extractionRetries).toBe(3);
    expect(telemetry.ledger.spansCarriedOver).toBe(1);
    expect(telemetry.ledger.spansRecoveredViaCarryOver).toBe(1);
    expect(telemetry.ledger.spansLost).toBe(0);
  });

  it("drops the oldest carried span and counts it as lost when combined input exceeds maxSpanChars", async () => {
    const records: LedgerExtractionRecord[] = [];
    const seenInputs: string[] = [];
    let callNum = 0;

    // Small cap so a single span fits, but two spans + delimiters exceed maxSpanChars.
    const maxSpanChars = 420;
    const { session } = await buildLedgerSession({
      maxSpanChars,
      complete: async (_sys, user) => {
        callNum += 1;
        seenInputs.push(user);
        if (callNum === 1) {
          throw new Error("503 Service unavailable");
        }
        return { text: JSON.stringify({ observations: [] }), usage: { ...STUB_USAGE }, attempts: 1 };
      },
      onExtraction: (r) => records.push(r),
      providerResponses: [
        fauxAssistantMessage(`First span marker SPAN_ONE_UNIQUE ${"a".repeat(160)}`),
        fauxAssistantMessage(`Filler 1. ${"pad ".repeat(70)}`),
        fauxAssistantMessage("## Goal\nSummary 1."),
        fauxAssistantMessage(`Second span marker SPAN_TWO_UNIQUE ${"b".repeat(160)}`),
        fauxAssistantMessage(`Filler 2. ${"pad ".repeat(70)}`),
        fauxAssistantMessage("## Goal\nSummary 2."),
        fauxAssistantMessage("## Goal\nSummary 2 prefix."),
        fauxAssistantMessage("Final."),
      ],
    });

    try {
      await session.prompt(`Prompt one ${"x".repeat(120)}`);
      await session.prompt(`Continue one ${"pad ".repeat(90)}`);
      await session.compact();

      await session.prompt(`Prompt two ${"y".repeat(120)}`);
      await session.prompt(`Continue two ${"pad ".repeat(90)}`);
      await session.compact();
    } finally {
      session.dispose();
    }

    expect(records).toHaveLength(2);
    expect(records[0]!.spansCarriedOver).toBe(1);
    expect(records[1]!.spansLost).toBe(1);
    expect(records[1]!.spansRecoveredViaCarryOver ?? 0).toBe(0);
    // The discarded-span body sent on call 2 respects maxSpanChars and dropped SPAN_ONE_UNIQUE.
    const discardedPart = seenInputs[1]!.split("<discarded-span>\n")[1]!.split("\n</discarded-span>")[0]!;
    expect(discardedPart.length).toBeLessThanOrEqual(maxSpanChars);
    expect(discardedPart).not.toContain("SPAN_ONE_UNIQUE");
  });

  it("does NOT carry over on parse failure (malformed JSON) and clears carry-over on session_tree and session_shutdown", async () => {
    const records: LedgerExtractionRecord[] = [];
    const seenInputs: string[] = [];
    let callNum = 0;

    // Directly test with mock Pi ExtensionAPI to exercise parse failure, session_tree, and session_shutdown resets cleanly.
    const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
    const mockPi = {
      on(event: string, fn: (...args: unknown[]) => unknown) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerTool() {},
      appendEntry() {},
    };

    const ext = createLedgerExtension({
      version: 2,
      complete: async (_sys, user) => {
        callNum += 1;
        seenInputs.push(user);
        if (callNum === 1) return { text: "{not valid json", usage: { ...STUB_USAGE }, attempts: 1 };
        if (callNum === 2) throw new Error("503 Service unavailable");
        if (callNum === 3) throw new Error("503 Service unavailable");
        return { text: JSON.stringify({ observations: [] }), usage: { ...STUB_USAGE }, attempts: 1 };
      },
      onExtraction: (r) => records.push(r),
    });
    ext(mockPi as never);

    const emit = async (name: string, event: unknown, ctx: unknown) => {
      for (const fn of handlers.get(name) ?? []) {
        await fn(event, ctx);
      }
    };
    const mockCtx = {
      sessionManager: { getBranch: () => [], getEntries: () => [], getHeader: () => null },
      model: { contextWindow: 32_000 },
    };
    const makeCompactEvent = (marker: string) => ({
      reason: "threshold",
      signal: new AbortController().signal,
      branchEntries: [],
      preparation: {
        firstKeptEntryId: undefined,
        messagesToSummarize: [{ role: "user", content: [{ type: "text", text: marker }], timestamp: Date.now() }],
        turnPrefixMessages: [],
        fileOps: { read: [], written: [], edited: [] },
      },
    });

    // 1. Parse failure -> NOT carried over into call 2.
    await emit("session_before_compact", makeCompactEvent("PARSE_FAIL_MARKER"), mockCtx);
    expect(records[0]!.error).toBe("malformed_extraction_json");
    expect(records[0]!.spansCarriedOver ?? 0).toBe(0);

    // 2. Call 2 fails transiently (should NOT contain PARSE_FAIL_MARKER), gets carried over.
    await emit("session_before_compact", makeCompactEvent("TREE_RESET_MARKER"), mockCtx);
    expect(seenInputs[1]).not.toContain("PARSE_FAIL_MARKER");
    expect(records[1]!.spansCarriedOver).toBe(1);

    // 3. session_tree clears carried spans -> call 3 must NOT contain TREE_RESET_MARKER.
    await emit("session_tree", {}, mockCtx);
    await emit("session_before_compact", makeCompactEvent("SHUTDOWN_RESET_MARKER"), mockCtx);
    expect(seenInputs[2]).not.toContain("TREE_RESET_MARKER");
    expect(records[2]!.spansCarriedOver).toBe(1);

    // 4. session_shutdown clears carried spans even when incremental=false -> call 4 must NOT contain SHUTDOWN_RESET_MARKER.
    await emit("session_shutdown", {}, mockCtx);
    await emit("session_before_compact", makeCompactEvent("FINAL_CLEAN_MARKER"), mockCtx);
    expect(seenInputs[3]).not.toContain("SHUTDOWN_RESET_MARKER");
    expect(seenInputs[3]).toContain("FINAL_CLEAN_MARKER");
    expect(records[3]!.spansRecoveredViaCarryOver ?? 0).toBe(0);
  });
});

describe("Product session factory, runtime retry settings, and abort during retry backoff", () => {
  it("enables retry by default in createPiRunSessionFactory and stops a pending retry promptly on RunManager timeout", async () => {
    const cwd = await makeTempDir("factory-retry-");
    // 1. Retries transient error automatically and succeeds when retry is enabled.
    const okHarness = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Codex error: Our servers are currently overloaded. Please try again later.",
      }),
      fauxAssistantMessage(
        fauxToolCall(
          "submit_run_result",
          { status: "completed", summary: "recovered-after-retry", evidence: [], validation: [], workingNotes: [] },
          { id: "submit-1" },
        ),
      ),
    ]);
    const okManager = new RunManager({
      bindings: new ModelBindingRegistry([
        { role: "research", provider: okHarness.model.provider, modelId: okHarness.model.id, thinkingLevel: "off" },
      ]),
      createSession: createPiRunSessionFactory({
        modelRuntime: okHarness.modelRuntime,
        cwd,
        retry: { baseDelayMs: 1 },
      }),
    });
    const okRes = await okManager.run({
      role: "research",
      task: "inspect",
      projectId: "p1",
      taskId: "t1",
      maxAttempts: 1,
    });
    expect(okRes).toMatchObject({ status: "completed", summary: "recovered-after-retry" });
    expect(okHarness.provider.state.callCount).toBe(2);

    // 2. Pending retry with huge baseDelayMs (60_000ms) is stopped promptly by RunManager timeout (80ms).
    const slowRetryHarness = await makeFauxRuntime([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Codex error: Our servers are currently overloaded. Please try again later.",
      }),
      fauxAssistantMessage("should never be reached"),
    ]);
    const abortManager = new RunManager({
      bindings: new ModelBindingRegistry([
        {
          role: "research",
          provider: slowRetryHarness.model.provider,
          modelId: slowRetryHarness.model.id,
          thinkingLevel: "off",
        },
      ]),
      createSession: createPiRunSessionFactory({
        modelRuntime: slowRetryHarness.modelRuntime,
        cwd,
        retry: { enabled: true, maxRetries: 4, baseDelayMs: 60_000 },
      }),
    });
    const started = Date.now();
    const timedOut = await abortManager.run({
      role: "research",
      task: "inspect",
      projectId: "p1",
      taskId: "t2",
      timeoutMs: 80,
      maxAttempts: 1,
    });
    expect(timedOut).toMatchObject({ status: "terminated", reason: "timed_out" });
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(slowRetryHarness.provider.state.callCount).toBe(1);
  });

  it("applies default retry settings and runtime override in createProductRuntime and product stress factory", async () => {
    const home = await makeTempDir("runtime-retry-");
    const paths = resolveProductPaths(
      {
        HOME: home,
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
      },
      "linux",
    );
    const { modelRuntime, model } = await makeFauxRuntime([fauxAssistantMessage("ok")]);

    const defaultRuntime = await createProductRuntime({
      cwd: home,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
    });
    try {
      expect(defaultRuntime.session.settingsManager.getRetrySettings()).toEqual(DEFAULT_SESSION_RETRY);
    } finally {
      await defaultRuntime.dispose();
    }

    const customRuntime = await createProductRuntime({
      cwd: home,
      paths,
      persistent: false,
      safetyMode: "guarded",
      modelRuntime,
      model: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      retry: { enabled: true, maxRetries: 6, baseDelayMs: 3_500 },
    });
    try {
      expect(customRuntime.session.settingsManager.getRetrySettings()).toEqual({
        enabled: true,
        maxRetries: 6,
        baseDelayMs: 3_500,
      });
    } finally {
      await customRuntime.dispose();
    }

    // Product stress session factory defaults to { enabled: true, maxRetries: 5, baseDelayMs: 4000 }.
    let capturedRetry: unknown;
    const prodFactory = createProductStressSessionFactory({
      modelRuntime,
      binding: { provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      safetyMode: "guarded",
      persistent: false,
      onSessionCreated: ({ runtime }) => {
        capturedRetry = runtime.session.settingsManager.getRetrySettings();
      },
    });
    const probe = await prodFactory({
      workspace: home,
      systemPrompt: "",
      plan: { enabled: false },
      arm: PROD_BASELINE_ARM,
    });
    await probe.dispose();
    expect(capturedRetry).toEqual({ enabled: true, maxRetries: 5, baseDelayMs: 4_000 });
  });

  it("M4 regression (Review 6a Repro 9): aborts in-flight Pi compaction retry backoff promptly on RunManager timeout", async () => {
    const cwd = await makeTempDir("m4-abort-compaction-");
    let compactCalls = 0;
    let step = 0;
    const provider = fauxProvider({
      provider: `m4-repro9-${crypto.randomUUID()}`,
      models: [
        {
          id: "tiny-delegated",
          name: "Tiny Delegated",
          reasoning: false,
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 30_000,
          maxTokens: 4_096,
        },
      ],
    });
    const bigPad = "x".repeat(30_000);
    provider.setResponses(
      Array.from({ length: 15 }, () => (ctx: { systemPrompt?: string }) => {
        const sys = ctx.systemPrompt ?? "";
        if (sys.includes("summariz")) {
          compactCalls += 1;
          if (compactCalls === 1) {
            return fauxAssistantMessage("", {
              stopReason: "error",
              errorMessage: "503 Service unavailable",
            });
          }
          return fauxAssistantMessage("## Goal\nCompacted after retry.");
        }
        step += 1;
        if (step <= 4) {
          return fauxAssistantMessage([
            { type: "text", text: `Thinking ${bigPad}` },
            fauxToolCall("list_directory", { path: "." }, { id: `tc-${step}` }),
          ]);
        }
        return {
          ...fauxAssistantMessage(`Done exploring ${bigPad}`),
          usage: {
            input: 25_000,
            output: 500,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 25_500,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
        };
      }) as never,
    );

    const modelRuntime = await createHermeticModelRuntime();
    modelRuntime.registerNativeProvider(provider.provider);
    await modelRuntime.refresh({ allowNetwork: false });
    const model = provider.getModel();

    const manager = new RunManager({
      bindings: new ModelBindingRegistry([
        { role: "research", provider: model.provider, modelId: model.id, thinkingLevel: "off" },
      ]),
      createSession: createPiRunSessionFactory({
        modelRuntime,
        cwd,
        safetyMode: "guarded",
        retry: { enabled: true, maxRetries: 1, baseDelayMs: 1_200 },
      }),
    });

    const t0 = Date.now();
    const result = await manager.run({
      role: "research",
      task: `inspect ${bigPad} ${bigPad} ${bigPad}`,
      projectId: "p1",
      taskId: "t1",
      timeoutMs: 250,
      maxAttempts: 1,
    });
    const elapsed = Date.now() - t0;

    expect(result).toMatchObject({ status: "terminated", reason: "timed_out" });
    expect(compactCalls).toBe(1);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("M4 delegated retry budget: defaults delegated sessions to maxRetries=2 (main keeps 4) and maps runtime retry overrides cleanly", async () => {
    expect(DEFAULT_SESSION_RETRY).toEqual({ enabled: true, maxRetries: 4, baseDelayMs: 2_000 });
    expect(DEFAULT_DELEGATED_SESSION_RETRY).toEqual({ enabled: true, maxRetries: 2, baseDelayMs: 2_000 });

    expect(resolveRuntimeRetrySettings()).toEqual({
      main: { enabled: true, maxRetries: 4, baseDelayMs: 2_000 },
      delegated: { enabled: true, maxRetries: 2, baseDelayMs: 2_000 },
    });
    expect(resolveRuntimeRetrySettings({ enabled: false })).toEqual({
      main: { enabled: false, maxRetries: 4, baseDelayMs: 2_000 },
      delegated: { enabled: false, maxRetries: 2, baseDelayMs: 2_000 },
    });
    expect(resolveRuntimeRetrySettings({ maxRetries: 1, baseDelayMs: 500 })).toEqual({
      main: { enabled: true, maxRetries: 1, baseDelayMs: 500 },
      delegated: { enabled: true, maxRetries: 1, baseDelayMs: 500 },
    });
    expect(resolveRuntimeRetrySettings({ maxRetries: 6, baseDelayMs: 3_500 })).toEqual({
      main: { enabled: true, maxRetries: 6, baseDelayMs: 3_500 },
      delegated: { enabled: true, maxRetries: 2, baseDelayMs: 3_500 },
    });
    expect(
      resolveRuntimeRetrySettings({
        maxRetries: 6,
        delegated: { maxRetries: 3, baseDelayMs: 1_000 },
      }),
    ).toEqual({
      main: { enabled: true, maxRetries: 6, baseDelayMs: 2_000 },
      delegated: { enabled: true, maxRetries: 3, baseDelayMs: 1_000 },
    });

    // End-to-end verification: createPiRunSessionFactory uses maxRetries=2 by default (1 initial + 2 retries = 3 calls).
    const cwd = await makeTempDir("m4-delegated-default-retries-");
    const harness = await makeFauxRuntime([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service unavailable" }),
    ]);
    const manager = new RunManager({
      bindings: new ModelBindingRegistry([
        { role: "research", provider: harness.model.provider, modelId: harness.model.id, thinkingLevel: "off" },
      ]),
      createSession: createPiRunSessionFactory({
        modelRuntime: harness.modelRuntime,
        cwd,
        retry: { baseDelayMs: 1 },
      }),
    });
    const res = await manager.run({
      role: "research",
      task: "inspect",
      projectId: "p1",
      taskId: "t1",
      maxAttempts: 1,
    });
    expect(res).toMatchObject({ status: "terminated", reason: "infrastructure_error" });
    expect(harness.provider.state.callCount).toBe(3);
  });
});

describe("Stress harness transient retry, discarded spend accounting, preflight retry, and CLI dry-run", () => {
  const inventory = PROBE_VARIANTS.find((v) => v.id === "inventory")!;

  function makeCostedProbeFactory(
    behaviorForCall: (callIndex: number) => { error?: string; cost: number; text?: string },
  ): { factory: ProbeSessionFactory; calls: number[] } {
    let callIndex = 0;
    const calls: number[] = [];
    const factory: ProbeSessionFactory = async () => {
      const myCall = ++callIndex;
      calls.push(myCall);
      const behavior = behaviorForCall(myCall);
      const listeners: Array<(event: ProbeSessionEvent) => void> = [];
      let emitted = false;
      const session: ProbeSession = {
        subscribe: (listener) => void listeners.push(listener),
        abort: async () => {},
        dispose: async () => {},
        async prompt() {
          if (behavior.error) {
            for (const listener of listeners) {
              listener({
                type: "assistant",
                contextTokens: 500,
                usage: { ...EMPTY_USAGE, cost: behavior.cost, modelCalls: 1 },
                stopReason: "error",
                errorMessage: behavior.error,
                text: "",
              });
            }
            return;
          }
          // Charge cost once on first prompt of the trial so final cost is exact.
          const stepCost = emitted ? 0 : behavior.cost;
          emitted = true;
          for (const listener of listeners) {
            listener({
              type: "assistant",
              contextTokens: 500,
              usage: { ...EMPTY_USAGE, cost: stepCost, modelCalls: 1 },
              stopReason: "stop",
              text: behavior.text ?? "ok",
            });
          }
        },
      };
      return session;
    };
    return { factory, calls };
  }

  it("reruns transient trials with injected sleep, records only the final attempt, sums discarded cost, and does not rerun quota or other errors", async () => {
    const scratchRoot = await makeTempDir("stress-transient-scratch-");
    const sleeps: number[] = [];
    const recordedTrials: TrialResult[] = [];
    const progress: string[] = [];

    // Trial 1 fails transiently twice (cost 0.10 + 0.15) then succeeds on attempt 3 (cost 0.25).
    const { factory, calls } = makeCostedProbeFactory((call) => {
      if (call === 1) {
        return { error: "Codex error: Our servers are currently overloaded. Please try again later.", cost: 0.10 };
      }
      if (call === 2) {
        return { error: "503 Service unavailable", cost: 0.15 };
      }
      return { text: "ok", cost: 0.25 };
    });

    const report = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 2,
      transientWaitMs: 300_000,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: factory,
      onProgress: (msg) => progress.push(msg),
      onTrial: (trial) => {
        recordedTrials.push(trial);
      },
    });

    expect(calls).toEqual([1, 2, 3]);
    expect(sleeps).toEqual([300_000, 300_000]);
    expect(recordedTrials).toHaveLength(1);
    expect(recordedTrials[0]!.status).toBe("completed");
    expect(report.trials).toHaveLength(1);
    expect(report.trials[0]!.usage.cost).toBeCloseTo(0.25, 6);
    expect(report.discardedAttempts).toBeDefined();
    expect(report.discardedAttempts!.count).toBe(2);
    expect(report.discardedAttempts!.cost).toBeCloseTo(0.25, 6);
    expect(report.discardedAttempts!.usage.modelCalls).toBe(2);
    expect(progress.some((m) => m.includes("transient provider error"))).toBe(true);
    expect(renderStressMarkdown(report)).toContain("Discarded transient retry attempts: 2 attempt(s)");

    // Ordinary 'other' error is NOT retried.
    const otherSleeps: number[] = [];
    const otherHarness = makeCostedProbeFactory(() => ({ error: "400 Bad Request", cost: 0.05 }));
    const otherReport = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 2,
      transientWaitMs: 300_000,
      sleep: async (ms) => void otherSleeps.push(ms),
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: otherHarness.factory,
    });
    expect(otherHarness.calls).toEqual([1]);
    expect(otherSleeps).toEqual([]);
    expect(otherReport.trials[0]!.errorKind).toBe("other");
    expect(otherReport.discardedAttempts).toBeUndefined();

    // Quota error is NOT retried and still triggers fail-fast abort.
    const quotaSleeps: number[] = [];
    const quotaHarness = makeCostedProbeFactory(() => ({
      error: "Codex error: The usage limit has been reached",
      cost: 0.02,
    }));
    const quotaReport = await runCompactionStress({
      variants: [inventory],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 2,
      transientWaitMs: 300_000,
      sleep: async (ms) => void quotaSleeps.push(ms),
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: quotaHarness.factory,
    });
    expect(quotaHarness.calls).toEqual([1]);
    expect(quotaSleeps).toEqual([]);
    expect(quotaReport.trials[0]!.errorKind).toBe("quota");
    expect(quotaReport.aborted?.reason).toBe("quota");
    expect(quotaReport.discardedAttempts).toBeUndefined();
  });

  it("retries preflight up to 3 times on transient errors and fails fast on quota/other", async () => {
    const cwd = await makeTempDir("preflight-retry-");
    const { modelRuntime, binding } = await makeFauxRuntime([]);

    const sleeps: number[] = [];
    let calls = 0;
    await preflightProviderBindingWithRetry({
      modelRuntime,
      binding,
      cwd,
      maxRetries: 3,
      waitMs: 12_000,
      sleep: async (ms) => void sleeps.push(ms),
      preflight: async () => {
        calls += 1;
        if (calls <= 2) {
          throw new Error("Codex error: Our servers are currently overloaded. Please try again later.");
        }
      },
    });
    expect(calls).toBe(3);
    expect(sleeps).toEqual([12_000, 12_000]);

    // Exhausts after 3 retries (4 total attempts).
    const exhaustSleeps: number[] = [];
    let exhaustCalls = 0;
    await expect(
      preflightProviderBindingWithRetry({
        modelRuntime,
        binding,
        cwd,
        maxRetries: 3,
        waitMs: 5_000,
        sleep: async (ms) => void exhaustSleeps.push(ms),
        preflight: async () => {
          exhaustCalls += 1;
          throw new Error("503 Service unavailable");
        },
      }),
    ).rejects.toThrow(/503 Service unavailable/);
    expect(exhaustCalls).toBe(4);
    expect(exhaustSleeps).toEqual([5_000, 5_000, 5_000]);

    // Does NOT retry quota errors.
    const quotaSleeps: number[] = [];
    let quotaCalls = 0;
    await expect(
      preflightProviderBindingWithRetry({
        modelRuntime,
        binding,
        cwd,
        maxRetries: 3,
        waitMs: 5_000,
        sleep: async (ms) => void quotaSleeps.push(ms),
        preflight: async () => {
          quotaCalls += 1;
          throw new Error("Codex error: The usage limit has been reached");
        },
      }),
    ).rejects.toThrow(/usage limit/);
    expect(quotaCalls).toBe(1);
    expect(quotaSleeps).toEqual([]);
  });

  it("aborts runCompactionStress on transient error by default (transientRetries=0) and after exhausting retries when transientRetries > 0", async () => {
    const scratchRoot = await makeTempDir("stress-transient-abort-");
    const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;

    // 1. Default transientRetries=0: trial 1 succeeds, trial 2 hits transient error -> aborts, trials 3 & 4 never run.
    const defaultSleeps: number[] = [];
    const defaultHarness = makeCostedProbeFactory((call) =>
      call === 2
        ? { error: "Codex error: Our servers are currently overloaded. Please try again later.", cost: 0.04 }
        : { text: "ok", cost: 0.02 },
    );
    const defaultReport = await runCompactionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientWaitMs: 300_000,
      sleep: async (ms) => void defaultSleeps.push(ms),
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: defaultHarness.factory,
    });
    expect(defaultHarness.calls).toEqual([1, 2]);
    expect(defaultSleeps).toEqual([]);
    expect(defaultReport.discardedAttempts).toBeUndefined();
    expect(defaultReport.trials).toHaveLength(2);
    const erroredDefault = defaultReport.trials.find((t) => t.status === "error")!;
    expect(erroredDefault.errorKind).toBe("transient");
    expect(defaultReport.aborted).toBeDefined();
    expect(defaultReport.aborted!.reason).toBe("transient");
    expect(defaultReport.aborted!.trialId).toBe(erroredDefault.id);
    expect(defaultReport.aborted!.errorMessage).toContain("overloaded");
    expect(defaultReport.aborted!.notRunTrialIds).toHaveLength(2);
    expect(renderStressMarkdown(defaultReport)).toContain("Stopped early (transient)");

    // 2. transientRetries=2: retries twice, then aborts once retries are exhausted without running trial 2.
    const exhaustSleeps: number[] = [];
    const exhaustHarness = makeCostedProbeFactory(() => ({
      error: "503 Service unavailable",
      cost: 0.03,
    }));
    const exhaustReport = await runCompactionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 1,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      transientRetries: 2,
      transientWaitMs: 60_000,
      sleep: async (ms) => void exhaustSleeps.push(ms),
      arms: [{ name: "baseline" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: exhaustHarness.factory,
    });
    expect(exhaustHarness.calls).toEqual([1, 2, 3]);
    expect(exhaustSleeps).toEqual([60_000, 60_000]);
    expect(exhaustReport.discardedAttempts?.count).toBe(2);
    expect(exhaustReport.trials).toHaveLength(1);
    expect(exhaustReport.aborted?.reason).toBe("transient");
    expect(exhaustReport.aborted?.notRunTrialIds).toHaveLength(1);

    // 3. Preflight with maxRetries=0 fails immediately on transient error without sleeping.
    const cwd = await makeTempDir("preflight-zero-retry-");
    const { modelRuntime, binding } = await makeFauxRuntime([]);
    const preflightSleeps: number[] = [];
    let preflightCalls = 0;
    await expect(
      preflightProviderBindingWithRetry({
        modelRuntime,
        binding,
        cwd,
        maxRetries: 0,
        waitMs: 5_000,
        sleep: async (ms) => void preflightSleeps.push(ms),
        preflight: async () => {
          preflightCalls += 1;
          throw new Error("503 Service unavailable");
        },
      }),
    ).rejects.toThrow(/503 Service unavailable/);
    expect(preflightCalls).toBe(1);
    expect(preflightSleeps).toEqual([]);
  });

  it("aborts runCrossSessionStress on transient provider error the same way as quota errors", async () => {
    const scratchRoot = await makeTempDir("xs-transient-abort-");
    const billing = PROBE_VARIANTS.find((v) => v.id === "billing")!;

    // Each cross-session trial calls createSession twice (session 1 and session 2).
    // Trial 1 completes (#1, #2). Trial 2 hits transient 503 on session 1 (#3). Trials 3 & 4 must never run.
    const { factory, calls } = makeCostedProbeFactory((call) =>
      call === 3
        ? { error: "503 Service unavailable", cost: 0.01 }
        : { text: "ok", cost: 0.01 },
    );

    const report = await runCrossSessionStress({
      variants: [inventory, billing],
      budgets: ["unbounded"],
      trialsPerCell: 2,
      contextWindow: 128_000,
      keepRecentTokens: 4_000,
      concurrency: 1,
      arms: [{ name: "xs-off" }],
      modelId: "faux/test",
      scratchRoot,
      createSession: factory,
    });

    expect(calls).toEqual([1, 2, 3]);
    expect(report.trials).toHaveLength(2);
    const errored = report.trials.find((t) => t.status === "error")!;
    expect(errored.errorKind).toBe("transient");
    expect(report.aborted).toBeDefined();
    expect(report.aborted!.reason).toBe("transient");
    expect(report.aborted!.trialId).toBe(errored.id);
    expect(report.aborted!.errorMessage).toContain("503 Service unavailable");
    expect(report.aborted!.notRunTrialIds).toHaveLength(2);
    expect(renderCrossSessionMarkdown(report)).toContain("Stopped early (transient)");
    expect(renderCrossSessionMarkdown(report)).toContain("2 trial(s) not run");
  });

  it("exposes effective defaults and --transient-retries/--transient-wait-s in stress script dry-run plans", async () => {
    const [{ stdout: defaultCompaction }, { stdout: customCompaction }, { stdout: defaultCrossSession }] =
      await Promise.all([
        execFileAsync(
          process.execPath,
          [
            "scripts/compaction-stress.mjs",
            "--runtime",
            "product",
            "--arm",
            "prod-baseline",
            "--budgets",
            "unbounded",
            "--variants",
            "inventory",
          ],
          { cwd: process.cwd() },
        ),
        execFileAsync(
          process.execPath,
          [
            "scripts/compaction-stress.mjs",
            "--runtime",
            "product",
            "--arm",
            "prod-baseline",
            "--budgets",
            "unbounded",
            "--variants",
            "inventory",
            "--transient-retries",
            "4",
            "--transient-wait-s",
            "120",
          ],
          { cwd: process.cwd() },
        ),
        execFileAsync(
          process.execPath,
          [
            "scripts/cross-session-stress.mjs",
            "--arm",
            "xs-off",
            "--variants",
            "inventory",
          ],
          { cwd: process.cwd() },
        ),
      ]);

    expect(defaultCompaction).toContain("openai-codex/gpt-6-luna");
    expect(defaultCompaction).toContain("concurrency=1");
    expect(defaultCompaction).toContain("--transient-retries=0");
    expect(defaultCompaction).toContain("preflight retries=0");
    expect(defaultCompaction).toContain("Nothing was run.");

    expect(customCompaction).toContain("--transient-retries=4");
    expect(customCompaction).toContain("--transient-wait-s=120");
    expect(customCompaction).toContain("preflight retries=4");
    expect(customCompaction).toContain("Nothing was run.");

    expect(defaultCrossSession).toContain("openai-codex/gpt-6-luna");
    expect(defaultCrossSession).toContain("concurrency=1");
    expect(defaultCrossSession).toContain("fail-fast on provider quota or transient errors");
    expect(defaultCrossSession).toContain("Nothing was run.");
  }, 30_000);
});
