import { execFile, spawn, type ChildProcess } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, unlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { EMPTY_USAGE, type UsageSummary } from "../agent-runtime/results.js";
import {
  CODEX_CLI_ARM,
  type CompactionPlan,
  type ProbeSession,
  type ProbeSessionEvent,
  type ProbeSessionFactory,
} from "./compaction-stress.js";

const execFileAsync = promisify(execFile);

export { CODEX_CLI_ARM };

export const DEFAULT_CODEX_LIMIT_OFFSET = 13_400;

export const DEFAULT_CODEX_EXTRA_ARGS: readonly string[] = [
  "--disable",
  "multi_agent",
  "--disable",
  "apps",
];

export const CODEX_COMPACTION_SUMMARY_PLACEHOLDER = "[codex-cli: server-side compaction, summary not readable]";

const MAX_STDERR_TAIL_CHARS = 2_000;
const DEFAULT_ROLLOUT_POLL_TIMEOUT_MS = 2_000;
const DEFAULT_ROLLOUT_POLL_INTERVAL_MS = 100;
const DEFAULT_ABORT_SIGKILL_DELAY_MS = 2_000;

const SHELL_WRAPPER_PREFIX_RE = /^(?:\/(?:usr\/)?bin\/)?(?:bash|sh|zsh)\s+-(?:l?c)\s+/;
const UNQUOTED_SHELL_META_CHARS = new Set([";", "|", "&", "(", ")", "<", ">"]);

/**
 * Unwrap a Codex CLI shell command wrapper (e.g. `/bin/bash -lc <single-word>`).
 *
 * Accepts `/bin/bash -lc`, `bash -lc`, `/bin/sh -lc`, `sh -c`, `/usr/bin/bash -lc`, `/bin/zsh -lc`
 * (and standard `-c`/`-lc` combinations on those shells) and unquotes the single POSIX shell word
 * argument. Returns the original input unchanged if the string does not have that form, contains
 * more than one shell word, or has malformed quoting/escaping.
 */
export function unwrapCodexShellCommand(command: string): string {
  const match = SHELL_WRAPPER_PREFIX_RE.exec(command);
  if (!match) return command;

  const rest = command.slice(match[0].length);
  if (rest.length === 0) return command;

  let mode: "unquoted" | "single" | "double" = "unquoted";
  let result = "";
  let hasWord = false;
  let i = 0;

  while (i < rest.length) {
    const ch = rest[i]!;
    if (mode === "unquoted") {
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
        // Word ended; reject if any non-whitespace token follows.
        for (let j = i + 1; j < rest.length; j += 1) {
          const tailCh = rest[j]!;
          if (tailCh !== " " && tailCh !== "\t" && tailCh !== "\n" && tailCh !== "\r") {
            return command;
          }
        }
        break;
      }
      if (UNQUOTED_SHELL_META_CHARS.has(ch)) {
        return command;
      }
      if (ch === "'") {
        hasWord = true;
        mode = "single";
        i += 1;
        continue;
      }
      if (ch === '"') {
        hasWord = true;
        mode = "double";
        i += 1;
        continue;
      }
      if (ch === "\\") {
        hasWord = true;
        if (i + 1 >= rest.length) return command;
        const next = rest[i + 1]!;
        if (next !== "\n") {
          result += next;
        }
        i += 2;
        continue;
      }
      hasWord = true;
      result += ch;
      i += 1;
      continue;
    }

    if (mode === "single") {
      if (ch === "'") {
        mode = "unquoted";
      } else {
        result += ch;
      }
      i += 1;
      continue;
    }

    // mode === "double"
    if (ch === '"') {
      mode = "unquoted";
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= rest.length) return command;
      const next = rest[i + 1]!;
      if (next === '"' || next === "\\" || next === "$" || next === "`") {
        result += next;
      } else if (next === "\n") {
        // Line continuation inside double quotes removes both characters.
      } else {
        result += `\\${next}`;
      }
      i += 2;
      continue;
    }
    result += ch;
    i += 1;
  }

  if (mode !== "unquoted" || !hasWord) {
    return command;
  }
  return result;
}

/**
 * Translate a harness `CompactionPlan` into Codex CLI's `model_auto_compact_token_limit`.
 *
 * Returns `undefined` when `plan.enabled` is false; otherwise `(contextWindow - plan.reserveTokens) + offset`.
 * Throws if the inputs or computed limit are non-integer or non-positive.
 */
