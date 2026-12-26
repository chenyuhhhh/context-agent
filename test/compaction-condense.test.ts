import {
  contentText,
  fauxAssistantMessage,
  fauxToolCall,
  type Context,
  type TextContent,
  type ToolResultMessage,
} from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import {
  createCondenseExtension,
  type CompactionCondenseRecord,
} from "../src/context-engine/compaction/condense-extension.js";
import {
  chunkToolOutput,
  condenseMessages,
  condenseToolResult,
  DEFAULT_CONDENSE_OPTIONS,
  extractSignalLines,
  isEphemeralToolResult,
  isSignalLine,
  STOCK_TOOL_RESULT_MAX_CHARS,
  type CompactionMessage,
} from "../src/context-engine/compaction/observation-condenser.js";
import {
  BASELINE_ARM,
  CONDENSE_ARM,
  DEFAULT_ARM_EXTENSIONS,
  resolveArmExtensions,
  SIEVE_ARM,
} from "../src/evaluation/compaction-stress-pi.js";
import { createFakeSession } from "../src/testing/fake-session.js";

function makeToolResult(
  text: string,
  overrides: Partial<ToolResultMessage> = {},
): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "bash",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

function fillerLines(count: number, prefix = "row"): string {
  return Array.from({ length: count }, (_, idx) => `${prefix}-${String(idx).padStart(4, "0")} status=ok elapsed=12ms payload=neutral-item-${idx}`).join("\n");
}

function promptTextFromContext(context: Context): string {
  const first = context.messages[0];
  if (!first) return "";
  if (typeof first.content === "string") return first.content;
  return first.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("");
}

