import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { lstat as fsLstat, readdir as fsReaddir, stat as fsStat } from "node:fs/promises";
import path from "node:path";
import {
  createFindToolDefinition,
  createLsToolDefinition,
  DEFAULT_MAX_BYTES,
  formatSize,
  truncateHead,
  type FindToolDetails,
  type FindToolInput,
  type LsToolDetails,
  type LsToolInput,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { authorizeSearchRoot, prepareSearch, type SearchPolicy } from "./search-policy.js";
import { resolveSymlinks, resolveSymlinksWithinRoot } from "./path-resolution.js";
import {
  hasMaskedDirectoryAncestor,
  hasSensitiveDirectoryAncestor,
  SENSITIVE_DIR_SEGMENTS,
} from "./sensitive-paths.js";

const DEFAULT_LS_LIMIT = 500;
const DEFAULT_FIND_LIMIT = 1000;

function relativizeFindResultPath(resultPath: string, searchPath: string): string {
  const hadTrailingSeparator = resultPath.endsWith(path.sep) || (path.sep === "\\" && resultPath.endsWith("/"));
  const relativePath = path.isAbsolute(resultPath) ? path.relative(searchPath, resultPath) : resultPath;
  const posixPath = relativePath.split(path.sep).join("/");
  return hadTrailingSeparator && !posixPath.endsWith("/") ? `${posixPath}/` : posixPath;
}

/**
 * Guarded `ls` tool:
 * - Canonicalizes the target directory via `policy.checkReadAccess` (using `resolveSymlinksWithinRoot`),
 *   so symlinked `projectRoot` aliases still list all in-workspace symlinks accurately.
 * - Names of sensitive files inside a non-sensitive workspace directory may be listed (consistent
 *   with what `bash` inside Bubblewrap can see), while listing *inside* a sensitive directory
 *   (including symlinked sensitive directories) is denied by `policy.checkReadAccess`.
 * - Symlinks whose targets leave the workspace are omitted WITHOUT ever calling `stat`/`lstat` on
 *   paths outside the workspace, preventing existence and file-vs-directory oracles.
 * - Omitted entries never consume `limit` slots.
 */
export function createGuardedLsToolDefinition(
  cwd: string,
  policy: SearchPolicy,
): ToolDefinition<any, LsToolDetails | undefined, any> {
  const base = createLsToolDefinition(cwd);

  const definition = {
    ...base,
    async execute(_toolCallId: string, { path: dirArg, limit }: LsToolInput, signal?: AbortSignal) {
      if (signal?.aborted) {
        throw new Error("Operation aborted");
      }

      const { searchPath: dirPath, scanIndex, real: canonicalDir } = authorizeSearchRoot("ls", cwd, dirArg, policy);
      const realRoot = resolveSymlinks(policy.root);
      const effectiveLimit = Math.max(1, limit ?? DEFAULT_LS_LIMIT);

      let dirStat;
      try {
        dirStat = await fsLstat(canonicalDir);
      } catch {
        throw new Error(`Path not found: ${dirPath}`);
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        throw new Error(`Not a directory: ${dirPath}`);
      }

      let entries: string[];
      try {
        entries = await fsReaddir(canonicalDir);
      } catch (error) {
        throw new Error(`Cannot read directory: ${error instanceof Error ? error.message : String(error)}`);
      }

      entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));

      const results: string[] = [];
      let entryLimitReached = false;

      for (const entry of entries) {
        if (signal?.aborted) throw new Error("Operation aborted");

        const fullPath = path.join(canonicalDir, entry);
        let entryLstat;
        try {
          entryLstat = await fsLstat(fullPath);
        } catch {
          continue;
        }

        let suffix = "";
        if (entryLstat.isSymbolicLink()) {
          if (!policy.externalIsolated) {
            const resolved = resolveSymlinksWithinRoot(realRoot, fullPath, { aliasRoot: policy.root });
            if (!resolved.inside) {
              // Omit outside-escaping symlinks uniformly without touching outside targets.
              continue;
            }
            const relResolved = path.relative(realRoot, resolved.real);
            if (
              (scanIndex && hasMaskedDirectoryAncestor(scanIndex, resolved.real)) ||
              hasSensitiveDirectoryAncestor(relResolved)
            ) {
              continue;
            }
            try {
              const targetStat = await fsLstat(resolved.real);
              if (targetStat.isDirectory()) suffix = "/";
            } catch {
              // Dangling in-workspace symlink: skip, matching Pi's ls behavior.
              continue;
            }
          } else {
            try {
              const targetStat = await fsStat(fullPath);
              if (targetStat.isDirectory()) suffix = "/";
            } catch {
              continue;
            }
          }
        } else if (entryLstat.isDirectory()) {
          suffix = "/";
        }

        if (results.length >= effectiveLimit) {
          entryLimitReached = true;
          break;
        }
        results.push(entry + suffix);
      }

      if (results.length === 0) {
        return { content: [{ type: "text", text: "(empty directory)" }], details: undefined };
      }

      const rawOutput = results.join("\n");
      const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
      let output = truncation.content;
      const details: LsToolDetails = {};
      const notices: string[] = [];
      if (entryLimitReached) {
        notices.push(`${effectiveLimit} entries limit reached. Use limit=${effectiveLimit * 2} for more`);
        details.entryLimitReached = effectiveLimit;
      }
      if (truncation.truncated) {
        notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
        details.truncation = truncation;
      }
      if (notices.length > 0) {
        output += `\n\n[${notices.join(". ")}]`;
      }
      return {
        content: [{ type: "text", text: output }],
        details: Object.keys(details).length > 0 ? details : undefined,
      };
    },
  };

  return definition as unknown as ToolDefinition<any, LsToolDetails | undefined, any>;
}

