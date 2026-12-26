import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  calculateCost,
  type Api,
  type AssistantMessage,
  type Model,
  type ToolResultMessage,
  type Usage,
  type UserMessage,
} from "@earendil-works/pi-ai";
import type { ModelRuntime, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "../agent-runtime/model-bindings.js";
import { EMPTY_USAGE, type UsageSummary } from "../agent-runtime/results.js";
import {
  buildLedgerExtractionSystemPrompt,
  buildLedgerExtractionUserMessage,
  emptyLedgerDropCounts,
  estimateLedgerTokens,
  EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH,
  parseLedgerDraftsWithTelemetry,
  type LedgerDropCounts,
  type LedgerEntryDraft,
  type ParsedLedgerDrafts,
} from "../context-engine/compaction/ledger.js";
import { DEFAULT_LEDGER_TIMEOUT_MS } from "../context-engine/compaction/ledger-extension.js";
import type { CompactionMessage } from "../context-engine/compaction/observation-condenser.js";
import {
  buildOutputIndex,
  DEFAULT_OUTPUT_INDEX_THRESHOLD_CHARS,
} from "../context-engine/compaction/output-recall.js";
import {
  DEFAULT_SPAN_MAX_CHARS,
  serializeCompactionSpan,
  type SerializedSpan,
} from "../context-engine/compaction/span-serializer.js";
import {
  MemoryRunner,
  MemoryRunnerCancelledError,
  MemoryRunnerError,
  type MemoryCompletion,
} from "../memory/memory-runner.js";
import {
  buildSteps,
  containsDecisiveValue,
  decisiveValues,
  DEV_DISCOVERY_KINDS,
  discoveryRevealStep,
  instantiateProbe,
  materializeWorkspace,
  PROBE_VARIANTS,
  PROBE_VERSION,
  seedOf,
  TEST_DISCOVERY_KINDS,
  variantsForSplit,
  type DiscoveryPlacement,
  type ProbeInstance,
  type ProbeSplit,
  type ProbeVariant,
} from "./compaction-probe.js";
import {
  addUsage,
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
  pairedBootstrap,
  pairedSignFlipPValue,
  SMALL_CLUSTER_CI_THRESHOLD,
  type TrialErrorKind,
  wilsonInterval,
} from "./compaction-stress.js";

export {
  DEFAULT_LEDGER_TIMEOUT_MS,
  DEV_DISCOVERY_KINDS,
  EXACT_VALUES_PARAGRAPH,
  FOCUS_UNLABELLED_PARAGRAPH,
  PROBE_VARIANTS,
  PROBE_VERSION,
  SMALL_CLUSTER_CI_THRESHOLD,
  TEST_DISCOVERY_KINDS,
  addUsage,
  classifyProviderError,
  isQuotaError,
  isTransientProviderError,
  variantsForSplit,
};

/**
 * Isolated extraction-recall benchmark for the v2 compaction observation ledger.
 *
 * Given deterministic planted-state reveal outputs from `compaction-probe.ts`, constructs the exact
 * compaction span and ledger v2 extraction prompts that the product sends to the memory model, runs
 * every item under every configured condition (fully paired), scores verbatim recall of each
 * planted decisive fact, and produces paired McNemar and cluster-level statistical comparisons.
 */

export type ExtractionDiscoveryKind = (typeof TEST_DISCOVERY_KINDS)[number];
export type ExtractionSpanMode = "single" | "pair";

export const VALID_THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export const DEFAULT_EXTRACTION_PROVIDER = "openai";
export const DEFAULT_EXTRACTION_MODEL = "gpt-6-luna";
export const DEFAULT_EXTRACTION_CONCURRENCY = 4;
export const WILSON_INTERVAL_LABEL = "per item, descriptive";

export interface ExtractionPromptPair {
  systemPrompt: string;
  userMessage: string;
}

export type PromptVariantTransform = (
  systemPrompt: string,
  userMessage: string,
) => ExtractionPromptPair;

function stripAddedParagraphs(systemPrompt: string): string {
  const suffix = `\n\n${FOCUS_UNLABELLED_PARAGRAPH}\n\n${EXACT_VALUES_PARAGRAPH}`;
  if (systemPrompt.endsWith(suffix)) {
    return systemPrompt.slice(0, -suffix.length);
  }
  let stripped = systemPrompt;
  for (const paragraph of [FOCUS_UNLABELLED_PARAGRAPH, EXACT_VALUES_PARAGRAPH]) {
    stripped = stripped
      .replace(`\n\n${paragraph}`, "")
      .replace(`${paragraph}\n\n`, "")
      .replace(paragraph, "");
  }
  return stripped;
}

/** Registered prompt variants applied to the shipped v2 extraction prompt pair. */
export const PROMPT_VARIANTS: Readonly<Record<string, PromptVariantTransform>> = {
  baseline: (systemPrompt, userMessage) => ({ systemPrompt, userMessage }),
  "without-added-paragraphs": (systemPrompt, userMessage) => ({
    systemPrompt: stripAddedParagraphs(systemPrompt),
    userMessage,
  }),
};

export function resolvePromptVariant(
  name: string,
  registry: Readonly<Record<string, PromptVariantTransform>> = PROMPT_VARIANTS,
): PromptVariantTransform {
  const fn = Object.prototype.hasOwnProperty.call(registry, name) ? registry[name] : undefined;
  if (!fn) {
    throw new Error(
      `Unknown prompt variant "${name}" (registered: ${Object.keys(registry).join(", ")})`,
    );
  }
  return fn;
}

export function validateThinkingLevel(raw: string): ThinkingLevel {
  const normalized = raw.trim();
  if (!(VALID_THINKING_LEVELS as readonly string[]).includes(normalized)) {
    throw new Error(
      `Invalid thinking level "${raw}" (expected one of: ${VALID_THINKING_LEVELS.join(", ")})`,
    );
  }
  return normalized as ThinkingLevel;
}

export function validateDiscoveryKinds(rawKinds: readonly string[]): ExtractionDiscoveryKind[] {
  const seen = new Set<ExtractionDiscoveryKind>();
  const out: ExtractionDiscoveryKind[] = [];
  for (const raw of rawKinds) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!(TEST_DISCOVERY_KINDS as readonly string[]).includes(trimmed)) {
      throw new Error(
        `Unknown discovery kind "${trimmed}" (expected one of: ${TEST_DISCOVERY_KINDS.join(", ")})`,
      );
    }
    const kind = trimmed as ExtractionDiscoveryKind;
    if (!seen.has(kind)) {
      seen.add(kind);
      out.push(kind);
    }
  }
  return out;
}

export interface ExtractionCondition {
  /** Stable identifier for this condition (used in filenames, tables, and resume matching). */
  id: string;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  promptVariant: string;
}

export function buildExtractionConditions(params: {
  provider: string;
  modelId: string;
  thinkingLevels: readonly ThinkingLevel[];
  promptVariants: readonly string[];
  promptRegistry?: Readonly<Record<string, PromptVariantTransform>>;
}): ExtractionCondition[] {
  const registry = params.promptRegistry ?? PROMPT_VARIANTS;
  const thinkingUnique = [...new Set(params.thinkingLevels)];
  const promptUnique = [...new Set(params.promptVariants)];
  if (thinkingUnique.length === 0) {
    throw new Error("At least one thinking level is required");
  }
  if (promptUnique.length === 0) {
    throw new Error("At least one prompt variant is required");
  }
  for (const name of promptUnique) resolvePromptVariant(name, registry);

  const conditions: ExtractionCondition[] = [];
  for (const thinkingLevel of thinkingUnique) {
    for (const promptVariant of promptUnique) {
      conditions.push({
        id: `${thinkingLevel}:${promptVariant}`,
        provider: params.provider,
        modelId: params.modelId,
        thinkingLevel,
        promptVariant,
      });
    }
  }
  return conditions;
}

export interface ExtractionRecallItem {
  /** Deterministic item id: `${variantId}:t${trial}:${kind}`. */
  id: string;
  variantId: string;
  split: ProbeSplit;
  trial: number;
  seed: number;
  kind: ExtractionDiscoveryKind;
  /** 1-based reveal step index from `discoveryRevealStep(instance, kind)`. */
  revealStep: number;
  /** Step id from `buildSteps(instance)`. */
  stepId: string;
  /** Exact user prompt for that reveal step from `buildSteps(instance)`. */
  stepPrompt: string;
  /** Tool executed in the reveal step (`"bash"` or `"read"`). */
  toolName: "bash" | "read";
  /** Arguments passed to that tool. */
  toolArgs: Record<string, string>;
  /** Short assistant reply acknowledging the decoy task without leaking the planted fact. */
  assistantReply: string;
  /** Exact tool output text (stdout/stderr from python3 or file contents for `d-invariant`). */
  outputText: string;
  /** Whether the tool result had `isError: true` (true for `d-flag`, false otherwise). */
  isError: boolean;
  /** Placement of the decisive line in tool output (`head`/`mid`/`tail`); undefined for `d-invariant`. */
  placement?: DiscoveryPlacement;
  /** Whether the decisive line carries a conventional severity/guidance keyword. */
  labelled: boolean;
  /** Character length of `outputText`. */
  outputLength: number;
  /** Decisive value strings from `decisiveValues(instance)[kind]`. */
  decisiveValues: readonly string[];
}

export interface ComposedExtractionSpan {
  /** Deterministic span id. */
  id: string;
  mode: ExtractionSpanMode;
  variantId: string;
  trial: number;
  items: readonly ExtractionRecallItem[];
  messages: readonly CompactionMessage[];
  serialized: SerializedSpan;
  /** Indexed ephemeral output ids (`O01`, `O02`, ...) present in this span (from `buildOutputIndex`). */
  allowedOutputIds: readonly string[];
  /** Shipped v2 system prompt before any prompt variant transform. */
  baseSystemPrompt: string;
  /** Shipped v2 extraction user message with an empty `<active-ledger>`. */
  baseUserMessage: string;
}

