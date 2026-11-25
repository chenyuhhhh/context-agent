import { spawn, spawnSync } from "node:child_process";
import { constants as fsConstants, existsSync } from "node:fs";
import { lstat as fsLstat, open as fsOpen } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  getAgentDir,
  getPackageDir,
  truncateHead,
  truncateLine,
  type GrepToolDetails,
  type GrepToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { resolveToolPathLikePi } from "./path-resolution.js";
import { sensitiveRipgrepExcludeGlobs, type WorkspaceSensitiveScanIndex } from "./sensitive-paths.js";

const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;

/** Internal symbol marking a grep tool definition that already enforces read-access policy natively. */
export const GUARDED_GREP_MARKER = Symbol("context-agent.guarded-grep");

export interface GrepReadAccessChecker {
  createSensitiveScanIndex?(): WorkspaceSensitiveScanIndex | undefined;
  checkReadAccess(
    lexicalPath: string,
    scanIndex?: WorkspaceSensitiveScanIndex,
  ): { allowed: true; real: string } | { allowed: false; reason: string };
}

export type PiEnsureToolFn = (tool: "rg" | "fd", silent?: boolean) => Promise<string | null | undefined>;

let cachedPiEnsureToolPromise: Promise<PiEnsureToolFn | undefined> | undefined;

/**
 * Dynamically load Pi's internal `ensureTool` helper so guarded `grep`/`find` preserve Pi's
 * automatic binary acquisition (`rg`/`fd`) when not installed locally.
 */
export async function loadPiEnsureTool(): Promise<PiEnsureToolFn | undefined> {
  if (!cachedPiEnsureToolPromise) {
    cachedPiEnsureToolPromise = (async () => {
      try {
        const packageDir = getPackageDir();
        const candidatePaths = [
          path.join(packageDir, "dist", "utils", "tools-manager.js"),
          path.join(packageDir, "utils", "tools-manager.js"),
        ];
        const modulePath = candidatePaths.find((candidate) => existsSync(candidate));
        if (!modulePath) return undefined;
        const mod = (await import(pathToFileURL(modulePath).href)) as { ensureTool?: PiEnsureToolFn };
        return typeof mod.ensureTool === "function" ? mod.ensureTool : undefined;
      } catch {
        return undefined;
      }
    })();
  }
  return cachedPiEnsureToolPromise;
}

