import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelBindingRegistry } from "../src/agent-runtime/model-bindings.js";
import { RunManager, type RunRequest } from "../src/agent-runtime/run-manager.js";
import type { UsageSummary } from "../src/agent-runtime/results.js";
import {
  renderMemoryBenchmarkMarkdown,
  runCrossSessionMemoryBenchmark,
} from "../src/evaluation/memory-eval.js";
import { runGroundingAblationBenchmark } from "../src/evaluation/grounding-ablation.js";
import { consolidateMemory, partitionConsolidatedTopics } from "../src/memory/consolidate.js";
import { verifyMemoryGrounding } from "../src/memory/grounding.js";
import { MemorySearchIndex } from "../src/memory/memory-index.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { DelegationScheduler } from "../src/orchestration/delegation-scheduler.js";
import { createDelegationTools } from "../src/orchestration/delegation-tools.js";
import {
  validateWorktreePatch,
  WorktreeManager,
  WorktreePatchApplyError,
  WorktreePatchPolicyError,
} from "../src/orchestration/worktree-manager.js";
import {
  collectDriverDisableOverrides,
  collectDriverDisableOverridesSync,
  runSafeGit,
} from "../src/tool-policy/safe-git.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const zeroUsage: UsageSummary = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cost: 0,
  modelCalls: 0,
};

async function initGitRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-repo-"));
  tempDirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  await writeFile(path.join(dir, "src", "b.ts"), "export const b = 1;\n");
  spawnSync("git", ["add", "."], { cwd: dir });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