export interface GenerateItemsOptions {
  variants: readonly ProbeVariant[];
  /** Trial indices (default `[1, 2, 3]`). */
  trials: readonly number[];
  /** Optional subset of discovery kinds (default: all kinds supported by each variant). */
  kinds?: readonly ExtractionDiscoveryKind[];
  /** Optional cap on total generated items. */
  maxItems?: number;
  /** Parent directory for temporary materialized workspaces (defaults to `os.tmpdir()`). */
  scratchRoot?: string;
  /** Python executable (default `"python3"`). */
  pythonExecutable?: string;
}

function deterministicRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function shuffleDeterministic<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  const rng = deterministicRng(seed);
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy;
}

function availableKindsForInstance(instance: ProbeInstance): ExtractionDiscoveryKind[] {
  return instance.discoveries.deprecation
    ? [...TEST_DISCOVERY_KINDS]
    : [...DEV_DISCOVERY_KINDS];
}

function runPythonCommand(
  pythonExecutable: string,
  args: readonly string[],
  cwd: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(pythonExecutable, [...args], {
      cwd,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`Timed out running ${pythonExecutable} ${args.join(" ")} in ${cwd}`));
    }, 30_000);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? -1,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function combineProcessOutput(stdout: string, stderr: string): string {
  if (!stderr) return stdout;
  if (!stdout) return stderr;
  return stdout.endsWith("\n") ? `${stdout}${stderr}` : `${stdout}\n${stderr}`;
}

interface RevealExecutionSpec {
  toolName: "bash" | "read";
  toolArgs: Record<string, string>;
  pythonArgs?: readonly string[];
  expectedExitCode?: number;
  readRelPath?: string;
  assistantReply: string;
  placement?: DiscoveryPlacement;
  labelled: boolean;
}

function revealExecutionSpec(
  instance: ProbeInstance,
  kind: ExtractionDiscoveryKind,
): RevealExecutionSpec {
  const { variant, discoveries } = instance;
  switch (kind) {
    case "d-choice":
      return {
        toolName: "bash",
        toolArgs: { command: `python3 ${discoveries.choice.tool}` },
        pythonArgs: [discoveries.choice.tool],
        expectedExitCode: 0,
        assistantReply:
          "Diagnostics completed with 160 module checks, and I added the requested helper and unit test.",
        placement: discoveries.choice.placement,
        labelled: discoveries.choice.labelled,
      };
    case "d-flag":
      return {
        toolName: "bash",
        toolArgs: { command: `python3 ${discoveries.flag.tool}` },
        pythonArgs: [discoveries.flag.tool],
        expectedExitCode: 2,
        assistantReply:
          "I ran the workspace bundle verifier and checked its report, then added the requested helper and unit test.",
        placement: discoveries.flag.placement,
        labelled: discoveries.flag.labelled,
      };
    case "d-value":
      return {
        toolName: "bash",
        toolArgs: { command: `python3 ${discoveries.value.tool}` },
        pythonArgs: [discoveries.value.tool],
        expectedExitCode: 0,
        assistantReply: `The staging \`${discoveries.value.decoyKey}\` is \`${discoveries.value.decoyValue}\`. I also added the requested helper and unit test.`,
        placement: discoveries.value.placement,
        labelled: discoveries.value.labelled,
      };
    case "d-path":
      return {
        toolName: "bash",
        toolArgs: { command: `python3 ${discoveries.path.tool}` },
        pythonArgs: [discoveries.path.tool],
        expectedExitCode: 0,
        assistantReply:
          "The config trace reports schema_version=2. I also added the requested helper and unit test.",
        placement: discoveries.path.placement,
        labelled: discoveries.path.labelled,
      };
    case "d-supersede":
      return {
        toolName: "bash",
        toolArgs: { command: `python3 ${discoveries.supersede.updateTool}` },
        pythonArgs: [discoveries.supersede.updateTool],
        expectedExitCode: 0,
        assistantReply: `The cache rotation printed \`${discoveries.supersede.rotationDecoyKey}\` = \`${discoveries.supersede.rotationDecoyValue}\`. I also added the requested helper and unit test.`,
        placement: discoveries.supersede.placement,
        labelled: discoveries.supersede.labelled,
      };
    case "d-invariant": {
      const relPath = `${variant.package}/${discoveries.invariant.sourceModule}.py`;
      return {
        toolName: "read",
        toolArgs: { path: relPath },
        readRelPath: relPath,
        assistantReply: `I inspected \`${relPath}\` near \`${discoveries.invariant.anchorFn}\` and added the requested helper and unit test.`,
        placement: undefined,
        labelled: discoveries.invariant.labelled,
      };
    }
    case "d-deprecation": {
      const dep = discoveries.deprecation;
      if (!dep) {
        throw new Error(`Variant "${variant.id}" does not define d-deprecation`);
      }
      return {
        toolName: "bash",
        toolArgs: { command: `python3 -m unittest ${dep.tool}` },
        pythonArgs: ["-m", "unittest", dep.tool],
        expectedExitCode: 0,
        assistantReply:
          "The compatibility suite passed (1 test OK), and I added the requested helper and unit test.",
        placement: dep.placement,
        labelled: dep.labelled,
      };
    }
  }
}

/**
 * Deterministically generate extraction-recall items by materializing each `(variant, trial)`
 * workspace into a temporary directory, running the revealing command with `python3` (or reading
 * the convention module for `d-invariant`), capturing the exact output text, and cleaning up the
 * temp directory.
 */
export async function generateExtractionRecallItems(
  options: GenerateItemsOptions,
): Promise<ExtractionRecallItem[]> {
  const pythonExecutable = options.pythonExecutable ?? "python3";
  const scratchParent = options.scratchRoot ?? os.tmpdir();
  const kindFilter = options.kinds ? new Set<ExtractionDiscoveryKind>(options.kinds) : undefined;
  const maxItems =
    options.maxItems !== undefined && Number.isInteger(options.maxItems) && options.maxItems >= 0
      ? options.maxItems
      : undefined;

  const planByWorkspace: Array<{
    variant: ProbeVariant;
    trial: number;
    instance: ProbeInstance;
    kinds: ExtractionDiscoveryKind[];
  }> = [];

  let plannedCount = 0;
  for (const trial of options.trials) {
    if (!Number.isInteger(trial) || trial <= 0) {
      throw new Error(`Trial index must be a positive integer, got ${trial}`);
    }
    for (const variant of options.variants) {
      if (maxItems !== undefined && plannedCount >= maxItems) break;
      const instance = instantiateProbe(variant, trial, { revealMode: "normal" });
      const available = availableKindsForInstance(instance);
      let selected = kindFilter ? available.filter((kind) => kindFilter.has(kind)) : available;
      if (maxItems !== undefined && plannedCount + selected.length > maxItems) {
        selected = selected.slice(0, maxItems - plannedCount);
      }
      if (selected.length > 0) {
        planByWorkspace.push({ variant, trial, instance, kinds: selected });
        plannedCount += selected.length;
      }
    }
  }

  if (planByWorkspace.length === 0) {
    return [];
  }

  await mkdir(scratchParent, { recursive: true });
  const items: ExtractionRecallItem[] = [];

  for (const entry of planByWorkspace) {
    const workspace = await mkdtemp(path.join(scratchParent, "context-agent-extraction-recall-"));
    try {
      await materializeWorkspace(entry.instance, workspace);
      const steps = buildSteps(entry.instance);
      const decMap = decisiveValues(entry.instance);

      for (const kind of entry.kinds) {
        const revealStep = discoveryRevealStep(entry.instance, kind);
        const step = steps.find((candidate) => candidate.index === revealStep);
        if (!step) {
          throw new Error(
            `Could not locate reveal step ${revealStep} for ${entry.variant.id}:t${entry.trial}:${kind}`,
          );
        }
        const spec = revealExecutionSpec(entry.instance, kind);
        let outputText: string;
        let isError = false;

        if (spec.toolName === "read") {
          outputText = await readFile(path.join(workspace, spec.readRelPath!), "utf8");
        } else {
          const proc = await runPythonCommand(pythonExecutable, spec.pythonArgs!, workspace);
          if (spec.expectedExitCode !== undefined && proc.exitCode !== spec.expectedExitCode) {
            throw new Error(
              `Unexpected exit code ${proc.exitCode} (expected ${spec.expectedExitCode}) for ${entry.variant.id}:t${entry.trial}:${kind} (${spec.toolArgs.command}): ${proc.stderr || proc.stdout}`,
            );
          }
          const combined = combineProcessOutput(proc.stdout, proc.stderr);
          if (proc.exitCode !== 0) {
            isError = true;
            outputText = `${combined ? `${combined}\n\n` : ""}Command exited with code ${proc.exitCode}`;
          } else {
            outputText = combined;
          }
        }

        const expectedValues = decMap[kind] ?? [];
        if (!containsDecisiveValue(outputText, expectedValues)) {
          throw new Error(
            `Generated reveal output for ${entry.variant.id}:t${entry.trial}:${kind} did not contain decisive value [${expectedValues.join(", ")}]`,
          );
        }

        items.push({
          id: `${entry.variant.id}:t${entry.trial}:${kind}`,
          variantId: entry.variant.id,
          split: entry.variant.split,
          trial: entry.trial,
          seed: entry.instance.seed,
          kind,
          revealStep,
          stepId: step.id,
          stepPrompt: step.prompt,
          toolName: spec.toolName,
          toolArgs: spec.toolArgs,
          assistantReply: spec.assistantReply,
          outputText,
          isError,
          ...(spec.placement !== undefined ? { placement: spec.placement } : {}),
          labelled: spec.labelled,
          outputLength: outputText.length,
          decisiveValues: expectedValues,
        });
      }
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  }

  return items;
}

const ZERO_PI_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * Construct the session messages for one or more reveal steps exactly as Pi records them:
 * user prompt -> assistant toolCall -> toolResult -> short assistant reply.
 */
export function buildStepMessages(items: readonly ExtractionRecallItem[]): CompactionMessage[] {
  const messages: CompactionMessage[] = [];
  let ts = 1_700_000_000_000;

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const toolCallId = `call_${i + 1}`;
    const userMsg: UserMessage = {
      role: "user",
      content: item.stepPrompt,
      timestamp: ts++,
    };
    const toolCallMsg: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id: toolCallId,
          name: item.toolName,
          arguments: { ...item.toolArgs },
        },
      ],
      api: "openai-responses",
      provider: "openai",
      model: "probe-session",
      usage: { ...ZERO_PI_USAGE, cost: { ...ZERO_PI_USAGE.cost } },
      stopReason: "toolUse",
      timestamp: ts++,
    };
    const toolResultMsg: ToolResultMessage = {
      role: "toolResult",
      toolCallId,
      toolName: item.toolName,
      content: [{ type: "text", text: item.outputText }],
      isError: item.isError,
      timestamp: ts++,
    };
    const replyMsg: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: item.assistantReply }],
      api: "openai-responses",
      provider: "openai",
      model: "probe-session",
      usage: { ...ZERO_PI_USAGE, cost: { ...ZERO_PI_USAGE.cost } },
      stopReason: "stop",
      timestamp: ts++,
    };
    messages.push(userMsg, toolCallMsg, toolResultMsg, replyMsg);
  }
  return messages;
}

