import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ChangedFile } from "../agent-runtime/results.js";

export interface GitCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: readonly string[], input?: string): Promise<GitCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["-C", cwd, ...args], {
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", reject);
    child.on("close", (exitCode) => {
      resolve({
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
      });
    });
    if (input !== undefined) child.stdin?.end(input, "utf8");
  });
}

export interface ManagedWorktreeHandle {
  runId: string;
  worktreePath: string;
  baseCommit: string;
  commonGitDir: string;
  /** Capture modified/added/deleted files and a unified `git diff` patch relative to `baseCommit`, then tear down the worktree. */
  finalize(): Promise<WorktreeRunArtifact>;
  /** Destroy the disposable worktree immediately without capturing a patch. */
  cleanup(): Promise<void>;
}

export interface WorktreeRunArtifact {
  runId: string;
  baseCommit: string;
  changedFiles: ChangedFile[];
  diffStat: string;
  patchFile?: string;
  hasChanges: boolean;
}

export interface WorktreeManagerOptions {
  projectRoot: string;
  worktreesRoot: string;
}

/**
 * Manages disposable detached Git worktrees for isolated Execution runs.
 *
 * Benefits over single-directory mutexes:
 * - Multiple `delegate_execution` runs with `isolation: "worktree"` execute concurrently without
 *   contending on the main workspace or corrupting each other's build/test state.
 * - Failed or timed-out Execution runs leave zero dirty state in the user's working tree.
 * - Completed runs produce an exact Git-measured `changedFiles` list and binary-safe unified patch
 *   that the Orchestrator can apply atomically (`applyPatch`) after inspecting validation evidence.
 */
export class WorktreeManager {
  readonly projectRoot: string;
  readonly worktreesRoot: string;
  readonly #artifacts = new Map<string, WorktreeRunArtifact>();

  constructor(options: WorktreeManagerOptions) {
    this.projectRoot = path.resolve(options.projectRoot);
    this.worktreesRoot = path.resolve(options.worktreesRoot);
  }

  /** Check whether `projectRoot` is a Git repository with at least one commit (`HEAD`). */
  async isSupported(): Promise<boolean> {
    const rev = await runGit(this.projectRoot, ["rev-parse", "--verify", "HEAD"]).catch(() => undefined);
    return Boolean(rev && rev.exitCode === 0 && rev.stdout.trim().length > 0);
  }

  getArtifact(runId: string): WorktreeRunArtifact | undefined {
    return this.#artifacts.get(runId);
  }

  async create(runId = randomUUID()): Promise<ManagedWorktreeHandle> {
    const head = await runGit(this.projectRoot, ["rev-parse", "--verify", "HEAD"]);
    if (head.exitCode !== 0) {
      throw new Error(`Cannot create isolated git worktree (repository has no HEAD commit): ${head.stderr.trim()}`);
    }
    const baseCommit = head.stdout.trim();
    const commonDirRes = await runGit(this.projectRoot, ["rev-parse", "--git-common-dir"]);
    const commonGitDir = path.resolve(
      this.projectRoot,
      commonDirRes.exitCode === 0 ? commonDirRes.stdout.trim() : ".git",
    );

    const checkoutDir = path.join(this.worktreesRoot, "checkouts", runId);
    const patchesDir = path.join(this.worktreesRoot, "patches");
    await mkdir(path.dirname(checkoutDir), { recursive: true, mode: 0o700 });
    await mkdir(patchesDir, { recursive: true, mode: 0o700 });

    const added = await runGit(this.projectRoot, ["worktree", "add", "--detach", checkoutDir, baseCommit]);
    if (added.exitCode !== 0) {
      throw new Error(`git worktree add failed: ${added.stderr.trim() || added.stdout.trim()}`);
    }

    // Carry over any tracked dirty diff from the main checkout so the isolated run sees current edits.
    const dirtyDiff = await runGit(this.projectRoot, ["diff", "--binary", "HEAD"]);
    if (dirtyDiff.exitCode === 0 && dirtyDiff.stdout.length > 0) {
      await runGit(checkoutDir, ["apply", "--whitespace=nowarn", "-"], dirtyDiff.stdout);
    }

    let cleaned = false;
    const cleanup = async (): Promise<void> => {
      if (cleaned) return;
      cleaned = true;
      await runGit(this.projectRoot, ["worktree", "remove", "--force", checkoutDir]).catch(() => undefined);
      if (existsSync(checkoutDir)) {
        await rm(checkoutDir, { recursive: true, force: true }).catch(() => undefined);
      }
      await runGit(this.projectRoot, ["worktree", "prune"]).catch(() => undefined);
    };

    const finalize = async (): Promise<WorktreeRunArtifact> => {
      try {
        // Mark untracked files with intent-to-add so `git diff HEAD` captures new files cleanly too.
        await runGit(checkoutDir, ["add", "-N", "."]);
        const statusRes = await runGit(checkoutDir, ["status", "--porcelain", "-uall"]);
        const changedFiles: ChangedFile[] = [];
        for (const line of statusRes.stdout.split(/\r?\n/)) {
          if (line.length < 4) continue;
          const code = line.slice(0, 2);
          const rawPath = line.slice(3).trim().replace(/^"(.*)"$/, "$1");
          if (!rawPath) continue;
          const change: ChangedFile["change"] = code.includes("D")
            ? "deleted"
            : code.includes("A") || code.includes("?")
              ? "added"
              : "modified";
          changedFiles.push({ path: rawPath, change });
        }
        changedFiles.sort((a, b) => a.path.localeCompare(b.path));

        const statRes = await runGit(checkoutDir, ["diff", "--stat", baseCommit]);
        const patchRes = await runGit(checkoutDir, ["diff", "--binary", "--full-index", baseCommit]);
        const hasChanges = patchRes.stdout.length > 0;
        let patchFile: string | undefined;
        if (hasChanges) {
          patchFile = path.join(patchesDir, `${runId}.patch`);
          await writeFile(patchFile, patchRes.stdout, { mode: 0o600 });
        }
        const artifact: WorktreeRunArtifact = {
          runId,
          baseCommit,
          changedFiles,
          diffStat: statRes.stdout.trim(),
          patchFile,
          hasChanges,
        };
        this.#artifacts.set(runId, artifact);
        return artifact;
      } finally {
        await cleanup();
      }
    };

    return {
      runId,
      worktreePath: checkoutDir,
      baseCommit,
      commonGitDir,
      finalize,
      cleanup,
    };
  }

  /** Apply a captured worktree run patch onto `projectRoot` atomically (`git apply --check` then `git apply --3way`). */
  async applyRunPatch(runId: string): Promise<WorktreeRunArtifact> {
    const artifact = this.#artifacts.get(runId);
    if (!artifact) {
      throw new Error(`Unknown worktree run '${runId}' (no captured worktree artifact found)`);
    }
    if (!artifact.hasChanges || !artifact.patchFile) {
      return artifact;
    }
    const patch = await readFile(artifact.patchFile, "utf8");
    const check = await runGit(this.projectRoot, ["apply", "--check", "--3way", "-"], patch);
    if (check.exitCode !== 0) {
      throw new Error(`Worktree patch for run ${runId} conflicts with current workspace: ${check.stderr.trim()}`);
    }
    const applied = await runGit(this.projectRoot, ["apply", "--3way", "--whitespace=nowarn", "-"], patch);
    if (applied.exitCode !== 0) {
      throw new Error(`Applying worktree patch for run ${runId} failed: ${applied.stderr.trim()}`);
    }
    return artifact;
  }
}
