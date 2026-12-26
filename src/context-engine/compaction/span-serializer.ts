import { contentText, type ToolResultMessage } from "@earendil-works/pi-ai";
import { redactSecrets, redactValueDeep } from "../../memory/redaction.js";
import { neutralizeStructuralTags } from "../structural-tags.js";
import {
  condenseToolResult,
  DEFAULT_CONDENSE_OPTIONS,
  type CompactionMessage,
} from "./observation-condenser.js";

export const DEFAULT_SPAN_MAX_CHARS = 400_000;
export const DEFAULT_USER_INSTRUCTIONS_MAX_CHARS = 32_000;
export const DEFAULT_MAX_TOOL_ARG_VALUE_CHARS = 500;
export const DEFAULT_MAX_TOOL_CALL_ARGS_CHARS = 1_500;

const USER_TEXT_SEPARATOR_CHARS = "\n\n---\n\n".length;
const MIN_USER_MESSAGE_BUDGET_CHARS = 64;

/** Matches chunk headers emitted by `chunkToolOutput` in `observation-condenser.ts`. */
const CONDENSER_CHUNK_HEADER_RE = /^\[Tool output \([^,]+, part \d+\/\d+\)\]\n/;

/** Matches line-leading role headers that untrusted text could try to spoof. */
const SPOOFED_ROLE_MARKER_RE =
  /^([ \t]*)\[(User|Assistant|Assistant tool calls|Tool result|Bash execution|Custom|Branch summary|Compaction summary)\b/gim;

export interface SpanSerializerOptions {
  /** Global character budget for the serialized span. Default 400,000. */
  maxChars?: number;
  /** Dedicated character budget for isolated `userTexts` (applied per message after redaction). Default `min(32_000, maxChars)`. */
  maxUserChars?: number;
  /** Maximum characters kept per tool-call argument value before capping. Default 500. */
  maxToolArgValueChars?: number;
  /** Maximum total characters kept for one tool call's formatted arguments. Default 1,500. */
  maxToolCallArgsChars?: number;
  /** Optional map from `toolCallId` to stable output id (e.g. `O01`) for long ephemeral tool results. */
  outputIdsByToolCallId?: ReadonlyMap<string, string>;
}

export type SpanTurnRole =
  | "user"
  | "assistant"
  | "assistant-tool-calls"
  | "tool-result"
  | "bash-execution"
  | "custom"
  | "branch-summary"
  | "compaction-summary";

export interface SerializedSpanTurn {
  role: SpanTurnRole;
  content: string;
}

export interface SerializedSpan {
  text: string;
  /** Structured turns (role + redacted/neutralized body) for safe container wrapping without tag preservation exceptions. */
  turns: SerializedSpanTurn[];
  /** Redacted verbatim text of actual `role: "user"` messages in this span (for isolated user-rule extraction). */
  userTexts: string[];
  charsOriginal: number;
  charsFinal: number;
  toolResultsTotal: number;
  toolResultsShrunk: number;
  condenserChunksDetected: boolean;
}

interface RenderedSegment {
  role: SpanTurnRole;
  header: string;
  prefix: string;
  body: string;
  suffix: string;
  isToolResult: boolean;
  toolName?: string;
  sourceMessage?: ToolResultMessage;
  shrunk: boolean;
}

export function isCondenserChunkText(text: string): boolean {
  return CONDENSER_CHUNK_HEADER_RE.test(text);
}

function neutralizeUntrustedBody(text: string): string {
  // Always redact secrets BEFORE any truncation or structural neutralization so multi-line secrets
  // (e.g. PEM blocks) are scrubbed intact before elision can strip their closing marker.
  const redacted = redactSecrets(text).content;
  const tagsNeutralized = neutralizeStructuralTags(redacted);
  return tagsNeutralized.replace(SPOOFED_ROLE_MARKER_RE, "$1\\[$2");
}

function sanitizeIdentifier(raw: string): string {
  return neutralizeStructuralTags(redactSecrets(raw).content);
}

function sanitizeUserBody(text: string): { sanitized: string; redactedRaw: string } {
  const redactedRaw = redactSecrets(text).content;
  const tagsNeutralized = neutralizeStructuralTags(redactedRaw);
  const sanitized = tagsNeutralized.replace(SPOOFED_ROLE_MARKER_RE, "$1\\[$2");
  return { sanitized, redactedRaw };
}

function capArgValue(serializedValue: string, maxChars: number): string {
  if (serializedValue.length <= maxChars) return serializedValue;
  const omitted = serializedValue.length - maxChars;
  const note = `... [${omitted} chars omitted]`;
  const keep = Math.max(16, maxChars - note.length);
  return `${serializedValue.slice(0, keep)}${note}`;
}

function formatToolArgs(
  args: Record<string, unknown> | undefined,
  maxArgValueChars: number,
  maxToolCallArgsChars: number,
): string {
  if (!args) return "";
  // Redact structured arguments BEFORE JSON-stringifying as well as after so quoting/escaping
  // never weakens secret detection, while non-secret arguments remain byte-identical.
  const safeArgs = redactValueDeep(args) as Record<string, unknown>;
  const formatted = Object.entries(safeArgs)
    .map(([key, value]) => {
      let serialized: string;
      try {
        serialized = JSON.stringify(value);
      } catch {
        serialized = String(value);
      }
      // Redact key and value together before any truncation so secret assignments like
      // `api_token="long..."` are scrubbed intact prior to capping.
      const safeKey = neutralizeStructuralTags(key);
      const redactedPair = redactSecrets(`${safeKey}=${serialized}`).content;
      const eqIdx = redactedPair.indexOf("=");
      const renderedKey = eqIdx >= 0 ? redactedPair.slice(0, eqIdx) : safeKey;
      const renderedVal = eqIdx >= 0 ? redactedPair.slice(eqIdx + 1) : redactedPair;
      const cleanVal = neutralizeStructuralTags(renderedVal).replace(SPOOFED_ROLE_MARKER_RE, "$1\\[$2");
      return `${renderedKey}=${capArgValue(cleanVal, maxArgValueChars)}`;
    })
    .join(", ");
  return capArgValue(formatted, maxToolCallArgsChars);
}

function formatBashExecutionBody(msg: Extract<CompactionMessage, { role: "bashExecution" }>): string {
  let text = `Ran \`${msg.command}\`\n`;
  text += msg.output ? msg.output : "(no output)";
  if (msg.cancelled) {
    text += "\n(command cancelled)";
  } else if (msg.exitCode !== undefined && msg.exitCode !== 0) {
    text += `\nCommand exited with code ${msg.exitCode}`;
  }
  if (msg.truncated && msg.fullOutputPath) {
    text += `\n[Output truncated. Full output: ${msg.fullOutputPath}]`;
  }
  return text;
}

function segmentLength(segment: RenderedSegment): number {
  return segment.prefix.length + segment.body.length + segment.suffix.length;
}

function joinSegments(segments: readonly RenderedSegment[]): string {
  return segments.map((segment) => `${segment.prefix}${segment.body}${segment.suffix}`).join("\n\n");
}

function totalRenderedChars(segments: readonly RenderedSegment[]): number {
  if (segments.length === 0) return 0;
  let total = (segments.length - 1) * 2;
  for (const segment of segments) {
    total += segmentLength(segment);
  }
  return total;
}

function stripChunkHeader(text: string): string {
  return text.replace(CONDENSER_CHUNK_HEADER_RE, "");
}

function sieveShrinkToolResult(
  segment: RenderedSegment,
  params: {
    headChars: number;
    tailChars: number;
    maxCharsPerResult: number;
    signalMaxChars: number;
    signalMaxLines: number;
  },
): string {
  const text = segment.body;
  if (text.length <= 80) return text;

  const toolName = segment.toolName ?? "tool";
  const baseMessage: ToolResultMessage = segment.sourceMessage
    ? { ...segment.sourceMessage, content: [{ type: "text", text }] }
    : {
        role: "toolResult",
        toolCallId: "span-serializer",
        toolName,
        content: [{ type: "text", text }],
        isError: false,
        timestamp: 0,
      };

  const stockLimit = Math.max(80, Math.min(DEFAULT_CONDENSE_OPTIONS.stockLimit, text.length - 1));
  const chunkMaxChars = Math.max(80, Math.min(DEFAULT_CONDENSE_OPTIONS.chunkMaxChars, stockLimit));

  const outcome = condenseToolResult(baseMessage, {
    mode: "sieve",
    recoverableTools: [],
    stockLimit,
    chunkMaxChars,
    headChars: params.headChars,
    tailChars: params.tailChars,
    maxCharsPerResult: params.maxCharsPerResult,
    signalMaxChars: params.signalMaxChars,
    signalMaxLines: params.signalMaxLines,
  });

  if (!outcome.condensed) return text;

  const rejoined = outcome.messages
    .map((chunk) => stripChunkHeader(contentText(chunk.content, "")))
    .join("");
  return rejoined.length < text.length ? rejoined : text;
}

function hardElideText(text: string, maxChars: number, marker = "\n[... truncated for span budget ...]\n"): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 0) return "";
  if (maxChars <= marker.length + 8) return text.slice(0, maxChars);
  const available = Math.max(0, maxChars - marker.length);
  const headLen = Math.ceil(available / 2);
  const tailLen = available - headLen;
  return `${text.slice(0, headLen)}${marker}${tailLen > 0 ? text.slice(text.length - tailLen) : ""}`;
}