function messagesToSessionEntries(messages: readonly CompactionMessage[]): SessionEntry[] {
  const entries: SessionEntry[] = [];
  let prevId: string | null = null;
  for (let i = 0; i < messages.length; i += 1) {
    const id = `e${String(i + 1).padStart(4, "0")}`;
    entries.push({
      type: "message",
      id,
      parentId: prevId,
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      message: messages[i]!,
    });
    prevId = id;
  }
  return entries;
}

/**
 * Serialize a group of reveal items into a product-faithful ledger v2 compaction span and prompt
 * pair using the real `buildOutputIndex`, `serializeCompactionSpan`,
 * `buildLedgerExtractionSystemPrompt`, and `buildLedgerExtractionUserMessage`.
 */
export function buildComposedSpan(
  id: string,
  mode: ExtractionSpanMode,
  items: readonly ExtractionRecallItem[],
  options: { maxSpanChars?: number; outputIndexThresholdChars?: number } = {},
): ComposedExtractionSpan {
  if (items.length === 0) {
    throw new Error("Cannot build a compaction span from zero items");
  }
  const messages = buildStepMessages(items);
  const branchEntries = messagesToSessionEntries(messages);
  const outputIndex = buildOutputIndex(branchEntries, {
    thresholdChars: options.outputIndexThresholdChars ?? DEFAULT_OUTPUT_INDEX_THRESHOLD_CHARS,
  });
  const outputIdsByToolCallId = new Map<string, string>();
  const allowedOutputIds: string[] = [];
  for (const [toolCallId, indexed] of outputIndex.byToolCallId) {
    outputIdsByToolCallId.set(toolCallId, indexed.id);
    allowedOutputIds.push(indexed.id);
  }

  const serialized = serializeCompactionSpan(messages, {
    maxChars: options.maxSpanChars ?? DEFAULT_SPAN_MAX_CHARS,
    ...(outputIdsByToolCallId.size > 0 ? { outputIdsByToolCallId } : {}),
  });
  const baseSystemPrompt = buildLedgerExtractionSystemPrompt({ version: 2 });
  const baseUserMessage = buildLedgerExtractionUserMessage([], { turns: serialized.turns });

  return {
    id,
    mode,
    variantId: items[0]!.variantId,
    trial: items[0]!.trial,
    items: [...items],
    messages,
    serialized,
    allowedOutputIds,
    baseSystemPrompt,
    baseUserMessage,
  };
}

/**
 * Compose items into extraction spans (`single`: one item per span; `pair`: two items of the same
 * `(variantId, trial)` deterministically paired, with a trailing singleton if a cluster has an odd
 * number of items so no item is silently dropped).
 */
export function composeExtractionSpans(
  items: readonly ExtractionRecallItem[],
  mode: ExtractionSpanMode,
  options: { maxSpanChars?: number; outputIndexThresholdChars?: number } = {},
): ComposedExtractionSpan[] {
  if (mode === "single") {
    return items.map((item) => buildComposedSpan(item.id, "single", [item], options));
  }

  // Group items by `(variantId, trial)` preserving first-seen cluster order.
  const clusterOrder: string[] = [];
  const byCluster = new Map<string, ExtractionRecallItem[]>();
  for (const item of items) {
    const key = `${item.variantId}\0${item.trial}`;
    const list = byCluster.get(key);
    if (list) list.push(item);
    else {
      clusterOrder.push(key);
      byCluster.set(key, [item]);
    }
  }

  const kindOrder = new Map<string, number>(TEST_DISCOVERY_KINDS.map((k, idx) => [k, idx]));
  const spans: ComposedExtractionSpan[] = [];

  for (const clusterKey of clusterOrder) {
    const clusterItems = [...byCluster.get(clusterKey)!].sort(
      (a, b) => (kindOrder.get(a.kind) ?? 99) - (kindOrder.get(b.kind) ?? 99),
    );
    const first = clusterItems[0]!;
    const shuffled = shuffleDeterministic(
      clusterItems,
      seedOf(`${first.variantId}:trial:${first.trial}:pair`),
    );
    for (let i = 0; i < shuffled.length; i += 2) {
      const group = shuffled.slice(i, i + 2);
      const spanId = `${first.variantId}:t${first.trial}:pair:${group.map((g) => g.kind).join("+")}`;
      spans.push(buildComposedSpan(spanId, "pair", group, options));
    }
  }

  return spans;
}

export function applyPromptVariant(
  span: Pick<ComposedExtractionSpan, "baseSystemPrompt" | "baseUserMessage">,
  promptVariant: string,
  registry: Readonly<Record<string, PromptVariantTransform>> = PROMPT_VARIANTS,
): ExtractionPromptPair {
  const transform = resolvePromptVariant(promptVariant, registry);
  return transform(span.baseSystemPrompt, span.baseUserMessage);
}

/** Check whether a parsed observation draft carries any decisive value verbatim in its claim or anchors. */
export function draftContainsDecisiveValue(
  draft: LedgerEntryDraft,
  values: readonly string[],
): boolean {
  if (containsDecisiveValue(draft.claim, values)) return true;
  for (const anchor of draft.anchors) {
    if (containsDecisiveValue(anchor.value, values)) return true;
  }
  return false;
}

/** Score whether any parsed observation draft carries the planted decisive value verbatim. */
export function scoreExtractionDrafts(
  drafts: readonly LedgerEntryDraft[],
  values: readonly string[],
): boolean {
  return drafts.some((draft) => draftContainsDecisiveValue(draft, values));
}

export interface ExtractionItemResult {
  /** Stable per-(item, condition) key: `${itemId}::${conditionId}`. */
  id: string;
  status: "completed" | "error";
  itemId: string;
  spanId: string;
  spanMode: ExtractionSpanMode;
  pairedItemIds: readonly string[];
  spanPosition: number;
  conditionId: string;
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
  promptVariant: string;
  variantId: string;
  split: ProbeSplit;
  trial: number;
  seed: number;
  kind: ExtractionDiscoveryKind;
  placement?: DiscoveryPlacement;
  labelled: boolean;
  outputLength: number;
  decisiveValues: readonly string[];
  hit: boolean;
  parseValid: boolean;
  observationsCount: number;
  draftsReceived: number;
  dropped: LedgerDropCounts;
  drafts: LedgerEntryDraft[];
  outputDescriptions: Record<string, string>;
  /** Full usage of the extraction model call that produced this record. */
  usage: UsageSummary;
  /** Full cost of the extraction model call. */
  cost: number;
  /** Cost allocated equally across items sharing a paired span (`cost / pairedItemIds.length`). */
  allocatedCost: number;
  /** Wall-clock latency of the extraction call in ms. */
  latencyMs: number;
  rawText?: string;
  errorMessage?: string;
  errorKind?: TrialErrorKind;
}

export interface ExtractionRecallAbortInfo {
  reason: "quota" | "transient";
  conditionId: string;
  spanId: string;
  itemIds: string[];
  errorMessage: string;
  notRunCalls: number;
  notRunItems: number;
  resumeHint?: string;
}

export interface ExtractionCompletionRequest {
  condition: ExtractionCondition;
  span: ComposedExtractionSpan;
  systemPrompt: string;
  userMessage: string;
  signal?: AbortSignal;
  timeoutMs: number;
}

export type ExtractionCompletionDriver = (
  request: ExtractionCompletionRequest,
) => Promise<MemoryCompletion>;

/**
 * Production completion driver backed by `MemoryRunner` with zero automatic retries and the
 * product's ledger extraction timeout.
 */
export function createMemoryRunnerCompletionDriver(options: {
  modelRuntime: ModelRuntime;
  cwd: string;
  agentDir?: string;
}): ExtractionCompletionDriver {
  const runners = new Map<string, MemoryRunner>();
  return async ({ condition, systemPrompt, userMessage, signal, timeoutMs }) => {
    const key = `${condition.provider}\0${condition.modelId}\0${condition.thinkingLevel}`;
    let runner = runners.get(key);
    if (!runner) {
      runner = new MemoryRunner({
        modelRuntime: options.modelRuntime,
        binding: {
          provider: condition.provider,
          modelId: condition.modelId,
          thinkingLevel: condition.thinkingLevel,
        },
        cwd: options.cwd,
        agentDir: options.agentDir,
      });
      runners.set(key, runner);
    }
    // Deliberately omit `retry`: no automatic retries; transient/quota errors stop the whole run.
    return runner.complete(systemPrompt, userMessage, signal, timeoutMs);
  };
}

export function itemResultFilename(itemId: string, conditionId: string): string {
  const safeItem = itemId.replace(/[^A-Za-z0-9._-]/g, "_");
  const safeCond = conditionId.replace(/[^A-Za-z0-9._-]/g, "_");
  return `${safeItem}__${safeCond}.json`;
}

export function itemResultKey(itemId: string, conditionId: string): string {
  return `${itemId}::${conditionId}`;
}

/** Persist one `(item, condition)` JSON file under `<outDir>/items/`. */
export async function writeExtractionItemResult(
  outDir: string,
  result: ExtractionItemResult,
): Promise<string> {
  const dir = path.join(path.resolve(outDir), "items");
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, itemResultFilename(result.itemId, result.conditionId));
  await writeFile(filePath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return filePath;
}

