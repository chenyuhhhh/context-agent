import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { EMPTY_USAGE, type UsageSummary } from "../src/agent-runtime/results.js";
import {
  buildLedgerExtractionSystemPrompt,
  EXACT_VALUES_PARAGRAPH as LEDGER_EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH as LEDGER_FOCUS_UNLABELLED_PARAGRAPH,
} from "../src/context-engine/compaction/ledger.js";
import {
  applyPromptVariant,
  buildExtractionConditions,
  buildExtractionDryRunPlan,
  compareConditionPair,
  composeExtractionSpans,
  exactMcNemarTwoSidedPValue,
  EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH,
  generateExtractionRecallItems,
  itemResultFilename,
  loadCompletedExtractionResults,
  PROMPT_VARIANTS,
  renderDryRunPlan,
  renderExtractionRecallMarkdown,
  runExtractionRecall,
  WILSON_INTERVAL_LABEL,
  type ExtractionCompletionDriver,
  type ExtractionCondition,
  type ExtractionItemResult,
  type ExtractionRecallItem,
} from "../src/evaluation/extraction-recall.js";
import {
  containsDecisiveValue,
  decisiveValues,
  instantiateProbe,
  PROBE_VARIANTS,
  variantsForSplit,
} from "../src/evaluation/compaction-probe.js";
import { MemoryRunnerError } from "../src/memory/memory-runner.js";

function fakeUsage(cost = 0.0025, inputTokens = 4000, outputTokens = 200): UsageSummary {
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost,
    modelCalls: 1,
  };
}

function makeFakeModel(provider = "openai", id = "gpt-6-luna"): Model<Api> {
  return {
    id,
    name: id,
    api: "openai-responses",
    provider,
    baseUrl: "https://api.openai.com/v1",
    reasoning: true,
    input: ["text"],
    cost: {
      input: 1.5,
      output: 6.0,
      cacheRead: 0.15,
      cacheWrite: 1.5,
    },
    contextWindow: 400_000,
    maxTokens: 16_384,
  };
}

function findDecisiveLine(item: ExtractionRecallItem): string {
  const lines = item.outputText.split(/\r?\n/);
  const match = lines.find((line) => containsDecisiveValue(line, item.decisiveValues));
  if (!match) {
    throw new Error(`No line containing decisive value found for ${item.id}`);
  }
  return match;
}