export function codexAutoCompactLimit(
  plan: CompactionPlan,
  contextWindow: number,
  offset: number = DEFAULT_CODEX_LIMIT_OFFSET,
): number | undefined {
  if (!plan.enabled) return undefined;
  if (plan.reserveTokens === undefined || !Number.isInteger(plan.reserveTokens)) {
    throw new Error(`CompactionPlan reserveTokens must be an integer when enabled, got ${String(plan.reserveTokens)}`);
  }
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) {
    throw new Error(`contextWindow must be a positive integer, got ${String(contextWindow)}`);
  }
  if (!Number.isInteger(offset)) {
    throw new Error(`Codex limit offset must be an integer, got ${String(offset)}`);
  }
  const limit = contextWindow - plan.reserveTokens + offset;
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new Error(`Computed model_auto_compact_token_limit must be a positive integer, got ${String(limit)}`);
  }
  return limit;
}

export interface BuildCodexExecArgsOptions {
  modelId: string;
  reasoningEffort: string;
  /** Omitted: no `developer_instructions` override, Codex runs under its own shipped instructions only. */
  developerInstructions?: string;
  autoCompactTokenLimit?: number;
  threadId?: string;
  extraArgs?: readonly string[];
}

/**
 * Pure argv builder for `codex exec` (first turn) and `codex exec resume` (later turns).
 */