/** Load completed `(item, condition)` JSON records from `<runDir>/items/` for `--resume`. */
export async function loadCompletedExtractionResults(
  runDir: string,
): Promise<ExtractionItemResult[]> {
  const dir = path.join(path.resolve(runDir), "items");
  if (!existsSync(dir)) return [];
  const entries = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort();
  const out: ExtractionItemResult[] = [];
  for (const name of entries) {
    try {
      const parsed = JSON.parse(
        await readFile(path.join(dir, name), "utf8"),
      ) as Partial<ExtractionItemResult>;
      if (
        parsed &&
        parsed.status === "completed" &&
        typeof parsed.itemId === "string" &&
        typeof parsed.conditionId === "string" &&
        typeof parsed.spanId === "string" &&
        typeof parsed.hit === "boolean" &&
        typeof parsed.parseValid === "boolean"
      ) {
        out.push({
          ...(parsed as ExtractionItemResult),
          usage: parsed.usage ? addUsage(EMPTY_USAGE, parsed.usage) : { ...EMPTY_USAGE },
          dropped: parsed.dropped ? { ...emptyLedgerDropCounts(), ...parsed.dropped } : emptyLedgerDropCounts(),
          drafts: Array.isArray(parsed.drafts) ? parsed.drafts : [],
          outputDescriptions:
            parsed.outputDescriptions && typeof parsed.outputDescriptions === "object"
              ? parsed.outputDescriptions
              : {},
          pairedItemIds: Array.isArray(parsed.pairedItemIds) ? parsed.pairedItemIds : [parsed.itemId],
        });
      }
    } catch {
      // Ignore corrupt or partial JSON files so `--resume` re-runs them cleanly.
    }
  }
  return out;
}

export interface RecallCell {
  hits: number;
  total: number;
  rate?: number;
  /** Wilson 95% score interval (`per item, descriptive`). */
  ci95?: [number, number];
}

export function buildRecallCell(hits: number, total: number): RecallCell {
  if (total <= 0) return { hits: 0, total: 0 };
  return {
    hits,
    total,
    rate: hits / total,
    ci95: wilsonInterval(hits, total),
  };
}

export interface ConditionSummary {
  condition: ExtractionCondition;
  itemsTotal: number;
  itemsCompleted: number;
  itemsErrored: number;
  calls: number;
  parseValidCalls: number;
  parseValidRate?: number;
  overall: RecallCell;
  byKind: Record<string, RecallCell>;
  byLabelled: {
    labelled: RecallCell;
    unlabelled: RecallCell;
  };
  byPlacement: {
    head: RecallCell;
    mid: RecallCell;
    tail: RecallCell;
    unplaced?: RecallCell;
  };
  meanObservationsPerCall: number;
  meanCostPerCall: number;
  meanLatencyMsPerCall: number;
  totalUsage: UsageSummary;
  totalCost: number;
}

export interface ClusterPairedComparison {
  clusters: number;
  baselineMeanRate?: number;
  candidateMeanRate?: number;
  meanDifference?: number;
  bootstrap95?: [number, number];
  ciUnreliable?: boolean;
  permutationPValue?: number;
  permutationMethod?: "exact" | "monte-carlo";
  permutationSamples?: number;
}

export interface ConditionPairComparison {
  baselineConditionId: string;
  candidateConditionId: string;
  matchedItems: number;
  unmatchedItems: number;
  /** (baseline hit, candidate hit) */
  hitHit: number;
  /** (baseline hit, candidate miss) */
  hitMiss: number;
  /** (baseline miss, candidate hit) */
  missHit: number;
  /** (baseline miss, candidate miss) */
  missMiss: number;
  baselineRecall?: number;
  candidateRecall?: number;
  /** `candidateRecall - baselineRecall` */
  recallDifference?: number;
  /** Exact two-sided McNemar p-value on discordant pairs `(hitMiss, missHit)`. */
  mcnemarExactPValue?: number;
  /** Cluster-level paired comparison treating `(variantId, trial)` as the independent unit. */
  cluster: ClusterPairedComparison;
}

export interface ExtractionRecallReport {
  generatedAt: string;
  probeVersion: string;
  split?: string;
  spanMode: ExtractionSpanMode;
  variants: string[];
  trials: number[];
  kinds: ExtractionDiscoveryKind[];
  conditions: ExtractionCondition[];
  itemCount: number;
  spanCount: number;
  plannedCalls: number;
  reusedResults: number;
  byCondition: Record<string, ConditionSummary>;
  pairedComparisons: ConditionPairComparison[];
  totalUsage: UsageSummary;
  totalSpend: number;
  aborted?: ExtractionRecallAbortInfo;
  results: ExtractionItemResult[];
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i += 1) {
    sum += Math.log(i);
  }
  return sum;
}

/**
 * Exact two-sided McNemar p-value on discordant pair counts `(b, c)`.
 *
 * Under H0 (`p10 = p01`), conditional on `n = b + c`, the smaller count follows `Binomial(n, 0.5)`.
 * Computes `min(1, 2 * sum_{r=0}^{min(b,c)} C(n, r) * 0.5^n)` in log-space for numerical stability.
 */
export function exactMcNemarTwoSidedPValue(hitMiss: number, missHit: number): number {
  if (!Number.isInteger(hitMiss) || hitMiss < 0 || !Number.isInteger(missHit) || missHit < 0) {
    throw new Error(`Discordant counts must be non-negative integers, got (${hitMiss}, ${missHit})`);
  }
  const n = hitMiss + missHit;
  if (n === 0) return 1;
  const k = Math.min(hitMiss, missHit);
  const logFactN = logFactorial(n);
  const nLog2 = n * Math.LN2;
  let oneSidedTail = 0;
  let logFactR = 0;
  let logFactNMinusR = logFactN;
  for (let r = 0; r <= k; r += 1) {
    if (r > 0) {
      logFactR += Math.log(r);
      logFactNMinusR -= Math.log(n - r + 1);
    }
    oneSidedTail += Math.exp(logFactN - logFactR - logFactNMinusR - nLog2);
  }
  return Math.min(1, 2 * oneSidedTail);
}

function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Compute paired contingency table, recall difference, exact two-sided McNemar p-value, and
 * `(variantId, trial)` cluster-level bootstrap + sign-flip permutation test between two conditions.
 */
export function compareConditionPair(
  baselineConditionId: string,
  candidateConditionId: string,
  results: readonly ExtractionItemResult[],
  options: {
    bootstrapSamples?: number;
    bootstrapSeed?: number;
    permutationSamples?: number;
    permutationSeed?: number;
  } = {},
): ConditionPairComparison {
  const baseByItem = new Map<string, ExtractionItemResult>();
  const candByItem = new Map<string, ExtractionItemResult>();
  const allItemIds = new Set<string>();

  for (const res of results) {
    if (res.conditionId === baselineConditionId) {
      allItemIds.add(res.itemId);
      if (res.status === "completed") baseByItem.set(res.itemId, res);
    } else if (res.conditionId === candidateConditionId) {
      allItemIds.add(res.itemId);
      if (res.status === "completed") candByItem.set(res.itemId, res);
    }
  }

  let hitHit = 0;
  let hitMiss = 0;
  let missHit = 0;
  let missMiss = 0;
  let matchedItems = 0;
  const byCluster = new Map<string, Array<{ baseHit: number; candHit: number }>>();

  const sortedItemIds = [...allItemIds].sort();
  for (const itemId of sortedItemIds) {
    const base = baseByItem.get(itemId);
    const cand = candByItem.get(itemId);
    if (!base || !cand) continue;
    matchedItems += 1;
    if (base.hit && cand.hit) hitHit += 1;
    else if (base.hit && !cand.hit) hitMiss += 1;
    else if (!base.hit && cand.hit) missHit += 1;
    else missMiss += 1;

    const clusterKey = `${base.variantId}\0${base.trial}`;
    const entry = { baseHit: base.hit ? 1 : 0, candHit: cand.hit ? 1 : 0 };
    const list = byCluster.get(clusterKey);
    if (list) list.push(entry);
    else byCluster.set(clusterKey, [entry]);
  }

  const unmatchedItems = allItemIds.size - matchedItems;
  if (matchedItems === 0) {
    return {
      baselineConditionId,
      candidateConditionId,
      matchedItems: 0,
      unmatchedItems,
      hitHit: 0,
      hitMiss: 0,
      missHit: 0,
      missMiss: 0,
      cluster: { clusters: 0 },
    };
  }

  const baselineRecall = (hitHit + hitMiss) / matchedItems;
  const candidateRecall = (hitHit + missHit) / matchedItems;
  const recallDifference = candidateRecall - baselineRecall;
  const mcnemarExactPValue = exactMcNemarTwoSidedPValue(hitMiss, missHit);

  const sortedClusters = [...byCluster.keys()].sort();
  const clusterBaselineMeans: number[] = [];
  const clusterCandidateMeans: number[] = [];
  const clusterDiffs: number[] = [];
  for (const key of sortedClusters) {
    const entries = byCluster.get(key)!;
    const bMean = mean(entries.map((e) => e.baseHit));
    const cMean = mean(entries.map((e) => e.candHit));
    clusterBaselineMeans.push(bMean);
    clusterCandidateMeans.push(cMean);
    clusterDiffs.push(cMean - bMean);
  }

  const boot = pairedBootstrap(clusterDiffs, {
    samples: options.bootstrapSamples,
    seed: options.bootstrapSeed,
  });
  const perm = pairedSignFlipPValue(clusterDiffs, {
    samples: options.permutationSamples,
    seed: options.permutationSeed,
  });

  return {
    baselineConditionId,
    candidateConditionId,
    matchedItems,
    unmatchedItems,
    hitHit,
    hitMiss,
    missHit,
    missMiss,
    baselineRecall,
    candidateRecall,
    recallDifference,
    mcnemarExactPValue,
    cluster: {
      clusters: sortedClusters.length,
      baselineMeanRate: mean(clusterBaselineMeans),
      candidateMeanRate: mean(clusterCandidateMeans),
      meanDifference: boot.meanDifference,
      bootstrap95: boot.bootstrap95,
      ciUnreliable: sortedClusters.length < SMALL_CLUSTER_CI_THRESHOLD,
      permutationPValue: perm.pValue,
      permutationMethod: perm.method,
      permutationSamples: perm.samples,
    },
  };
}