function expandLeadingTilde(input: string): string {
  if (input === "~") return os.homedir();
  if (input.startsWith("~/") || (process.platform === "win32" && input.startsWith("~\\"))) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function commandExists(cmd: string): boolean {
  try {
    const result = spawnSync(cmd, ["--version"], { stdio: "pipe", timeout: 5_000, env: process.env });
    return result.error === undefined || result.error === null;
  } catch {
    return false;
  }
}

export interface ResolveRipgrepOptions {
  ensureTool?: PiEnsureToolFn;
}

/**
 * Locate ripgrep (`rg`) in the same order Pi uses (explicit override, Pi managed bin dir, system PATH),
 * and fall back to Pi's `ensureTool("rg", true)` to acquire it when not installed.
 */
export async function resolveRipgrepBinary(options: ResolveRipgrepOptions = {}): Promise<string | null> {
  const override = process.env.CONTEXT_AGENT_RG_BINARY?.trim();
  if (override && existsSync(override)) return override;

  const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
  const agentDirs: string[] = [];
  if (process.env.PI_CODING_AGENT_DIR?.trim()) {
    agentDirs.push(expandLeadingTilde(process.env.PI_CODING_AGENT_DIR.trim()));
  } else {
    agentDirs.push(getAgentDir());
  }

  for (const agentDir of agentDirs) {
    const localPath = path.join(agentDir, "bin", binaryName);
    if (existsSync(localPath)) {
      return localPath;
    }
  }

  if (commandExists("rg")) {
    return "rg";
  }

  const ensureTool = options.ensureTool ?? (await loadPiEnsureTool());
  if (ensureTool) {
    try {
      const ensured = await ensureTool("rg", true);
      if (ensured) return ensured;
    } catch {
      // Fall through to unavailable error below.
    }
  }

  return null;
}

/**
 * Create a Pi-compatible `grep` tool definition that enforces the exact same read-access and
 * sensitive-path policy as `read`:
 *
 * 1. Passes `--iglob` exclusions derived from `sensitiveRipgrepExcludeGlobs()` AFTER any user
 *    `--glob` so ripgrep skips unconditional sensitive files/directories directly.
 * 2. Checks every matched file path from `rg --json` through `policy.checkReadAccess(...)`
 *    (which resolves symlinks and enforces both workspace confinement and `isSensitivePath`)
 *    BEFORE counting matches toward `limit` or reading context lines.
 * 3. Guards context-line reads through the same `policy.checkReadAccess(...)` check.
 */
export function createGuardedGrepToolDefinition(
  cwd: string,
  policy: GrepReadAccessChecker,
): ToolDefinition<any, GrepToolDetails | undefined, any> {
  const base = createGrepToolDefinition(cwd);
  const excludeGlobs = sensitiveRipgrepExcludeGlobs();

  const definition = {
    ...base,
    [GUARDED_GREP_MARKER]: true as const,
    async execute(
      _toolCallId: string,
      { pattern, path: searchDir, glob, ignoreCase, literal, context, limit }: GrepToolInput,
      signal?: AbortSignal,
    ) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Operation aborted"));
          return;
        }
        let settled = false;
        const settle = (fn: () => void) => {
          if (!settled) {
            settled = true;
            fn();
          }
        };

        (async () => {
          try {
            const rgPath = await resolveRipgrepBinary();
            if (signal?.aborted) {
              settle(() => reject(new Error("Operation aborted")));
              return;
            }
            if (!rgPath) {
              settle(() => reject(new Error("ripgrep (rg) is not available and could not be downloaded")));
              return;
            }

            const searchPath = resolveToolPathLikePi(cwd, searchDir || ".");
            let scanIndex: WorkspaceSensitiveScanIndex | undefined;
            try {
              scanIndex = policy.createSensitiveScanIndex?.();
            } catch (error) {
              settle(() =>
                reject(
                  new Error(
                    `Tool policy denied grep: Workspace sensitive-path scan failed (${error instanceof Error ? error.message : String(error)})`,
                  ),
                ),
              );
              return;
            }
            const searchAccess = policy.checkReadAccess(searchPath, scanIndex);
            if (!searchAccess.allowed) {
              settle(() => reject(new Error(`Tool policy denied grep: ${searchAccess.reason}`)));
              return;
            }
            const canonicalSearchPath = searchAccess.real;

            let isDirectory: boolean;
            try {
              const targetStat = await fsLstat(canonicalSearchPath);
              if (targetStat.isSymbolicLink() || (!targetStat.isDirectory() && !targetStat.isFile())) {
                settle(() => reject(new Error(`Refusing grep on non-regular path: ${searchPath}`)));
                return;
              }
              isDirectory = targetStat.isDirectory();
            } catch {
              settle(() => reject(new Error(`Path not found: ${searchPath}`)));
              return;
            }

            const contextValue = context && context > 0 ? context : 0;
            const effectiveLimit = Math.max(1, limit ?? DEFAULT_LIMIT);

            const formatPath = (filePath: string): string => {
              if (isDirectory) {
                const relative = path.relative(canonicalSearchPath, filePath);
                if (relative && !relative.startsWith("..")) {
                  return relative.replace(/\\/g, "/");
                }
              }
              return path.basename(filePath);
            };

            const accessCache = new Map<string, string | null>();
            const resolveReadableFile = (filePath: string): string | null => {
              const cached = accessCache.get(filePath);
              if (cached !== undefined) return cached;
              const check = policy.checkReadAccess(filePath, scanIndex);
              if (!check.allowed) {
                accessCache.set(filePath, null);
                return null;
              }
              if (isDirectory && searchPath !== canonicalSearchPath) {
                const relFromSearch = path.relative(canonicalSearchPath, filePath);
                if (relFromSearch && !relFromSearch.startsWith("..") && !path.isAbsolute(relFromSearch)) {
                  const lexicalCheck = policy.checkReadAccess(path.join(searchPath, relFromSearch), scanIndex);
                  if (!lexicalCheck.allowed) {
                    accessCache.set(filePath, null);
                    return null;
                  }
                }
              }
              accessCache.set(filePath, check.real);
              return check.real;
            };

            const fileCache = new Map<string, string[]>();
            const getFileLines = async (filePath: string): Promise<string[]> => {
              let lines = fileCache.get(filePath);
              if (!lines) {
                const readableReal = resolveReadableFile(filePath);
                if (!readableReal) {
                  lines = [];
                } else {
                  let handle;
                  try {
                    const flags =
                      fsConstants.O_RDONLY |
                      (fsConstants.O_NOFOLLOW ?? 0) |
                      (fsConstants.O_NONBLOCK ?? 0);
                    handle = await fsOpen(readableReal, flags);
                    const fdStat = await handle.stat();
                    if (!fdStat.isFile()) {
                      lines = [];
                    } else {
                      const content = await handle.readFile("utf-8");
                      lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
                    }
                  } catch {
                    lines = [];
                  } finally {
                    await handle?.close().catch(() => undefined);
                  }
                }
                fileCache.set(filePath, lines);
              }
              return lines;
            };

            const args = ["--json", "--line-number", "--color=never", "--hidden"];
            if (ignoreCase) args.push("--ignore-case");
            if (literal) args.push("--fixed-strings");
            if (glob) args.push("--glob", glob);
            // Policy exclusions come AFTER caller `--glob` so explicit globs like `.env` cannot bypass them.
            for (const excludeGlob of excludeGlobs) {
              args.push("--iglob", excludeGlob);
            }
            args.push("--", pattern, canonicalSearchPath);

            const child = spawn(rgPath, args, { stdio: ["ignore", "pipe", "pipe"] });
            const rl = createInterface({ input: child.stdout });
            let stderr = "";
            let matchCount = 0;
            let matchLimitReached = false;
            let linesTruncated = false;
            let aborted = false;
            let killedDueToLimit = false;
            const outputLines: string[] = [];

            const cleanup = () => {
              rl.close();
              signal?.removeEventListener("abort", onAbort);
            };
            const stopChild = (dueToLimit = false) => {
              if (!child.killed) {
                killedDueToLimit = dueToLimit;
                child.kill();
              }
            };
            const onAbort = () => {
              aborted = true;
              stopChild();
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            child.stderr?.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });

            const formatBlock = async (filePath: string, lineNumber: number): Promise<string[]> => {
              const relativePath = formatPath(filePath);
              const lines = await getFileLines(filePath);
              if (!lines.length) return [`${relativePath}:${lineNumber}: (unable to read file)`];
              const block: string[] = [];
              const start = contextValue > 0 ? Math.max(1, lineNumber - contextValue) : lineNumber;
              const end = contextValue > 0 ? Math.min(lines.length, lineNumber + contextValue) : lineNumber;
              for (let current = start; current <= end; current++) {
                const lineText = lines[current - 1] ?? "";
                const sanitized = lineText.replace(/\r/g, "");
                const isMatchLine = current === lineNumber;
                const { text: truncatedText, wasTruncated } = truncateLine(sanitized, GREP_MAX_LINE_LENGTH);
                if (wasTruncated) linesTruncated = true;
                if (isMatchLine) {
                  block.push(`${relativePath}:${current}: ${truncatedText}`);
                } else {
                  block.push(`${relativePath}-${current}- ${truncatedText}`);
                }
              }
              return block;
            };

            const matches: Array<{ filePath: string; lineNumber: number; lineText?: string }> = [];
            rl.on("line", (line) => {
              if (!line.trim() || matchCount >= effectiveLimit) return;
              let event: {
                type?: string;
                data?: { path?: { text?: string }; line_number?: number; lines?: { text?: string } };
              };
              try {
                event = JSON.parse(line);
              } catch {
                return;
              }
              if (event.type !== "match") return;
              const rawFilePath = event.data?.path?.text;
              const lineNumber = event.data?.line_number;
              if (!rawFilePath || typeof lineNumber !== "number") return;
              const filePath = path.isAbsolute(rawFilePath) ? rawFilePath : path.resolve(canonicalSearchPath, rawFilePath);
              if (!resolveReadableFile(filePath)) return;

              matchCount++;
              matches.push({ filePath, lineNumber, lineText: event.data?.lines?.text });
              if (matchCount >= effectiveLimit) {
                matchLimitReached = true;
                stopChild(true);
              }
            });

            child.on("error", (error) => {
              cleanup();
              settle(() => reject(new Error(`Failed to run ripgrep: ${error.message}`)));
            });

            child.on("close", async (code) => {
              cleanup();
              if (aborted) {
                settle(() => reject(new Error("Operation aborted")));
                return;
              }
              if (!killedDueToLimit && code !== 0 && code !== 1) {
                const errorMsg = stderr.trim() || `ripgrep exited with code ${code}`;
                settle(() => reject(new Error(errorMsg)));
                return;
              }
              if (matchCount === 0) {
                settle(() => resolve({ content: [{ type: "text", text: "No matches found" }], details: undefined }));
                return;
              }

              for (const match of matches) {
                if (contextValue === 0 && match.lineText !== undefined) {
                  const relativePath = formatPath(match.filePath);
                  const sanitized = match.lineText
                    .replace(/\r\n/g, "\n")
                    .replace(/\r/g, "")
                    .replace(/\n$/, "");
                  const { text: truncatedText, wasTruncated } = truncateLine(sanitized, GREP_MAX_LINE_LENGTH);
                  if (wasTruncated) linesTruncated = true;
                  outputLines.push(`${relativePath}:${match.lineNumber}: ${truncatedText}`);
                } else {
                  const block = await formatBlock(match.filePath, match.lineNumber);
                  outputLines.push(...block);
                }
              }

              const rawOutput = outputLines.join("\n");
              const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
              let output = truncation.content;
              const details: GrepToolDetails = {};
              const notices: string[] = [];
              if (matchLimitReached) {
                notices.push(`${effectiveLimit} matches limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
                details.matchLimitReached = effectiveLimit;
              }
              if (truncation.truncated) {
                notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
                details.truncation = truncation;
              }
              if (linesTruncated) {
                notices.push(`Some lines truncated to ${GREP_MAX_LINE_LENGTH} chars. Use read tool to see full lines`);
                details.linesTruncated = true;
              }
              if (notices.length > 0) {
                output += `\n\n[${notices.join(". ")}]`;
              }
              settle(() =>
                resolve({
                  content: [{ type: "text", text: output }],
                  details: Object.keys(details).length > 0 ? details : undefined,
                }),
              );
            });
          } catch (err) {
            settle(() => reject(err));
          }
        })();
      });
    },
  };

  return definition as unknown as ToolDefinition<any, GrepToolDetails | undefined, any>;
}