export function buildCodexExecArgs(options: BuildCodexExecArgsOptions): string[] {
  const {
    modelId,
    reasoningEffort,
    developerInstructions,
    autoCompactTokenLimit,
    threadId,
    extraArgs = DEFAULT_CODEX_EXTRA_ARGS,
  } = options;

  if (autoCompactTokenLimit !== undefined && (!Number.isInteger(autoCompactTokenLimit) || autoCompactTokenLimit <= 0)) {
    throw new Error(
      `autoCompactTokenLimit must be a positive integer when provided, got ${String(autoCompactTokenLimit)}`,
    );
  }
  if (threadId !== undefined && threadId.trim().length === 0) {
    throw new Error("threadId must be a non-empty string when provided");
  }

  const args: string[] = ["exec"];
  if (threadId !== undefined) {
    args.push("resume");
  }
  args.push("--json", "--skip-git-repo-check", "--ignore-rules", ...extraArgs, "-m", modelId);
  args.push("-c", `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
  args.push("-c", `sandbox_mode=${JSON.stringify("workspace-write")}`);
  if (developerInstructions !== undefined) {
    args.push("-c", `developer_instructions=${JSON.stringify(developerInstructions)}`);
  }
  if (autoCompactTokenLimit !== undefined) {
    args.push("-c", `model_auto_compact_token_limit=${autoCompactTokenLimit}`);
  }
  if (threadId !== undefined) {
    args.push(threadId);
  }
  args.push("-");
  return args;
}

export interface CodexTokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens?: number;
  cache_write_input_tokens?: number;
  reasoning_output_tokens?: number;
}

export interface CodexPricing {
  inputPerMTok: number;
  cachedInputPerMTok: number;
  outputPerMTok: number;
}

export type CodexRolloutRecord =
  | { kind: "model_call"; usage: CodexTokenUsage }
  | { kind: "compaction"; usage?: CodexTokenUsage }
  | { kind: "rate_limit"; primaryUsedPercent?: number; secondaryUsedPercent?: number }
  | { kind: "meta"; cliVersion: string };

export interface CodexRolloutParseResult {
  records: CodexRolloutRecord[];
  consumedChars: number;
  consumedBytes: number;
}

function parseCodexTokenUsage(raw: unknown): CodexTokenUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const input =
    typeof obj.input_tokens === "number" && Number.isFinite(obj.input_tokens) ? obj.input_tokens : undefined;
  const output =
    typeof obj.output_tokens === "number" && Number.isFinite(obj.output_tokens) ? obj.output_tokens : undefined;
  if (input === undefined || output === undefined) return undefined;

  const cached =
    typeof obj.cached_input_tokens === "number" && Number.isFinite(obj.cached_input_tokens)
      ? obj.cached_input_tokens
      : 0;
  const total =
    typeof obj.total_tokens === "number" && Number.isFinite(obj.total_tokens) ? obj.total_tokens : undefined;
  const cacheWrite =
    typeof obj.cache_write_input_tokens === "number" && Number.isFinite(obj.cache_write_input_tokens)
      ? obj.cache_write_input_tokens
      : undefined;
  const reasoning =
    typeof obj.reasoning_output_tokens === "number" && Number.isFinite(obj.reasoning_output_tokens)
      ? obj.reasoning_output_tokens
      : undefined;

  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    ...(total !== undefined ? { total_tokens: total } : {}),
    ...(cacheWrite !== undefined ? { cache_write_input_tokens: cacheWrite } : {}),
    ...(reasoning !== undefined ? { reasoning_output_tokens: reasoning } : {}),
  };
}

/**
 * Pure parser for an appended chunk of a Codex CLI rollout JSONL file.
 *
 * Only complete `\n`-terminated lines are consumed; any trailing partial line is left
 * for the next read (reflected in `consumedChars` and `consumedBytes`). Malformed JSON
 * lines are skipped without throwing.
 *
 * A `token_usage_record` that is immediately followed by a `compacted` line (in the sequence
 * of parsed JSON lines) is emitted as a `"compaction"` record carrying that usage rather than
 * a `"model_call"` record.
 */
export function parseCodexRolloutChunk(text: string): CodexRolloutParseResult {
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline < 0) {
    return { records: [], consumedChars: 0, consumedBytes: 0 };
  }

  const consumedChars = lastNewline + 1;
  const completeText = text.slice(0, consumedChars);
  const consumedBytes = Buffer.byteLength(completeText, "utf8");

  const parsedLines: Array<Record<string, unknown>> = [];
  for (const rawLine of completeText.slice(0, -1).split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) continue;
    try {
      const value: unknown = JSON.parse(trimmed);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        parsedLines.push(value as Record<string, unknown>);
      }
    } catch {
      // Skip malformed JSONL lines without throwing.
    }
  }

  const records: CodexRolloutRecord[] = [];
  for (let i = 0; i < parsedLines.length; i += 1) {
    const entry = parsedLines[i]!;
    const entryType = entry.type;
    const payload =
      entry.payload && typeof entry.payload === "object" && !Array.isArray(entry.payload)
        ? (entry.payload as Record<string, unknown>)
        : undefined;

    if (entryType === "session_meta") {
      if (typeof payload?.cli_version === "string" && payload.cli_version.length > 0) {
        records.push({ kind: "meta", cliVersion: payload.cli_version });
      }
      continue;
    }

    if (entryType === "token_usage_record") {
      const next = parsedLines[i + 1];
      if (next?.type === "compacted") {
        // Paired with the immediately following `compacted` line; emitted on the next iteration.
        continue;
      }
      const usage = parseCodexTokenUsage(payload?.usage);
      if (usage) {
        records.push({ kind: "model_call", usage });
      }
      continue;
    }

    if (entryType === "compacted") {
      const prev = i > 0 ? parsedLines[i - 1] : undefined;
      const prevPayload =
        prev?.type === "token_usage_record" && prev.payload && typeof prev.payload === "object"
          ? (prev.payload as Record<string, unknown>)
          : undefined;
      const usage = prevPayload ? parseCodexTokenUsage(prevPayload.usage) : undefined;
      records.push(usage ? { kind: "compaction", usage } : { kind: "compaction" });
      continue;
    }

    if (entryType === "event_msg" && payload?.type === "token_count") {
      const rateLimits =
        payload.rate_limits && typeof payload.rate_limits === "object" && !Array.isArray(payload.rate_limits)
          ? (payload.rate_limits as Record<string, unknown>)
          : undefined;
      const primary =
        rateLimits?.primary && typeof rateLimits.primary === "object"
          ? (rateLimits.primary as Record<string, unknown>)
          : undefined;
      const secondary =
        rateLimits?.secondary && typeof rateLimits.secondary === "object"
          ? (rateLimits.secondary as Record<string, unknown>)
          : undefined;
      const primaryUsedPercent =
        typeof primary?.used_percent === "number" && Number.isFinite(primary.used_percent)
          ? primary.used_percent
          : undefined;
      const secondaryUsedPercent =
        typeof secondary?.used_percent === "number" && Number.isFinite(secondary.used_percent)
          ? secondary.used_percent
          : undefined;
      if (primaryUsedPercent !== undefined || secondaryUsedPercent !== undefined) {
        records.push({
          kind: "rate_limit",
          ...(primaryUsedPercent !== undefined ? { primaryUsedPercent } : {}),
          ...(secondaryUsedPercent !== undefined ? { secondaryUsedPercent } : {}),
        });
      }
    }
  }

  return { records, consumedChars, consumedBytes };
}

function codexUsageToSummary(usage: CodexTokenUsage, pricing?: CodexPricing): UsageSummary {
  const cachedInput = Math.max(0, usage.cached_input_tokens);
  const uncachedInput = Math.max(0, usage.input_tokens - cachedInput);
  const output = Math.max(0, usage.output_tokens);
  const cost = pricing
    ? (uncachedInput * pricing.inputPerMTok +
        cachedInput * pricing.cachedInputPerMTok +
        output * pricing.outputPerMTok) /
      1_000_000
    : 0;
  return {
    inputTokens: uncachedInput,
    outputTokens: output,
    cacheReadTokens: cachedInput,
    cacheWriteTokens: 0,
    cost,
    modelCalls: 1,
  };
}

function toWorkspaceRelativePosixPath(workspace: string, rawFilePath: string): string {
  if (!path.isAbsolute(rawFilePath)) {
    return rawFilePath.replace(/\\/g, "/");
  }
  const resolvedWorkspace = path.resolve(workspace);
  const resolvedTarget = path.resolve(rawFilePath);
  const rel = path.relative(resolvedWorkspace, resolvedTarget);
  if (
    rel.length > 0 &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  ) {
    return rel.split(path.sep).join("/");
  }
  return rawFilePath;
}

async function findRolloutFile(sessionsDir: string, threadId: string): Promise<string | undefined> {
  const suffix = `-${threadId}.jsonl`;
  const walk = async (dir: string): Promise<string | undefined> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isFile() && entry.name.endsWith(suffix)) {
        return full;
      }
      if (entry.isDirectory()) {
        const found = await walk(full);
        if (found) return found;
      }
    }
    return undefined;
  };
  return walk(sessionsDir);
}

function delayMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ESRCH") return;
    try {
      child.kill(signal);
    } catch {
      // Child already gone.
    }
  }
}

export interface PreflightCodexCliOptions {
  codexBin?: string;
  authFile: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * Local preflight for `--runtime codex`: verifies `authFile` exists (without reading it)
 * and runs `<codexBin> --version` to verify the binary exits 0.
 */
export async function preflightCodexCli(options: PreflightCodexCliOptions): Promise<{ version: string }> {
  const codexBin = options.codexBin ?? "codex";
  try {
    await stat(options.authFile);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex auth file does not exist or is inaccessible (${options.authFile}): ${detail}`);
  }
  try {
    const { stdout, stderr } = await execFileAsync(codexBin, ["--version"], {
      env: options.env ?? process.env,
      timeout: options.timeoutMs ?? 15_000,
      encoding: "utf8",
    });
    const version = (stdout || stderr).trim();
    return { version };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Codex CLI preflight failed ("${codexBin} --version"): ${detail}`);
  }
}

export interface CodexCliSessionFactoryOptions {
  codexBin?: string;
  /** Absolute path to the real login file; symlinked into each isolated CODEX_HOME, never read. */
  authFile: string;
  /** Absolute directory under which isolated homes and saved rollouts are created. */
  homesDir: string;
  modelId: string;
  reasoningEffort: string;
  contextWindow: number;
  limitOffset?: number;
  extraArgs?: readonly string[];
  /**
   * `"none"` (default): Codex runs under its own shipped instructions, like the product arms, which
   * also ignore the probe's system prompt. `"probe"`: pass the probe's system prompt as
   * `developer_instructions` on every turn.
   */
  developerInstructions?: "none" | "probe";
  pricing?: CodexPricing;
  env?: NodeJS.ProcessEnv;
  /** Optional override for rollout file discovery polling timeout (default 2000 ms). */
  rolloutPollTimeoutMs?: number;
  /** Optional override for rollout file discovery poll interval (default 100 ms). */
  rolloutPollIntervalMs?: number;
  /** Optional override for SIGTERM -> SIGKILL grace period on abort (default 2000 ms). */
  abortSigkillDelayMs?: number;
}

export function createCodexCliSessionFactory(options: CodexCliSessionFactoryOptions): ProbeSessionFactory {
  const codexBin = options.codexBin ?? "codex";
  const limitOffset = options.limitOffset ?? DEFAULT_CODEX_LIMIT_OFFSET;
  const rolloutPollTimeoutMs = options.rolloutPollTimeoutMs ?? DEFAULT_ROLLOUT_POLL_TIMEOUT_MS;
  const rolloutPollIntervalMs = options.rolloutPollIntervalMs ?? DEFAULT_ROLLOUT_POLL_INTERVAL_MS;
  const abortSigkillDelayMs = options.abortSigkillDelayMs ?? DEFAULT_ABORT_SIGKILL_DELAY_MS;

  return async (sessionOpts) => {
    if (sessionOpts.arm !== CODEX_CLI_ARM) {
      throw new Error(`Codex CLI session factory only accepts arm "${CODEX_CLI_ARM}", got "${sessionOpts.arm}"`);
    }

    const autoCompactTokenLimit = codexAutoCompactLimit(sessionOpts.plan, options.contextWindow, limitOffset);

    // Verify authFile exists without opening or reading its contents.
    try {
      await stat(options.authFile);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Codex auth file not found (${options.authFile}): ${detail}`);
    }

    await mkdir(options.homesDir, { recursive: true });
    const homeDir = await mkdtemp(path.join(options.homesDir, "home-"));
    const authLinkPath = path.join(homeDir, "auth.json");
    try {
      await symlink(options.authFile, authLinkPath);
    } catch (error) {
      await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      CODEX_HOME: homeDir,
    };
    const developerInstructions = options.developerInstructions === "probe" ? sessionOpts.systemPrompt : undefined;
    const workspace = sessionOpts.workspace;

    const listeners: Array<(event: ProbeSessionEvent) => void> = [];
    const emit = (event: ProbeSessionEvent): void => {
      for (const listener of listeners) listener(event);
    };

    let threadId: string | undefined;
    let cliVersion: string | undefined;
    let rateLimitPrimaryUsedPercent: number | undefined;
    let rateLimitSecondaryUsedPercent: number | undefined;
    let rolloutPath: string | undefined;
    let rolloutByteOffset = 0;
    let turnNumber = 0;
    let prevCumulativeUsage: CodexTokenUsage = {
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
    };

    let disposed = false;
    let disposePromise: Promise<void> | undefined;

    interface ActiveTurn {
      child: ChildProcess;
      aborted: boolean;
      exited: boolean;
      sigkillTimer?: NodeJS.Timeout;
      donePromise: Promise<void>;
    }
    let activeTurn: ActiveTurn | undefined;

    const abort = async (): Promise<void> => {
      const current = activeTurn;
      if (!current) return;
      if (!current.aborted) {
        current.aborted = true;
        if (!current.exited) {
          killProcessGroup(current.child, "SIGTERM");
          current.sigkillTimer = setTimeout(() => {
            if (!current.exited) {
              killProcessGroup(current.child, "SIGKILL");
            }
          }, abortSigkillDelayMs);
          current.sigkillTimer.unref?.();
        }
      }
      await current.donePromise;
    };

    const readNewRolloutRecords = async (allowPoll: boolean): Promise<CodexRolloutRecord[]> => {
      if (!threadId) return [];
      const sessionsDir = path.join(homeDir, "sessions");
      if (!rolloutPath) {
        if (allowPoll) {
          const deadline = performance.now() + rolloutPollTimeoutMs;
          while (true) {
            rolloutPath = await findRolloutFile(sessionsDir, threadId);
            if (rolloutPath || performance.now() >= deadline) break;
            const remaining = deadline - performance.now();
            if (remaining <= 0) break;
            await delayMs(Math.min(rolloutPollIntervalMs, remaining));
          }
        } else {
          rolloutPath = await findRolloutFile(sessionsDir, threadId);
        }
      }
      if (!rolloutPath) return [];

      let buf: Buffer;
      try {
        buf = await readFile(rolloutPath);
      } catch {
        return [];
      }
      if (buf.length <= rolloutByteOffset) return [];
      const slice = buf.subarray(rolloutByteOffset);
      const parsed = parseCodexRolloutChunk(slice.toString("utf8"));
      rolloutByteOffset += parsed.consumedBytes;
      return parsed.records;
    };

    const prompt = async (text: string): Promise<void> => {
      if (disposed) {
        throw new Error("Codex CLI session has been disposed");
      }
      if (activeTurn) {
        throw new Error("Codex CLI session already has a prompt in flight");
      }

      const currentTurnNumber = ++turnNumber;
      const argv = buildCodexExecArgs({
        modelId: options.modelId,
        reasoningEffort: options.reasoningEffort,
        ...(developerInstructions !== undefined ? { developerInstructions } : {}),
        autoCompactTokenLimit,
        ...(threadId !== undefined ? { threadId } : {}),
        ...(options.extraArgs !== undefined ? { extraArgs: options.extraArgs } : {}),
      });

      const child = spawn(codexBin, argv, {
        cwd: workspace,
        env: childEnv,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let latestAgentMessageText = "";
      let turnCompleted = false;
      let turnCompletedUsage: CodexTokenUsage | undefined;
      let turnError: string | undefined;
      let stderrTail = "";
      let stdoutBuffer = "";
      let anonCounter = 0;

      const startedCommandItems = new Set<string>();
      const startedFileChangeItems = new Map<string, Array<{ toolCallId: string; toolName: "write" | "edit" }>>();

      const handleStdoutLine = (rawLine: string): void => {
        const line = rawLine.trim();
        if (line.length === 0) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(line);
        } catch {
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
        const ev = parsed as Record<string, unknown>;
        const evType = typeof ev.type === "string" ? ev.type : "";

        if (evType === "thread.started") {
          const incomingId = typeof ev.thread_id === "string" && ev.thread_id.length > 0 ? ev.thread_id : undefined;
          if (incomingId) {
            if (threadId === undefined) {
              threadId = incomingId;
            } else if (incomingId !== threadId) {
              turnError = `Codex CLI returned mismatched thread_id "${incomingId}" (expected "${threadId}")`;
            }
          }
          emit({ type: "session_activity", eventType: "thread.started" });
          return;
        }

        if (evType === "turn.started") {
          emit({ type: "session_activity", eventType: "turn.started" });
          return;
        }

        if (evType === "item.started" || evType === "item.completed") {
          const item =
            ev.item && typeof ev.item === "object" && !Array.isArray(ev.item)
              ? (ev.item as Record<string, unknown>)
              : undefined;
          if (!item) {
            emit({ type: "session_activity", eventType: evType });
            return;
          }
          const itemType = typeof item.type === "string" ? item.type : "unknown";
          const itemId =
            typeof item.id === "string" && item.id.length > 0 ? item.id : `anon_${anonCounter++}`;
          const baseToolCallId = `t${currentTurnNumber}:${itemId}`;

          if (itemType === "command_execution") {
            const rawCommand = typeof item.command === "string" ? item.command : "";
            const command = unwrapCodexShellCommand(rawCommand);
            if (evType === "item.started") {
              startedCommandItems.add(itemId);
              emit({
                type: "tool",
                toolCallId: baseToolCallId,
                toolName: "bash",
                args: { command },
              });
            } else {
              if (!startedCommandItems.has(itemId)) {
                startedCommandItems.add(itemId);
                emit({
                  type: "tool",
                  toolCallId: baseToolCallId,
                  toolName: "bash",
                  args: { command },
                });
              }
              const exitCode = typeof item.exit_code === "number" ? item.exit_code : null;
              const resultText = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
              emit({
                type: "tool_end",
                toolCallId: baseToolCallId,
                toolName: "bash",
                isError: exitCode !== 0,
                resultText,
              });
            }
            return;
          }

          if (itemType === "file_change") {
            const rawChanges = Array.isArray(item.changes) ? item.changes : [];
            const changes: Array<{ path: string; kind: string }> = [];
            for (const entry of rawChanges) {
              if (entry && typeof entry === "object") {
                const rec = entry as Record<string, unknown>;
                if (typeof rec.path === "string") {
                  changes.push({
                    path: rec.path,
                    kind: typeof rec.kind === "string" ? rec.kind : "update",
                  });
                }
              }
            }

            if (evType === "item.started") {
              const recorded: Array<{ toolCallId: string; toolName: "write" | "edit" }> = [];
              for (let idx = 0; idx < changes.length; idx += 1) {
                const change = changes[idx]!;
                const toolName: "write" | "edit" = change.kind === "add" ? "write" : "edit";
                const toolCallId = `${baseToolCallId}:${idx}`;
                recorded.push({ toolCallId, toolName });
                emit({
                  type: "tool",
                  toolCallId,
                  toolName,
                  args: { path: toWorkspaceRelativePosixPath(workspace, change.path) },
                });
              }
              startedFileChangeItems.set(itemId, recorded);
            } else {
              const isError = item.status !== "completed";
              const prior = startedFileChangeItems.get(itemId);
              if (changes.length > 0) {
                for (let idx = 0; idx < changes.length; idx += 1) {
                  const change = changes[idx]!;
                  const toolName: "write" | "edit" = change.kind === "add" ? "write" : "edit";
                  const toolCallId = `${baseToolCallId}:${idx}`;
                  if (!prior || idx >= prior.length) {
                    emit({
                      type: "tool",
                      toolCallId,
                      toolName,
                      args: { path: toWorkspaceRelativePosixPath(workspace, change.path) },
                    });
                  }
                  emit({
                    type: "tool_end",
                    toolCallId,
                    toolName,
                    isError,
                  });
                }
              } else if (prior && prior.length > 0) {
                for (const entry of prior) {
                  emit({
                    type: "tool_end",
                    toolCallId: entry.toolCallId,
                    toolName: entry.toolName,
                    isError,
                  });
                }
              }
              startedFileChangeItems.delete(itemId);
            }
            return;
          }

          if (itemType === "agent_message") {
            if (evType === "item.completed") {
              if (typeof item.text === "string") {
                latestAgentMessageText = item.text;
              }
              emit({ type: "session_activity", eventType: "message_end", role: "assistant" });
            } else {
              emit({ type: "session_activity", eventType: "item.started:agent_message", role: "assistant" });
            }
            return;
          }

          emit({ type: "session_activity", eventType: `${evType}:${itemType}` });
          return;
        }

        if (evType === "turn.completed") {
          turnCompleted = true;
          const usage = parseCodexTokenUsage(ev.usage);
          if (usage) {
            turnCompletedUsage = usage;
          }
          emit({ type: "session_activity", eventType: "turn.completed" });
          return;
        }

        if (evType === "turn.failed") {
          const errObj =
            ev.error && typeof ev.error === "object" ? (ev.error as Record<string, unknown>) : undefined;
          const msg =
            typeof errObj?.message === "string" && errObj.message.length > 0
              ? errObj.message
              : typeof ev.message === "string" && ev.message.length > 0
                ? ev.message
                : "codex turn failed";
          turnError = msg;
          return;
        }

        if (evType === "error") {
          const errObj =
            ev.error && typeof ev.error === "object" ? (ev.error as Record<string, unknown>) : undefined;
          const msg =
            typeof ev.message === "string" && ev.message.length > 0
              ? ev.message
              : typeof errObj?.message === "string" && errObj.message.length > 0
                ? errObj.message
                : undefined;
          if (msg) {
            turnError = msg;
          }
          return;
        }

        if (evType.length > 0) {
          emit({ type: "session_activity", eventType: evType });
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let newlineIdx = stdoutBuffer.indexOf("\n");
        while (newlineIdx >= 0) {
          const line = stdoutBuffer.slice(0, newlineIdx);
          stdoutBuffer = stdoutBuffer.slice(newlineIdx + 1);
          handleStdoutLine(line);
          newlineIdx = stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-MAX_STDERR_TAIL_CHARS);
      });

      child.stdin?.on("error", () => {
        // Ignore EPIPE when child exits before consuming stdin.
      });
      child.stdin?.end(text, "utf8");

      let resolveDone!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });
      const turnState: ActiveTurn = {
        child,
        aborted: false,
        exited: false,
        donePromise,
      };
      activeTurn = turnState;

      const exitResult = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        spawnError?: Error;
      }>((resolve) => {
        let settled = false;
        const finish = (outcome: { code: number | null; signal: NodeJS.Signals | null; spawnError?: Error }) => {
          if (settled) return;
          settled = true;
          turnState.exited = true;
          if (turnState.sigkillTimer) {
            clearTimeout(turnState.sigkillTimer);
            turnState.sigkillTimer = undefined;
          }
          resolve(outcome);
        };

        child.once("exit", () => {
          turnState.exited = true;
          if (turnState.sigkillTimer) {
            clearTimeout(turnState.sigkillTimer);
            turnState.sigkillTimer = undefined;
          }
        });
        child.once("error", (err) => {
          finish({ code: null, signal: null, spawnError: err });
        });
        child.once("close", (code, signal) => {
          finish({ code, signal });
        });
      });

      try {
        // Process any final unterminated stdout line.
        if (stdoutBuffer.trim().length > 0) {
          handleStdoutLine(stdoutBuffer);
          stdoutBuffer = "";
        }

        if (turnState.aborted) {
          emit({
            type: "assistant",
            contextTokens: 0,
            usage: { ...EMPTY_USAGE },
            stopReason: "aborted",
            errorMessage: "codex turn aborted",
            text: "",
          });
          return;
        }

        const failed =
          exitResult.spawnError !== undefined ||
          turnError !== undefined ||
          exitResult.code !== 0 ||
          !turnCompleted;

        // Read newly appended rollout records (poll up to 2s on completed turns; immediate check on failure).
        const rolloutRecords = await readNewRolloutRecords(!failed);

        let lastModelCallIdx = -1;
        for (let i = 0; i < rolloutRecords.length; i += 1) {
          if (rolloutRecords[i]!.kind === "model_call") {
            lastModelCallIdx = i;
          }
        }

        for (let i = 0; i < rolloutRecords.length; i += 1) {
          const rec = rolloutRecords[i]!;
          if (rec.kind === "meta") {
            cliVersion = rec.cliVersion;
          } else if (rec.kind === "rate_limit") {
            if (rec.primaryUsedPercent !== undefined) {
              rateLimitPrimaryUsedPercent = rec.primaryUsedPercent;
            }
            if (rec.secondaryUsedPercent !== undefined) {
              rateLimitSecondaryUsedPercent = rec.secondaryUsedPercent;
            }
          } else if (rec.kind === "compaction") {
            emit({ type: "compaction_start", reason: "threshold" });
            emit({
              type: "compaction",
              reason: "threshold",
              failed: false,
              ...(rec.usage ? { tokensBefore: rec.usage.input_tokens } : {}),
              summary: CODEX_COMPACTION_SUMMARY_PLACEHOLDER,
              ...(rec.usage ? { usage: codexUsageToSummary(rec.usage, options.pricing) } : {}),
            });
          } else if (rec.kind === "model_call") {
            const u = rec.usage;
            emit({
              type: "assistant",
              contextTokens: u.total_tokens ?? u.input_tokens + u.output_tokens,
              usage: codexUsageToSummary(u, options.pricing),
              stopReason: "stop",
              text: i === lastModelCallIdx ? latestAgentMessageText : "",
            });
          }
        }

        if (failed) {
          const trimmedStderr = stderrTail.trim();
          let errorMessage: string;
          if (turnError) {
            errorMessage = turnError;
          } else if (exitResult.spawnError) {
            errorMessage = `codex spawn error: ${exitResult.spawnError.message}`;
          } else if (exitResult.code !== null && exitResult.code !== 0) {
            errorMessage = `codex exited with code ${exitResult.code}: ${trimmedStderr}`;
          } else if (exitResult.signal) {
            errorMessage = `codex exited with signal ${exitResult.signal}: ${trimmedStderr}`;
          } else {
            errorMessage = `codex exited with code 0 without turn.completed: ${trimmedStderr}`;
          }
          emit({
            type: "assistant",
            contextTokens: 0,
            usage: { ...EMPTY_USAGE },
            stopReason: "error",
            errorMessage,
            text: "",
          });
          return;
        }

        // Fallback when the turn completed cleanly but the rollout produced no model_call record.
        if (lastModelCallIdx < 0) {
          const curr = turnCompletedUsage ?? prevCumulativeUsage;
          const delta: CodexTokenUsage = {
            input_tokens: Math.max(0, curr.input_tokens - prevCumulativeUsage.input_tokens),
            cached_input_tokens: Math.max(0, curr.cached_input_tokens - prevCumulativeUsage.cached_input_tokens),
            output_tokens: Math.max(0, curr.output_tokens - prevCumulativeUsage.output_tokens),
          };
          emit({
            type: "assistant",
            contextTokens: 0,
            usage: codexUsageToSummary(delta, options.pricing),
            stopReason: "stop",
            text: latestAgentMessageText,
          });
        }

        if (turnCompletedUsage) {
          prevCumulativeUsage = turnCompletedUsage;
        }
      } finally {
        if (activeTurn === turnState) {
          activeTurn = undefined;
        }
        resolveDone();
      }
    };

    const dispose = async (): Promise<void> => {
      if (disposePromise) return disposePromise;
      disposed = true;
      disposePromise = (async () => {
        try {
          await abort();

          emit({
            type: "arm_stat",
            source: CODEX_CLI_ARM,
            stats: {
              threadId: threadId ?? null,
              cliVersion: cliVersion ?? null,
              autoCompactTokenLimit: autoCompactTokenLimit ?? null,
              limitOffset,
              developerInstructions: options.developerInstructions ?? "none",
              turns: turnNumber,
              rateLimitPrimaryUsedPercent: rateLimitPrimaryUsedPercent ?? null,
              rateLimitSecondaryUsedPercent: rateLimitSecondaryUsedPercent ?? null,
            },
          });

          if (!rolloutPath && threadId) {
            rolloutPath = await findRolloutFile(path.join(homeDir, "sessions"), threadId);
          }
          if (rolloutPath && threadId) {
            const rolloutsDir = path.join(options.homesDir, "rollouts");
            await mkdir(rolloutsDir, { recursive: true });
            const safeThreadId = path.basename(threadId);
            await copyFile(rolloutPath, path.join(rolloutsDir, `${safeThreadId}.jsonl`));
          }

          // Safety guard: never remove or truncate a non-symlink auth.json (the real login file).
          let authStat;
          try {
            authStat = await lstat(authLinkPath);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT") {
              throw new Error(
                `Refusing to delete isolated Codex home "${homeDir}": unable to lstat "${authLinkPath}": ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          }

          if (authStat) {
            if (!authStat.isSymbolicLink()) {
              throw new Error(
                `Refusing to delete isolated Codex home "${homeDir}": "${authLinkPath}" is not a symlink`,
              );
            }
            await unlink(authLinkPath);
          }

          await rm(homeDir, { recursive: true, force: true });
        } finally {
          listeners.length = 0;
        }
      })();
      return disposePromise;
    };

    const probe: ProbeSession = {
      prompt,
      subscribe: (listener) => {
        listeners.push(listener);
      },
      abort,
      dispose,
    };
    return probe;
  };
}