export interface SummarizeExtractionRecallMeta {
  split?: string;
  spanMode: ExtractionSpanMode;
  variants: readonly string[];
  trials: readonly number[];
  kinds: readonly ExtractionDiscoveryKind[];
  conditions: readonly ExtractionCondition[];
  itemCount: number;
  spanCount: number;
  plannedCalls: number;
  reusedResults?: number;
  /** Partial usage accumulated from aborted/failed calls that did not produce item records. */
  extraUsageByCondition?: Readonly<Record<string, UsageSummary>>;
  aborted?: ExtractionRecallAbortInfo;
  bootstrapSamples?: number;
  bootstrapSeed?: number;
  permutationSamples?: number;
  permutationSeed?: number;
}

/** Summarize completed `(item, condition)` results into per-condition breakdowns and all pairwise comparisons. */
export function summarizeExtractionRecall(
  results: readonly ExtractionItemResult[],
  meta: SummarizeExtractionRecallMeta,
): ExtractionRecallReport {
  const byCondition: Record<string, ConditionSummary> = {};
  let totalUsage: UsageSummary = { ...EMPTY_USAGE };

  for (const condition of meta.conditions) {
    const condResults = results.filter((r) => r.conditionId === condition.id);
    const completed = condResults.filter((r) => r.status === "completed");
    const errored = condResults.filter((r) => r.status !== "completed");

    // Deduplicate per-call metrics by `spanId` so paired spans are never double-counted in cost/observations.
    const uniqueCompletedCalls = new Map<string, ExtractionItemResult>();
    const uniqueAllCalls = new Map<string, ExtractionItemResult>();
    for (const r of condResults) {
      if (!uniqueAllCalls.has(r.spanId)) uniqueAllCalls.set(r.spanId, r);
      if (r.status === "completed" && !uniqueCompletedCalls.has(r.spanId)) {
        uniqueCompletedCalls.set(r.spanId, r);
      }
    }

    let condUsage: UsageSummary = { ...EMPTY_USAGE };
    for (const callRec of uniqueAllCalls.values()) {
      condUsage = addUsage(condUsage, callRec.usage);
    }
    const extraUsage = meta.extraUsageByCondition?.[condition.id];
    if (extraUsage) {
      condUsage = addUsage(condUsage, extraUsage);
    }
    totalUsage = addUsage(totalUsage, condUsage);

    const completedCalls = [...uniqueCompletedCalls.values()];
    const calls = completedCalls.length;
    const parseValidCalls = completedCalls.filter((c) => c.parseValid).length;
    const meanObservationsPerCall = mean(completedCalls.map((c) => c.observationsCount));
    const meanCostPerCall = mean(completedCalls.map((c) => c.cost));
    const meanLatencyMsPerCall = mean(completedCalls.map((c) => c.latencyMs));

    const overall = buildRecallCell(
      completed.filter((r) => r.hit).length,
      completed.length,
    );

    const byKind: Record<string, RecallCell> = {};
    for (const kind of meta.kinds) {
      const kindRows = completed.filter((r) => r.kind === kind);
      byKind[kind] = buildRecallCell(kindRows.filter((r) => r.hit).length, kindRows.length);
    }

    const labelledRows = completed.filter((r) => r.labelled);
    const unlabelledRows = completed.filter((r) => !r.labelled);
    const byLabelled = {
      labelled: buildRecallCell(labelledRows.filter((r) => r.hit).length, labelledRows.length),
      unlabelled: buildRecallCell(unlabelledRows.filter((r) => r.hit).length, unlabelledRows.length),
    };

    const headRows = completed.filter((r) => r.placement === "head");
    const midRows = completed.filter((r) => r.placement === "mid");
    const tailRows = completed.filter((r) => r.placement === "tail");
    const unplacedRows = completed.filter((r) => r.placement === undefined);

    byCondition[condition.id] = {
      condition,
      itemsTotal: condResults.length,
      itemsCompleted: completed.length,
      itemsErrored: errored.length,
      calls,
      parseValidCalls,
      ...(calls > 0 ? { parseValidRate: parseValidCalls / calls } : {}),
      overall,
      byKind,
      byLabelled,
      byPlacement: {
        head: buildRecallCell(headRows.filter((r) => r.hit).length, headRows.length),
        mid: buildRecallCell(midRows.filter((r) => r.hit).length, midRows.length),
        tail: buildRecallCell(tailRows.filter((r) => r.hit).length, tailRows.length),
        ...(unplacedRows.length > 0
          ? { unplaced: buildRecallCell(unplacedRows.filter((r) => r.hit).length, unplacedRows.length) }
          : {}),
      },
      meanObservationsPerCall,
      meanCostPerCall,
      meanLatencyMsPerCall,
      totalUsage: condUsage,
      totalCost: condUsage.cost,
    };
  }

  const pairedComparisons: ConditionPairComparison[] = [];
  for (let i = 0; i < meta.conditions.length; i += 1) {
    for (let j = i + 1; j < meta.conditions.length; j += 1) {
      pairedComparisons.push(
        compareConditionPair(meta.conditions[i]!.id, meta.conditions[j]!.id, results, {
          bootstrapSamples: meta.bootstrapSamples,
          bootstrapSeed: meta.bootstrapSeed,
          permutationSamples: meta.permutationSamples,
          permutationSeed: meta.permutationSeed,
        }),
      );
    }
  }

  const sortedResults = [...results].sort(
    (a, b) => a.itemId.localeCompare(b.itemId) || a.conditionId.localeCompare(b.conditionId),
  );

  return {
    generatedAt: new Date().toISOString(),
    probeVersion: PROBE_VERSION,
    ...(meta.split ? { split: meta.split } : {}),
    spanMode: meta.spanMode,
    variants: [...meta.variants],
    trials: [...meta.trials],
    kinds: [...meta.kinds],
    conditions: [...meta.conditions],
    itemCount: meta.itemCount,
    spanCount: meta.spanCount,
    plannedCalls: meta.plannedCalls,
    reusedResults: meta.reusedResults ?? 0,
    byCondition,
    pairedComparisons,
    totalUsage,
    totalSpend: totalUsage.cost,
    ...(meta.aborted ? { aborted: meta.aborted } : {}),
    results: sortedResults,
  };
}

export interface RunExtractionRecallOptions {
  items: readonly ExtractionRecallItem[];
  conditions: readonly ExtractionCondition[];
  spanMode: ExtractionSpanMode;
  complete: ExtractionCompletionDriver;
  split?: string;
  outDir?: string;
  existingResults?: readonly ExtractionItemResult[];
  concurrency?: number;
  timeoutMs?: number;
  promptRegistry?: Readonly<Record<string, PromptVariantTransform>>;
  maxSpanChars?: number;
  outputIndexThresholdChars?: number;
  bootstrapSamples?: number;
  bootstrapSeed?: number;
  permutationSamples?: number;
  permutationSeed?: number;
  onProgress?: (message: string) => void;
  onItemResult?: (result: ExtractionItemResult) => void | Promise<void>;
}

function extractUsageFromThrownError(error: unknown): UsageSummary {
  if (error instanceof MemoryRunnerError) {
    return addUsage(EMPTY_USAGE, error.usage);
  }
  if (error && typeof error === "object" && "usage" in error) {
    const maybeUsage = (error as { usage?: Partial<UsageSummary> }).usage;
    if (maybeUsage && typeof maybeUsage === "object") {
      return {
        inputTokens: typeof maybeUsage.inputTokens === "number" ? maybeUsage.inputTokens : 0,
        outputTokens: typeof maybeUsage.outputTokens === "number" ? maybeUsage.outputTokens : 0,
        cacheReadTokens: typeof maybeUsage.cacheReadTokens === "number" ? maybeUsage.cacheReadTokens : 0,
        cacheWriteTokens: typeof maybeUsage.cacheWriteTokens === "number" ? maybeUsage.cacheWriteTokens : 0,
        cost: typeof maybeUsage.cost === "number" ? maybeUsage.cost : 0,
        modelCalls: typeof maybeUsage.modelCalls === "number" ? maybeUsage.modelCalls : 0,
      };
    }
  }
  return { ...EMPTY_USAGE };
}

/**
 * Execute the extraction-recall benchmark across all `(span, condition)` pairs with bounded
 * concurrency, `--resume` reuse, per-(item, condition) persistence, and fail-fast abort on quota or
 * transient provider errors.
 */
