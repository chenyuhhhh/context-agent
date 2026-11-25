import { contentText, type ImageContent, type TextContent, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";

export type CompactionMessage = SessionBeforeCompactEvent["preparation"]["messagesToSummarize"][number];

export type CondenseMode = "condense" | "sieve";

/** Matches Pi SDK's `TOOL_RESULT_MAX_CHARS` in `dist/core/compaction/utils.js`. */
export const STOCK_TOOL_RESULT_MAX_CHARS = 2_000;

export const DEFAULT_CONDENSE_OPTIONS = {
  mode: "condense" as CondenseMode,
  stockLimit: STOCK_TOOL_RESULT_MAX_CHARS,
  headChars: 3_000,
  tailChars: 3_000,
  maxCharsPerResult: 6_000,
  chunkMaxChars: 1_900,
  signalMaxChars: 2_000,
  signalMaxLines: 30,
  recoverableTools: ["read"] as readonly string[],
} as const;

export interface CondenseOptions {
  mode: CondenseMode;
  /** Tool results at or below this character length pass through byte-identical. Default 2000. */
  stockLimit?: number;
  /** Head window size in characters when eliding long ephemeral tool results. Default 3000. */
  headChars?: number;
  /** Tail window size in characters when eliding long ephemeral tool results. Default 3000. */
  tailChars?: number;
  /** Maximum characters for the condensed head/marker/tail body (including chunk labels). Default 6000. */
  maxCharsPerResult?: number;
  /** Maximum characters per emitted tool-result chunk (including label). Must stay <= stockLimit. Default 1900. */
  chunkMaxChars?: number;
  /** Maximum characters for the sieve signal section. Default 2000. */
  signalMaxChars?: number;
  /** Maximum lines for the sieve signal section. Default 30. */
  signalMaxLines?: number;
  /** Tool names whose results are recoverable and keep stock truncation. Default ["read"]. */
  recoverableTools?: readonly string[];
}

export interface ResolvedCondenseOptions {
  mode: CondenseMode;
  stockLimit: number;
  headChars: number;
  tailChars: number;
  maxCharsPerResult: number;
  chunkMaxChars: number;
  signalMaxChars: number;
  signalMaxLines: number;
  recoverableTools: readonly string[];
}

export interface CondenseStats {
  toolResultsSeen: number;
  resultsCondensed: number;
  resultsUntouched: number;
  recoverableSkipped: number;
  charsBefore: number;
  charsAfter: number;
  charsElided: number;
  chunksEmitted: number;
  signalLinesExtracted: number;
}

export interface SignalExtractionResult {
  lines: string[];
  section: string;
}

export interface CondenseToolResultOutcome {
  messages: ToolResultMessage[];
  condensed: boolean;
  recoverableSkipped: boolean;
  charsBefore: number;
  charsAfter: number;
  charsElided: number;
  signalLinesExtracted: number;
}

const SIGNAL_SECTION_HEADER = "[Extracted high-signal lines from elided middle]:";

/** Generic CLI severity/failure vocabulary. */
const SEVERITY_SIGNAL_RE =
  /\b(?:warn(?:ing)?|error|fatal|fail(?:ed|ure|ing)?|denied|refused|deprecat(?:ed|ion)|invalid|unsupported|not\s+found|timed?\s+out|timeout)\b/i;

/** Generic imperative guidance phrasing. */
const IMPERATIVE_SIGNAL_RE = /\b(?:must|never|required|do\s+not|don't)\b|\buse\b[^\n]{1,80}\binstead\b/i;

/** CLI flag token (--long-flag or -f) at start of line or preceded by whitespace/paren. */
const CLI_FLAG_TOKEN_RE = /(?:^|[\s(])(?:--[a-zA-Z][a-zA-Z0-9_-]*|-[a-zA-Z]\b)/;

/** Generic CLI error/usage cues paired with a flag-looking token. */
const FLAG_CUE_RE =
  /\b(?:warn(?:ing)?|error|fatal|fail(?:ed|ure)?|denied|refused|deprecat(?:ed|ion)|invalid|unsupported|not\s+found|timed?\s+out|must|never|requir(?:ed|es?)|do\s+not|don't|instead|missing|unknown|unrecognized|expected|pass|specify|provide|usage|flag|option)\b/i;

const LINE_SNAP_MAX_CHARS = 120;

export function emptyCondenseStats(): CondenseStats {
  return {
    toolResultsSeen: 0,
    resultsCondensed: 0,
    resultsUntouched: 0,
    recoverableSkipped: 0,
    charsBefore: 0,
    charsAfter: 0,
    charsElided: 0,
    chunksEmitted: 0,
    signalLinesExtracted: 0,
  };
}

export function mergeCondenseStats(left: CondenseStats, right: CondenseStats): CondenseStats {
  return {
    toolResultsSeen: left.toolResultsSeen + right.toolResultsSeen,
    resultsCondensed: left.resultsCondensed + right.resultsCondensed,
    resultsUntouched: left.resultsUntouched + right.resultsUntouched,
    recoverableSkipped: left.recoverableSkipped + right.recoverableSkipped,
    charsBefore: left.charsBefore + right.charsBefore,
    charsAfter: left.charsAfter + right.charsAfter,
    charsElided: left.charsElided + right.charsElided,
    chunksEmitted: left.chunksEmitted + right.chunksEmitted,
    signalLinesExtracted: left.signalLinesExtracted + right.signalLinesExtracted,
  };
}

export function resolveCondenseOptions(options: CondenseOptions): ResolvedCondenseOptions {
  const stockLimit = options.stockLimit ?? DEFAULT_CONDENSE_OPTIONS.stockLimit;
  const headChars = options.headChars ?? DEFAULT_CONDENSE_OPTIONS.headChars;
  const tailChars = options.tailChars ?? DEFAULT_CONDENSE_OPTIONS.tailChars;
  const maxCharsPerResult = options.maxCharsPerResult ?? DEFAULT_CONDENSE_OPTIONS.maxCharsPerResult;
  const chunkMaxChars = options.chunkMaxChars ?? DEFAULT_CONDENSE_OPTIONS.chunkMaxChars;
  const signalMaxChars = options.signalMaxChars ?? DEFAULT_CONDENSE_OPTIONS.signalMaxChars;
  const signalMaxLines = options.signalMaxLines ?? DEFAULT_CONDENSE_OPTIONS.signalMaxLines;
  const recoverableTools = options.recoverableTools ?? DEFAULT_CONDENSE_OPTIONS.recoverableTools;

  if (!Number.isInteger(stockLimit) || stockLimit <= 0) {
    throw new Error(`stockLimit must be a positive integer, got ${stockLimit}`);
  }
  if (!Number.isInteger(headChars) || headChars < 0) {
    throw new Error(`headChars must be a non-negative integer, got ${headChars}`);
  }
  if (!Number.isInteger(tailChars) || tailChars < 0) {
    throw new Error(`tailChars must be a non-negative integer, got ${tailChars}`);
  }
  if (!Number.isInteger(maxCharsPerResult) || maxCharsPerResult <= 0) {
    throw new Error(`maxCharsPerResult must be a positive integer, got ${maxCharsPerResult}`);
  }
  if (!Number.isInteger(chunkMaxChars) || chunkMaxChars < 80 || chunkMaxChars > stockLimit) {
    throw new Error(`chunkMaxChars must be an integer in [80, ${stockLimit}], got ${chunkMaxChars}`);
  }
  if (!Number.isInteger(signalMaxChars) || signalMaxChars < 0) {
    throw new Error(`signalMaxChars must be a non-negative integer, got ${signalMaxChars}`);
  }
  if (!Number.isInteger(signalMaxLines) || signalMaxLines < 0) {
    throw new Error(`signalMaxLines must be a non-negative integer, got ${signalMaxLines}`);
  }

  return {
    mode: options.mode,
    stockLimit,
    headChars,
    tailChars,
    maxCharsPerResult,
    chunkMaxChars,
    signalMaxChars,
    signalMaxLines,
    recoverableTools,
  };
}

/** True when `message` is a Pi `toolResult` whose `toolName` is not in `recoverableTools`. */
export function isEphemeralToolResult(
  message: CompactionMessage,
  recoverableTools: readonly string[] = DEFAULT_CONDENSE_OPTIONS.recoverableTools,
): message is ToolResultMessage {
  if (message.role !== "toolResult") return false;
  return !recoverableTools.includes(message.toolName);
}

/** True when a line matches generic high-signal CLI patterns. */
export function isSignalLine(line: string): boolean {
  if (!line.trim()) return false;
  if (SEVERITY_SIGNAL_RE.test(line)) return true;
  if (IMPERATIVE_SIGNAL_RE.test(line)) return true;
  return CLI_FLAG_TOKEN_RE.test(line) && FLAG_CUE_RE.test(line);
}

/**
 * Extract high-signal lines from an elided middle region with 1 line of context on each side,
 * de-duplicated and bounded by `maxChars` and `maxLines`.
 */
export function extractSignalLines(
  elidedMiddle: string,
  options: { maxChars?: number; maxLines?: number } = {},
): SignalExtractionResult {
  const maxChars = options.maxChars ?? DEFAULT_CONDENSE_OPTIONS.signalMaxChars;
  const maxLines = options.maxLines ?? DEFAULT_CONDENSE_OPTIONS.signalMaxLines;
  if (!elidedMiddle || maxChars <= SIGNAL_SECTION_HEADER.length + 2 || maxLines <= 0) {
    return { lines: [], section: "" };
  }

  const rawLines = elidedMiddle.split(/\r?\n/);
  const seenAnchors = new Set<string>();
  const anchorIndices: number[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    if (!isSignalLine(line)) continue;
    const key = line.trim();
    if (seenAnchors.has(key)) continue;
    seenAnchors.add(key);
    anchorIndices.push(i);
  }

  if (anchorIndices.length === 0) {
    return { lines: [], section: "" };
  }

  const selectedIndices = new Set<number>();
  for (const idx of anchorIndices) {
    if (idx > 0) selectedIndices.add(idx - 1);
    selectedIndices.add(idx);
    if (idx + 1 < rawLines.length) selectedIndices.add(idx + 1);
  }

  const orderedIndices = [...selectedIndices].sort((a, b) => a - b);
  const seenEmitted = new Set<string>();
  const emitted: string[] = [];
  let remainingChars = maxChars - SIGNAL_SECTION_HEADER.length;

  for (const idx of orderedIndices) {
    if (emitted.length >= maxLines) break;
    const raw = rawLines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (seenEmitted.has(trimmed)) continue;

    // Each line contributes "\n" + text to the section.
    const needed = 1 + raw.length;
    if (needed <= remainingChars) {
      seenEmitted.add(trimmed);
      emitted.push(raw);
      remainingChars -= needed;
    } else if (emitted.length === 0 && remainingChars > 4) {
      const clipped = `${raw.slice(0, remainingChars - 2)}…`;
      seenEmitted.add(trimmed);
      emitted.push(clipped);
      remainingChars -= 1 + clipped.length;
      break;
    } else {
      break;
    }
  }

  if (emitted.length === 0) {
    return { lines: [], section: "" };
  }

  return {
    lines: emitted,
    section: `${SIGNAL_SECTION_HEADER}\n${emitted.join("\n")}`,
  };
}

function chunkHeader(toolName: string, part: number, total: number): string {
  return `[Tool output (${toolName}, part ${part}/${total})]\n`;
}

function estimateHeaderOverhead(toolName: string, contentLength: number, chunkMaxChars: number): number {
  if (contentLength <= chunkMaxChars) return 0;
  let parts = Math.max(2, Math.ceil(contentLength / Math.max(1, chunkMaxChars - 40)));
  for (let iter = 0; iter < 3; iter += 1) {
    const headerLen = chunkHeader(toolName, parts, parts).length;
    const bodyCap = Math.max(1, chunkMaxChars - headerLen);
    const nextParts = Math.max(2, Math.ceil(contentLength / bodyCap));
    if (nextParts === parts) {
      let total = 0;
      for (let p = 1; p <= parts; p += 1) total += chunkHeader(toolName, p, parts).length;
      return total;
    }
    parts = nextParts;
  }
  return parts * chunkHeader(toolName, parts, parts).length;
}

function splitIntoBodies(text: string, bodyCap: number): string[] {
  const bodies: string[] = [];
  let offset = 0;
  const minSplit = Math.floor(bodyCap * 0.5);

  while (offset < text.length) {
    const remaining = text.length - offset;
    if (remaining <= bodyCap) {
      bodies.push(text.slice(offset));
      break;
    }
    const windowEnd = offset + bodyCap;
    const nl = text.lastIndexOf("\n", windowEnd - 1);
    const splitAt = nl >= offset + minSplit ? nl + 1 : windowEnd;
    bodies.push(text.slice(offset, splitAt));
    offset = splitAt;
  }
  return bodies;
}

/**
 * Split `text` into consecutive labeled chunk strings, each guaranteed `<= chunkMaxChars`.
 * A single chunk that already fits within `chunkMaxChars` is returned unlabeled.
 */
export function chunkToolOutput(text: string, toolName: string, chunkMaxChars: number): string[] {
  if (text.length <= chunkMaxChars) {
    return [text];
  }

  let estimatedTotal = Math.max(2, Math.ceil(text.length / Math.max(1, chunkMaxChars - 40)));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const maxHeaderLen = chunkHeader(toolName, estimatedTotal, estimatedTotal).length;
    const bodyCap = chunkMaxChars - maxHeaderLen;
    if (bodyCap <= 0) {
      throw new Error(`chunkMaxChars (${chunkMaxChars}) is too small for chunk header (${maxHeaderLen} chars)`);
    }
    const bodies = splitIntoBodies(text, bodyCap);
    const actualTotal = bodies.length;
    const actualMaxHeaderLen = chunkHeader(toolName, actualTotal, actualTotal).length;
    if (actualMaxHeaderLen <= maxHeaderLen) {
      return bodies.map((body, idx) => `${chunkHeader(toolName, idx + 1, actualTotal)}${body}`);
    }
    estimatedTotal = actualTotal;
  }

  // Fallback with guaranteed generous header width.
  const safeHeaderLen = chunkHeader(toolName, 9999, 9999).length;
  const bodies = splitIntoBodies(text, Math.max(1, chunkMaxChars - safeHeaderLen));
  return bodies.map((body, idx) => `${chunkHeader(toolName, idx + 1, bodies.length)}${body}`);
}

function formatElisionMarker(elidedChars: number): string {
  return `[... ${elidedChars} characters elided ...]`;
}

function snapHeadEnd(text: string, rawEnd: number): number {
  if (rawEnd <= 0 || rawEnd >= text.length) return rawEnd;
  const tolerance = Math.min(LINE_SNAP_MAX_CHARS, Math.floor(rawEnd * 0.2));
  if (tolerance <= 0) return rawEnd;
  const nl = text.lastIndexOf("\n", rawEnd - 1);
  if (nl >= rawEnd - tolerance) {
    return nl + 1;
  }
  return rawEnd;
}

function snapTailStart(text: string, rawStart: number, minStart: number): number {
  const tailLen = text.length - rawStart;
  if (tailLen <= 0 || rawStart <= minStart) return Math.max(rawStart, minStart);
  const tolerance = Math.min(LINE_SNAP_MAX_CHARS, Math.floor(tailLen * 0.2));
  if (tolerance <= 0) return rawStart;
  const nl = text.indexOf("\n", rawStart);
  if (nl !== -1 && nl + 1 <= rawStart + tolerance && nl + 1 < text.length) {
    return nl + 1;
  }
  return rawStart;
}

/**
 * Condense a single `ToolResultMessage` without mutating the input message.
 * Short results (`<= stockLimit`) and recoverable tools (default `read`) pass through untouched.
 */
export function condenseToolResult(
  message: ToolResultMessage,
  rawOptions: CondenseOptions,
): CondenseToolResultOutcome {
  const options = resolveCondenseOptions(rawOptions);
  const text = contentText(message.content, "");
  const charsBefore = text.length;

  if (options.recoverableTools.includes(message.toolName)) {
    return {
      messages: [message],
      condensed: false,
      recoverableSkipped: true,
      charsBefore,
      charsAfter: charsBefore,
      charsElided: 0,
      signalLinesExtracted: 0,
    };
  }

  if (charsBefore <= options.stockLimit) {
    return {
      messages: [message],
      condensed: false,
      recoverableSkipped: false,
      charsBefore,
      charsAfter: charsBefore,
      charsElided: 0,
      signalLinesExtracted: 0,
    };
  }

  const nonTextBlocks = message.content.filter((block): block is ImageContent => block.type !== "text");
  const requestedWindow = options.headChars + options.tailChars;
  const fullChunkOverhead = estimateHeaderOverhead(message.toolName, charsBefore, options.chunkMaxChars);

  let condensedBody: string;
  let charsElided = 0;
  let signalLinesExtracted = 0;

  if (charsBefore <= requestedWindow && charsBefore + fullChunkOverhead <= options.maxCharsPerResult) {
    // Full result fits within window and total cap; only chunk it under Pi's per-message limit.
    condensedBody = text;
  } else {
    // Reserve space for chunk headers + elision marker so total emitted condense output stays <= maxCharsPerResult.
    const estimatedChunkOverhead = estimateHeaderOverhead(
      message.toolName,
      Math.min(charsBefore, options.maxCharsPerResult),
      options.chunkMaxChars,
    );
    const maxBodyChars = Math.max(0, options.maxCharsPerResult - estimatedChunkOverhead);

    let headEnd = 0;
    let tailStart = charsBefore;
    let markerLine = formatElisionMarker(charsBefore);

    for (let iter = 0; iter < 3; iter += 1) {
      const sepChars = (options.headChars > 0 ? 1 : 0) + (options.tailChars > 0 ? 1 : 0);
      const overhead = markerLine.length + sepChars;
      const availableForWindows = Math.max(0, Math.min(requestedWindow, maxBodyChars - overhead));

      let headLimit = 0;
      let tailLimit = 0;
      if (requestedWindow > 0 && availableForWindows > 0) {
        if (requestedWindow <= availableForWindows) {
          headLimit = options.headChars;
          tailLimit = options.tailChars;
        } else {
          headLimit = Math.floor((availableForWindows * options.headChars) / requestedWindow);
          tailLimit = availableForWindows - headLimit;
        }
      }

      headEnd = snapHeadEnd(text, Math.min(headLimit, charsBefore));
      const rawTailStart = Math.max(headEnd, charsBefore - tailLimit);
      tailStart = snapTailStart(text, rawTailStart, headEnd);

      const nextElided = tailStart - headEnd;
      const nextMarker = formatElisionMarker(nextElided);
      if (nextMarker.length === markerLine.length) {
        markerLine = nextMarker;
        break;
      }
      markerLine = nextMarker;
    }

    const head = text.slice(0, headEnd);
    const elidedMiddle = text.slice(headEnd, tailStart);
    const tail = text.slice(tailStart);
    charsElided = elidedMiddle.length;
    markerLine = formatElisionMarker(charsElided);

    let signalSection = "";
    if (options.mode === "sieve" && charsElided > 0) {
      const extracted = extractSignalLines(elidedMiddle, {
        maxChars: options.signalMaxChars,
        maxLines: options.signalMaxLines,
      });
      signalSection = extracted.section;
      signalLinesExtracted = extracted.lines.length;
    }

    const parts: string[] = [];
    if (head.length > 0) parts.push(head);
    parts.push(signalSection ? `${markerLine}\n${signalSection}` : markerLine);
    if (tail.length > 0) parts.push(tail);
    condensedBody = parts.join("\n");
  }

  const chunkTexts = chunkToolOutput(condensedBody, message.toolName, options.chunkMaxChars);
  const chunkMessages: ToolResultMessage[] = chunkTexts.map((chunkText, index) => {
    const textBlock: TextContent = { type: "text", text: chunkText };
    const content: (TextContent | ImageContent)[] = index === 0 ? [textBlock, ...nonTextBlocks] : [textBlock];
    return {
      ...message,
      content,
    };
  });

  const charsAfter = chunkTexts.reduce((sum, chunk) => sum + chunk.length, 0);
  return {
    messages: chunkMessages,
    condensed: true,
    recoverableSkipped: false,
    charsBefore,
    charsAfter,
    charsElided,
    signalLinesExtracted,
  };
}

/**
 * Transform a compaction message list by condensing long ephemeral tool results into
 * consecutive under-limit tool-result messages. Never mutates input messages or array.
 */
export function condenseMessages(
  messages: readonly CompactionMessage[],
  rawOptions: CondenseOptions,
): { messages: CompactionMessage[]; stats: CondenseStats } {
  const options = resolveCondenseOptions(rawOptions);
  const stats = emptyCondenseStats();
  const output: CompactionMessage[] = [];

  for (const message of messages) {
    if (message.role !== "toolResult") {
      output.push(message);
      continue;
    }

    stats.toolResultsSeen += 1;
    const outcome = condenseToolResult(message, options);
    output.push(...outcome.messages);

    if (outcome.condensed) {
      stats.resultsCondensed += 1;
      stats.charsBefore += outcome.charsBefore;
      stats.charsAfter += outcome.charsAfter;
      stats.charsElided += outcome.charsElided;
      stats.chunksEmitted += outcome.messages.length;
      stats.signalLinesExtracted += outcome.signalLinesExtracted;
    } else {
      stats.resultsUntouched += 1;
      if (outcome.recoverableSkipped) {
        stats.recoverableSkipped += 1;
      }
    }
  }

  return { messages: output, stats };
}