/**
 * Guarded `find` tool:
 * - Canonicalizes `searchPath` via `policy.checkReadAccess` so symlinked `projectRoot` preserves
 *   in-workspace symlinks and keeps `hasSensitiveDirectoryAncestor` strictly workspace-relative.
 * - Uses Pi's `fd` binary (via `resolveSearchBinary` -> Pi `ensureTool("fd", true)`) with NUL-delimited
 *   output (`--print0`) so filenames with newlines are parsed unambiguously.
 * - Never descends into sensitive directories (e.g. `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`) and
 *   never follows symlinks into sensitive directories.
 * - Omits symlinks whose targets escape the workspace without statting outside paths.
 * - Enforces `limit` after filtering so omitted entries never consume result slots.
 */
export function createGuardedFindToolDefinition(
  cwd: string,
  policy: SearchPolicy,
): ToolDefinition<any, FindToolDetails | undefined, any> {
  const base = createFindToolDefinition(cwd);

  const definition = {
    ...base,
    async execute(_toolCallId: string, { pattern, path: searchDir, limit }: FindToolInput, signal?: AbortSignal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(new Error("Operation aborted"));
          return;
        }
        let settled = false;
        let stopChild: (() => void) | undefined;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          stopChild = undefined;
          fn();
        };
        const onAbort = () => {
          stopChild?.();
          settle(() => reject(new Error("Operation aborted")));
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        (async () => {
          try {
            const { searchPath, scanIndex, real: canonicalSearchPath, executable: fdPath } =
              await prepareSearch("find", cwd, searchDir, policy, signal);
            if (signal?.aborted) throw new Error("Operation aborted");
            try {
              const searchStat = lstatSync(canonicalSearchPath);
              if (searchStat.isSymbolicLink() || (!searchStat.isDirectory() && !searchStat.isFile())) {
                settle(() => reject(new Error(`Refusing find on non-regular path: ${searchPath}`)));
                return;
              }
            } catch {
              settle(() => reject(new Error(`Path not found: ${searchPath}`)));
              return;
            }

            const realRoot = resolveSymlinks(policy.root);
            const effectiveLimit = Math.max(1, limit ?? DEFAULT_FIND_LIMIT);

            const args = ["--glob", "--color=never", "--hidden", "--print0"];
            let insideGitRepo = false;
            for (let current = canonicalSearchPath; ; ) {
              try {
                lstatSync(path.join(current, ".git"));
                insideGitRepo = true;
                break;
              } catch {
                // Not present at this ancestor.
              }
              const parent = path.dirname(current);
              if (parent === current) break;
              current = parent;
            }
            if (!insideGitRepo) args.push("--no-require-git");

            // Exclude contents inside well-known sensitive directories inside fd itself.
            for (const sensitiveDir of SENSITIVE_DIR_SEGMENTS) {
              args.push("--exclude", `**/${sensitiveDir}/*`, "--exclude", `${sensitiveDir}/*`);
            }

            let effectivePattern = pattern;
            if (pattern.includes("/")) {
              args.push("--full-path");
              if (!pattern.startsWith("/") && !pattern.startsWith("**/") && pattern !== "**") {
                effectivePattern = `**/${pattern}`;
              }
              if (process.platform === "win32") {
                effectivePattern = effectivePattern.replaceAll("/", String.raw`[/\\]`);
              }
            }
            args.push("--", effectivePattern, canonicalSearchPath);

            const child = spawn(fdPath, args, { stdio: ["ignore", "pipe", "pipe"] });
            let stderr = "";
            let killedDueToLimit = false;
            let resultLimitReached = false;
            const kept: string[] = [];
            let pendingBuf: Buffer = Buffer.alloc(0);

            stopChild = () => {
              if (!child.killed) child.kill();
            };

            const processEntry = (rawEntry: string): void => {
              if (!rawEntry || resultLimitReached) return;
              const absPath = path.isAbsolute(rawEntry) ? rawEntry : path.resolve(canonicalSearchPath, rawEntry);
              const trimmedAbs = absPath.length > 1 ? absPath.replace(/[\\/]+$/, "") : absPath;

              // Never list files strictly inside a masked sensitive directory (matching bwrap's empty tmpfs,
              // including real directories reached via a sensitive symlink such as `.ssh -> normal-ssh`).
              if (scanIndex && hasMaskedDirectoryAncestor(scanIndex, trimmedAbs)) {
                return;
              }
              const relFromRoot = path.relative(realRoot, trimmedAbs);
              if (!relFromRoot.startsWith("..") && !path.isAbsolute(relFromRoot)) {
                if (hasSensitiveDirectoryAncestor(relFromRoot)) return;
              } else if (hasSensitiveDirectoryAncestor(trimmedAbs)) {
                return;
              }

              // Check for symlinks without following outside the workspace.
              let stats;
              try {
                stats = lstatSync(trimmedAbs);
              } catch {
                return;
              }
              if (stats.isSymbolicLink() && !policy.externalIsolated) {
                const resolved = resolveSymlinksWithinRoot(realRoot, trimmedAbs, { aliasRoot: policy.root });
                if (!resolved.inside) {
                  // Omit outside-pointing symlinks completely without statting outside targets.
                  return;
                }
                const relResolved = path.relative(realRoot, resolved.real);
                if (
                  (scanIndex && hasMaskedDirectoryAncestor(scanIndex, resolved.real)) ||
                  hasSensitiveDirectoryAncestor(relResolved)
                ) {
                  return;
                }
              }

              if (kept.length >= effectiveLimit) {
                resultLimitReached = true;
                killedDueToLimit = true;
                stopChild?.();
                return;
              }
              kept.push(relativizeFindResultPath(rawEntry, canonicalSearchPath));
            };

            child.stdout?.on("data", (chunk: Buffer) => {
              if (resultLimitReached) return;
              pendingBuf = pendingBuf.length > 0 ? Buffer.concat([pendingBuf, chunk]) : chunk;
              let idx = pendingBuf.indexOf(0);
              while (idx !== -1) {
                const item = pendingBuf.subarray(0, idx).toString("utf8");
                pendingBuf = pendingBuf.subarray(idx + 1);
                processEntry(item);
                if (resultLimitReached) break;
                idx = pendingBuf.indexOf(0);
              }
            });

            child.stderr?.on("data", (chunk: Buffer) => {
              stderr += chunk.toString();
            });

            child.on("error", (error) => {
              settle(() => reject(new Error(`Failed to run fd: ${error.message}`)));
            });

            child.on("close", (code) => {
              if (signal?.aborted) {
                settle(() => reject(new Error("Operation aborted")));
                return;
              }
              if (!resultLimitReached && pendingBuf.length > 0) {
                processEntry(pendingBuf.toString("utf8"));
                pendingBuf = Buffer.alloc(0);
              }
              if (!killedDueToLimit && code !== 0 && kept.length === 0) {
                const errorMsg = stderr.trim() || `fd exited with code ${code}`;
                settle(() => reject(new Error(errorMsg)));
                return;
              }
              if (kept.length === 0) {
                settle(() =>
                  resolve({
                    content: [{ type: "text", text: "No files found matching pattern" }],
                    details: undefined,
                  }),
                );
                return;
              }

              const rawOutput = kept.join("\n");
              const truncation = truncateHead(rawOutput, { maxLines: Number.MAX_SAFE_INTEGER });
              let resultOutput = truncation.content;
              const details: FindToolDetails = {};
              const notices: string[] = [];
              if (resultLimitReached) {
                notices.push(`${effectiveLimit} results limit reached. Use limit=${effectiveLimit * 2} for more, or refine pattern`);
                details.resultLimitReached = effectiveLimit;
              }
              if (truncation.truncated) {
                notices.push(`${formatSize(DEFAULT_MAX_BYTES)} limit reached`);
                details.truncation = truncation;
              }
              if (notices.length > 0) {
                resultOutput += `\n\n[${notices.join(". ")}]`;
              }
              settle(() =>
                resolve({
                  content: [{ type: "text", text: resultOutput }],
                  details: Object.keys(details).length > 0 ? details : undefined,
                }),
              );
            });
          } catch (error) {
            if (signal?.aborted) {
              settle(() => reject(new Error("Operation aborted")));
              return;
            }
            settle(() => reject(error instanceof Error ? error : new Error(String(error))));
          }
        })();
      });
    },
  };

  return definition as unknown as ToolDefinition<any, FindToolDetails | undefined, any>;
}