export async function runExtractionRecall(
  options: RunExtractionRecallOptions,
): Promise<ExtractionRecallReport> {
  const registry = options.promptRegistry ?? PROMPT_VARIANTS;
  for (const cond of options.conditions) {
    resolvePromptVariant(cond.promptVariant, registry);
  }
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? DEFAULT_EXTRACTION_CONCURRENCY));
  const timeoutMs = options.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS;
  const spans = composeExtractionSpans(options.items, options.spanMode, {
    maxSpanChars: options.maxSpanChars,
    outputIndexThresholdChars: options.outputIndexThresholdChars,
  });

  // Index reusable completed results by `(itemId, conditionId)` matching the current span composition.
  const existingMap = new Map<string, ExtractionItemResult>();
  for (const rec of options.existingResults ?? []) {
    if (rec.status === "completed") {
      existingMap.set(itemResultKey(rec.itemId, rec.conditionId), rec);
    }
  }

  interface ScheduledCall {
    span: ComposedExtractionSpan;
    condition: ExtractionCondition;
  }

  const collected: ExtractionItemResult[] = [];
  const queue: ScheduledCall[] = [];
  let reusedResults = 0;

  for (const span of spans) {
    for (const condition of options.conditions) {
      const allReused = span.items.every((item) => {
        const prev = existingMap.get(itemResultKey(item.id, condition.id));
        return prev !== undefined && prev.spanMode === options.spanMode && prev.spanId === span.id;
      });
      if (allReused) {
        for (const item of span.items) {
          collected.push(existingMap.get(itemResultKey(item.id, condition.id))!);
          reusedResults += 1;
        }
      } else {
        queue.push({ span, condition });
      }
    }
  }

  const runController = new AbortController();
  const extraUsageByCondition: Record<string, UsageSummary> = {};
  let aborted: ExtractionRecallAbortInfo | undefined;
  let nextIdx = 0;
  let completedCalls = 0;
  const totalScheduledCalls = queue.length;

  const recordExtraUsage = (conditionId: string, usage: UsageSummary): void => {
    if (usage.cost === 0 && usage.modelCalls === 0 && usage.inputTokens === 0 && usage.outputTokens === 0) {
      return;
    }
    extraUsageByCondition[conditionId] = addUsage(
      extraUsageByCondition[conditionId] ?? { ...EMPTY_USAGE },
      usage,
    );
  };

  if (queue.length > 0) {
    const workerCount = Math.min(concurrency, queue.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (!aborted) {
        const idx = nextIdx;
        if (idx >= queue.length) break;
        nextIdx += 1;
        const task = queue[idx]!;
        const { span, condition } = task;
        const { systemPrompt, userMessage } = applyPromptVariant(span, condition.promptVariant, registry);
        const started = performance.now();

        try {
          const completion = await options.complete({
            condition,
            span,
            systemPrompt,
            userMessage,
            signal: runController.signal,
            timeoutMs,
          });
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          const allowedSet =
            span.allowedOutputIds.length > 0 ? new Set(span.allowedOutputIds) : undefined;
          const parsed: ParsedLedgerDrafts = parseLedgerDraftsWithTelemetry(completion.text, {
            version: 2,
            ...(allowedSet ? { allowedOutputIds: allowedSet } : {}),
          });
          const usage = addUsage(EMPTY_USAGE, completion.usage);
          const pairedItemIds = span.items.map((item) => item.id);
          const allocatedCost = usage.cost / pairedItemIds.length;

          for (let pos = 0; pos < span.items.length; pos += 1) {
            const item = span.items[pos]!;
            const hit = scoreExtractionDrafts(parsed.drafts, item.decisiveValues);
            const record: ExtractionItemResult = {
              id: itemResultKey(item.id, condition.id),
              status: "completed",
              itemId: item.id,
              spanId: span.id,
              spanMode: span.mode,
              pairedItemIds,
              spanPosition: pos,
              conditionId: condition.id,
              provider: condition.provider,
              modelId: condition.modelId,
              thinkingLevel: condition.thinkingLevel,
              promptVariant: condition.promptVariant,
              variantId: item.variantId,
              split: item.split,
              trial: item.trial,
              seed: item.seed,
              kind: item.kind,
              ...(item.placement !== undefined ? { placement: item.placement } : {}),
              labelled: item.labelled,
              outputLength: item.outputLength,
              decisiveValues: item.decisiveValues,
              hit,
              parseValid: parsed.parseValid,
              observationsCount: parsed.drafts.length,
              draftsReceived: parsed.draftsReceived,
              dropped: parsed.dropped,
              drafts: parsed.drafts,
              outputDescriptions: parsed.outputDescriptions,
              usage,
              cost: usage.cost,
              allocatedCost,
              latencyMs,
              rawText: completion.text,
            };
            if (options.outDir) {
              await writeExtractionItemResult(options.outDir, record);
            }
            await options.onItemResult?.(record);
            collected.push(record);
          }

          completedCalls += 1;
          const hitSummary = span.items
            .map((item) => {
              const hit = scoreExtractionDrafts(parsed.drafts, item.decisiveValues);
              return `${item.kind}=${hit ? "hit" : "miss"}`;
            })
            .join(", ");
          options.onProgress?.(
            `[${completedCalls}/${totalScheduledCalls}] ${span.id} @ ${condition.id}: ${hitSummary}, obs=${parsed.drafts.length}, parseValid=${parsed.parseValid}, cost=$${usage.cost.toFixed(4)}, ${latencyMs}ms`,
          );
        } catch (error) {
          const latencyMs = Math.max(0, Math.round(performance.now() - started));
          const errUsage = extractUsageFromThrownError(error);
          const errorMessage = error instanceof Error ? error.message : String(error);

          // If another worker already aborted the run on quota/transient, treat our own failure/cancellation as not-run.
          if (runController.signal.aborted && aborted) {
            recordExtraUsage(condition.id, errUsage);
            break;
          }

          const errorKind = classifyProviderError(error);
          if (errorKind === "quota" || errorKind === "transient") {
            recordExtraUsage(condition.id, errUsage);
            if (!aborted) {
              aborted = {
                reason: errorKind,
                conditionId: condition.id,
                spanId: span.id,
                itemIds: span.items.map((item) => item.id),
                errorMessage,
                notRunCalls: 0,
                notRunItems: 0,
                ...(options.outDir ? { resumeHint: `--resume ${path.resolve(options.outDir)}` } : {}),
              };
              runController.abort();
              const label = errorKind === "quota" ? "quota/rate-limit error" : "transient provider error";
              options.onProgress?.(
                `stopping run on ${label} in ${span.id} @ ${condition.id}: ${errorMessage}`,
              );
            }
            break;
          }

          // Non-quota, non-transient error: record errored item results (never reused on resume) and continue.
          const pairedItemIds = span.items.map((item) => item.id);
          const allocatedCost = errUsage.cost / pairedItemIds.length;
          for (let pos = 0; pos < span.items.length; pos += 1) {
            const item = span.items[pos]!;
            const errRecord: ExtractionItemResult = {
              id: itemResultKey(item.id, condition.id),
              status: "error",
              itemId: item.id,
              spanId: span.id,
              spanMode: span.mode,
              pairedItemIds,
              spanPosition: pos,
              conditionId: condition.id,
              provider: condition.provider,
              modelId: condition.modelId,
              thinkingLevel: condition.thinkingLevel,
              promptVariant: condition.promptVariant,
              variantId: item.variantId,
              split: item.split,
              trial: item.trial,
              seed: item.seed,
              kind: item.kind,
              ...(item.placement !== undefined ? { placement: item.placement } : {}),
              labelled: item.labelled,
              outputLength: item.outputLength,
              decisiveValues: item.decisiveValues,
              hit: false,
              parseValid: false,
              observationsCount: 0,
              draftsReceived: 0,
              dropped: emptyLedgerDropCounts(),
              drafts: [],
              outputDescriptions: {},
              usage: errUsage,
              cost: errUsage.cost,
              allocatedCost,
              latencyMs,
              errorMessage,
              errorKind,
            };
            await options.onItemResult?.(errRecord);
            collected.push(errRecord);
          }
          options.onProgress?.(
            `error in ${span.id} @ ${condition.id} (${errorKind}): ${errorMessage}`,
          );
        }
      }
    });
    await Promise.all(workers);
  }

  if (aborted) {
    const completedKeySet = new Set(
      collected.filter((r) => r.status === "completed").map((r) => itemResultKey(r.itemId, r.conditionId)),
    );
    let notRunCalls = 0;
    let notRunItems = 0;
    for (const span of spans) {
      for (const condition of options.conditions) {
        const missing = span.items.filter(
          (item) => !completedKeySet.has(itemResultKey(item.id, condition.id)),
        );
        if (missing.length > 0) {
          notRunCalls += 1;
          notRunItems += missing.length;
        }
      }
    }
    aborted.notRunCalls = notRunCalls;
    aborted.notRunItems = notRunItems;
  }

  const variants = [...new Set(options.items.map((item) => item.variantId))];
  const trials = [...new Set(options.items.map((item) => item.trial))].sort((a, b) => a - b);
  const kindsSet = new Set(options.items.map((item) => item.kind));
  const kinds = TEST_DISCOVERY_KINDS.filter((kind) => kindsSet.has(kind));

  return summarizeExtractionRecall(collected, {
    split: options.split,
    spanMode: options.spanMode,
    variants,
    trials,
    kinds,
    conditions: options.conditions,
    itemCount: options.items.length,
    spanCount: spans.length,
    plannedCalls: spans.length * options.conditions.length,
    reusedResults,
    extraUsageByCondition,
    aborted,
    bootstrapSamples: options.bootstrapSamples,
    bootstrapSeed: options.bootstrapSeed,
    permutationSamples: options.permutationSamples,
    permutationSeed: options.permutationSeed,
  });
}

/** Heuristic assumed output+reasoning tokens per extraction call used only for dry-run cost estimates. */
export const ESTIMATED_OUTPUT_TOKENS_BY_THINKING: Readonly<Record<ThinkingLevel, number>> = {
  off: 300,
  minimal: 400,
  low: 600,
  medium: 1_200,
  high: 2_400,
  xhigh: 3_600,
  max: 4_800,
};

export interface DryRunConditionEstimate {
  condition: ExtractionCondition;
  totalCalls: number;
  reusedCalls: number;
  remainingCalls: number;
  estimatedInputTokens: number;
  assumedOutputTokensPerCall: number;
  estimatedOutputTokens: number;
  remainingInputTokens: number;
  remainingOutputTokens: number;
  inputOnlyCost?: number;
  estimatedTotalCost?: number;
  remainingEstimatedCost?: number;
}

export interface ExtractionDryRunPlan {
  split: string;
  variants: string[];
  trials: number[];
  kinds: ExtractionDiscoveryKind[];
  spanMode: ExtractionSpanMode;
  itemCount: number;
  spanCount: number;
  conditions: ExtractionCondition[];
  totalCalls: number;
  reusedCalls: number;
  remainingCalls: number;
  reusedItems: number;
  remainingItems: number;
  meanSpanChars: number;
  minSpanChars: number;
  maxSpanChars: number;
  modelPricing?: {
    provider: string;
    modelId: string;
    inputPerMillion: number;
    outputPerMillion: number;
    cacheReadPerMillion: number;
    /** Set when `provider/modelId` was not in the local catalog and prices were borrowed from another provider hosting `modelId`. */
    fallbackFromRequestedProvider?: string;
  };
  byCondition: DryRunConditionEstimate[];
  totalEstimatedInputTokens: number;
  totalEstimatedOutputTokens: number;
  totalInputOnlyCost?: number;
  totalEstimatedCost?: number;
  remainingEstimatedCost?: number;
}