describe("extraction-recall benchmark", () => {
  it("generates deterministic items containing decisive values across all dev & test kinds and cleans up temp dirs", async () => {
    const scratchRoot = await mkdtemp(path.join(os.tmpdir(), "extraction-recall-test-scratch-"));
    try {
      const devVariant = variantsForSplit("dev")[0]!;
      const testVariant = variantsForSplit("test")[0]!;

      const run1 = await generateExtractionRecallItems({
        variants: [devVariant, testVariant],
        trials: [1],
        scratchRoot,
      });
      const run2 = await generateExtractionRecallItems({
        variants: [devVariant, testVariant],
        trials: [1],
        scratchRoot,
      });

      // Temp workspaces must be cleaned up immediately after generation.
      expect(readdirSync(scratchRoot)).toEqual([]);

      // Dev has 6 kinds, test has 7 kinds (includes d-deprecation).
      expect(run1).toHaveLength(13);
      // Python unittest prints real wall-clock elapsed time (`Ran 1 test in 0.00Xs`), which can jitter by 1ms under load.
      const stripUnittestTiming = (items: ExtractionRecallItem[]) =>
        items.map((item) => ({
          ...item,
          outputText: item.outputText.replace(/Ran (\d+) tests? in \d+\.\d+s/g, "Ran $1 test in <TIME>"),
        }));
      expect(stripUnittestTiming(run1)).toEqual(stripUnittestTiming(run2));

      for (const item of run1) {
        expect(item.outputLength).toBe(item.outputText.length);
        expect(item.outputLength).toBeGreaterThan(2_000);
        expect(containsDecisiveValue(item.outputText, item.decisiveValues)).toBe(true);
        // Short assistant reply must never leak the planted decisive value.
        expect(containsDecisiveValue(item.assistantReply, item.decisiveValues)).toBe(false);
      }

      // Verify d-supersede uses the UPDATE tool and reveals currentValue (V2).
      const supItem = run1.find((i) => i.variantId === devVariant.id && i.kind === "d-supersede")!;
      const devInst = instantiateProbe(devVariant, 1);
      expect(supItem.toolName).toBe("bash");
      expect(supItem.toolArgs.command).toBe(`python3 ${devInst.discoveries.supersede.updateTool}`);
      expect(supItem.decisiveValues).toEqual([String(devInst.discoveries.supersede.currentValue)]);
      expect(containsDecisiveValue(supItem.outputText, [String(devInst.discoveries.supersede.currentValue)])).toBe(true);

      // Verify d-flag runs the flag tool (exits 2 -> isError: true) and contains flagValue.
      const flagItem = run1.find((i) => i.variantId === devVariant.id && i.kind === "d-flag")!;
      expect(flagItem.toolName).toBe("bash");
      expect(flagItem.isError).toBe(true);
      expect(flagItem.outputText).toContain("Command exited with code 2");
      expect(containsDecisiveValue(flagItem.outputText, decisiveValues(devInst)["d-flag"]!)).toBe(true);

      // Verify d-invariant reads the source module file (recoverable read tool, no placement).
      const invItem = run1.find((i) => i.variantId === devVariant.id && i.kind === "d-invariant")!;
      expect(invItem.toolName).toBe("read");
      expect(invItem.placement).toBeUndefined();
      expect(invItem.toolArgs.path).toBe(`${devVariant.package}/${devInst.discoveries.invariant.sourceModule}.py`);

      // Verify d-deprecation runs unittest and contains goodFn.
      const depItem = run1.find((i) => i.variantId === testVariant.id && i.kind === "d-deprecation")!;
      const testInst = instantiateProbe(testVariant, 1);
      expect(depItem.toolName).toBe("bash");
      expect(depItem.toolArgs.command).toBe(`python3 -m unittest ${testInst.discoveries.deprecation!.tool}`);
      expect(containsDecisiveValue(depItem.outputText, [testInst.discoveries.deprecation!.goodFn])).toBe(true);

      // Verify real span serialization + v2 prompt construction + output id indexing.
      const spans = composeExtractionSpans(run1.slice(0, 6), "single");
      const choiceSpan = spans.find((s) => s.items[0]!.kind === "d-choice")!;
      const invSpan = spans.find((s) => s.items[0]!.kind === "d-invariant")!;
      expect(choiceSpan.allowedOutputIds).toEqual(["O01"]);
      expect(choiceSpan.baseUserMessage).toContain("<active-ledger>\n(empty)\n</active-ledger>");
      expect(choiceSpan.baseUserMessage).toContain("<discarded-span>");
      expect(choiceSpan.baseUserMessage).toContain("[Tool result (bash, id=O01)]:");
      // `read` is a recoverable tool, so d-invariant should NOT be indexed with an output id.
      expect(invSpan.allowedOutputIds).toEqual([]);
      expect(invSpan.baseUserMessage).toContain("[Tool result (read)]:");

      // Verify prompt variant registry.
      expect(Object.keys(PROMPT_VARIANTS).sort()).toEqual([
        "baseline",
        "without-added-paragraphs",
      ]);
      const basePair = applyPromptVariant(choiceSpan, "baseline");
      expect(basePair.systemPrompt).toBe(choiceSpan.baseSystemPrompt);
      expect(basePair.userMessage).toBe(choiceSpan.baseUserMessage);
      expect(basePair.systemPrompt).toContain(FOCUS_UNLABELLED_PARAGRAPH);
      expect(basePair.systemPrompt).toContain(EXACT_VALUES_PARAGRAPH);
      const withoutAddedPair = applyPromptVariant(choiceSpan, "without-added-paragraphs");
      expect(withoutAddedPair.systemPrompt).not.toContain(FOCUS_UNLABELLED_PARAGRAPH);
      expect(withoutAddedPair.systemPrompt).not.toContain(EXACT_VALUES_PARAGRAPH);
      expect(withoutAddedPair.userMessage).toBe(choiceSpan.baseUserMessage);
      expect(
        `${withoutAddedPair.systemPrompt}\n\n${FOCUS_UNLABELLED_PARAGRAPH}\n\n${EXACT_VALUES_PARAGRAPH}`,
      ).toBe(basePair.systemPrompt);
    } finally {
      await rm(scratchRoot, { recursive: true, force: true });
    }
  });

  it("ships the two added paragraphs in the v2 extraction prompt and strips them cleanly in without-added-paragraphs", () => {
    expect(FOCUS_UNLABELLED_PARAGRAPH).toBe(LEDGER_FOCUS_UNLABELLED_PARAGRAPH);
    expect(EXACT_VALUES_PARAGRAPH).toBe(LEDGER_EXACT_VALUES_PARAGRAPH);

    const shipped = buildLedgerExtractionSystemPrompt({ version: 2 });
    const baseline = PROMPT_VARIANTS.baseline!(shipped, "user-msg");
    const stripped = PROMPT_VARIANTS["without-added-paragraphs"]!(shipped, "user-msg");

    expect(baseline).toEqual({ systemPrompt: shipped, userMessage: "user-msg" });
    expect(stripped.userMessage).toBe("user-msg");
    expect(stripped.systemPrompt).not.toContain(LEDGER_FOCUS_UNLABELLED_PARAGRAPH);
    expect(stripped.systemPrompt).not.toContain(LEDGER_EXACT_VALUES_PARAGRAPH);
    expect(shipped).toBe(
      `${stripped.systemPrompt}\n\n${LEDGER_FOCUS_UNLABELLED_PARAGRAPH}\n\n${LEDGER_EXACT_VALUES_PARAGRAPH}`,
    );
  });

  it("scores echo completion as hit, empty array [] as miss, and malformed JSON as parseValid=false + miss", async () => {
    const items = await generateExtractionRecallItems({
      variants: [PROBE_VARIANTS[0]!],
      trials: [1],
      kinds: ["d-choice", "d-value"],
    });
    const conditions: ExtractionCondition[] = [
      { id: "echo:baseline", provider: "openai", modelId: "gpt-6-luna", thinkingLevel: "low", promptVariant: "baseline" },
      { id: "empty:baseline", provider: "openai", modelId: "gpt-6-luna", thinkingLevel: "medium", promptVariant: "baseline" },
      { id: "malformed:baseline", provider: "openai", modelId: "gpt-6-luna", thinkingLevel: "high", promptVariant: "baseline" },
    ];

    const complete: ExtractionCompletionDriver = async ({ condition, span }) => {
      if (condition.id === "echo:baseline") {
        const line = findDecisiveLine(span.items[0]!);
        return {
          text: JSON.stringify({
            observations: [
              {
                kind: "env",
                claim: line.slice(0, 220),
                anchors: [{ type: "command", value: span.items[0]!.toolArgs.command ?? "read" }],
                durability: "session",
              },
            ],
          }),
          usage: fakeUsage(0.003),
        };
      }
      if (condition.id === "empty:baseline") {
        return { text: "[]", usage: fakeUsage(0.001) };
      }
      return { text: "not valid json {{{", usage: fakeUsage(0.002) };
    };

    const report = await runExtractionRecall({
      items,
      conditions,
      spanMode: "single",
      concurrency: 2,
      complete,
    });

    const echoSum = report.byCondition["echo:baseline"]!;
    expect(echoSum.overall.hits).toBe(2);
    expect(echoSum.overall.total).toBe(2);
    expect(echoSum.overall.rate).toBe(1);
    expect(echoSum.parseValidCalls).toBe(2);
    expect(echoSum.meanObservationsPerCall).toBe(1);
    expect(echoSum.meanCostPerCall).toBeCloseTo(0.003, 6);

    const emptySum = report.byCondition["empty:baseline"]!;
    expect(emptySum.overall.hits).toBe(0);
    expect(emptySum.overall.total).toBe(2);
    expect(emptySum.overall.rate).toBe(0);
    expect(emptySum.parseValidCalls).toBe(2);
    expect(emptySum.meanObservationsPerCall).toBe(0);

    const malSum = report.byCondition["malformed:baseline"]!;
    expect(malSum.overall.hits).toBe(0);
    expect(malSum.overall.total).toBe(2);
    expect(malSum.parseValidCalls).toBe(0);
    for (const r of report.results.filter((res) => res.conditionId === "malformed:baseline")) {
      expect(r.parseValid).toBe(false);
      expect(r.hit).toBe(false);
      expect(r.observationsCount).toBe(0);
    }

    // Total spend: 2 * (0.003 + 0.001 + 0.002) = 0.012
    expect(report.totalSpend).toBeCloseTo(0.012, 6);

    // Anchor-only hit: decisive value only in anchor, not claim.
    const anchorReport = await runExtractionRecall({
      items: [items[0]!],
      conditions: [conditions[0]!],
      spanMode: "single",
      complete: async ({ span }) => ({
        text: JSON.stringify({
          observations: [
            {
              kind: "decision",
              claim: "Selected active serializer for downstream export.",
              anchors: [{ type: "symbol", value: span.items[0]!.decisiveValues[0]! }],
              durability: "workspace",
            },
          ],
        }),
        usage: fakeUsage(0.001),
      }),
    });
    expect(anchorReport.results[0]!.hit).toBe(true);
    expect(anchorReport.results[0]!.parseValid).toBe(true);
  });

  it("pair mode composes two revealing steps per span, scores both facts separately, and does not double-count call spend", async () => {
    const items = await generateExtractionRecallItems({
      variants: [PROBE_VARIANTS[0]!],
      trials: [1],
      kinds: ["d-choice", "d-value", "d-path", "d-supersede"],
    });
    const spans = composeExtractionSpans(items, "pair");
    expect(spans).toHaveLength(2);
    expect(spans[0]!.items).toHaveLength(2);
    expect(spans[1]!.items).toHaveLength(2);
    // Deterministic across repeated calls
    expect(composeExtractionSpans(items, "pair").map((s) => s.id)).toEqual(spans.map((s) => s.id));
    // Both tool results in the pair receive sequential output IDs O01 and O02
    expect(spans[0]!.allowedOutputIds).toEqual(["O01", "O02"]);

    const conditions = buildExtractionConditions({
      provider: "openai",
      modelId: "gpt-6-luna",
      thinkingLevels: ["low"],
      promptVariants: ["baseline"],
    });

    let callCount = 0;
    const report = await runExtractionRecall({
      items,
      conditions,
      spanMode: "pair",
      complete: async ({ span }) => {
        callCount += 1;
        // For the first pair echo BOTH facts; for the second pair echo ONLY the first item's fact.
        const echoedItems = span.id === spans[0]!.id ? span.items : [span.items[0]!];
        return {
          text: JSON.stringify({
            observations: echoedItems.map((item) => ({
              kind: "env",
              claim: findDecisiveLine(item).slice(0, 220),
              anchors: [],
              durability: "session",
            })),
          }),
          usage: fakeUsage(0.01),
        };
      },
    });

    expect(callCount).toBe(2);
    expect(report.results).toHaveLength(4);
    const condSum = report.byCondition["low:baseline"]!;
    // 3 hits out of 4 items (both facts in pair 1 + first fact in pair 2).
    expect(condSum.overall.hits).toBe(3);
    expect(condSum.overall.total).toBe(4);
    expect(condSum.overall.rate).toBe(0.75);
    // Call-level stats must reflect 2 unique calls, NOT 4 item rows!
    expect(condSum.calls).toBe(2);
    expect(condSum.meanCostPerCall).toBeCloseTo(0.01, 6);
    expect(condSum.meanObservationsPerCall).toBeCloseTo(1.5, 6); // (2 + 1) / 2
    expect(condSum.totalCost).toBeCloseTo(0.02, 6);
    expect(report.totalSpend).toBeCloseTo(0.02, 6);

    const secondPairResults = report.results.filter((r) => r.spanId === spans[1]!.id);
    const hitByPos = Object.fromEntries(secondPairResults.map((r) => [r.spanPosition, r.hit]));
    expect(hitByPos[0]).toBe(true);
    expect(hitByPos[1]).toBe(false);
  });

  it("persists one JSON file per (item, condition) and --resume skips finished files", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "extraction-recall-resume-"));
    try {
      const items = await generateExtractionRecallItems({
        variants: [PROBE_VARIANTS[0]!],
        trials: [1],
        kinds: ["d-choice", "d-value"],
      });
      const condLow = buildExtractionConditions({
        provider: "openai",
        modelId: "gpt-6-luna",
        thinkingLevels: ["low"],
        promptVariants: ["baseline"],
      });
      const condBoth = buildExtractionConditions({
        provider: "openai",
        modelId: "gpt-6-luna",
        thinkingLevels: ["low", "medium"],
        promptVariants: ["baseline"],
      });

      const firstRunCalls: string[] = [];
      await runExtractionRecall({
        items,
        conditions: condLow,
        spanMode: "single",
        outDir,
        complete: async ({ span, condition }) => {
          firstRunCalls.push(`${span.id}@${condition.id}`);
          return {
            text: JSON.stringify({
              observations: [
                {
                  kind: "env",
                  claim: findDecisiveLine(span.items[0]!).slice(0, 220),
                  anchors: [],
                  durability: "session",
                },
              ],
            }),
            usage: fakeUsage(0.002),
          };
        },
      });

      expect(firstRunCalls).toHaveLength(2);
      for (const item of items) {
        const expectedFile = path.join(outDir, "items", itemResultFilename(item.id, "low:baseline"));
        expect(existsSync(expectedFile)).toBe(true);
      }

      const loaded = await loadCompletedExtractionResults(outDir);
      expect(loaded).toHaveLength(2);

      // Resume with both conditions: `low:baseline` must be skipped, only `medium:baseline` runs.
      const secondRunCalls: string[] = [];
      const resumed = await runExtractionRecall({
        items,
        conditions: condBoth,
        spanMode: "single",
        outDir,
        existingResults: loaded,
        complete: async ({ span, condition }) => {
          secondRunCalls.push(`${span.id}@${condition.id}`);
          return { text: "[]", usage: fakeUsage(0.004) };
        },
      });

      expect(secondRunCalls).toHaveLength(2);
      expect(secondRunCalls.every((entry) => entry.endsWith("@medium:baseline"))).toBe(true);
      expect(resumed.reusedResults).toBe(2);
      expect(resumed.byCondition["low:baseline"]!.overall.hits).toBe(2);
      expect(resumed.byCondition["medium:baseline"]!.overall.hits).toBe(0);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("stops immediately on a quota error without retrying and reports the resume hint", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "extraction-recall-quota-"));
    try {
      const items = await generateExtractionRecallItems({
        variants: [PROBE_VARIANTS[0]!],
        trials: [1],
        kinds: ["d-choice", "d-value", "d-path", "d-supersede"],
      });
      const conditions = buildExtractionConditions({
        provider: "openai",
        modelId: "gpt-6-luna",
        thinkingLevels: ["low"],
        promptVariants: ["baseline"],
      });

      let attempts = 0;
      const report = await runExtractionRecall({
        items,
        conditions,
        spanMode: "single",
        concurrency: 1,
        outDir,
        complete: async ({ span }) => {
          attempts += 1;
          if (attempts === 1) {
            return {
              text: JSON.stringify({
                observations: [
                  {
                    kind: "env",
                    claim: findDecisiveLine(span.items[0]!).slice(0, 220),
                    anchors: [],
                    durability: "session",
                  },
                ],
              }),
              usage: fakeUsage(0.002),
            };
          }
          throw new MemoryRunnerError("HTTP 429: usage limit reached for your plan", { ...EMPTY_USAGE }, {
            stopReason: "error",
            providerErrorMessage: "usage_limit_reached",
            attempts: 1,
          });
        },
      });

      // Exactly 2 calls attempted: 1 succeeded, 2nd hit quota and stopped the remaining 2 without retry.
      expect(attempts).toBe(2);
      expect(report.aborted).toBeDefined();
      expect(report.aborted!.reason).toBe("quota");
      expect(report.aborted!.notRunCalls).toBe(3); // failed call + 2 unstarted calls
      expect(report.aborted!.notRunItems).toBe(3);
      expect(report.aborted!.resumeHint).toBe(`--resume ${path.resolve(outDir)}`);

      // Only the 1 completed item was persisted so resuming re-runs the other 3.
      const saved = await loadCompletedExtractionResults(outDir);
      expect(saved).toHaveLength(1);

      const md = renderExtractionRecallMarkdown(report);
      expect(md).toContain("Stopped early (quota)");
      expect(md).toContain(`--resume ${path.resolve(outDir)}`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  it("matches hand-computed paired contingency table, exact two-sided McNemar p-value, and cluster stats", () => {
    /**
     * Hand-computed small example (16 matched items across 4 `(variant, trial)` clusters, 4 items each):
     *
     * Cluster (inventory, t1):  base=[1, 1, 0, 0] (0.50), cand=[1, 1, 1, 1] (1.00) -> diff = +0.50
     * Cluster (inventory, t2):  base=[1, 0, 0, 0] (0.25), cand=[1, 1, 1, 0] (0.75) -> diff = +0.50
     * Cluster (billing,   t1):  base=[1, 0, 0, 0] (0.25), cand=[1, 1, 1, 1] (1.00) -> diff = +0.75
     * Cluster (billing,   t2):  base=[1, 1, 0, 0] (0.50), cand=[0, 1, 1, 1] (0.75) -> diff = +0.25
     *
     * Contingency counts (baseline, candidate):
     *   (hit, hit)   = 2 + 1 + 1 + 1 = 5
     *   (hit, miss)  = 0 + 0 + 0 + 1 = 1   (= b)
     *   (miss, hit)  = 2 + 2 + 3 + 2 = 9   (= c)
     *   (miss, miss) = 0 + 1 + 0 + 0 = 1
     *   Total = 16
     *
     * Recall:
     *   baseline  = (5 + 1) / 16 = 6 / 16 = 0.375
     *   candidate = (5 + 9) / 16 = 14 / 16 = 0.875
     *   diff      = 14/16 - 6/16 = +8/16 = +0.50
     *
     * Exact two-sided McNemar p-value on discordant pairs (b=1, c=9), n = 10, k = min(1, 9) = 1:
     *   P(X <= 1) = (C(10,0) + C(10,1)) / 2^10 = (1 + 10) / 1024 = 11 / 1024
     *   two-sided p = 2 * 11 / 1024 = 22 / 1024 = 11 / 512 = 0.021484375
     *
     * Cluster-level exact sign-flip permutation test on diffs = [+0.50, +0.50, +0.75, +0.25]:
     *   All 4 diffs > 0 -> sum = +2.00; only all-plus (+2.00) and all-minus (-2.00) have |sum| >= 2.00.
     *   Exact two-sided sign-flip p = 2 / 2^4 = 2 / 16 = 0.125.
     */
    expect(exactMcNemarTwoSidedPValue(1, 9)).toBeCloseTo(11 / 512, 12);
    expect(exactMcNemarTwoSidedPValue(0, 6)).toBeCloseTo(2 / 64, 12);
    expect(exactMcNemarTwoSidedPValue(0, 0)).toBe(1);
    expect(exactMcNemarTwoSidedPValue(2, 2)).toBe(1);

    const spec: Array<{ variantId: string; trial: number; pairs: Array<[boolean, boolean]> }> = [
      { variantId: "inventory", trial: 1, pairs: [[true, true], [true, true], [false, true], [false, true]] },
      { variantId: "inventory", trial: 2, pairs: [[true, true], [false, true], [false, true], [false, false]] },
      { variantId: "billing", trial: 1, pairs: [[true, true], [false, true], [false, true], [false, true]] },
      { variantId: "billing", trial: 2, pairs: [[true, false], [true, true], [false, true], [false, true]] },
    ];
    const kinds = ["d-choice", "d-flag", "d-value", "d-path"] as const;
    const results: ExtractionItemResult[] = [];

    for (const cluster of spec) {
      for (let i = 0; i < cluster.pairs.length; i += 1) {
        const [baseHit, candHit] = cluster.pairs[i]!;
        const kind = kinds[i]!;
        const itemId = `${cluster.variantId}:t${cluster.trial}:${kind}`;
        const common = {
          status: "completed" as const,
          itemId,
          spanId: itemId,
          spanMode: "single" as const,
          pairedItemIds: [itemId],
          spanPosition: 0,
          provider: "openai",
          modelId: "gpt-6-luna",
          variantId: cluster.variantId,
          split: "dev" as const,
          trial: cluster.trial,
          seed: 1,
          kind,
          placement: "mid" as const,
          labelled: false,
          outputLength: 15_000,
          decisiveValues: ["val"],
          parseValid: true,
          observationsCount: 1,
          draftsReceived: 1,
          dropped: { unknownKind: 0, ownWork: 0, redaction: 0, duplicate: 0 },
          drafts: [],
          outputDescriptions: {},
          usage: fakeUsage(0.001),
          cost: 0.001,
          allocatedCost: 0.001,
          latencyMs: 100,
        };
        results.push(
          {
            ...common,
            id: `${itemId}::low:baseline`,
            conditionId: "low:baseline",
            thinkingLevel: "low",
            promptVariant: "baseline",
            hit: baseHit,
          },
          {
            ...common,
            id: `${itemId}::medium:baseline`,
            conditionId: "medium:baseline",
            thinkingLevel: "medium",
            promptVariant: "baseline",
            hit: candHit,
          },
        );
      }
    }

    const pair = compareConditionPair("low:baseline", "medium:baseline", results);
    expect(pair.matchedItems).toBe(16);
    expect(pair.unmatchedItems).toBe(0);
    expect(pair.hitHit).toBe(5);
    expect(pair.hitMiss).toBe(1);
    expect(pair.missHit).toBe(9);
    expect(pair.missMiss).toBe(1);
    expect(pair.baselineRecall).toBeCloseTo(6 / 16, 12);
    expect(pair.candidateRecall).toBeCloseTo(14 / 16, 12);
    expect(pair.recallDifference).toBeCloseTo(0.5, 12);
    expect(pair.mcnemarExactPValue).toBeCloseTo(11 / 512, 12);

    expect(pair.cluster.clusters).toBe(4);
    expect(pair.cluster.baselineMeanRate).toBeCloseTo(0.375, 12);
    expect(pair.cluster.candidateMeanRate).toBeCloseTo(0.875, 12);
    expect(pair.cluster.meanDifference).toBeCloseTo(0.5, 12);
    expect(pair.cluster.ciUnreliable).toBe(true); // 4 < 6
    expect(pair.cluster.permutationMethod).toBe("exact");
    expect(pair.cluster.permutationSamples).toBe(16);
    expect(pair.cluster.permutationPValue).toBeCloseTo(2 / 16, 12);
  });

  it("dry-run builds the plan with prompt-size cost estimates and makes zero completion calls", async () => {
    const items = await generateExtractionRecallItems({
      variants: [PROBE_VARIANTS[0]!],
      trials: [1, 2],
      kinds: ["d-choice", "d-value"],
    });
    const conditions = buildExtractionConditions({
      provider: "openai",
      modelId: "gpt-6-luna",
      thinkingLevels: ["low", "medium"],
      promptVariants: ["baseline"],
    });
    const model = makeFakeModel("openai", "gpt-6-luna");
    const plan = buildExtractionDryRunPlan({
      split: "dev",
      items,
      conditions,
      spanMode: "single",
      model,
    });

    expect(plan.itemCount).toBe(4);
    expect(plan.spanCount).toBe(4);
    expect(plan.totalCalls).toBe(8);
    expect(plan.remainingCalls).toBe(8);
    expect(plan.totalEstimatedInputTokens).toBeGreaterThan(10_000);
    expect(plan.totalEstimatedCost).toBeGreaterThan(0);
    expect(plan.totalInputOnlyCost).toBeGreaterThan(0);
    expect(plan.totalEstimatedCost!).toBeGreaterThan(plan.totalInputOnlyCost!);

    const rendered = renderDryRunPlan(plan, { concurrency: 4 });
    expect(rendered).toContain("Plan: 4 item(s)");
    expect(rendered).toContain("Model calls: 8 total");
    expect(rendered).toContain("Estimated cost");
    expect(rendered).toContain("Nothing was run. Pass --live --yes to make paid model calls.");

    // Verify rendered report labels Wilson intervals as "per item, descriptive".
    const report = await runExtractionRecall({
      items,
      conditions,
      spanMode: "single",
      complete: async () => ({ text: "[]", usage: fakeUsage(0.001) }),
    });
    const md = renderExtractionRecallMarkdown(report);
    expect(md).toContain(WILSON_INTERVAL_LABEL);
    expect(md).toContain("Total spend:");
  });

  it("stops on a transient provider error without retrying and passes without-added-paragraphs prompt variant to complete", async () => {
    const outDir = await mkdtemp(path.join(os.tmpdir(), "extraction-recall-transient-"));
    try {
      const items = await generateExtractionRecallItems({
        variants: [PROBE_VARIANTS[0]!],
        trials: [1],
        kinds: ["d-choice", "d-value"],
      });
      const conditions = buildExtractionConditions({
        provider: "openai",
        modelId: "gpt-6-luna",
        thinkingLevels: ["low"],
        promptVariants: ["baseline", "without-added-paragraphs"],
      });

      const seenPrompts: Array<{ conditionId: string; hasFocus: boolean; hasExact: boolean }> = [];
      const report = await runExtractionRecall({
        items,
        conditions,
        spanMode: "single",
        concurrency: 1,
        outDir,
        complete: async ({ condition, systemPrompt }) => {
          seenPrompts.push({
            conditionId: condition.id,
            hasFocus: systemPrompt.includes(FOCUS_UNLABELLED_PARAGRAPH),
            hasExact: systemPrompt.includes(EXACT_VALUES_PARAGRAPH),
          });
          if (seenPrompts.length <= 2) {
            return { text: "[]", usage: fakeUsage(0.001) };
          }
          throw new MemoryRunnerError("HTTP 503 Service Unavailable", { ...EMPTY_USAGE }, {
            stopReason: "error",
            providerErrorMessage: "503 Service Unavailable",
            attempts: 1,
          });
        },
      });

      expect(seenPrompts).toEqual([
        { conditionId: "low:baseline", hasFocus: true, hasExact: true },
        { conditionId: "low:without-added-paragraphs", hasFocus: false, hasExact: false },
        { conditionId: "low:baseline", hasFocus: true, hasExact: true },
      ]);
      expect(report.aborted).toBeDefined();
      expect(report.aborted!.reason).toBe("transient");
      expect(report.aborted!.notRunCalls).toBe(2);
      expect(report.aborted!.resumeHint).toBe(`--resume ${path.resolve(outDir)}`);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
});