/**
 * Bound `userTexts` for the dedicated user-instructions extraction call (Finding 14).
 *
 * Applies secret redaction to each message first, then enforces `maxTotalChars` strictly per
 * message (water-filling allocation + per-message head/tail elision, dropping whole middle
 * messages only if even minimal per-message allocations exceed the budget). Never slices across
 * message boundaries.
 */
export function budgetUserTexts(
  rawTexts: readonly string[],
  maxTotalChars = DEFAULT_USER_INSTRUCTIONS_MAX_CHARS,
): string[] {
  if (!Number.isInteger(maxTotalChars) || maxTotalChars <= 0) {
    throw new Error(`maxTotalChars must be a positive integer, got ${maxTotalChars}`);
  }
  const messages = rawTexts
    .map((text) => redactSecrets(text).content.trim())
    .filter((text) => text.length > 0);
  if (messages.length === 0) return [];

  const joinedLength = (items: readonly string[]): number =>
    items.reduce((sum, item) => sum + item.length, 0) + Math.max(0, items.length - 1) * USER_TEXT_SEPARATOR_CHARS;

  if (joinedLength(messages) <= maxTotalChars) {
    return messages;
  }

  // Drop whole middle messages if there isn't room for even a minimal slice per message + separators.
  const kept = [...messages];
  while (
    kept.length > 1 &&
    maxTotalChars - (kept.length - 1) * USER_TEXT_SEPARATOR_CHARS < kept.length * MIN_USER_MESSAGE_BUDGET_CHARS
  ) {
    const dropIdx = kept.length >= 3 ? Math.floor(kept.length / 2) : 0;
    kept.splice(dropIdx, 1);
  }

  const bodyBudget = Math.max(1, maxTotalChars - (kept.length - 1) * USER_TEXT_SEPARATOR_CHARS);
  if (kept.reduce((sum, item) => sum + item.length, 0) <= bodyBudget) {
    return kept;
  }

  // Water-filling allocation: short messages keep their full text, long messages share remaining room.
  const allocations = new Array<number>(kept.length).fill(0);
  const order = kept.map((text, idx) => ({ idx, len: text.length })).sort((a, b) => a.len - b.len);
  let remainingBudget = bodyBudget;
  let remainingCount = order.length;
  for (const item of order) {
    const share = Math.max(1, Math.floor(remainingBudget / remainingCount));
    const alloc = Math.min(item.len, share);
    allocations[item.idx] = alloc;
    remainingBudget = Math.max(0, remainingBudget - alloc);
    remainingCount -= 1;
  }

  return kept.map((text, idx) =>
    hardElideText(text, allocations[idx]!, "\n[... truncated for user-message budget ...]\n"),
  );
}