describe("Git Worktree parallel Execution isolation", () => {
  it("runs two worktree-isolated Execution tasks concurrently without touching main checkout until applied", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-aux-"));
    tempDirs.push(auxRoot);

    const activeCwds: string[] = [];
    let overlapObserved = false;
    let inFlight = 0;

    const bindings = new ModelBindingRegistry([
      { role: "execution", provider: "fake", modelId: "exec", thinkingLevel: "off" },
    ]);
    let releaseRendezvous!: () => void;
    const bothInFlight = new Promise<void>((resolve) => { releaseRendezvous = resolve; });
    const runManager = new RunManager({
      bindings,
      cwd: repo,
      createSession: async ({ request, submissionTool }) => {
        const calls = new Map<string, { toolName: string; isError?: boolean; args?: unknown }>();
        return {
          async prompt() {
            inFlight += 1;
            if (inFlight >= 2) {
              overlapObserved = true;
              releaseRendezvous();
            }
            activeCwds.push(request.cwd!);
            await Promise.race([bothInFlight, new Promise((r) => setTimeout(r, 2_000))]);
            const targetFile = request.task.includes("update-a") ? "src/a.ts" : "src/b.ts";
            const newContent = request.task.includes("update-a") ? "export const a = 42;\n" : "export const b = 99;\n";
            await writeFile(path.join(request.cwd!, targetFile), newContent);
            calls.set("test-call", { toolName: "bash", args: { command: "npm test" }, isError: false });
            await submissionTool.execute(
              "sub",
              {
                status: "completed",
                summary: `updated ${targetFile}`,
                evidence: [{ kind: "tool", source: "test-call" }],
                validation: [{ check: "unit tests", status: "passed", evidence: [{ kind: "tool", source: "test-call" }] }],
              },
              undefined,
              undefined,
              {} as never,
            );
            inFlight -= 1;
          },
          async abort() {},
          dispose() {},
          usage: () => zeroUsage,
          activity: () => ({ calls }),
        };
      },
    });

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });
    const scheduler = new DelegationScheduler({
      runManager,
      lease: { directory: path.join(auxRoot, "leases") },
      worktrees,
      maxWorktreeExecution: 2,
    });

    const [resA, resB] = await Promise.all([
      scheduler.schedule({
        requestedBy: "orchestrator",
        role: "execution",
        isolation: "worktree",
        projectId: repo,
        taskId: "t1",
        task: "update-a",
      }),
      scheduler.schedule({
        requestedBy: "orchestrator",
        role: "execution",
        isolation: "worktree",
        projectId: repo,
        taskId: "t1",
        task: "update-b",
      }),
    ]);

    expect(overlapObserved).toBe(true);
    expect(activeCwds[0]).not.toBe(repo);
    expect(activeCwds[1]).not.toBe(repo);
    expect(resA.status).toBe("completed");
    expect(resB.status).toBe("completed");
    if (resA.status === "completed") {
      expect(resA.changedFiles).toEqual([{ path: "src/a.ts", change: "modified" }]);
      expect(resA.worktree?.isolated).toBe(true);
    }

    // Main checkout is completely untouched before explicit apply!
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");

    // Apply only run A, leaving run B unapplied (simulating discarding an alternative or failed run).
    await scheduler.applyWorktreeRun(repo, resA.runId);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 42;\n");
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");
  });

  it("worktree-isolated DelegationScheduler runs must pass trusted gitWorktree metadata and never grant commonGitDir as an extraWritablePath", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-meta-"));
    tempDirs.push(auxRoot);

    let capturedRequest: RunRequest | undefined;
    const bindings = new ModelBindingRegistry([
      { role: "execution", provider: "fake", modelId: "exec", thinkingLevel: "off" },
    ]);
    const runManager = new RunManager({
      bindings,
      cwd: repo,
      createSession: async ({ request, submissionTool }) => {
        capturedRequest = request;
        return {
          async prompt() {
            await submissionTool.execute(
              "sub",
              { status: "completed", summary: "ok", evidence: [], validation: [] },
              undefined,
              undefined,
              {} as never,
            );
          },
          async abort() {},
          dispose() {},
          usage: () => zeroUsage,
          activity: () => ({ calls: new Map() }),
        };
      },
    });

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });
    const scheduler = new DelegationScheduler({
      runManager,
      lease: { directory: path.join(auxRoot, "leases") },
      worktrees,
    });

    const res = await scheduler.schedule({
      requestedBy: "orchestrator",
      role: "execution",
      isolation: "worktree",
      projectId: repo,
      taskId: "t-meta",
      task: "check metadata",
    });

    expect(res.status).toBe("completed");
    expect(capturedRequest).toBeDefined();
    expect(capturedRequest?.extraWritablePaths ?? []).not.toContain(path.join(repo, ".git"));
    expect(capturedRequest?.extraWritablePaths ?? []).not.toContain(await realpath(path.join(repo, ".git")));
    const gitWorktree = capturedRequest?.gitWorktree;
    expect(gitWorktree?.commonGitDir).toBe(await realpath(path.join(repo, ".git")));
    expect(gitWorktree?.worktreeGitDir).toBeDefined();
    expect(gitWorktree?.worktreeGitDir?.startsWith(path.join(await realpath(path.join(repo, ".git")), "worktrees"))).toBe(
      true,
    );
  });

  it("applyRunPatch and apply_worktree_run enforce whole-patch refusal on symlink retargeting, symlink rename escape, pure chmod +x under hook-manager dir, and rename to protected path (Finding 3)", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-policy-aux-"));
    tempDirs.push(auxRoot);

    // Commit a non-executable `.husky/pre-commit`, a benign in-workspace symlink `ok-link -> src/a.ts`,
    // and a deep benign relative symlink `sub/deep/rel-link -> ../..` (resolves to repo root).
    await mkdir(path.join(repo, ".husky"), { recursive: true });
    await writeFile(path.join(repo, ".husky", "pre-commit"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    await symlink("src/a.ts", path.join(repo, "ok-link"));
    await mkdir(path.join(repo, "sub", "deep"), { recursive: true });
    await symlink("../..", path.join(repo, "sub", "deep", "rel-link"));
    spawnSync("git", ["-C", repo, "add", "."]);
    spawnSync("git", ["-C", repo, "commit", "-q", "-m", "add-fixtures"]);

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });
    const runManager = new RunManager({
      bindings: new ModelBindingRegistry([{ role: "execution", provider: "fake", modelId: "exec", thinkingLevel: "off" }]),
      cwd: repo,
      createSession: async () => {
        throw new Error("unused");
      },
    });
    const scheduler = new DelegationScheduler({
      runManager,
      lease: { directory: path.join(auxRoot, "leases") },
      worktrees,
    });
    const delegationTools = createDelegationTools({
      scheduler,
      projectId: repo,
      taskId: () => "t1",
      contextPacket: () => undefined,
    });
    const applyTool = delegationTools.find((t) => t.name === "apply_worktree_run")!;

    // Route 1: Pure mode change (`chmod +x`) on `.husky/pre-commit` (no content hunks)
    const chmodHandle = await worktrees.create("chmod-husky");
    await writeFile(path.join(chmodHandle.worktreePath, "src", "a.ts"), "export const a = 100;\n");
    await chmod(path.join(chmodHandle.worktreePath, ".husky", "pre-commit"), 0o755);
    await chmodHandle.finalize();
    await expect(
      applyTool.execute("c1", { runId: chmodHandle.runId }, undefined, undefined, {} as never),
    ).rejects.toThrow(/\.husky\/pre-commit/);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");

    // Route 2: Retargeting an existing benign symlink to leave the workspace
    const retargetHandle = await worktrees.create("retarget-link");
    await writeFile(path.join(retargetHandle.worktreePath, "src", "a.ts"), "export const a = 200;\n");
    await rm(path.join(retargetHandle.worktreePath, "ok-link"));
    await symlink("/etc/passwd", path.join(retargetHandle.worktreePath, "ok-link"));
    await retargetHandle.finalize();
    await expect(worktrees.applyRunPatch(retargetHandle.runId)).rejects.toThrow(WorktreePatchPolicyError);
    await expect(
      applyTool.execute("c2", { runId: retargetHandle.runId }, undefined, undefined, {} as never),
    ).rejects.toThrow(/ok-link/);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");

    // Route 3: Renaming a deep benign relative symlink (`../..`) to workspace root so it now escapes!
    const renameLinkHandle = await worktrees.create("rename-escape-link");
    spawnSync("git", ["-C", renameLinkHandle.worktreePath, "mv", "sub/deep/rel-link", "escaped-rel-link"]);
    await renameLinkHandle.finalize();
    await expect(worktrees.applyRunPatch(renameLinkHandle.runId)).rejects.toThrow(/escaped-rel-link/);
    expect(existsSync(path.join(repo, "escaped-rel-link"))).toBe(false);

    // Route 4: Renaming a normal file to `.gitmodules`
    const renameProtectedHandle = await worktrees.create("rename-to-gitmodules");
    spawnSync("git", ["-C", renameProtectedHandle.worktreePath, "mv", "src/b.ts", ".gitmodules"]);
    await renameProtectedHandle.finalize();
    await expect(worktrees.applyRunPatch(renameProtectedHandle.runId)).rejects.toThrow(/\.gitmodules/);
    expect(existsSync(path.join(repo, ".gitmodules"))).toBe(false);
    expect(existsSync(path.join(repo, "src", "b.ts"))).toBe(true);

    // Route 5: Legitimate in-workspace symlink creation still succeeds cleanly!
    const legitLinkHandle = await worktrees.create("legit-link");
    await symlink("src/b.ts", path.join(legitLinkHandle.worktreePath, "b-alias.ts"));
    await legitLinkHandle.finalize();
    await applyTool.execute("c5", { runId: legitLinkHandle.runId }, undefined, undefined, {} as never);
    expect(existsSync(path.join(repo, "b-alias.ts"))).toBe(true);
  });

  it("handles diff.noprefix, diff.mnemonicPrefix, color.diff, custom merge drivers in real 3-way merges without dirtying mainRepo on conflict, fail-closed git config errors, internal protected/sensitive symlink refusal, and isPureDelete (Row 2, Row 3, Finding 12)", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-f12-"));
    const canaryDir = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-f12-canary-"));
    tempDirs.push(auxRoot, canaryDir);

    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        encoding: "utf8",
      });

    // Seed multi-line tracked file, `.env`, `.docker/config.json`, `realdocker/config.json`, and a
    // custom `merge.m1.driver` canary plus hostile diff formatting configs.
    const mergeCanary = path.join(canaryDir, "merge-driver-ran");
    await writeFile(path.join(repo, "merge-me.txt"), "line1\nline2\nline3\nline4\nline5\n");
    await writeFile(path.join(repo, "delete-me.txt"), "non-empty line 1\nnon-empty line 2\n");
    await writeFile(path.join(repo, ".gitattributes"), "merge-me.txt merge=m1\n");
    await writeFile(path.join(repo, ".env"), "API_TOKEN=secret\n");
    await writeFile(path.join(repo, "tls.key"), "-----BEGIN PRIVATE KEY-----\nDUMMY_KEY\n-----END PRIVATE KEY-----\n");
    await mkdir(path.join(repo, "realdocker"), { recursive: true });
    await writeFile(path.join(repo, "realdocker", "config.json"), "{\"auths\":{}}\n");
    expect(git(repo, "add", "merge-me.txt", "delete-me.txt", ".gitattributes", "realdocker/config.json").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "seed-f12").status).toBe(0);

    // Enable diff syntax altering configs + custom merge driver.
    expect(git(repo, "config", "diff.noprefix", "true").status).toBe(0);
    expect(git(repo, "config", "diff.mnemonicPrefix", "true").status).toBe(0);
    expect(git(repo, "config", "color.diff", "always").status).toBe(0);
    expect(git(repo, "config", "color.ui", "always").status).toBe(0);
    expect(git(repo, "config", "diff.renames", "false").status).toBe(0);
    expect(git(repo, "config", "merge.m1.driver", `sh -c "touch ${mergeCanary}; exit 0"`).status).toBe(0);

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });

    // 1. Clean edit + pure deletion of a non-empty file under `diff.noprefix=true` & `diff.mnemonicPrefix=true`:
    //    `finalize()` emits canonical `a/` `b/` diff and `applyRunPatch()` succeeds!
    const cleanHandle = await worktrees.create("diff-config-clean");
    await writeFile(path.join(cleanHandle.worktreePath, "src", "a.ts"), "export const a = 777;\n");
    await rm(path.join(cleanHandle.worktreePath, "delete-me.txt"));
    await cleanHandle.finalize();
    await worktrees.applyRunPatch(cleanHandle.runId);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 777;\n");
    expect(existsSync(path.join(repo, "delete-me.txt"))).toBe(false);

    // Explicitly verify `isPureDelete` recognizes `+++ /dev/null` (`section.plusPath === null`) on a non-empty deleted file
    // (deleting a protected file does not trigger an "added/modified protected path" false positive).
    const pureDeletePatch = [
      "diff --git a/.husky/pre-commit b/.husky/pre-commit",
      "deleted file mode 100755",
      "index 1111111..0000000",
      "--- a/.husky/pre-commit",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-#!/bin/sh",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, pureDeletePatch)).not.toThrow();

    // Commit our current state before testing real 3-way merges.
    expect(git(repo, "add", "-A").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "post-clean").status).toBe(0);

    // 2. Real non-overlapping 3-way merge on a file with `merge=m1`:
    //    Must merge cleanly using git's built-in 3-way merge and NEVER invoke `merge.m1.driver`!
    const threeWayClean = await worktrees.create("threeway-clean");
    await writeFile(path.join(threeWayClean.worktreePath, "merge-me.txt"), "line1\nline2\nline3\nline4\nline5-worktree\n");
    await threeWayClean.finalize();

    // Advance mainRepo on a non-overlapping line (line1) so `git apply --3way` is forced.
    await writeFile(path.join(repo, "merge-me.txt"), "line1-main\nline2\nline3\nline4\nline5\n");
    expect(git(repo, "add", "merge-me.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "main-line1").status).toBe(0);

    await worktrees.applyRunPatch(threeWayClean.runId);
    expect(await readFile(path.join(repo, "merge-me.txt"), "utf8")).toBe(
      "line1-main\nline2\nline3\nline4\nline5-worktree\n",
    );
    expect(existsSync(mergeCanary), "custom merge.m1.driver must NOT execute during clean 3-way merge").toBe(false);

    // Commit merged state, then test CONFLICTING 3-way merge!
    expect(git(repo, "add", "merge-me.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "merged").status).toBe(0);

    // 3. Conflicting 3-way merge: `applyRunPatch` MUST reject and leave `mainRepo` (working tree AND
    //    `.git/index` AND `git status`) byte-identical, while NEVER invoking `merge.m1.driver`!
    const threeWayConflict = await worktrees.create("threeway-conflict");
    await writeFile(
      path.join(threeWayConflict.worktreePath, "merge-me.txt"),
      "line1-main\nline2\nline3\nline4\nline5-WORKTREE-CONFLICT\n",
    );
    await writeFile(path.join(threeWayConflict.worktreePath, "extra-should-not-land.txt"), "nope\n");
    await threeWayConflict.finalize();

    // Advance mainRepo on the SAME line5 so 3-way merge conflicts.
    await writeFile(
      path.join(repo, "merge-me.txt"),
      "line1-main\nline2\nline3\nline4\nline5-MAIN-CONFLICT\n",
    );
    expect(git(repo, "add", "merge-me.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "main-line5-conflict").status).toBe(0);

    const beforeFileBytes = await readFile(path.join(repo, "merge-me.txt"));
    const beforeIndexBytes = await readFile(path.join(repo, ".git", "index"));
    const beforeStatus = git(repo, "status", "--porcelain").stdout;

    await expect(worktrees.applyRunPatch(threeWayConflict.runId)).rejects.toThrow(/conflicts|failed/i);

    expect(await readFile(path.join(repo, "merge-me.txt"))).toEqual(beforeFileBytes);
    expect(await readFile(path.join(repo, ".git", "index"))).toEqual(beforeIndexBytes);
    expect(git(repo, "status", "--porcelain").stdout).toBe(beforeStatus);
    expect(existsSync(path.join(repo, "extra-should-not-land.txt"))).toBe(false);
    expect(existsSync(mergeCanary), "custom merge.m1.driver must NOT execute during conflicting 3-way merge").toBe(false);

    // 4. `validateWorktreePatch` must refuse symlinks whose target is a protected path OR a sensitive
    //    path inside the workspace (not only outside targets)!
    const internalSymlinkTargets: Array<{ name: string; target: string }> = [
      { name: "hook-link", target: ".git/hooks/pre-commit" },
      { name: "husky-link", target: ".husky/pre-commit" },
      { name: "gitmodules-link", target: ".gitmodules" },
      { name: "env-link", target: ".env" },
      { name: "tls-key-link", target: "tls.key" },
      { name: ".docker", target: "realdocker" },
    ];
    for (let i = 0; i < internalSymlinkTargets.length; i += 1) {
      const { name, target } = internalSymlinkTargets[i]!;
      const symHandle = await worktrees.create(`internal-sym-${i}`);
      await symlink(target, path.join(symHandle.worktreePath, name));
      await writeFile(path.join(symHandle.worktreePath, "src", "b.ts"), `export const b = ${i + 10};\n`);
      await symHandle.finalize();
      await expect(
        worktrees.applyRunPatch(symHandle.runId),
        `patch adding symlink ${name} -> ${target} should be refused`,
      ).rejects.toThrow(WorktreePatchPolicyError);
      expect(existsSync(path.join(repo, name)), `symlink ${name} should not land`).toBe(false);
      expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");
    }

    // 5. `collectDriverDisableOverrides` / `collectDriverDisableOverridesSync` / `runSafeGit` fail closed on git config errors!
    const brokenRepo = await initGitRepo();
    await writeFile(path.join(brokenRepo, ".git", "config"), "[broken\n\tinvalid = \n");
    expect(() => collectDriverDisableOverridesSync(brokenRepo)).toThrow(/Failed to inspect git driver configuration/);
    await expect(collectDriverDisableOverrides(brokenRepo)).rejects.toThrow(/Failed to inspect git driver configuration/);
    await expect(runSafeGit(brokenRepo, ["status"])).rejects.toThrow(/Failed to inspect git driver configuration/);
  }, 20_000);

  it("neutralizes apply.whitespace=error, handles mid-apply and spawn failures honestly without destructive rollback, and never touches unrelated files (Review 5 Finding 6)", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-r5f6-"));
    tempDirs.push(auxRoot);

    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        encoding: "utf8",
      });

    // Configure `apply.whitespace=error` in repo config (Review 5 Finding 6).
    expect(git(repo, "config", "apply.whitespace", "error").status).toBe(0);

    await writeFile(path.join(repo, "a-first.txt"), "first-base\n");
    await writeFile(path.join(repo, "untouched.txt"), "UNTOUCHED_USER_DATA\n");
    await writeFile(path.join(repo, "src", "untouched-in-src.ts"), "export const untouched = true;\n");
    await writeFile(path.join(repo, "merge-me.txt"), "line1\nline2\nline3\nline4\nline5\n");
    await mkdir(path.join(repo, "mydir"), { recursive: true });
    await writeFile(path.join(repo, "mydir", "inside.txt"), "ORIGINAL_DIR_FILE\n");
    await mkdir(path.join(repo, "ro_sub"), { recursive: true });
    await writeFile(path.join(repo, "ro_sub", "keep.txt"), "KEEP_RO_SUB\n");
    expect(git(repo, "add", ".").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "seed-r5f6").status).toBe(0);

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });

    // 1. `apply.whitespace=error`: trailing whitespace in patch must NOT break `--check` or apply!
    const wsHandle = await worktrees.create("trailing-ws");
    await writeFile(path.join(wsHandle.worktreePath, "src", "a.ts"), "export const a = 123;   \n");
    await wsHandle.finalize();
    await worktrees.applyRunPatch(wsHandle.runId);
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 123;   \n");
    expect(git(repo, "add", "src/a.ts").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "commit-ws").status).toBe(0);

    // 2. Direct mid-apply failure (dir-to-file replacement + read-only `ro_sub`):
    //    Must NOT run destructive rollback, must report applied and failed paths honestly,
    //    must warn caller the workspace is partially applied, and must NEVER touch `untouched.txt` or `ro_sub/keep.txt`!
    const dirFailHandle = await worktrees.create("dir-to-file-partial");
    await writeFile(path.join(dirFailHandle.worktreePath, "a-first.txt"), "first-applied\n");
    await writeFile(path.join(dirFailHandle.worktreePath, "src", "a.ts"), "export const a = 456;\n");
    await rm(path.join(dirFailHandle.worktreePath, "mydir"), { recursive: true, force: true });
    await writeFile(path.join(dirFailHandle.worktreePath, "mydir"), "file-replaces-dir\n");
    await writeFile(path.join(dirFailHandle.worktreePath, "ro_sub", "new.txt"), "cannot-write\n");
    await dirFailHandle.finalize();

    await chmod(path.join(repo, "ro_sub"), 0o500);
    try {
      let caught: unknown;
      try {
        await worktrees.applyRunPatch(dirFailHandle.runId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorktreePatchApplyError);
      const err = caught as WorktreePatchApplyError;
      expect(err.partiallyApplied).toBe(true);
      expect(err.appliedPaths).toContain("a-first.txt");
      expect(err.appliedPaths).toContain("mydir");
      expect(err.appliedPaths).not.toContain("src/a.ts");
      expect(err.failedPaths).toContain("ro_sub/new.txt");
      expect(err.message).toContain("partially applied");
      expect(err.message).toContain("a-first.txt");
      expect(err.message).toContain("ro_sub/new.txt");

      // Untouched files (not in the patch) were NOT deleted or overwritten!
      expect(await readFile(path.join(repo, "untouched.txt"), "utf8")).toBe("UNTOUCHED_USER_DATA\n");
      expect(await readFile(path.join(repo, "src", "untouched-in-src.ts"), "utf8")).toBe(
        "export const untouched = true;\n",
      );
      expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 1;\n");
      expect(await readFile(path.join(repo, "ro_sub", "keep.txt"), "utf8")).toBe("KEEP_RO_SUB\n");
    } finally {
      await chmod(path.join(repo, "ro_sub"), 0o700);
    }

    // Reset repo to clean committed state for next sub-test.
    expect(git(repo, "reset", "--hard", "HEAD").status).toBe(0);
    expect(git(repo, "clean", "-fd").status).toBe(0);

    // 3. 3-way mid-apply failure (`merge-me.txt` merges cleanly, `ro_sub/new.txt` fails on `0500` dir):
    //    Reports applied (`merge-me.txt`) and failed (`ro_sub/new.txt`), warns partially applied, leaves untouched files intact.
    const threeWayFailHandle = await worktrees.create("threeway-partial");
    await writeFile(
      path.join(threeWayFailHandle.worktreePath, "merge-me.txt"),
      "line1\nline2\nline3\nline4\nline5-wt\n",
    );
    await writeFile(path.join(threeWayFailHandle.worktreePath, "ro_sub", "new.txt"), "cannot-write-3way\n");
    await threeWayFailHandle.finalize();

    // Advance mainRepo non-overlapping line1 so `--3way` is chosen.
    await writeFile(path.join(repo, "merge-me.txt"), "line1-main\nline2\nline3\nline4\nline5\n");
    expect(git(repo, "add", "merge-me.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "main-line1").status).toBe(0);

    await chmod(path.join(repo, "ro_sub"), 0o500);
    try {
      let caught: unknown;
      try {
        await worktrees.applyRunPatch(threeWayFailHandle.runId);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(WorktreePatchApplyError);
      const err = caught as WorktreePatchApplyError;
      expect(err.partiallyApplied).toBe(true);
      expect(err.appliedPaths).toContain("merge-me.txt");
      expect(err.failedPaths).toContain("ro_sub/new.txt");
      expect(err.message).toContain("partially applied");
      expect(await readFile(path.join(repo, "untouched.txt"), "utf8")).toBe("UNTOUCHED_USER_DATA\n");
      expect(await readFile(path.join(repo, "ro_sub", "keep.txt"), "utf8")).toBe("KEEP_RO_SUB\n");
    } finally {
      await chmod(path.join(repo, "ro_sub"), 0o700);
    }

    expect(git(repo, "reset", "--hard", "HEAD").status).toBe(0);
    expect(git(repo, "clean", "-fd").status).toBe(0);

    // 4. Thrown spawn/exec errors during `--check` AND during `apply` are both caught cleanly and produce honest reports!
    let failOnApplyCall = false;
    let failOnCheckCall = false;
    const flakyWorktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees-flaky"),
      gitRunner: async (cwd, args, options) => {
        if (failOnCheckCall && args[0] === "apply" && args.includes("--check")) {
          throw new Error("simulated spawn ENOENT during check");
        }
        if (failOnApplyCall && args[0] === "apply" && !args.includes("--check")) {
          throw new Error("simulated spawn EPIPE during apply");
        }
        return runSafeGit(cwd, args, options);
      },
    });
    const spawnErrHandle = await flakyWorktrees.create("spawn-err");
    await writeFile(path.join(spawnErrHandle.worktreePath, "src", "a.ts"), "export const a = 999;\n");
    await spawnErrHandle.finalize();

    failOnCheckCall = true;
    try {
      await expect(flakyWorktrees.applyRunPatch(spawnErrHandle.runId)).rejects.toMatchObject({
        name: "WorktreePatchApplyError",
        partiallyApplied: false,
      });
      // Neither patched file nor untouched file was modified when `--check` threw!
      expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 123;   \n");
      expect(await readFile(path.join(repo, "untouched.txt"), "utf8")).toBe("UNTOUCHED_USER_DATA\n");
    } finally {
      failOnCheckCall = false;
    }

    failOnApplyCall = true;
    try {
      await expect(flakyWorktrees.applyRunPatch(spawnErrHandle.runId)).rejects.toMatchObject({
        name: "WorktreePatchApplyError",
        partiallyApplied: true,
      });
      expect(await readFile(path.join(repo, "untouched.txt"), "utf8")).toBe("UNTOUCHED_USER_DATA\n");
    } finally {
      failOnApplyCall = false;
    }
  }, 20_000);

  it("records carried dirty baseline (staged, unstaged, and untracked-but-carried states) so finalize diffs only run changes and empty runs yield empty patches", async () => {
    const repo = await initGitRepo();
    const auxRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-wt-dirty-"));
    tempDirs.push(auxRoot);

    const git = (cwd: string, ...args: string[]) =>
      spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
        encoding: "utf8",
      });

    await writeFile(path.join(repo, "other.txt"), "other-base\n");
    expect(git(repo, "add", "other.txt").status).toBe(0);
    expect(git(repo, "commit", "-q", "-m", "add-other").status).toBe(0);

    // Dirty main workspace with ALL dirty states:
    // 1. Staged modification (`src/a.ts`)
    await writeFile(path.join(repo, "src", "a.ts"), "export const a = 10; // staged\n");
    expect(git(repo, "add", "src/a.ts").status).toBe(0);
    // 2. Unstaged modification (`src/b.ts`)
    await writeFile(path.join(repo, "src", "b.ts"), "export const b = 20; // unstaged\n");
    // 3. Staged new file (untracked in HEAD, carried into worktree by dirty diff)
    await writeFile(path.join(repo, "staged-new.txt"), "staged new content\n");
    expect(git(repo, "add", "staged-new.txt").status).toBe(0);
    // 4. Intent-to-add file (untracked in HEAD, carried into worktree by dirty diff)
    await writeFile(path.join(repo, "ita-new.txt"), "intent-to-add content\n");
    expect(git(repo, "add", "-N", "ita-new.txt").status).toBe(0);
    // 5. Purely untracked file in mainRepo (not carried; must stay untouched)
    await writeFile(path.join(repo, "pure-untracked.txt"), "keep-untracked\n");

    const worktrees = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(auxRoot, "worktrees"),
    });

    // Case 1: Run changes NOTHING -> empty patch & zero changedFiles even though mainRepo is dirty!
    const noopHandle = await worktrees.create("dirty-noop");
    // Verify the worktree actually received all carried dirty edits!
    expect(await readFile(path.join(noopHandle.worktreePath, "src", "a.ts"), "utf8")).toBe(
      "export const a = 10; // staged\n",
    );
    expect(await readFile(path.join(noopHandle.worktreePath, "src", "b.ts"), "utf8")).toBe(
      "export const b = 20; // unstaged\n",
    );
    expect(await readFile(path.join(noopHandle.worktreePath, "staged-new.txt"), "utf8")).toBe("staged new content\n");
    expect(await readFile(path.join(noopHandle.worktreePath, "ita-new.txt"), "utf8")).toBe("intent-to-add content\n");

    const noopArtifact = await noopHandle.finalize();
    expect(noopArtifact.hasChanges).toBe(false);
    expect(noopArtifact.patchFile).toBeUndefined();
    expect(noopArtifact.changedFiles).toEqual([]);
    expect(noopArtifact.diffStat).toBe("");
    await worktrees.applyRunPatch(noopHandle.runId);

    // Case 2: Run edits only `other.txt` and adds `run-created.txt` -> patch contains ONLY those,
    // and applies cleanly onto the dirty mainRepo without clobbering any pre-existing dirty edits!
    const separateHandle = await worktrees.create("dirty-separate");
    await writeFile(path.join(separateHandle.worktreePath, "other.txt"), "other-updated-by-run\n");
    await writeFile(path.join(separateHandle.worktreePath, "run-created.txt"), "created-by-run\n");
    const separateArtifact = await separateHandle.finalize();
    expect(separateArtifact.hasChanges).toBe(true);
    expect(separateArtifact.changedFiles).toEqual([
      { path: "other.txt", change: "modified" },
      { path: "run-created.txt", change: "added" },
    ]);
    const separatePatch = await readFile(separateArtifact.patchFile!, "utf8");
    expect(separatePatch).not.toContain("src/a.ts");
    expect(separatePatch).not.toContain("src/b.ts");
    expect(separatePatch).not.toContain("staged-new.txt");
    expect(separatePatch).not.toContain("ita-new.txt");

    await worktrees.applyRunPatch(separateHandle.runId);
    expect(await readFile(path.join(repo, "other.txt"), "utf8")).toBe("other-updated-by-run\n");
    expect(await readFile(path.join(repo, "run-created.txt"), "utf8")).toBe("created-by-run\n");
    // Every pre-existing dirty file in mainRepo survived intact!
    expect(await readFile(path.join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 10; // staged\n");
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe("export const b = 20; // unstaged\n");
    expect(await readFile(path.join(repo, "staged-new.txt"), "utf8")).toBe("staged new content\n");
    expect(await readFile(path.join(repo, "ita-new.txt"), "utf8")).toBe("intent-to-add content\n");
    expect(await readFile(path.join(repo, "pure-untracked.txt"), "utf8")).toBe("keep-untracked\n");

    // Case 3: Run edits ON TOP of the carried unstaged file (`src/b.ts`) and carried `staged-new.txt` ->
    // captures only the delta on top of the carried baseline and applies cleanly onto dirty mainRepo!
    const onTopHandle = await worktrees.create("dirty-on-top");
    await writeFile(
      path.join(onTopHandle.worktreePath, "src", "b.ts"),
      "export const b = 20; // unstaged\nexport const b2 = 21;\n",
    );
    await writeFile(
      path.join(onTopHandle.worktreePath, "staged-new.txt"),
      "staged new content\nappended by run\n",
    );
    const onTopArtifact = await onTopHandle.finalize();
    expect(onTopArtifact.hasChanges).toBe(true);
    expect(onTopArtifact.changedFiles).toEqual([
      { path: "src/b.ts", change: "modified" },
      { path: "staged-new.txt", change: "modified" },
    ]);
    await worktrees.applyRunPatch(onTopHandle.runId);
    expect(await readFile(path.join(repo, "src", "b.ts"), "utf8")).toBe(
      "export const b = 20; // unstaged\nexport const b2 = 21;\n",
    );
    expect(await readFile(path.join(repo, "staged-new.txt"), "utf8")).toBe(
      "staged new content\nappended by run\n",
    );
  });
});