describe("observation-condenser unit tests", () => {
  it("passes short tool results and non-tool messages through byte-identical without mutation", () => {
    const userMsg: CompactionMessage = {
      role: "user",
      content: "Please check the build.",
      timestamp: 1,
    };
    const assistantMsg: CompactionMessage = {
      role: "assistant",
      content: [{ type: "text", text: "Running check." }],
      api: "openai-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 2,
    };
    const exactLimitText = "x".repeat(STOCK_TOOL_RESULT_MAX_CHARS);
    const shortResult = makeToolResult(exactLimitText);
    const input: CompactionMessage[] = [userMsg, assistantMsg, shortResult];

    const { messages, stats } = condenseMessages(input, { mode: "sieve" });
    expect(messages).not.toBe(input);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toBe(userMsg);
    expect(messages[1]).toBe(assistantMsg);
    expect(messages[2]).toBe(shortResult);
    expect(contentText((messages[2] as ToolResultMessage).content, "")).toBe(exactLimitText);
    expect(stats).toEqual({
      toolResultsSeen: 1,
      resultsCondensed: 0,
      resultsUntouched: 1,
      recoverableSkipped: 0,
      charsBefore: 0,
      charsAfter: 0,
      charsElided: 0,
      chunksEmitted: 0,
      signalLinesExtracted: 0,
    });
  });

  it("leaves recoverable read results untouched and condenses ephemeral tools", () => {
    const longText = fillerLines(160);
    expect(longText.length).toBeGreaterThan(9_000);

    const readResult = makeToolResult(longText, { toolName: "read" });
    const bashResult = makeToolResult(longText, { toolName: "bash" });
    const customResult = makeToolResult(longText, { toolName: "run_diagnostics" });

    expect(isEphemeralToolResult(readResult)).toBe(false);
    expect(isEphemeralToolResult(bashResult)).toBe(true);
    expect(isEphemeralToolResult(customResult)).toBe(true);

    const readOut = condenseToolResult(readResult, { mode: "sieve" });
    expect(readOut.condensed).toBe(false);
    expect(readOut.recoverableSkipped).toBe(true);
    expect(readOut.messages).toEqual([readResult]);
    expect(readOut.messages[0]).toBe(readResult);

    const customOut = condenseToolResult(customResult, { mode: "condense" });
    expect(customOut.condensed).toBe(true);
    expect(customOut.messages.length).toBeGreaterThan(1);
    for (const chunk of customOut.messages) {
      expect(contentText(chunk.content, "")).toContain("Tool output (run_diagnostics, part ");
    }
  });

  it("keeps head and tail windows with exact elision arithmetic and respects chunk and total caps", () => {
    // 1. Single-line input (exact character boundaries)
    const headMarker = "HEAD_ANCHOR_111";
    const middleMarker = "MIDDLE_DROPPED_222";
    const tailMarker = "TAIL_ANCHOR_333";
    const singleLine =
      `${headMarker}${"h".repeat(4_000)}${middleMarker}${"m".repeat(4_000)}${tailMarker}`;
    const singleOut = condenseToolResult(makeToolResult(singleLine), { mode: "condense" });

    expect(singleOut.condensed).toBe(true);
    expect(singleOut.charsBefore).toBe(singleLine.length);
    expect(singleOut.charsAfter).toBeLessThanOrEqual(DEFAULT_CONDENSE_OPTIONS.maxCharsPerResult);
    expect(singleOut.messages.length).toBeGreaterThan(1);

    for (const chunk of singleOut.messages) {
      const chunkText = contentText(chunk.content, "");
      expect(chunkText.length).toBeLessThanOrEqual(DEFAULT_CONDENSE_OPTIONS.chunkMaxChars);
      expect(chunkText.length).toBeLessThanOrEqual(STOCK_TOOL_RESULT_MAX_CHARS);
    }

    const strippedBodies = singleOut.messages
      .map((chunk) => contentText(chunk.content, "").replace(/^\[Tool output \([^)]+\)\]\n/, ""))
      .join("");
    expect(strippedBodies).toContain(headMarker);
    expect(strippedBodies).toContain(tailMarker);
    expect(strippedBodies).not.toContain(middleMarker);

    const markerMatch = strippedBodies.match(/\[\.\.\. (\d+) characters elided \.\.\.\]/);
    expect(markerMatch).not.toBeNull();
    const reportedElided = Number(markerMatch![1]);
    expect(reportedElided).toBe(singleOut.charsElided);

    const [headPart, tailPart] = strippedBodies.split(`\n${markerMatch![0]}\n`);
    expect(headPart).toBeDefined();
    expect(tailPart).toBeDefined();
    expect(headPart!.length + reportedElided + tailPart!.length).toBe(singleLine.length);

    // 2. Multi-line input with custom smaller caps
    const multiLine = fillerLines(220);
    const capped = condenseToolResult(makeToolResult(multiLine), {
      mode: "condense",
      headChars: 1_200,
      tailChars: 1_200,
      maxCharsPerResult: 2_600,
      chunkMaxChars: 900,
    });
    expect(capped.charsAfter).toBeLessThanOrEqual(2_600);
    for (const chunk of capped.messages) {
      expect(contentText(chunk.content, "").length).toBeLessThanOrEqual(900);
    }
    const cappedBody = capped.messages
      .map((chunk) => contentText(chunk.content, "").replace(/^\[Tool output \([^)]+\)\]\n/, ""))
      .join("");
    const cappedMatch = cappedBody.match(/\[\.\.\. (\d+) characters elided \.\.\.\]/);
    expect(cappedMatch).not.toBeNull();
    const [capHead, capTail] = cappedBody.split(`\n${cappedMatch![0]}\n`);
    expect(capHead!.length + Number(cappedMatch![1]) + capTail!.length).toBe(multiLine.length);
  });

  it("chunks medium outputs (2001..5500 chars) without eliding when they fit within window and cap", () => {
    const medium = fillerLines(65);
    expect(medium.length).toBeGreaterThan(STOCK_TOOL_RESULT_MAX_CHARS);
    expect(medium.length).toBeLessThan(5_500);

    const out = condenseToolResult(makeToolResult(medium), { mode: "condense" });
    expect(out.condensed).toBe(true);
    expect(out.charsElided).toBe(0);
    expect(out.messages.length).toBeGreaterThan(1);
    for (const chunk of out.messages) {
      expect(contentText(chunk.content, "").length).toBeLessThanOrEqual(DEFAULT_CONDENSE_OPTIONS.chunkMaxChars);
    }
    const rejoined = out.messages
      .map((chunk) => contentText(chunk.content, "").replace(/^\[Tool output \([^)]+\)\]\n/, ""))
      .join("");
    expect(rejoined).toBe(medium);
  });

  it("sieve extracts labelled middle lines with 1 line of context, deduplicates, and stays silent on signal-free middle", () => {
    const quietMiddle = fillerLines(90, "benign");
    const noSignal = extractSignalLines(quietMiddle);
    expect(noSignal.lines).toEqual([]);
    expect(noSignal.section).toBe("");

    // When middle has no signal, sieve and condense produce identical chunks.
    const quietFull = `${fillerLines(70, "head")}\n${quietMiddle}\n${fillerLines(70, "tail")}`;
    const condensedQuiet = condenseToolResult(makeToolResult(quietFull), { mode: "condense" });
    const sievedQuiet = condenseToolResult(makeToolResult(quietFull), { mode: "sieve" });
    expect(sievedQuiet.signalLinesExtracted).toBe(0);
    expect(sievedQuiet.messages.map((m) => contentText(m.content, ""))).toEqual(
      condensedQuiet.messages.map((m) => contentText(m.content, "")),
    );

    // Middle with distinct and repeated signal lines + context.
    const noisyMiddle = [
      "step 01 starting check",
      "step 02 checking profile alpha",
      "WARNING: alpha mode is deprecated; use beta mode instead",
      "step 04 completed profile check",
      "step 05 scanning queue",
      "step 06 scanning queue",
      "step 07 checking profile alpha again",
      "WARNING: alpha mode is deprecated; use beta mode instead",
      "step 09 duplicate follow-up",
      "step 10 checking arguments",
      "missing required option --target-env for deployment",
      "step 12 done checking arguments",
    ].join("\n");

    const extracted = extractSignalLines(noisyMiddle);
    expect(extracted.section).toContain("[Extracted high-signal lines from elided middle]:");
    expect(extracted.lines).toContain("step 02 checking profile alpha");
    expect(extracted.lines).toContain("WARNING: alpha mode is deprecated; use beta mode instead");
    expect(extracted.lines).toContain("step 04 completed profile check");
    expect(extracted.lines).toContain("step 10 checking arguments");
    expect(extracted.lines).toContain("missing required option --target-env for deployment");
    expect(extracted.lines).toContain("step 12 done checking arguments");
    // Repeated warning is de-duplicated (not emitted twice, and its duplicate context is skipped).
    expect(
      extracted.lines.filter((line) => line === "WARNING: alpha mode is deprecated; use beta mode instead"),
    ).toHaveLength(1);
    expect(extracted.lines).not.toContain("step 09 duplicate follow-up");
    expect(extracted.lines).not.toContain("step 05 scanning queue");

    // Signal caps (maxLines and maxChars) are strictly respected.
    const manyWarnings = Array.from(
      { length: 80 },
      (_, idx) => `ERROR: problem number ${idx} failed with detail ${"z".repeat(40)}`,
    ).join("\n");
    const cappedByLines = extractSignalLines(manyWarnings, { maxLines: 10, maxChars: 5_000 });
    expect(cappedByLines.lines.length).toBeLessThanOrEqual(10);
    expect(cappedByLines.section.length).toBeLessThanOrEqual(5_000);

    const cappedByChars = extractSignalLines(manyWarnings, { maxLines: 100, maxChars: 350 });
    expect(cappedByChars.section.length).toBeLessThanOrEqual(350);
    expect(cappedByChars.lines.length).toBeGreaterThan(0);

    // Generic signal patterns match severity, imperatives, and flag+cue, not benign lines.
    expect(isSignalLine("FATAL: connection refused")).toBe(true);
    expect(isSignalLine("Request timed out after 30s")).toBe(true);
    expect(isSignalLine("You must never modify the lockfile directly")).toBe(true);
    expect(isSignalLine("Do not pass legacy options")).toBe(true);
    expect(isSignalLine("Specify --profile when running batch checks")).toBe(true);
    expect(isSignalLine("Processed 42 records in 18ms (ok)")).toBe(false);
    expect(isSignalLine("item-0012 status=ok value=1234")).toBe(false);
  });

  it("never mutates original message objects or content arrays", () => {
    const longText = `${fillerLines(80, "head")}\nERROR: middle failure\n${fillerLines(80, "tail")}`;
    const textBlock: TextContent = { type: "text", text: longText };
    const original = makeToolResult(longText, { content: [textBlock] });
    Object.freeze(textBlock);
    Object.freeze(original.content);
    Object.freeze(original);
    const messages = Object.freeze([original]);

    const result = condenseMessages(messages, { mode: "sieve" });
    expect(result.stats.resultsCondensed).toBe(1);
    expect(result.messages.length).toBeGreaterThan(1);
    expect(contentText(original.content, "")).toBe(longText);
    for (const chunk of result.messages) {
      expect(chunk).not.toBe(original);
    }
  });

  it("chunkToolOutput enforces chunkMaxChars even across multi-digit part counts", () => {
    const text = "a".repeat(2_500);
    const chunks = chunkToolOutput(text, "bash", 120);
    expect(chunks.length).toBeGreaterThan(20);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(120);
    }
    const stripped = chunks.map((chunk) => chunk.replace(/^\[Tool output \([^)]+\)\]\n/, "")).join("");
    expect(stripped).toBe(text);
  });
});