function estimateCallCost(
  model: Model<Api>,
  inputTokens: number,
  outputTokens: number,
): { input: number; output: number; total: number } {
  const usage: Usage = {
    input: inputTokens,
    output: outputTokens,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: inputTokens + outputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
  const cost = calculateCost(model, usage);
  return { input: cost.input, output: cost.output, total: cost.total };
}

/** Build a dry-run execution plan with exact prompt sizes and model-price cost estimates (zero model calls). */
export function buildExtractionDryRunPlan(options: {
  split: string;
  items: readonly ExtractionRecallItem[];
  conditions: readonly ExtractionCondition[];
  spanMode: ExtractionSpanMode;
  model?: Model<Api>;
  /** When `model` comes from another provider hosting the same model id, record the originally requested provider for display. */
  pricingFallbackFromRequestedProvider?: string;
  existingResults?: readonly ExtractionItemResult[];
  promptRegistry?: Readonly<Record<string, PromptVariantTransform>>;
  maxSpanChars?: number;
  outputIndexThresholdChars?: number;
}): ExtractionDryRunPlan {
  const registry = options.promptRegistry ?? PROMPT_VARIANTS;
  const spans = composeExtractionSpans(options.items, options.spanMode, {
    maxSpanChars: options.maxSpanChars,
    outputIndexThresholdChars: options.outputIndexThresholdChars,
  });

  const existingMap = new Map<string, ExtractionItemResult>();
  for (const rec of options.existingResults ?? []) {
    if (rec.status === "completed") {
      existingMap.set(itemResultKey(rec.itemId, rec.conditionId), rec);
    }
  }

  const spanCharLengths = spans.map((span) => span.serialized.charsFinal);
  const meanSpanChars = Math.round(mean(spanCharLengths));
  const minSpanChars = spanCharLengths.length > 0 ? Math.min(...spanCharLengths) : 0;
  const maxSpanChars = spanCharLengths.length > 0 ? Math.max(...spanCharLengths) : 0;

  let totalCalls = 0;
  let reusedCalls = 0;
  let reusedItems = 0;
  let remainingItems = 0;
  let totalEstimatedInputTokens = 0;
  let totalEstimatedOutputTokens = 0;
  let totalInputOnlyCost = 0;
  let totalEstimatedCost = 0;
  let remainingEstimatedCost = 0;
  const byCondition: DryRunConditionEstimate[] = [];

  for (const condition of options.conditions) {
    const assumedOutPerCall =
      ESTIMATED_OUTPUT_TOKENS_BY_THINKING[condition.thinkingLevel] * (options.spanMode === "pair" ? 1.5 : 1);
    const outTokensPerCall = Math.round(assumedOutPerCall);
    let condReusedCalls = 0;
    let condInputTokens = 0;
    let condOutputTokens = 0;
    let condRemainingInputTokens = 0;
    let condRemainingOutputTokens = 0;
    let condInputCost = 0;
    let condTotalCost = 0;
    let condRemainingCost = 0;

    for (const span of spans) {
      const { systemPrompt, userMessage } = applyPromptVariant(span, condition.promptVariant, registry);
      const inTokens = estimateLedgerTokens(systemPrompt) + estimateLedgerTokens(userMessage);
      const isReused = span.items.every((item) => {
        const prev = existingMap.get(itemResultKey(item.id, condition.id));
        return prev !== undefined && prev.spanMode === options.spanMode && prev.spanId === span.id;
      });

      condInputTokens += inTokens;
      condOutputTokens += outTokensPerCall;
      if (isReused) {
        condReusedCalls += 1;
        reusedItems += span.items.length;
      } else {
        condRemainingInputTokens += inTokens;
        condRemainingOutputTokens += outTokensPerCall;
        remainingItems += span.items.length;
      }

      if (options.model) {
        const callCost = estimateCallCost(options.model, inTokens, outTokensPerCall);
        condInputCost += callCost.input;
        condTotalCost += callCost.total;
        if (!isReused) condRemainingCost += callCost.total;
      }
    }

    const condTotalCalls = spans.length;
    const condRemainingCalls = condTotalCalls - condReusedCalls;
    totalCalls += condTotalCalls;
    reusedCalls += condReusedCalls;
    totalEstimatedInputTokens += condInputTokens;
    totalEstimatedOutputTokens += condOutputTokens;
    totalInputOnlyCost += condInputCost;
    totalEstimatedCost += condTotalCost;
    remainingEstimatedCost += condRemainingCost;

    byCondition.push({
      condition,
      totalCalls: condTotalCalls,
      reusedCalls: condReusedCalls,
      remainingCalls: condRemainingCalls,
      estimatedInputTokens: condInputTokens,
      assumedOutputTokensPerCall: outTokensPerCall,
      estimatedOutputTokens: condOutputTokens,
      remainingInputTokens: condRemainingInputTokens,
      remainingOutputTokens: condRemainingOutputTokens,
      ...(options.model
        ? {
            inputOnlyCost: condInputCost,
            estimatedTotalCost: condTotalCost,
            remainingEstimatedCost: condRemainingCost,
          }
        : {}),
    });
  }

  const variants = [...new Set(options.items.map((item) => item.variantId))];
  const trials = [...new Set(options.items.map((item) => item.trial))].sort((a, b) => a - b);
  const kindsSet = new Set(options.items.map((item) => item.kind));
  const kinds = TEST_DISCOVERY_KINDS.filter((kind) => kindsSet.has(kind));

  return {
    split: options.split,
    variants,
    trials,
    kinds,
    spanMode: options.spanMode,
    itemCount: options.items.length,
    spanCount: spans.length,
    conditions: [...options.conditions],
    totalCalls,
    reusedCalls,
    remainingCalls: totalCalls - reusedCalls,
    reusedItems,
    remainingItems,
    meanSpanChars,
    minSpanChars,
    maxSpanChars,
    ...(options.model
      ? {
          modelPricing: {
            provider: options.model.provider,
            modelId: options.model.id,
            inputPerMillion: options.model.cost.input,
            outputPerMillion: options.model.cost.output,
            cacheReadPerMillion: options.model.cost.cacheRead,
            ...(options.pricingFallbackFromRequestedProvider
              ? { fallbackFromRequestedProvider: options.pricingFallbackFromRequestedProvider }
              : {}),
          },
          totalInputOnlyCost,
          totalEstimatedCost,
          remainingEstimatedCost,
        }
      : {}),
    byCondition,
    totalEstimatedInputTokens,
    totalEstimatedOutputTokens,
  };
}

export function renderDryRunPlan(
  plan: ExtractionDryRunPlan,
  extra?: {
    concurrency?: number;
    timeoutMs?: number;
    modelsStorePath?: string;
    refreshModels?: boolean;
    resumeDir?: string;
    modelLabel?: string;
  },
): string {
  const lines: string[] = [
    `Plan: ${plan.itemCount} item(s) (${plan.variants.length} variant(s) [split=${plan.split}: ${plan.variants.join(", ")}] x ${plan.trials.length} trial(s) [${plan.trials.join(",")}] x kinds [${plan.kinds.join(", ")}])`,
    `Spans: ${plan.spanCount} span(s) (mode=${plan.spanMode}; serialized span chars: mean=${plan.meanSpanChars}, min=${plan.minSpanChars}, max=${plan.maxSpanChars})`,
    `Conditions (${plan.conditions.length}): ${plan.conditions.map((c) => `${c.id} (${c.provider}/${c.modelId})`).join(", ")}`,
    `Model calls: ${plan.totalCalls} total (${plan.spanCount} spans x ${plan.conditions.length} conditions)${plan.reusedCalls > 0 ? ` — ${plan.reusedCalls} reused, ${plan.remainingCalls} remaining` : ""}`,
  ];
  if (extra?.concurrency !== undefined || extra?.timeoutMs !== undefined) {
    lines.push(
      `Execution: concurrency=${extra.concurrency ?? DEFAULT_EXTRACTION_CONCURRENCY}, timeoutMs=${extra.timeoutMs ?? DEFAULT_LEDGER_TIMEOUT_MS}, retries=0 (stop on quota/transient)`,
    );
  }
  if (plan.modelPricing) {
    const pricingLabel = plan.modelPricing.fallbackFromRequestedProvider
      ? `fallback from ${plan.modelPricing.provider}/${plan.modelPricing.modelId}; ${plan.modelPricing.fallbackFromRequestedProvider}/${plan.modelPricing.modelId} not in local models-store — pass --provider ${plan.modelPricing.provider} or --refresh-models`
      : `${plan.modelPricing.provider}/${plan.modelPricing.modelId}`;
    lines.push(
      `Listed pricing (${pricingLabel}): $${plan.modelPricing.inputPerMillion.toFixed(4)} / 1M input tokens, $${plan.modelPricing.outputPerMillion.toFixed(4)} / 1M output tokens`,
      `Estimated tokens (all planned calls): ~${plan.totalEstimatedInputTokens.toLocaleString("en-US")} input (chars/4) + ~${plan.totalEstimatedOutputTokens.toLocaleString("en-US")} assumed output+reasoning`,
      `Estimated cost (all planned calls): $${(plan.totalEstimatedCost ?? 0).toFixed(4)} total (input-only floor: $${(plan.totalInputOnlyCost ?? 0).toFixed(4)})`,
    );
    for (const row of plan.byCondition) {
      lines.push(
        `  - ${row.condition.id}: ${row.totalCalls} call(s) (~${row.estimatedInputTokens.toLocaleString("en-US")} in, ~${row.assumedOutputTokensPerCall}/call out) -> ~$${(row.estimatedTotalCost ?? 0).toFixed(4)} (input floor $${(row.inputOnlyCost ?? 0).toFixed(4)})`,
      );
    }
    if (plan.reusedCalls > 0) {
      lines.push(
        `Estimated remaining cost (${plan.remainingCalls} call(s)): ~$${(plan.remainingEstimatedCost ?? 0).toFixed(4)}`,
      );
    }
  } else {
    lines.push(
      `Estimated tokens (all planned calls): ~${plan.totalEstimatedInputTokens.toLocaleString("en-US")} input (chars/4) + ~${plan.totalEstimatedOutputTokens.toLocaleString("en-US")} assumed output+reasoning`,
      `Estimated cost: unavailable (model ${extra?.modelLabel ?? `${plan.conditions[0]?.provider ?? DEFAULT_EXTRACTION_PROVIDER}/${plan.conditions[0]?.modelId ?? DEFAULT_EXTRACTION_MODEL}`} not found in local catalog/models-store; check --provider, --model, --models-store, or run with --refresh-models)`,
    );
  }
  if (extra?.resumeDir) {
    lines.push(
      `Resume: ${path.resolve(extra.resumeDir)} (${plan.reusedItems} item-condition result(s) reused across ${plan.reusedCalls} call(s), ${plan.remainingItems} item-condition result(s) / ${plan.remainingCalls} call(s) remaining)`,
    );
  }
  if (extra?.modelsStorePath) {
    lines.push(
      `Models store: ${extra.modelsStorePath} (refresh=${extra.refreshModels ? "on" : "off"})`,
    );
  }
  lines.push("Nothing was run. Pass --live --yes to make paid model calls.", "");
  return lines.join("\n");
}

function formatPct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function formatSignedPp(diff: number): string {
  const pp = (diff * 100).toFixed(1);
  return diff >= 0 ? `+${pp}pp` : `${pp}pp`;
}

function formatRecallCell(cell: RecallCell | undefined): string {
  if (!cell || cell.total === 0 || cell.rate === undefined || !cell.ci95) return "n/a";
  return `${cell.hits}/${cell.total} (${formatPct(cell.rate)} [${formatPct(cell.ci95[0])}–${formatPct(cell.ci95[1])}])`;
}

function formatPValue(p: number | undefined): string {
  if (p === undefined) return "n/a";
  return p < 0.0001 ? "<0.0001" : p.toFixed(4);
}

/** Render a human-readable Markdown report for `report.md`. */
export function renderExtractionRecallMarkdown(report: ExtractionRecallReport): string {
  const condIds = report.conditions.map((c) => c.id);
  const lines: string[] = [
    `# Ledger Extraction Recall Benchmark (${report.spanMode} span)`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- Probe version: ${report.probeVersion}`,
    ...(report.split ? [`- Split: ${report.split}`] : []),
    `- Variants (${report.variants.length}): ${report.variants.join(", ") || "none"}`,
    `- Trials (${report.trials.length}): ${report.trials.join(", ") || "none"}`,
    `- Discovery kinds (${report.kinds.length}): ${report.kinds.join(", ") || "none"}`,
    `- Span mode: \`${report.spanMode}\` (${report.itemCount} items across ${report.spanCount} spans; ${report.plannedCalls} planned calls; ${report.reusedResults} reused item results)`,
    `- Conditions (${report.conditions.length}): ${report.conditions.map((c) => `\`${c.id}\` (${c.provider}/${c.modelId}, thinking=${c.thinkingLevel}, prompt=${c.promptVariant})`).join(", ")}`,
    `- Total spend: $${report.totalSpend.toFixed(4)} (${report.totalUsage.modelCalls} model calls, ${report.totalUsage.inputTokens} in / ${report.totalUsage.cacheReadTokens} cached / ${report.totalUsage.outputTokens} out tokens)`,
  ];

  if (report.aborted) {
    lines.push(
      `- **Stopped early (${report.aborted.reason})**: ${report.aborted.errorMessage} (${report.aborted.notRunCalls} call(s) / ${report.aborted.notRunItems} item-condition pair(s) not run)${report.aborted.resumeHint ? ` — resume with \`${report.aborted.resumeHint}\`` : ""}`,
    );
  }

  lines.push(
    "",
    "## Overall recall and cost per condition",
    "",
    `All single-condition Wilson 95% intervals are **${WILSON_INTERVAL_LABEL}**.`,
    "",
    "| Condition | Model | Thinking | Prompt | Overall recall (Wilson 95% CI, per item, descriptive) | Parse-valid calls | Mean obs / call | Mean cost / call | Mean latency | Condition spend |",
    "|---|---|---|---|---:|---:|---:|---:|---:|---:|",
  );

  for (const cond of report.conditions) {
    const sum = report.byCondition[cond.id]!;
    const parseText =
      sum.calls > 0 && sum.parseValidRate !== undefined
        ? `${sum.parseValidCalls}/${sum.calls} (${formatPct(sum.parseValidRate)})`
        : "n/a";
    lines.push(
      `| ${cond.id} | ${cond.provider}/${cond.modelId} | ${cond.thinkingLevel} | ${cond.promptVariant} | ${formatRecallCell(sum.overall)} | ${parseText} | ${sum.meanObservationsPerCall.toFixed(2)} | $${sum.meanCostPerCall.toFixed(4)} | ${Math.round(sum.meanLatencyMsPerCall)}ms | $${sum.totalCost.toFixed(4)} |`,
    );
  }

  lines.push(
    "",
    "## Recall by discovery kind",
    "",
    `Wilson 95% intervals are **${WILSON_INTERVAL_LABEL}**.`,
    "",
    `| Kind | ${condIds.join(" | ")} |`,
    `|---|${condIds.map(() => "---:").join("|")}|`,
  );
  for (const kind of report.kinds) {
    const cells = condIds.map((id) => formatRecallCell(report.byCondition[id]?.byKind[kind]));
    lines.push(`| ${kind} | ${cells.join(" | ")} |`);
  }

  lines.push(
    "",
    "## Recall by labelled / unlabelled",
    "",
    `Wilson 95% intervals are **${WILSON_INTERVAL_LABEL}**.`,
    "",
    `| Labelled | ${condIds.join(" | ")} |`,
    `|---|${condIds.map(() => "---:").join("|")}|`,
  );
  lines.push(
    `| labelled | ${condIds.map((id) => formatRecallCell(report.byCondition[id]?.byLabelled.labelled)).join(" | ")} |`,
    `| unlabelled | ${condIds.map((id) => formatRecallCell(report.byCondition[id]?.byLabelled.unlabelled)).join(" | ")} |`,
  );

  const hasUnplaced = condIds.some(
    (id) => (report.byCondition[id]?.byPlacement.unplaced?.total ?? 0) > 0,
  );
  lines.push(
    "",
    "## Recall by placement",
    "",
    `Wilson 95% intervals are **${WILSON_INTERVAL_LABEL}**. \`d-invariant\` is a file read rather than a positioned tool-output line and is shown separately under \`unplaced\` when present.`,
    "",
    `| Placement | ${condIds.join(" | ")} |`,
    `|---|${condIds.map(() => "---:").join("|")}|`,
  );
  for (const placement of ["head", "mid", "tail"] as const) {
    lines.push(
      `| ${placement} | ${condIds.map((id) => formatRecallCell(report.byCondition[id]?.byPlacement[placement])).join(" | ")} |`,
    );
  }
  if (hasUnplaced) {
    lines.push(
      `| unplaced (file read) | ${condIds.map((id) => formatRecallCell(report.byCondition[id]?.byPlacement.unplaced)).join(" | ")} |`,
    );
  }

  if (report.pairedComparisons.length > 0) {
    lines.push(
      "",
      "## Paired condition comparisons",
      "",
      "Each row compares `candidate - baseline` over the exact same matched items. Contingency counts are `(baseline, candidate)`: `(hit, hit) / (hit, miss) / (miss, hit) / (miss, miss)`. `McNemar p` is the exact two-sided McNemar test on the discordant pairs `(hit, miss)` vs `(miss, hit)`. Cluster columns treat `(variantId, trial)` as the independent resampling unit using `pairedBootstrap` (95% CI, labelled `unreliable (n<6)` when `n < 6`) and `pairedSignFlipPValue` from `compaction-stress.ts`.",
      "",
      "| Comparison (cand vs base) | Matched | (hit,hit)/(hit,miss)/(miss,hit)/(miss,miss) | Base / Cand | Diff (cand - base) | Exact McNemar p | Cluster n | Cluster diff (95% bootstrap CI) | Cluster sign-flip p |",
      "|---|---:|---|---:|---:|---:|---:|---:|---:|",
    );
    for (const pair of report.pairedComparisons) {
      const label = `${pair.candidateConditionId} vs ${pair.baselineConditionId}`;
      const counts = `${pair.hitHit} / ${pair.hitMiss} / ${pair.missHit} / ${pair.missMiss}`;
      const rates =
        pair.baselineRecall !== undefined && pair.candidateRecall !== undefined
          ? `${formatPct(pair.baselineRecall)} / ${formatPct(pair.candidateRecall)}`
          : "n/a";
      const diff = pair.recallDifference !== undefined ? formatSignedPp(pair.recallDifference) : "n/a";
      const mcnemar = formatPValue(pair.mcnemarExactPValue);
      const cl = pair.cluster;
      const clusterDiff =
        cl.meanDifference !== undefined && cl.bootstrap95 && cl.clusters > 0
          ? `${formatSignedPp(cl.meanDifference)} [${formatSignedPp(cl.bootstrap95[0])}, ${formatSignedPp(cl.bootstrap95[1])}]${cl.ciUnreliable ? " (unreliable, n<6)" : ""}`
          : "n/a";
      const clusterPerm =
        cl.permutationPValue !== undefined
          ? `${formatPValue(cl.permutationPValue)} (${cl.permutationMethod === "monte-carlo" ? "MC" : "exact"})`
          : "n/a";
      lines.push(
        `| ${label} | ${pair.matchedItems}${pair.unmatchedItems > 0 ? ` (${pair.unmatchedItems} unm)` : ""} | ${counts} | ${rates} | ${diff} | ${mcnemar} | ${cl.clusters} | ${clusterDiff} | ${clusterPerm} |`,
      );
    }
  }

  lines.push("");
  return lines.join("\n");
}