/**
 * Drop whole middle turns if even minimal turn bodies still exceed `maxChars`,
 * guaranteeing span truncation never splits across `<span-turn>` container boundaries.
 */
function dropWholeTurnsToFit(segments: RenderedSegment[], maxChars: number): RenderedSegment[] {
  let current = [...segments];
  let omitted = 0;

  const makeOmittedSegment = (count: number): RenderedSegment => ({
    role: "custom",
    header: "",
    prefix: '<span-turn role="custom">\n',
    body: `[... ${count} ${count === 1 ? "turn" : "turns"} omitted for span budget ...]`,
    suffix: "\n</span-turn>",
    isToolResult: false,
    shrunk: true,
  });

  while (current.length > 0 && totalRenderedChars(current) > maxChars) {
    // Prefer dropping middle turns so the earliest and most recent context survive longest.
    const dropIdx = current.length >= 3 ? Math.floor(current.length / 2) : 0;
    current.splice(dropIdx, 1);
    omitted += 1;

    if (current.length > 0) {
      const markerSeg = makeOmittedSegment(omitted);
      const insertAt = Math.min(dropIdx, current.length);
      const withMarker = [...current.slice(0, insertAt), markerSeg, ...current.slice(insertAt)];
      if (totalRenderedChars(withMarker) <= maxChars) {
        return withMarker;
      }
    }
  }

  if (current.length === 0 && omitted > 0) {
    const markerSeg = makeOmittedSegment(omitted);
    if (segmentLength(markerSeg) <= maxChars) return [markerSeg];
  }
  return current;
}