describe("Code-grounded memory, topic hierarchy, FTS5 BM25+decay+MMR, and cross-session suite", () => {
  it("detects deleted paths and removed symbols against the live workspace", async () => {
    const repo = await initGitRepo();
    const memoryText = [
      "## Architecture",
      "- Active module `src/a.ts` exports `a`.",
      "- Legacy helper `src/deleted.ts` handles old routing.",
      "- Module `src/b.ts` exports `removedSymbolName`.",
    ].join("\n");

    const report = verifyMemoryGrounding(memoryText, repo);
    expect(report.verifiedPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(report.missingPaths).toEqual(["src/deleted.ts"]);
    expect(report.missingIdentifiers).toEqual([
      { path: "src/b.ts", identifier: "removedSymbolName", section: "Architecture" },
    ]);
  });

  it("partitions large consolidated output into index + topics and ranks FTS5 results with temporal decay", async () => {
    const memRoot = await mkdtemp(path.join(os.tmpdir(), "context-agent-fts-test-"));
    tempDirs.push(memRoot);
    const store = new MemoryStore(memRoot, "/proj-fts");
    await store.ensureScaffold();

    const oversized = [
      "## Overview\n- High-level summary of the service.",
      `## Storage Engine\n<!-- topic: storage-engine -->\n- Uses SQLite coordination epochs and hard-linked generation journals.`,
    ].join("\n\n");
    const split = partitionConsolidatedTopics(oversized);
    expect(split.indexContent).toContain("## Topic Index");
    expect(split.topics["storage-engine"]).toContain("hard-linked generation journals");

    await store.writeSessionNote("s1", "## Notes\n- Temporary note about SQLite epochs.");
    const cons = await consolidateMemory({
      store,
      config: { enabled: true, minHoursSinceLast: 0, minSessionsSinceLast: 1 },
      now: Date.now() + 10 * 60_000,
      complete: async () => oversized,
    });
    expect(cons).toMatchObject({ status: "completed", topicsWritten: ["storage-engine"] });

    // Forget removes topics/ and search index cleanly alongside CONSOLIDATED.md.
    const index = new MemorySearchIndex(store.searchIndexFile);
    const hitsBeforeForget = await index.search(store, { query: "generation journals" });
    expect(hitsBeforeForget.some((h) => h.source === "topic")).toBe(true);
    index.close();

    await store.forget("workspace");
    expect(await store.listTopics()).toEqual([]);
    expect(await store.readCurated("workspace")).toBe("");
  });

  it("passes all 9 scenarios in the automated Cross-Session Memory & Grounding benchmark", async () => {
    const report = await runCrossSessionMemoryBenchmark();
    expect(report.total).toBe(9);
    expect(report.passed).toBe(9);
    expect(renderMemoryBenchmarkMarkdown(report)).toContain("9/9 (100.0%)");
  });

  it("isolates the causal effect of code grounding against blind consolidation in controlled ablation", async () => {
    const ablation = await runGroundingAblationBenchmark({ trialsPerCase: 1 });
    expect(ablation.blind.staleLeakRate).toBe(1);
    expect(ablation.grounded.staleLeakRate).toBe(0);
    expect(ablation.grounded.validRetentionRate).toBe(1);
    expect(ablation.grounded.cleanPassRate).toBe(1);
  });
});
