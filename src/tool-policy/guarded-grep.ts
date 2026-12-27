import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat as fsLstat, open as fsOpen } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import {
  createGrepToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  truncateLine,
  type GrepToolDetails,
  type GrepToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { prepareSearch, type SearchPolicy } from "./search-policy.js";
import { sensitiveRipgrepExcludeGlobs } from "./sensitive-paths.js";

const DEFAULT_LIMIT = 100;
const GREP_MAX_LINE_LENGTH = 500;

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
  policy: SearchPolicy,
): ToolDefinition<any, GrepToolDetails | undefined, any> {
  const base = createGrepToolDefinition(cwd);
  const excludeGlobs = sensitiveRipgrepExcludeGlobs();

  const definition = {
    ...base,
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
            const { searchPath, scanIndex, real: canonicalSearchPath, executable: rgPath } =
              await prepareSearch("grep", cwd, searchDir, policy, signal);
            if (signal?.aborted) throw new Error("Operation aborted");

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

            if (signal?.aborted) throw new Error("Operation aborted");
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