/**
 * Serialize a compaction span (`messagesToSummarize` + `turnPrefixMessages`) without Pi's
 * 2,000-char tool-result truncation.
 *
 * Every segment is redacted per-segment before any truncation/elision, wrapped in explicit
 * `<span-turn role="...">...</span-turn>` boundaries with structural tags and spoofed role
 * headers neutralized (including tool names and argument keys), and large tool-call argument
 * payloads are redacted with their keys and capped before shrinking tool results. Truncation
 * always elides inside turn bodies or drops whole turns — never slicing across turn containers.
 */
export function serializeCompactionSpan(
  messages: readonly CompactionMessage[],
  options: SpanSerializerOptions = {},
): SerializedSpan {
  const maxChars = options.maxChars ?? DEFAULT_SPAN_MAX_CHARS;
  const maxToolArgValueChars = options.maxToolArgValueChars ?? DEFAULT_MAX_TOOL_ARG_VALUE_CHARS;
  const maxToolCallArgsChars = options.maxToolCallArgsChars ?? DEFAULT_MAX_TOOL_CALL_ARGS_CHARS;
  if (!Number.isInteger(maxChars) || maxChars <= 0) {
    throw new Error(`maxChars must be a positive integer, got ${maxChars}`);
  }

  let segments: RenderedSegment[] = [];
  const userTexts: string[] = [];
  let toolResultsTotal = 0;
  let condenserChunksDetected = false;

  for (const msg of messages) {
    if (msg.role === "user") {
      const content = contentText(msg.content, "");
      if (content) {
        const { sanitized, redactedRaw } = sanitizeUserBody(content);
        userTexts.push(redactedRaw);
        segments.push({
          role: "user",
          header: "",
          prefix: '<span-turn role="user">\n',
          body: sanitized,
          suffix: "\n</span-turn>",
          isToolResult: false,
          shrunk: false,
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const toolCalls: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          textParts.push(neutralizeUntrustedBody(block.text));
        } else if (block.type === "toolCall") {
          const safeToolName = sanitizeIdentifier(block.name);
          toolCalls.push(
            `${safeToolName}(${formatToolArgs(
              block.arguments as Record<string, unknown> | undefined,
              maxToolArgValueChars,
              maxToolCallArgsChars,
            )})`,
          );
        }
      }
      if (textParts.length > 0) {
        segments.push({
          role: "assistant",
          header: "[Assistant]: ",
          prefix: '<span-turn role="assistant">\n[Assistant]: ',
          body: textParts.join("\n"),
          suffix: "\n</span-turn>",
          isToolResult: false,
          shrunk: false,
        });
      }
      if (toolCalls.length > 0) {
        segments.push({
          role: "assistant-tool-calls",
          header: "[Assistant tool calls]: ",
          prefix: '<span-turn role="assistant-tool-calls">\n[Assistant tool calls]: ',
          body: toolCalls.join("; "),
          suffix: "\n</span-turn>",
          isToolResult: false,
          shrunk: false,
        });
      }
      continue;
    }

    if (msg.role === "toolResult") {
      toolResultsTotal += 1;
      const rawBody = contentText(msg.content, "");
      if (!rawBody) continue;
      if (isCondenserChunkText(rawBody)) {
        condenserChunksDetected = true;
      }
      const body = neutralizeUntrustedBody(rawBody);
      const outputId = options.outputIdsByToolCallId?.get(msg.toolCallId);
      const safeToolName = sanitizeIdentifier(msg.toolName);
      const labelParts = [safeToolName];
      if (outputId) labelParts.push(`id=${outputId}`);
      if (msg.isError) labelParts.push("error");
      const label = labelParts.join(", ");
      const header = `[Tool result (${label})]:\n`;
      segments.push({
        role: "tool-result",
        header,
        prefix: `<span-turn role="tool-result">\n${header}`,
        body,
        suffix: "\n</span-turn>",
        isToolResult: true,
        toolName: safeToolName,
        sourceMessage: msg,
        shrunk: false,
      });
      continue;
    }

    if (msg.role === "bashExecution") {
      if (msg.excludeFromContext) continue;
      toolResultsTotal += 1;
      segments.push({
        role: "bash-execution",
        header: "[Bash execution]:\n",
        prefix: '<span-turn role="bash-execution">\n[Bash execution]:\n',
        body: neutralizeUntrustedBody(formatBashExecutionBody(msg)),
        suffix: "\n</span-turn>",
        isToolResult: true,
        toolName: "bash",
        shrunk: false,
      });
      continue;
    }

    if (msg.role === "custom") {
      const rawBody = typeof msg.content === "string" ? msg.content : contentText(msg.content, "");
      if (rawBody) {
        const header = `[Custom (${sanitizeIdentifier(msg.customType)})]: `;
        segments.push({
          role: "custom",
          header,
          prefix: `<span-turn role="custom">\n${header}`,
          body: neutralizeUntrustedBody(rawBody),
          suffix: "\n</span-turn>",
          isToolResult: false,
          shrunk: false,
        });
      }
      continue;
    }

    if (msg.role === "branchSummary" && msg.summary) {
      segments.push({
        role: "branch-summary",
        header: "[Branch summary]: ",
        prefix: '<span-turn role="branch-summary">\n[Branch summary]: ',
        body: neutralizeUntrustedBody(msg.summary),
        suffix: "\n</span-turn>",
        isToolResult: false,
        shrunk: false,
      });
      continue;
    }

    if (msg.role === "compactionSummary" && msg.summary) {
      segments.push({
        role: "compaction-summary",
        header: "[Compaction summary]: ",
        prefix: '<span-turn role="compaction-summary">\n[Compaction summary]: ',
        body: neutralizeUntrustedBody(msg.summary),
        suffix: "\n</span-turn>",
        isToolResult: false,
        shrunk: false,
      });
    }
  }

  const charsOriginal = totalRenderedChars(segments);
  let total = charsOriginal;
  let toolResultsShrunk = 0;

  // Stage 1: shrink largest tool results first using standard sieve windows.
  if (total > maxChars) {
    const standardPasses = [
      {
        headChars: DEFAULT_CONDENSE_OPTIONS.headChars,
        tailChars: DEFAULT_CONDENSE_OPTIONS.tailChars,
        maxCharsPerResult: DEFAULT_CONDENSE_OPTIONS.maxCharsPerResult,
        signalMaxChars: DEFAULT_CONDENSE_OPTIONS.signalMaxChars,
        signalMaxLines: DEFAULT_CONDENSE_OPTIONS.signalMaxLines,
      },
      {
        headChars: 1_000,
        tailChars: 1_000,
        maxCharsPerResult: 2_200,
        signalMaxChars: 800,
        signalMaxLines: 12,
      },
      {
        headChars: 300,
        tailChars: 300,
        maxCharsPerResult: 750,
        signalMaxChars: 300,
        signalMaxLines: 6,
      },
    ];

    for (const pass of standardPasses) {
      if (total <= maxChars) break;
      const toolIndices = segments
        .map((segment, index) => ({ segment, index }))
        .filter(({ segment }) => segment.isToolResult)
        .sort((a, b) => b.segment.body.length - a.segment.body.length);

      for (const { index } of toolIndices) {
        if (total <= maxChars) break;
        const segment = segments[index]!;
        const shrunkBody = sieveShrinkToolResult(segment, pass);
        if (shrunkBody.length < segment.body.length) {
          total -= segment.body.length - shrunkBody.length;
          segment.body = shrunkBody;
          if (!segment.shrunk) {
            segment.shrunk = true;
            toolResultsShrunk += 1;
          }
        }
      }
    }

    // Stage 2: if still over budget, trim largest remaining tool results inside their turn bodies.
    if (total > maxChars) {
      const toolIndices = segments
        .map((segment, index) => ({ segment, index }))
        .filter(({ segment }) => segment.isToolResult)
        .sort((a, b) => b.segment.body.length - a.segment.body.length);

      for (const { index } of toolIndices) {
        if (total <= maxChars) break;
        const segment = segments[index]!;
        const excess = total - maxChars;
        const targetLen = Math.max(120, segment.body.length - excess);
        if (targetLen < segment.body.length) {
          const trimmed = hardElideText(segment.body, targetLen);
          total -= segment.body.length - trimmed.length;
          segment.body = trimmed;
          if (!segment.shrunk) {
            segment.shrunk = true;
            toolResultsShrunk += 1;
          }
        }
      }
    }

    // Stage 3: if still over budget, elide inside any remaining turn bodies (largest first, never cutting wrappers).
    if (total > maxChars) {
      const byBodyDesc = segments
        .map((segment, index) => ({ segment, index }))
        .sort((a, b) => b.segment.body.length - a.segment.body.length);

      for (const { index } of byBodyDesc) {
        if (total <= maxChars) break;
        const segment = segments[index]!;
        const excess = total - maxChars;
        const targetLen = Math.max(0, segment.body.length - excess);
        if (targetLen < segment.body.length) {
          const trimmed = hardElideText(segment.body, targetLen);
          total -= segment.body.length - trimmed.length;
          segment.body = trimmed;
          if (segment.isToolResult && !segment.shrunk) {
            segment.shrunk = true;
            toolResultsShrunk += 1;
          }
        }
      }
    }

    // Stage 4: if turn wrappers alone still exceed maxChars, drop whole middle turns.
    if (total > maxChars) {
      segments = dropWholeTurnsToFit(segments, maxChars);
    }
  }

  const text = joinSegments(segments);
  const turns: SerializedSpanTurn[] = segments.map((segment) => ({
    role: segment.role,
    content: `${segment.header}${segment.body}`,
  }));
  const maxUserChars = options.maxUserChars ?? Math.min(DEFAULT_USER_INSTRUCTIONS_MAX_CHARS, maxChars);
  const budgetedUserTexts = budgetUserTexts(userTexts, maxUserChars);

  return {
    text,
    turns,
    userTexts: budgetedUserTexts,
    charsOriginal,
    charsFinal: text.length,
    toolResultsTotal,
    toolResultsShrunk,
    condenserChunksDetected,
  };
}