describe("arm registry", () => {
  it("registers baseline, condense, and sieve arms in DEFAULT_ARM_EXTENSIONS", () => {
    expect(DEFAULT_ARM_EXTENSIONS[BASELINE_ARM]).toEqual([]);
    expect(DEFAULT_ARM_EXTENSIONS[CONDENSE_ARM]).toHaveLength(1);
    expect(DEFAULT_ARM_EXTENSIONS[SIEVE_ARM]).toHaveLength(1);
    expect(resolveArmExtensions("condense")).toHaveLength(1);
    expect(resolveArmExtensions("sieve")).toHaveLength(1);
    expect(() => resolveArmExtensions("unknown-arm")).toThrow(/Unknown arm: unknown-arm/);
  });
});

describe("Pi session compaction integration (faux provider)", () => {
  const HEAD_MARKER = "HEAD_FACT_1001";
  const MIDDLE_MARKER = "MIDDLE_SIGNAL_FACT_2002";
  const MIDDLE_CTX_BEFORE = "middle-context-before-2002";
  const MIDDLE_CTX_AFTER = "middle-context-after-2002";
  const TAIL_MARKER = "TAIL_FACT_3003";

  function buildLongToolOutput(): string {
    const head = `${HEAD_MARKER}\n${fillerLines(70, "head")}`;
    const middle = [
      fillerLines(25, "mid-a"),
      MIDDLE_CTX_BEFORE,
      `WARNING: required configuration ${MIDDLE_MARKER} must be preserved`,
      MIDDLE_CTX_AFTER,
      fillerLines(25, "mid-b"),
    ].join("\n");
    const tail = `${fillerLines(70, "tail")}\n${TAIL_MARKER}`;
    const full = `${head}\n${middle}\n${tail}`;
    expect(full.length).toBeGreaterThan(10_000);
    expect(full.indexOf(MIDDLE_MARKER)).toBeGreaterThan(4_000);
    expect(full.length - full.indexOf(MIDDLE_MARKER)).toBeGreaterThan(4_000);
    expect(full.indexOf(TAIL_MARKER)).toBeGreaterThan(full.length - 100);
    return full;
  }

  async function runCompactionScenario(options: {
    toolName: string;
    mode?: "condense" | "sieve";
  }): Promise<{
    summarizationPrompt: string;
    compactionFromHook: boolean | undefined;
    sessionCompactFromExtension: boolean | undefined;
    liveToolResultText: string;
    expectedToolOutput: string;
    condenseRecords: CompactionCondenseRecord[];
  }> {
    const longOutput = buildLongToolOutput();
    const capturedContexts: Context[] = [];
    const condenseRecords: CompactionCondenseRecord[] = [];
    let sessionCompactFromExtension: boolean | undefined;

    const fakeTool: ToolDefinition = {
      name: options.toolName,
      label: options.toolName,
      description: "Deterministic long-output test tool",
      parameters: Type.Object({}),
      async execute() {
        return {
          content: [{ type: "text", text: longOutput }],
          details: {},
        };
      },
    };

    const observerExtension = (pi: Parameters<ReturnType<typeof createCondenseExtension>>[0]) => {
      pi.on("session_compact", (event) => {
        sessionCompactFromExtension = event.fromExtension;
      });
    };

    const extensions = options.mode
      ? [
          createCondenseExtension({
            mode: options.mode,
            onCompaction: (record) => condenseRecords.push(record),
          }),
          observerExtension,
        ]
      : [observerExtension];

    const harness = await createFakeSession(
      [
        fauxAssistantMessage(fauxToolCall(options.toolName, {})),
        fauxAssistantMessage("Captured the tool output."),
        fauxAssistantMessage(`Follow-up acknowledgement. ${"recent ".repeat(60)}`),
        (context) => {
          capturedContexts.push(context);
          return fauxAssistantMessage("## Goal\nCompacted summary.");
        },
      ],
      {
        tools: [fakeTool],
        extensions,
        settings: {
          compaction: {
            enabled: true,
            keepRecentTokens: 250,
            reserveTokens: 1_000,
          },
        },
      },
    );

    try {
      await harness.session.prompt("Run the tool now.");
      await harness.session.prompt(`Continue with follow-up step. ${"details ".repeat(100)}`);
      await harness.session.compact();

      const entries = harness.session.sessionManager.getEntries();
      const compactionEntries = entries.filter((entry) => entry.type === "compaction");
      expect(compactionEntries).toHaveLength(1);
      const compactionEntry = compactionEntries[0]!;
      expect(compactionEntry.type).toBe("compaction");

      const toolResultEntry = entries.find(
        (entry) => entry.type === "message" && entry.message.role === "toolResult",
      );
      expect(toolResultEntry).toBeDefined();
      const liveToolResultText =
        toolResultEntry && toolResultEntry.type === "message" && toolResultEntry.message.role === "toolResult"
          ? contentText(toolResultEntry.message.content, "")
          : "";

      expect(capturedContexts).toHaveLength(1);
      return {
        summarizationPrompt: promptTextFromContext(capturedContexts[0]!),
        compactionFromHook: compactionEntry.type === "compaction" ? compactionEntry.fromHook : undefined,
        sessionCompactFromExtension,
        liveToolResultText,
        expectedToolOutput: longOutput,
        condenseRecords,
      };
    } finally {
      harness.dispose();
    }
  }

  it("baseline loses both tail and middle markers; condense preserves tail; sieve preserves tail and middle signal; fromHook stays false", async () => {
    const baseline = await runCompactionScenario({ toolName: "bash" });
    expect(baseline.summarizationPrompt).toContain(HEAD_MARKER);
    expect(baseline.summarizationPrompt).not.toContain(TAIL_MARKER);
    expect(baseline.summarizationPrompt).not.toContain(MIDDLE_MARKER);
    expect(baseline.summarizationPrompt).toContain("more characters truncated]");
    expect(baseline.compactionFromHook).toBe(false);
    expect(baseline.sessionCompactFromExtension).toBe(false);
    expect(baseline.liveToolResultText).toBe(baseline.expectedToolOutput);

    const condense = await runCompactionScenario({ toolName: "bash", mode: "condense" });
    expect(condense.summarizationPrompt).toContain(HEAD_MARKER);
    expect(condense.summarizationPrompt).toContain(TAIL_MARKER);
    expect(condense.summarizationPrompt).not.toContain(MIDDLE_MARKER);
    expect(condense.summarizationPrompt).toContain("characters elided");
    expect(condense.summarizationPrompt).toContain("Tool output (bash, part 1/");
    expect(condense.summarizationPrompt).not.toContain("more characters truncated]");
    expect(condense.compactionFromHook).toBe(false);
    expect(condense.sessionCompactFromExtension).toBe(false);
    expect(condense.liveToolResultText).toBe(condense.expectedToolOutput);
    expect(condense.condenseRecords).toHaveLength(1);
    expect(condense.condenseRecords[0]!.resultsCondensed).toBe(1);
    expect(condense.condenseRecords[0]!.charsBefore).toBe(condense.expectedToolOutput.length);
    expect(condense.condenseRecords[0]!.charsAfter).toBeLessThanOrEqual(DEFAULT_CONDENSE_OPTIONS.maxCharsPerResult);
    expect(condense.condenseRecords[0]!.signalLinesExtracted).toBe(0);

    const sieve = await runCompactionScenario({ toolName: "bash", mode: "sieve" });
    expect(sieve.summarizationPrompt).toContain(HEAD_MARKER);
    expect(sieve.summarizationPrompt).toContain(TAIL_MARKER);
    expect(sieve.summarizationPrompt).toContain(MIDDLE_MARKER);
    expect(sieve.summarizationPrompt).toContain(MIDDLE_CTX_BEFORE);
    expect(sieve.summarizationPrompt).toContain(MIDDLE_CTX_AFTER);
    expect(sieve.summarizationPrompt).toContain("[Extracted high-signal lines from elided middle]:");
    expect(sieve.summarizationPrompt).not.toContain("more characters truncated]");
    expect(sieve.compactionFromHook).toBe(false);
    expect(sieve.sessionCompactFromExtension).toBe(false);
    expect(sieve.liveToolResultText).toBe(sieve.expectedToolOutput);
    expect(sieve.condenseRecords).toHaveLength(1);
    expect(sieve.condenseRecords[0]!.resultsCondensed).toBe(1);
    expect(sieve.condenseRecords[0]!.signalLinesExtracted).toBeGreaterThanOrEqual(3);
  });

  it("keeps recoverable read tool results on stock Pi truncation even when sieve is active", async () => {
    const readRun = await runCompactionScenario({ toolName: "read", mode: "sieve" });
    expect(readRun.summarizationPrompt).toContain(HEAD_MARKER);
    expect(readRun.summarizationPrompt).not.toContain(TAIL_MARKER);
    expect(readRun.summarizationPrompt).not.toContain(MIDDLE_MARKER);
    expect(readRun.summarizationPrompt).toContain("more characters truncated]");
    expect(readRun.compactionFromHook).toBe(false);
    expect(readRun.condenseRecords).toHaveLength(1);
    expect(readRun.condenseRecords[0]!.resultsCondensed).toBe(0);
    expect(readRun.condenseRecords[0]!.recoverableSkipped).toBe(1);
  });

  it("also condenses long ephemeral tool results inside split-turn turnPrefixMessages", async () => {
    const longOutput = buildLongToolOutput();
    const capturedContexts: Context[] = [];
    const condenseRecords: CompactionCondenseRecord[] = [];

    const fakeBash: ToolDefinition = {
      name: "bash",
      label: "bash",
      description: "Long output tool",
      parameters: Type.Object({ step: Type.String() }),
      async execute(_id, params) {
        const step = (params as { step: string }).step;
        return {
          content: [{ type: "text", text: step === "first" ? longOutput : "short second output" }],
          details: {},
        };
      },
    };

    const harness = await createFakeSession(
      [
        // Single large user turn with two tool calls so compaction splits mid-turn.
        fauxAssistantMessage(fauxToolCall("bash", { step: "first" })),
        fauxAssistantMessage(fauxToolCall("bash", { step: "second" })),
        fauxAssistantMessage(`Final turn suffix. ${"suffix ".repeat(140)}`),
        (context) => {
          capturedContexts.push(context);
          return fauxAssistantMessage("## Original Request\nSplit prefix summary.");
        },
      ],
      {
        tools: [fakeBash],
        extensions: [
          createCondenseExtension({
            mode: "sieve",
            onCompaction: (record) => condenseRecords.push(record),
          }),
        ],
        settings: {
          compaction: {
            enabled: true,
            keepRecentTokens: 180,
            reserveTokens: 1_000,
          },
        },
      },
    );

    try {
      await harness.session.prompt("Run both steps in one turn.");
      await harness.session.compact();

      expect(condenseRecords).toHaveLength(1);
      expect(condenseRecords[0]!.isSplitTurn).toBe(true);
      expect(condenseRecords[0]!.resultsCondensed).toBe(1);

      const allPrompts = capturedContexts.map(promptTextFromContext).join("\n---\n");
      expect(allPrompts).toContain(TAIL_MARKER);
      expect(allPrompts).toContain(MIDDLE_MARKER);
    } finally {
      harness.dispose();
    }
  });
});
