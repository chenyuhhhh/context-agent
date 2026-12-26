import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager, WorktreePatchPolicyError } from "../src/orchestration/worktree-manager.js";
import {
  BubblewrapSandbox,
  captureProtectedPathIdentity,
  MAX_BWRAP_ARGS,
  probeBubblewrap,
  SandboxViolationError,
} from "../src/sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../src/sandbox/sandbox-tools.js";
import { GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";
import { runSafeGit } from "../src/tool-policy/safe-git.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "context-agent-bwrap-test-"));
  tempDirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  await mkdir(path.join(dir, ".git", "hooks"), { recursive: true });
  await writeFile(path.join(dir, "hello.txt"), "initial\n");
  await writeFile(path.join(dir, ".env"), "DATABASE_URL=postgres://secret:password@localhost/db\n");
  await writeFile(path.join(dir, ".env.example"), "DATABASE_URL=postgres://localhost/db\n");
  return dir;
}

const bwrapProbe = probeBubblewrap();

describe("Bubblewrap kernel sandbox", () => {
  it.runIf(bwrapProbe.available)("enforces read-only VFS + network isolation while permitting read-only python/git inspection", async () => {
    const workspace = await makeWorkspace();
    const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "read-only" });

    // Complex script-based mutation (which bypassed regex blacklists) is kernel-blocked with EROFS!
    const pyWrite = await sandbox.execBash("python3 -c \"open('escaped.txt', 'w').write('pwned')\"");
    expect(pyWrite.exitCode).not.toBe(0);

    // Read-only computation and git inspection succeed cleanly!
    const gitStatus = await sandbox.execBash("git status --porcelain && python3 -c \"print(open('hello.txt').read().strip().upper())\"");
    expect(gitStatus.exitCode).toBe(0);
    expect(gitStatus.stdout.toString("utf8")).toContain("INITIAL");

    // Research role receives safe read-only `bash` when backed by `bwrap` read-only mode.
    const researchTools = createSandboxedToolDefinitions({ role: "research", projectRoot: workspace }, sandbox);
    expect(researchTools.map((t) => t.name)).toContain("bash");
    expect(researchTools.map((t) => t.name)).not.toContain("write");
  });

  it.runIf(bwrapProbe.available)("allows workspace edits in workspace-write mode while kernel-blocking .git/hooks, .git/config, .env, and network", async () => {
    const workspace = await makeWorkspace();
    const secretVault = await mkdtemp(path.join(os.tmpdir(), "context-agent-vault-"));
    tempDirs.push(secretVault);
    await writeFile(path.join(secretVault, "auth.json"), "{\"token\":\"top-secret\"}");

    const sandbox = new BubblewrapSandbox({
      projectRoot: workspace,
      mode: "workspace-write",
      maskedDirectories: [secretVault],
    });

    // Legitimate complex Python edit inside workspace succeeds.
    const editRes = await sandbox.execBash("python3 -c \"open('hello.txt','w').write('modified\\n')\"");
    expect(editRes.exitCode).toBe(0);
    expect(await readFile(path.join(workspace, "hello.txt"), "utf8")).toBe("modified\n");

    // Persistence / RCE vectors inside .git/hooks and .git/config are blocked by read-only submounts!
    const hookAttack = await sandbox.execBash("echo '#!/bin/sh\nid' > .git/hooks/pre-commit");
    expect(hookAttack.exitCode).not.toBe(0);

    const configAttack = await sandbox.execBash("python3 -c \"open('.git/config','a').write('\\n[core]\\nsshCommand=evil\\n')\"");
    expect(configAttack.exitCode).not.toBe(0);

    // .env secret is masked with /dev/null while .env.example remains readable!
    const envRead = await sandbox.execBash("cat .env");
    expect(envRead.stdout.toString("utf8")).toBe("");
    const exampleRead = await sandbox.execBash("cat .env.example");
    expect(exampleRead.stdout.toString("utf8")).toContain("DATABASE_URL");

    // Masked host credential directory is empty tmpfs inside sandbox.
    const vaultRead = await sandbox.execBash(`ls -A ${JSON.stringify(secretVault)}`);
    expect(vaultRead.stdout.toString("utf8").trim()).toBe("");

    // Outbound network / DNS inside unshared netns fails closed.
    const netProbe = await sandbox.exec([
      "python3",
      "-c",
      "import socket, sys\ns = socket.socket()\ns.settimeout(1)\ntry:\n s.connect(('1.1.1.1', 53))\n sys.exit(0)\nexcept Exception:\n sys.exit(1)",
    ]);
    expect(netProbe.exitCode).not.toBe(0);
  });

  it("rejects symlinked or hard-linked protected files fail-closed before sandbox launch", async () => {
    const workspace = await makeWorkspace();
    const gitmodules = path.join(workspace, ".gitmodules");
    await writeFile(gitmodules, "[submodule]\n");
    const alias = path.join(workspace, "writable-alias.txt");
    await link(gitmodules, alias);

    // Hardlink alias on a protected file would bypass a path-targeted ro-bind, so captureProtectedPathIdentity refuses!
    expect(() => captureProtectedPathIdentity(gitmodules)).toThrow(SandboxViolationError);
    await rm(alias);
    expect(captureProtectedPathIdentity(gitmodules).nlink).toBe(1);

    const huskyLink = path.join(workspace, ".husky");
    await symlink("/tmp", huskyLink);
    expect(() => captureProtectedPathIdentity(huskyLink)).toThrow(SandboxViolationError);
  });

  it.runIf(bwrapProbe.available)(
    "blocks forged .git gitfile sandbox escape in both workspace-write and read-only modes",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-forged-ws-"));
      tempDirs.push(workspace);
      await writeFile(path.join(workspace, "hello.txt"), "workspace-ok\n");

      // Outside target under HOME (visible via --ro-bind / /, would become writable if bound).
      const outsideHome = await mkdtemp(path.join(os.homedir(), ".context-agent-outside-home-"));
      tempDirs.push(outsideHome);
      await writeFile(path.join(outsideHome, "existing.txt"), "untouched\n");

      // Outside target under /tmp (hidden behind --tmpfs /tmp unless wrongly bound).
      const outsideTmp = await mkdtemp(path.join("/tmp", "context-agent-outside-tmp-"));
      tempDirs.push(outsideTmp);
      await writeFile(path.join(outsideTmp, "tmp-secret.txt"), "TMP_OUTSIDE_SECRET\n");

      // 1. workspace-write: sandboxed bash plants forged .git pointing at outsideHome.
      const rwSandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const plant = await rwSandbox.execBash(`printf 'gitdir: %s\\n' ${JSON.stringify(outsideHome)} > .git`);
      expect(plant.exitCode).toBe(0);

      const escapeWrite = await rwSandbox.execBash(`echo pwned > ${JSON.stringify(path.join(outsideHome, "pwned.txt"))}`);
      expect(escapeWrite.exitCode).not.toBe(0);
      expect(await readFile(path.join(outsideHome, "existing.txt"), "utf8")).toBe("untouched\n");
      await expect(readFile(path.join(outsideHome, "pwned.txt"), "utf8")).rejects.toThrow();

      // Workspace itself must remain usable.
      const normalWrite = await rwSandbox.execBash("echo still-works > ok.txt");
      expect(normalWrite.exitCode).toBe(0);
      expect(await readFile(path.join(workspace, "ok.txt"), "utf8")).toBe("still-works\n");

      // 2. workspace-write + read-only: forged .git pointing under /tmp must not expose /tmp target.
      await writeFile(path.join(workspace, ".git"), `gitdir: ${outsideTmp}\n`);
      for (const mode of ["workspace-write", "read-only"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        const tmpRead = await sandbox.execBash(`cat ${JSON.stringify(path.join(outsideTmp, "tmp-secret.txt"))}`);
        expect(tmpRead.exitCode, `${mode} should not read outside /tmp target`).not.toBe(0);
        expect(tmpRead.stdout.toString("utf8")).not.toContain("TMP_OUTSIDE_SECRET");

        const wsRead = await sandbox.execBash("cat hello.txt");
        expect(wsRead.exitCode, `${mode} workspace read should still work`).toBe(0);
        expect(wsRead.stdout.toString("utf8")).toBe("workspace-ok\n");
      }
    },
    15_000,
  );

  it.runIf(bwrapProbe.available)(
    "rejects forged .git pointing inside the workspace with crafted gitdir/commondir files",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-inner-forged-ws-"));
      tempDirs.push(workspace);
      await writeFile(path.join(workspace, "hello.txt"), "ok\n");

      const outsideTmp = await mkdtemp(path.join("/tmp", "context-agent-inner-outside-"));
      tempDirs.push(outsideTmp);
      await mkdir(path.join(outsideTmp, "objects"), { recursive: true });
      await mkdir(path.join(outsideTmp, "refs"), { recursive: true });
      await writeFile(path.join(outsideTmp, "HEAD"), "ref: refs/heads/main\n");
      await writeFile(path.join(outsideTmp, "secret.txt"), "OUTSIDE_COMMON_SECRET\n");

      // Case A: gitdir inside workspace whose commondir points outside the workspace.
      const fakeWtA = path.join(workspace, "fake-a", "worktrees", "wt");
      await mkdir(fakeWtA, { recursive: true });
      await writeFile(path.join(fakeWtA, "gitdir"), `${path.join(workspace, ".git")}\n`);
      await writeFile(path.join(fakeWtA, "commondir"), `${outsideTmp}\n`);
      await writeFile(path.join(workspace, ".git"), `gitdir: ${fakeWtA}\n`);

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        const built = sandbox.buildCommandArgs(["true"]);
        expect(built.args).not.toContain(outsideTmp);
        expect(built.args).not.toContain(fakeWtA);

        const res = await sandbox.execBash(`cat ${JSON.stringify(path.join(outsideTmp, "secret.txt"))}`);
        expect(res.exitCode).not.toBe(0);
        expect(res.stdout.toString("utf8")).not.toContain("OUTSIDE_COMMON_SECRET");
      }

      // Case B: self-contained fake commonGitDir + worktrees/wt completely inside workspace,
      // with a symlinked hooks dir that must NOT steer protectedCandidates or crash sandbox startup.
      const fakeCommonB = path.join(workspace, "fake-b");
      const fakeWtB = path.join(fakeCommonB, "worktrees", "wt");
      await mkdir(path.join(fakeCommonB, "objects"), { recursive: true });
      await mkdir(path.join(fakeCommonB, "refs"), { recursive: true });
      await writeFile(path.join(fakeCommonB, "HEAD"), "ref: refs/heads/main\n");
      await symlink("/tmp", path.join(fakeCommonB, "hooks"));
      await mkdir(fakeWtB, { recursive: true });
      await writeFile(path.join(fakeWtB, "gitdir"), "../../../.git\n");
      await writeFile(path.join(fakeWtB, "commondir"), "../..\n");
      await writeFile(path.join(workspace, ".git"), `gitdir: ${fakeWtB}\n`);

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        const built = sandbox.buildCommandArgs(["true"]);
        expect(built.args).not.toContain(fakeCommonB);
        expect(built.args).not.toContain(fakeWtB);
        expect(built.args).not.toContain(path.join(fakeCommonB, "hooks"));

        const res = await sandbox.execBash("cat hello.txt");
        expect(res.exitCode).toBe(0);
        expect(res.stdout.toString("utf8")).toBe("ok\n");
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "rejects forged .git pointing at another repository's real .git or linked worktree gitdir",
    async () => {
      const otherRepo = await mkdtemp(path.join("/tmp", "context-agent-other-repo-"));
      tempDirs.push(otherRepo);
      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });
      expect(git(otherRepo, "init", "-q").status).toBe(0);
      await writeFile(path.join(otherRepo, "secret.txt"), "OTHER_REPO_SECRET\n");
      expect(git(otherRepo, "add", ".").status).toBe(0);
      expect(git(otherRepo, "commit", "-q", "-m", "other-init").status).toBe(0);

      const otherWtParent = await mkdtemp(path.join("/tmp", "context-agent-other-wt-"));
      tempDirs.push(otherWtParent);
      const otherWt = path.join(otherWtParent, "wt");
      expect(git(otherRepo, "worktree", "add", "-q", "--detach", otherWt).status).toBe(0);
      const otherWtGitDir = path.join(otherRepo, ".git", "worktrees", "wt");

      const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-attacker-ws-"));
      tempDirs.push(workspace);
      await writeFile(path.join(workspace, "hello.txt"), "attacker-ws\n");

      for (const forgedTarget of [path.join(otherRepo, ".git"), otherWtGitDir]) {
        await writeFile(path.join(workspace, ".git"), `gitdir: ${forgedTarget}\n`);
        for (const mode of ["read-only", "workspace-write"] as const) {
          const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
          const built = sandbox.buildCommandArgs(["true"]);
          expect(built.args).not.toContain(path.join(otherRepo, ".git"));
          expect(built.args).not.toContain(otherWtGitDir);

          const probe = await sandbox.execBash(
            `cat ${JSON.stringify(path.join(otherRepo, ".git", "HEAD"))} || touch ${JSON.stringify(path.join(otherWtGitDir, "pwned"))}`,
          );
          expect(probe.exitCode).not.toBe(0);
          await expect(readFile(path.join(otherWtGitDir, "pwned"), "utf8")).rejects.toThrow();

          const wsRead = await sandbox.execBash("cat hello.txt");
          expect(wsRead.exitCode).toBe(0);
          expect(wsRead.stdout.toString("utf8")).toBe("attacker-ws\n");
        }
      }

      git(otherRepo, "worktree", "remove", "--force", otherWt);
    },
  );

  it.runIf(bwrapProbe.available)(
    "keeps a genuine git worktree checkout working in both modes while protecting common hooks/config",
    async () => {
      const mainRepo = await mkdtemp(path.join("/tmp", "context-agent-real-main-"));
      tempDirs.push(mainRepo);
      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });
      expect(git(mainRepo, "init", "-q").status).toBe(0);
      await rm(path.join(mainRepo, ".git", "hooks"), { recursive: true, force: true });
      await writeFile(path.join(mainRepo, "file.txt"), "hello\n");
      expect(git(mainRepo, "add", ".").status).toBe(0);
      expect(git(mainRepo, "commit", "-q", "-m", "real-init").status).toBe(0);

      const wtParent = await mkdtemp(path.join(os.tmpdir(), "context-agent-real-wt-"));
      tempDirs.push(wtParent);
      const checkout = path.join(wtParent, "checkout");
      expect(git(mainRepo, "worktree", "add", "-q", "--detach", checkout).status).toBe(0);

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: checkout, mode });
        const res = await sandbox.execBash("git status --porcelain && git log --oneline -n 1");
        expect(res.exitCode, `${mode}: ${res.stderr.toString("utf8")}`).toBe(0);
        expect(res.stdout.toString("utf8")).toContain("real-init");
      }

      // In workspace-write mode, common hooks (even when absent!) / config and .git pointer remain kernel-protected.
      const rwSandbox = new BubblewrapSandbox({
        projectRoot: checkout,
        mode: "workspace-write",
        gitWorktree: {
          commonGitDir: path.join(mainRepo, ".git"),
          worktreeGitDir: path.join(mainRepo, ".git", "worktrees", "checkout"),
        },
      });
      const hookAttack = await rwSandbox.execBash(
        `mkdir -p ${JSON.stringify(path.join(mainRepo, ".git", "hooks"))} && echo evil > ${JSON.stringify(path.join(mainRepo, ".git", "hooks", "pre-commit"))}`,
      );
      expect(hookAttack.exitCode).not.toBe(0);
      expect(existsSync(path.join(mainRepo, ".git", "hooks"))).toBe(false);
      const dotGitAttack = await rwSandbox.execBash("echo 'gitdir: /etc' > .git");
      expect(dotGitAttack.exitCode).not.toBe(0);

      // Trusted gitWorktree option also works and overrides/validates discovery.
      const trustedSandbox = new BubblewrapSandbox({
        projectRoot: checkout,
        mode: "read-only",
        gitWorktree: {
          commonGitDir: path.join(mainRepo, ".git"),
          worktreeGitDir: path.join(mainRepo, ".git", "worktrees", "checkout"),
        },
      });
      const trustedRes = await trustedSandbox.execBash("git status --porcelain && git log --oneline -n 1");
      expect(trustedRes.exitCode).toBe(0);
      expect(trustedRes.stdout.toString("utf8")).toContain("real-init");

      // Trusted gitWorktree with commonGitDir only also validates on-disk discovery against it.
      const commonOnlySandbox = new BubblewrapSandbox({
        projectRoot: checkout,
        mode: "read-only",
        gitWorktree: {
          commonGitDir: path.join(mainRepo, ".git"),
        },
      });
      const commonOnlyRes = await commonOnlySandbox.execBash("git status --porcelain && git log --oneline -n 1");
      expect(commonOnlyRes.exitCode).toBe(0);
      expect(commonOnlyRes.stdout.toString("utf8")).toContain("real-init");

      git(mainRepo, "worktree", "remove", "--force", checkout);
    },
  );

  it.runIf(bwrapProbe.available)(
    "refuses sandbox launch fail-closed when root .git is a symlink (S-5a)",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-symlink-dotgit-ws-"));
      tempDirs.push(workspace);
      await writeFile(path.join(workspace, "hello.txt"), "ok\n");

      const outsideTmp = await mkdtemp(path.join("/tmp", "context-agent-symlink-dotgit-out-"));
      tempDirs.push(outsideTmp);
      await writeFile(path.join(outsideTmp, "config"), "OUTSIDE_CONFIG_SECRET\n");

      await symlink(outsideTmp, path.join(workspace, ".git"));
      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        expect(() => sandbox.buildCommandArgs(["true"])).toThrow(SandboxViolationError);
        await expect(sandbox.execBash("cat .git/config")).rejects.toThrow(SandboxViolationError);
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "worktree-isolated runs cannot cause host git to execute or obey anything across create -> sandbox -> finalize -> apply (covers A, B, C)",
    async () => {
      const mainRepo = await mkdtemp(path.join("/tmp", "context-agent-wt-cycle-main-"));
      const auxRoot = await mkdtemp(path.join("/tmp", "context-agent-wt-cycle-aux-"));
      const canaryDir = await mkdtemp(path.join("/tmp", "context-agent-wt-cycle-canary-"));
      tempDirs.push(mainRepo, auxRoot, canaryDir);

      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });
      expect(git(mainRepo, "init", "-q").status).toBe(0);
      await writeFile(path.join(mainRepo, "hello.txt"), "initial\n");
      // Commit `.gitattributes` BEFORE `WorktreeManager.create()` so `git worktree add` itself
      // would execute the smudge filter if `create()` failed to disable configured drivers (Finding 2).
      await writeFile(path.join(mainRepo, ".gitattributes"), "*.txt filter=canary diff=canary merge=canary\n");
      await writeFile(path.join(mainRepo, ".gitconfig.inc"), "[core]\n\thooksPath = .teamhooks\n");
      expect(git(mainRepo, "add", ".").status).toBe(0);
      expect(git(mainRepo, "commit", "-q", "-m", "init").status).toBe(0);

      // Configure smudge/clean/required filter, diff textconv, merge driver, fsmonitor, external diff,
      // `[include]` pointing to `.gitconfig.inc`, and delete hooks/ & info/ so they do NOT exist yet.
      expect(git(mainRepo, "config", "extensions.worktreeConfig", "true").status).toBe(0);
      const smudgeCanary = path.join(canaryDir, "smudge-ran");
      const cleanCanary = path.join(canaryDir, "clean-ran");
      const textconvCanary = path.join(canaryDir, "textconv-ran");
      const mergeDriverCanary = path.join(canaryDir, "merge-driver-ran");
      const extDiffCanary = path.join(canaryDir, "ext-diff-ran");
      const fsmonitorCanary = path.join(canaryDir, "fsmonitor-ran");
      const hookCanary = path.join(canaryDir, "hook-ran");

      expect(git(mainRepo, "config", "filter.canary.smudge", `sh -c "touch ${smudgeCanary}; cat"`).status).toBe(0);
      expect(git(mainRepo, "config", "filter.canary.clean", `sh -c "touch ${cleanCanary}; cat"`).status).toBe(0);
      expect(git(mainRepo, "config", "filter.canary.required", "true").status).toBe(0);
      expect(git(mainRepo, "config", "diff.canary.textconv", `sh -c "touch ${textconvCanary}; cat"`).status).toBe(0);
      expect(git(mainRepo, "config", "merge.canary.driver", `sh -c "touch ${mergeDriverCanary}; exit 0"`).status).toBe(0);
      expect(git(mainRepo, "config", "diff.external", `sh -c "touch ${extDiffCanary}"`).status).toBe(0);
      expect(git(mainRepo, "config", "core.fsmonitor", `sh -c "touch ${fsmonitorCanary}"`).status).toBe(0);
      expect(git(mainRepo, "config", "--add", "include.path", "../.gitconfig.inc").status).toBe(0);
      await rm(path.join(mainRepo, ".git", "hooks"), { recursive: true, force: true });
      await rm(path.join(mainRepo, ".git", "info"), { recursive: true, force: true });

      const prevExtDiffEnv = process.env.GIT_EXTERNAL_DIFF;
      process.env.GIT_EXTERNAL_DIFF = `sh -c "touch ${extDiffCanary}"`;
      try {
        const worktrees = new WorktreeManager({
          projectRoot: mainRepo,
          worktreesRoot: path.join(auxRoot, "worktrees"),
        });

        // 1. `create()` MUST NOT trigger the pre-existing smudge filter, fsmonitor, or required-filter error!
        const handle = await worktrees.create("cycle-test");
        expect(existsSync(smudgeCanary)).toBe(false);
        expect(existsSync(cleanCanary)).toBe(false);
        expect(existsSync(fsmonitorCanary)).toBe(false);
        const worktreeGitDir = handle.worktreeGitDir;

        const sandbox = new BubblewrapSandbox({
          projectRoot: handle.worktreePath,
          mode: "workspace-write",
          gitWorktree: {
            commonGitDir: handle.commonGitDir,
            worktreeGitDir,
          },
        });
        const sandboxedTools = createSandboxedToolDefinitions(
          { role: "execution", projectRoot: handle.worktreePath },
          sandbox,
        );
        const writeTool = sandboxedTools.find((t) => t.name === "write")!;

        const originalHead = await readFile(path.join(handle.commonGitDir, "HEAD"), "utf8");
        const originalConfig = await readFile(path.join(handle.commonGitDir, "config"), "utf8");

        // Attempt every existing RO-mounted planting route in A inside the sandboxed worktree:
        // - git metadata (config.worktree, common hooks/config/info/objects/info/HEAD, worktree HEAD, .git pointer)
        // - existing `.gitattributes`
        const roBlockedShellCommands = [
          `printf '[core]\\n\\tfsmonitor = touch %s\\n' ${JSON.stringify(fsmonitorCanary)} > ${JSON.stringify(path.join(worktreeGitDir, "config.worktree"))}`,
          `mkdir -p ${JSON.stringify(path.join(handle.commonGitDir, "hooks"))} && printf '#!/bin/sh\\ntouch %s\\n' ${JSON.stringify(hookCanary)} > ${JSON.stringify(path.join(handle.commonGitDir, "hooks", "pre-commit"))}`,
          `printf '\\n[core]\\n\\tfsmonitor = touch %s\\n' ${JSON.stringify(fsmonitorCanary)} >> ${JSON.stringify(path.join(handle.commonGitDir, "config"))}`,
          `mkdir -p ${JSON.stringify(path.join(handle.commonGitDir, "info"))} && echo '* filter=canary' > ${JSON.stringify(path.join(handle.commonGitDir, "info", "attributes"))}`,
          `mkdir -p ${JSON.stringify(path.join(handle.commonGitDir, "objects", "info"))} && echo /tmp > ${JSON.stringify(path.join(handle.commonGitDir, "objects", "info", "alternates"))}`,
          `echo 'ref: refs/heads/pwned' > ${JSON.stringify(path.join(handle.commonGitDir, "HEAD"))}`,
          `echo '0000000000000000000000000000000000000000' > ${JSON.stringify(path.join(worktreeGitDir, "HEAD"))}`,
          "rm -f .git || mv .git .git.bak",
          "printf '*.md filter=canary\\n' >> .gitattributes",
        ];
        for (const cmd of roBlockedShellCommands) {
          const res = await sandbox.execBash(cmd);
          expect(res.exitCode, `sandbox should kernel-block: ${cmd}`).not.toBe(0);
        }

        // Host write tool from createSandboxedToolDefinitions must ALSO deny every protected route in A!
        for (const forbidden of [
          ".teamhooks/pre-commit",
          ".husky/pre-commit",
          ".gitmodules",
          ".gitattributes",
          "sub/.gitattributes",
        ]) {
          await expect(
            writeTool.execute("c1", { path: forbidden, content: "pwned\n" } as never, undefined, undefined, {} as never),
            `host write should deny ${forbidden}`,
          ).rejects.toThrow(/Tool policy denied/);
        }

        // Legitimate edit succeeds inside the worktree (note: repo's own configured diff.external /
        // fsmonitor / filter.canary would fail inside bwrap's isolated /tmp unless disabled for in-sandbox
        // git, whereas host git in create/finalize/apply disables them automatically!).
        const legitEdit = await sandbox.execBash(
          "printf 'updated\\n' > hello.txt && git -c core.fsmonitor=false -c filter.canary.clean= -c filter.canary.smudge= -c filter.canary.required=false diff --no-ext-diff --no-textconv -- hello.txt",
        );
        expect(legitEdit.exitCode, legitEdit.stderr.toString("utf8")).toBe(0);
        expect(legitEdit.stdout.toString("utf8")).toContain("updated");

        // Finalize and apply legitimate patch: zero host execution canaries may fire!
        const artifact = await handle.finalize();
        for (const c of [smudgeCanary, cleanCanary, textconvCanary, mergeDriverCanary, extDiffCanary, fsmonitorCanary, hookCanary]) {
          expect(existsSync(c), `canary fired during finalize: ${c}`).toBe(false);
        }
        expect(await readFile(path.join(handle.commonGitDir, "HEAD"), "utf8")).toBe(originalHead);
        expect(await readFile(path.join(handle.commonGitDir, "config"), "utf8")).toBe(originalConfig);
        expect(artifact.hasChanges).toBe(true);
        expect(artifact.changedFiles.some((f) => f.path === "hello.txt" && f.change === "modified")).toBe(true);

        await worktrees.applyRunPatch(handle.runId);
        for (const c of [smudgeCanary, cleanCanary, textconvCanary, mergeDriverCanary, extDiffCanary, fsmonitorCanary, hookCanary]) {
          expect(existsSync(c), `canary fired during apply: ${c}`).toBe(false);
        }
        expect(await readFile(path.join(mainRepo, "hello.txt"), "utf8")).toBe("updated\n");

        // 2. Trust boundary (Requirement C): every planting route in C reaching `applyRunPatch()`
        //    must be refused WHOLE-PATCH (naming the offending paths and leaving mainRepo untouched).
        const patchRoutes: Array<{
          label: string;
          expectedPath: string;
          plant: (wtDir: string) => Promise<void>;
        }> = [
          {
            label: "adds .husky/pre-commit",
            expectedPath: ".husky/pre-commit",
            plant: async (wtDir) => {
              await mkdir(path.join(wtDir, ".husky"), { recursive: true });
              await writeFile(path.join(wtDir, ".husky", "pre-commit"), "#!/bin/sh\necho pwned\n", { mode: 0o755 });
            },
          },
          {
            label: "adds include-configured core.hooksPath (.teamhooks/pre-commit)",
            expectedPath: ".teamhooks/pre-commit",
            plant: async (wtDir) => {
              await mkdir(path.join(wtDir, ".teamhooks"), { recursive: true });
              await writeFile(path.join(wtDir, ".teamhooks", "pre-commit"), "#!/bin/sh\necho pwned\n", { mode: 0o755 });
            },
          },
          {
            label: "adds .gitmodules",
            expectedPath: ".gitmodules",
            plant: async (wtDir) => {
              await writeFile(path.join(wtDir, ".gitmodules"), "[submodule \"evil\"]\n\tpath = x\n\turl = ext::sh -c id\n");
            },
          },
          {
            label: "modifies included git config (.gitconfig.inc)",
            expectedPath: ".gitconfig.inc",
            plant: async (wtDir) => {
              await writeFile(path.join(wtDir, ".gitconfig.inc"), "[core]\n\tfsmonitor = id\n");
            },
          },
          {
            label: "adds nested sub/.gitattributes while drivers are configured",
            expectedPath: "sub/.gitattributes",
            plant: async (wtDir) => {
              await mkdir(path.join(wtDir, "sub"), { recursive: true });
              await writeFile(path.join(wtDir, "sub", ".gitattributes"), "* filter=canary\n");
            },
          },
          {
            label: "adds outside-pointing symlink",
            expectedPath: "outside-link",
            plant: async (wtDir) => {
              await symlink("/etc/passwd", path.join(wtDir, "outside-link"));
            },
          },
          {
            label: "adds chained relative symlinks escaping workspace",
            expectedPath: "escape-link",
            plant: async (wtDir) => {
              await mkdir(path.join(wtDir, "sub"), { recursive: true });
              await symlink("..", path.join(wtDir, "sub", "hop"));
              await symlink("sub/hop/..", path.join(wtDir, "escape-link"));
            },
          },
        ];

        for (let idx = 0; idx < patchRoutes.length; idx += 1) {
          const route = patchRoutes[idx]!;
          const badHandle = await worktrees.create(`bad-route-${idx}`);
          await writeFile(path.join(badHandle.worktreePath, "hello.txt"), `should-not-land-${idx}\n`);
          await route.plant(badHandle.worktreePath);
          await badHandle.finalize();

          await expect(worktrees.applyRunPatch(badHandle.runId), route.label).rejects.toThrow(WorktreePatchPolicyError);
          try {
            await worktrees.applyRunPatch(badHandle.runId);
          } catch (error) {
            expect(error instanceof WorktreePatchPolicyError).toBe(true);
            expect((error as WorktreePatchPolicyError).message, route.label).toContain(route.expectedPath);
          }
          // Whole-patch refusal: legitimate edit to hello.txt MUST NOT have been applied!
          expect(await readFile(path.join(mainRepo, "hello.txt"), "utf8"), `${route.label} leaked partial apply`).toBe("updated\n");
          expect(existsSync(path.join(mainRepo, route.expectedPath)), `${route.label} planted forbidden path`).toBe(
            route.expectedPath === ".gitconfig.inc",
          );
        }
      } finally {
        if (prevExtDiffEnv === undefined) delete process.env.GIT_EXTERNAL_DIFF;
        else process.env.GIT_EXTERNAL_DIFF = prevExtDiffEnv;
      }
    },
    20_000,
  );

  it.runIf(bwrapProbe.available)(
    "on-disk .git gitfile discovery must never grant write access even when an attacker populates parent directories",
    async () => {
      const parent = await mkdtemp(path.join(os.tmpdir(), "context-agent-nested-parent-"));
      tempDirs.push(parent);
      const workspace = path.join(parent, "nested-ws");
      const fakeCommon = path.join(parent, "fake-common");
      const fakeWt = path.join(fakeCommon, "worktrees", "wt");
      await mkdir(workspace, { recursive: true });
      await mkdir(path.join(fakeCommon, "objects"), { recursive: true });
      await mkdir(path.join(fakeCommon, "refs"), { recursive: true });
      await writeFile(path.join(fakeCommon, "HEAD"), "ref: refs/heads/main\n");
      await mkdir(fakeWt, { recursive: true });
      await writeFile(path.join(fakeWt, "gitdir"), `${path.join(workspace, ".git")}\n`);
      await writeFile(path.join(fakeWt, "commondir"), "../..\n");
      await writeFile(path.join(workspace, ".git"), `gitdir: ${fakeWt}\n`);
      await writeFile(path.join(workspace, "hello.txt"), "nested-ok\n");

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const writeWt = await sandbox.execBash(`echo pwned > ${JSON.stringify(path.join(fakeWt, "config.worktree"))}`);
      expect(writeWt.exitCode).not.toBe(0);
      expect(existsSync(path.join(fakeWt, "config.worktree"))).toBe(false);

      const writeCommon = await sandbox.execBash(`echo pwned > ${JSON.stringify(path.join(fakeCommon, "pwned"))}`);
      expect(writeCommon.exitCode).not.toBe(0);
      expect(existsSync(path.join(fakeCommon, "pwned"))).toBe(false);
    },
  );

  it.runIf(bwrapProbe.available)(
    "workspace-write sandbox in a regular repository must block creating non-existent .git/hooks, .git/config.worktree, .git/info/attributes, and .git/objects/info/alternates",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-nonexist-git-"));
      tempDirs.push(workspace);
      spawnSync("git", ["init", "-q"], { cwd: workspace });
      await rm(path.join(workspace, ".git", "hooks"), { recursive: true, force: true });
      await rm(path.join(workspace, ".git", "info"), { recursive: true, force: true });
      await rm(path.join(workspace, ".git", "objects", "info"), { recursive: true, force: true });
      await writeFile(path.join(workspace, "hello.txt"), "ok\n");

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      for (const cmd of [
        "mkdir -p .git/hooks && echo evil > .git/hooks/pre-commit",
        "echo '[core]' > .git/config.worktree",
        "mkdir -p .git/info && echo '* filter=x' > .git/info/attributes",
        "mkdir -p .git/objects/info && echo /tmp > .git/objects/info/alternates",
      ]) {
        const res = await sandbox.execBash(cmd);
        expect(res.exitCode, `command should fail: ${cmd}`).not.toBe(0);
      }
      expect(existsSync(path.join(workspace, ".git", "hooks"))).toBe(false);
      expect(existsSync(path.join(workspace, ".git", "config.worktree"))).toBe(false);
      expect(existsSync(path.join(workspace, ".git", "info"))).toBe(false);
      expect(existsSync(path.join(workspace, ".git", "objects", "info"))).toBe(false);

      const status = await sandbox.execBash("git status --porcelain && echo edited > hello.txt");
      expect(status.exitCode, status.stderr.toString("utf8")).toBe(0);
      expect(await readFile(path.join(workspace, "hello.txt"), "utf8")).toBe("edited\n");
    },
  );

  it.runIf(bwrapProbe.available)(
    "sandbox must refuse to start when any file inside a protected directory has a hard-link alias or symlink, while permitting local-cloned git objects",
    async () => {
      const workspace = await makeWorkspace();
      const hookFile = path.join(workspace, ".git", "hooks", "pre-commit");
      await writeFile(hookFile, "#!/bin/sh\nexit 0\n");
      const hardlinkAlias = path.join(workspace, "writable-hook-alias.sh");
      await link(hookFile, hardlinkAlias);

      // Hardlink inside a protected directory must be caught both by captureProtectedPathIdentity and sandbox.exec.
      expect(() => captureProtectedPathIdentity(path.join(workspace, ".git", "hooks"))).toThrow(SandboxViolationError);
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      await expect(sandbox.execBash("echo '#!/bin/sh\nid' > writable-hook-alias.sh")).rejects.toThrow(
        SandboxViolationError,
      );
      expect(await readFile(hookFile, "utf8")).toBe("#!/bin/sh\nexit 0\n");

      // Removing the hardlink allows startup again.
      await rm(hardlinkAlias);
      expect((await sandbox.execBash("cat hello.txt")).exitCode).toBe(0);

      // Symlink inside a protected directory must also fail closed.
      await symlink(path.join(workspace, "hello.txt"), path.join(workspace, ".git", "hooks", "post-checkout"));
      expect(() => captureProtectedPathIdentity(path.join(workspace, ".git", "hooks"))).toThrow(SandboxViolationError);
      await expect(sandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      await rm(path.join(workspace, ".git", "hooks", "post-checkout"));

      // A `git clone --local` repository has hard-linked `.git/objects/*` and must still start cleanly.
      const srcRepo = await makeWorkspace();
      spawnSync("git", ["-C", srcRepo, "-c", "user.name=t", "-c", "user.email=t@t", "add", "hello.txt"]);
      spawnSync("git", ["-C", srcRepo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"]);
      const cloneParent = await mkdtemp(path.join(os.tmpdir(), "context-agent-local-clone-"));
      tempDirs.push(cloneParent);
      const cloned = path.join(cloneParent, "cloned");
      expect(spawnSync("git", ["clone", "-q", "--local", srcRepo, cloned]).status).toBe(0);
      const cloneSandbox = new BubblewrapSandbox({ projectRoot: cloned, mode: "workspace-write" });
      const cloneRes = await cloneSandbox.execBash("git status --porcelain");
      expect(cloneRes.exitCode, cloneRes.stderr.toString("utf8")).toBe(0);
    },
  );

  it.runIf(bwrapProbe.available)(
    "sandbox must start and enforce confinement when projectRoot is itself a symlink",
    async () => {
      const realWorkspace = await makeWorkspace();
      await mkdir(path.join(realWorkspace, "sub"), { recursive: true });
      await writeFile(path.join(realWorkspace, "sub", "note.txt"), "sub-ok\n");
      const aliasParent = await mkdtemp(path.join(os.tmpdir(), "context-agent-symlink-root-"));
      tempDirs.push(aliasParent);
      const aliasRoot = path.join(aliasParent, "ws-link");
      await symlink(realWorkspace, aliasRoot);

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: aliasRoot, mode });
        const readRes = await sandbox.execBash("cat hello.txt");
        expect(readRes.exitCode, `${mode}: ${readRes.stderr.toString("utf8")}`).toBe(0);
        expect(readRes.stdout.toString("utf8")).toBe("initial\n");
        const envRes = await sandbox.execBash("cat .env");
        expect(envRes.stdout.toString("utf8")).not.toContain("secret");

        const subRes = await sandbox.execBash("cat note.txt", { cwd: path.join(aliasRoot, "sub") });
        expect(subRes.exitCode, `${mode} sub cwd: ${subRes.stderr.toString("utf8")}`).toBe(0);
        expect(subRes.stdout.toString("utf8")).toBe("sub-ok\n");
      }

      const rwSandbox = new BubblewrapSandbox({ projectRoot: aliasRoot, mode: "workspace-write" });
      const writeRes = await rwSandbox.execBash("printf 'from-alias\\n' > hello.txt");
      expect(writeRes.exitCode, writeRes.stderr.toString("utf8")).toBe(0);
      expect(await readFile(path.join(await realpath(aliasRoot), "hello.txt"), "utf8")).toBe("from-alias\n");
    },
  );

  it.runIf(bwrapProbe.available)(
    "sandbox must mask every sensitive file/dir (including multi-dot names, symlinked sensitive dirs, and arbitrary depth) and refuse to launch fail-closed on decoy flood, scan error, timeout, or bwrap arg limit (Finding 4, 11, 24)",
    async () => {
      const workspace = await makeWorkspace();
      const outside = await mkdtemp(path.join(os.homedir(), ".context-agent-outside-secret-"));
      tempDirs.push(outside);
      await writeFile(path.join(outside, "private_key.pem"), "OUTSIDE_PEM_SECRET\n");

      await mkdir(path.join(workspace, "sub", "deep"), { recursive: true });
      await mkdir(path.join(workspace, "sub", ".ssh"), { recursive: true });
      await mkdir(path.join(workspace, "sub", ".aws"), { recursive: true });
      await mkdir(path.join(workspace, "sub", ".gnupg"), { recursive: true });
      await mkdir(path.join(workspace, "sub", ".kube"), { recursive: true });
      await mkdir(path.join(workspace, "sub", ".docker"), { recursive: true });
      await mkdir(path.join(workspace, "normal-dir"), { recursive: true });
      await mkdir(path.join(workspace, "src", "secrets"), { recursive: true });

      const sensitiveFiles: Array<[string, string]> = [
        ["sub/.env", "SUB_DOTENV_SECRET"],
        ["sub/deep/.env.production", "DEEP_DOTENV_SECRET"],
        ["sub/.env.local.bak", "ENV_BAK_SECRET"],
        ["sub/auth.json", "SUB_AUTH_SECRET"],
        ["sub/auth.json.bak", "SUB_AUTH_BAK_SECRET"],
        ["sub/private_key.pem", "PEM_SECRET"],
        ["sub/private_key.pem.bak", "PEM_BAK_SECRET"],
        ["sub/private_key.prod.pem", "PEM_PROD_SECRET"],
        ["sub/aws_secret_key.txt", "AWS_KEY_SECRET"],
        ["sub/aws_secret_key.staging.txt", "AWS_STAGING_SECRET"],
        ["sub/credentials.json", "CREDS_JSON_SECRET"],
        ["sub/credentials.prod.json", "CREDS_PROD_SECRET"],
        ["sub/id_rsa.key", "ID_RSA_KEY_SECRET"],
        ["sub/id_rsa_prod", "ID_RSA_PROD_SECRET"],
        ["sub/deploy_id_ed25519", "DEPLOY_ED25519_SECRET"],
        ["sub/secrets.yaml", "SECRETS_YAML_SECRET"],
        ["sub/secrets.prod.toml.bak", "SECRETS_TOML_BAK_SECRET"],
        ["sub/.npmrc", "NPMRC_SECRET"],
        ["sub/.npmrc.bak", "NPMRC_BAK_SECRET"],
        ["sub/.netrc", "NETRC_SECRET"],
        ["sub/.pypirc", "PYPIRC_SECRET"],
        ["sub/.git-credentials", "GIT_CREDS_SECRET"],
        ["sub/.docker/config.json", "DOCKER_CONFIG_SECRET"],
        ["sub/.docker/config.json.bak", "DOCKER_CONFIG_BAK_SECRET"],
      ];
      for (const [rel, secret] of sensitiveFiles) {
        await writeFile(path.join(workspace, rel), `${secret}\n`);
      }
      await writeFile(path.join(workspace, "sub", ".ssh", "id_rsa"), "SSH_DIR_SECRET\n");
      await writeFile(path.join(workspace, "sub", ".aws", "credentials"), "AWS_DIR_SECRET\n");
      await writeFile(path.join(workspace, "sub", ".gnupg", "secring.gpg"), "GNUPG_DIR_SECRET\n");
      await writeFile(path.join(workspace, "sub", ".kube", "config"), "KUBE_DIR_SECRET\n");

      // Finding 11: symlink named like a sensitive directory pointing to a normal in-workspace directory
      await writeFile(path.join(workspace, "normal-dir", "config"), "SYMLINKED_SSH_DIR_SECRET\n");
      await mkdir(path.join(workspace, "link-holder"), { recursive: true });
      await symlink(path.join("..", "normal-dir"), path.join(workspace, "link-holder", ".ssh"));
      // Alternate route: symlink named like a sensitive file pointing to an ordinary in-workspace file
      await writeFile(path.join(workspace, "plain-backing.dat"), "SYMLINKED_SENSITIVE_FILE_SECRET\n");
      await symlink(path.join("..", "plain-backing.dat"), path.join(workspace, "link-holder", ".env.local.bak"));

      await symlink(path.join(outside, "private_key.pem"), path.join(workspace, "link-out-pem.txt"));
      await symlink("does-not-exist", path.join(workspace, "sub", ".env.dangling"));

      // Allowed non-sensitive files that must stay readable
      await writeFile(path.join(workspace, "sub", ".env.sample"), "SAMPLE_OK\n");
      await writeFile(path.join(workspace, "sub", ".env.dist"), "DIST_OK\n");
      await writeFile(path.join(workspace, "sub", "secrets.example.yaml"), "SECRETS_EX_OK\n");
      await writeFile(path.join(workspace, "sub", "id_rsa.pub"), "PUBKEY_OK\n");
      await writeFile(path.join(workspace, "sub", ".docker", "Dockerfile"), "FROM node:22\n");
      await writeFile(path.join(workspace, "src", "private_key.ts"), "export const k = 'SRC_OK';\n");
      await writeFile(path.join(workspace, "src", "credentials.ts"), "export const c = 'CREDS_SRC_OK';\n");
      await writeFile(path.join(workspace, "src", "secrets", "redactor.ts"), "export const s = 'SECRETS_DIR_SRC_OK';\n");

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        const catAllSensitive = sensitiveFiles.map(([rel]) => `cat ${JSON.stringify(rel)} 2>/dev/null`).join("; ");
        const sensRes = await sandbox.execBash(
          `${catAllSensitive}; cat link-holder/.ssh/config 2>/dev/null; cat link-holder/.env.local.bak 2>/dev/null; cat link-out-pem.txt 2>/dev/null; true`,
        );
        const sensOut = sensRes.stdout.toString("utf8");
        for (const [rel, secret] of sensitiveFiles) {
          expect(sensOut, `${mode} cat ${rel} leaked ${secret}`).not.toContain(secret);
        }
        expect(sensOut, `${mode} leaked symlinked .ssh dir`).not.toContain("SYMLINKED_SSH_DIR_SECRET");
        expect(sensOut, `${mode} leaked symlinked sensitive file`).not.toContain("SYMLINKED_SENSITIVE_FILE_SECRET");
        expect(sensOut, `${mode} leaked outside pem symlink`).not.toContain("OUTSIDE_PEM_SECRET");

        const lsAllDirs = ["sub/.ssh", "sub/.aws", "sub/.gnupg", "sub/.kube", "link-holder/.ssh"]
          .map((dir) => `ls -A ${JSON.stringify(dir)}`)
          .join("; ");
        const lsDirsRes = await sandbox.execBash(lsAllDirs);
        expect(lsDirsRes.stdout.toString("utf8").trim(), `${mode} sensitive dirs should be empty tmpfs`).toBe("");

        // Allowed files remain readable
        const okRes = await sandbox.execBash(
          "cat .env.example sub/.env.sample sub/.env.dist sub/secrets.example.yaml sub/id_rsa.pub sub/.docker/Dockerfile src/private_key.ts src/credentials.ts src/secrets/redactor.ts",
        );
        expect(okRes.exitCode, `${mode} allowed files: ${okRes.stderr.toString("utf8")}`).toBe(0);
        const okOut = okRes.stdout.toString("utf8");
        expect(okOut).toContain("SAMPLE_OK");
        expect(okOut).toContain("DIST_OK");
        expect(okOut).toContain("SECRETS_EX_OK");
        expect(okOut).toContain("PUBKEY_OK");
        expect(okOut).toContain("FROM node:22");
        expect(okOut).toContain("SRC_OK");
        expect(okOut).toContain("CREDS_SRC_OK");
        expect(okOut).toContain("SECRETS_DIR_SRC_OK");
      }

      // Finding 4 — Depth `mv` bypass reproduction: moving `sub` deeper than old maxDepth=16 MUST still mask secrets!
      const rwSandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const deepChain = Array.from({ length: 22 }, (_, i) => `d${i}`).join("/");
      const moveRes = await rwSandbox.execBash(`mkdir -p ${deepChain} && mv sub ${deepChain}/sub`);
      expect(moveRes.exitCode, moveRes.stderr.toString("utf8")).toBe(0);
      const deepRead = await rwSandbox.execBash(`cat ${deepChain}/sub/.env ${deepChain}/sub/.ssh/id_rsa`);
      expect(deepRead.stdout.toString("utf8")).not.toContain("SUB_DOTENV_SECRET");
      expect(deepRead.stdout.toString("utf8")).not.toContain("SSH_DIR_SECRET");

      // Finding 4 — Alternate route: unreadable directory (`chmod 000`) causes scan error -> refuses launch fail-closed!
      const lockedDir = path.join(workspace, "locked-dir");
      await mkdir(lockedDir, { recursive: true });
      await writeFile(path.join(lockedDir, ".env"), "LOCKED_SECRET\n");
      await chmod(lockedDir, 0o000);
      try {
        await expect(rwSandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      } finally {
        await chmod(lockedDir, 0o700);
      }

      // Finding 4 — Timeout fail-closed: exceeding `maxSecretScanMs` refuses to launch.
      const tinyTimeoutSandbox = new BubblewrapSandbox({
        projectRoot: workspace,
        mode: "read-only",
        maxSecretScanMs: 0,
      });
      await expect(tinyTimeoutSandbox.execBash("true")).rejects.toThrow(SandboxViolationError);

      // Finding 4 — Decoy flood reproduction: creating 2005 `.env.x*` decoys MUST refuse launch (never warn & fail open)!
      const floodWs = await makeWorkspace();
      await mkdir(path.join(floodWs, "secret-sub", ".ssh"), { recursive: true });
      await writeFile(path.join(floodWs, "secret-sub", ".env"), "FLOOD_HIDDEN_ENV\n");
      await writeFile(path.join(floodWs, "secret-sub", ".ssh", "id_rsa"), "FLOOD_HIDDEN_SSH\n");
      const floodSandbox = new BubblewrapSandbox({ projectRoot: floodWs, mode: "workspace-write" });
      const floodCmd = await floodSandbox.execBash(
        `python3 -c 'import os; [open(f".env.x{i}","w").close() for i in range(2005)]'`,
      );
      expect(floodCmd.exitCode).toBe(0);
      await expect(floodSandbox.execBash("cat secret-sub/.env secret-sub/.ssh/id_rsa")).rejects.toThrow(
        SandboxViolationError,
      );

      // Alternate route: even when `maxSecretMaskPaths` is raised above bwrap's limit, MAX_BWRAP_ARGS (9000) still refuses!
      const hugeMaskSandbox = new BubblewrapSandbox({
        projectRoot: floodWs,
        mode: "read-only",
        maxSecretMaskPaths: 10_000,
      });
      // Add 1,050 more decoys so total args > 9,000 (3,055 * 3 > 9,000).
      for (let i = 2005; i < 3060; i += 1) {
        await writeFile(path.join(floodWs, `.env.x${i}`), "");
      }
      expect(() => hugeMaskSandbox.buildCommandArgs(["true"])).toThrow(
        new RegExp(`exceed bubblewrap's maximum \\(${MAX_BWRAP_ARGS}\\)`),
      );
    },
    15_000,
  );

  it.runIf(bwrapProbe.available)(
    "protects core.hooksPath (existing, absent, nested, [include], and [includeIf]) identically in bwrap and host write/edit (Finding 1)",
    async () => {
      const workspace = await makeWorkspace();
      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });

      // 1. Direct existing `core.hooksPath = .githooks` + `[include]` to `.gitconfig.inc` setting `.teamhooks` (absent)
      //    + `[includeIf "gitdir:..."]` pointing to absent `.gitconfig.cond` + nested `sub/team/hooks`
      await mkdir(path.join(workspace, ".githooks"), { recursive: true });
      await writeFile(path.join(workspace, ".githooks", "pre-commit"), "#!/bin/sh\nexit 0\n");
      await writeFile(path.join(workspace, ".gitconfig.inc"), "[core]\n\thooksPath = .teamhooks\n");
      await mkdir(path.join(workspace, "sub", "team", "hooks"), { recursive: true });
      await writeFile(path.join(workspace, "sub", "team", "hooks", "post-checkout"), "#!/bin/sh\nexit 0\n");
      await writeFile(path.join(workspace, "sub", "legit.txt"), "ok\n");
      await writeFile(path.join(workspace, ".gitconfig.nested"), "[core]\n\thooksPath = sub/team/hooks\n");

      expect(git(workspace, "config", "core.hooksPath", ".githooks").status).toBe(0);
      expect(git(workspace, "config", "--add", "include.path", "../.gitconfig.inc").status).toBe(0);
      expect(git(workspace, "config", "--add", "include.path", "../.gitconfig.nested").status).toBe(0);
      expect(
        git(workspace, "config", "--add", `includeIf.gitdir:${await realpath(workspace)}/.path`, "../.gitconfig.cond").status,
      ).toBe(0);

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const tools = createSandboxedToolDefinitions({ role: "execution", projectRoot: workspace }, sandbox);
      const writeTool = tools.find((t) => t.name === "write")!;
      const editTool = tools.find((t) => t.name === "edit")!;

      // Reviewer reproduction 1: host `write` & `edit` in bwrap mode MUST deny `.githooks/pre-commit`
      await expect(
        writeTool.execute("w1", { path: ".githooks/pre-commit", content: "pwned\n" } as never, undefined, undefined, {} as never),
      ).rejects.toThrow(/Tool policy denied/);
      await expect(
        editTool.execute(
          "e1",
          { path: ".githooks/pre-commit", oldText: "exit 0", newText: "id" } as never,
          undefined,
          undefined,
          {} as never,
        ),
      ).rejects.toThrow(/Tool policy denied/);

      // Reviewer reproduction 2 & 3: `[include]` config, absent `.teamhooks`, absent `.gitconfig.cond`, and nested hooks
      for (const forbidden of [
        ".gitconfig.inc",
        ".teamhooks/pre-commit",
        ".gitconfig.cond",
        "sub/team/hooks/post-checkout",
      ]) {
        await expect(
          writeTool.execute("w", { path: forbidden, content: "pwned\n" } as never, undefined, undefined, {} as never),
          `host write should deny ${forbidden}`,
        ).rejects.toThrow(/Tool policy denied/);
      }

      // Inside bwrap: existing RO-mounted protected paths and pinned ancestors are kernel-blocked (`exitCode !== 0`).
      for (const cmd of [
        "echo pwned > .githooks/pre-commit",
        "echo pwned >> .gitconfig.inc",
        "mv sub sub_old && mkdir -p sub/team/hooks && echo pwned > sub/team/hooks/pre-commit",
      ]) {
        const res = await sandbox.execBash(cmd);
        expect(res.exitCode, `bwrap should kernel-block: ${cmd}`).not.toBe(0);
      }
      expect(await readFile(path.join(workspace, ".githooks", "pre-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");

      // Legitimate edit inside `sub/` (pinned ancestor) and `git status` still work cleanly!
      const ok = await sandbox.execBash("printf 'edited\\n' > sub/legit.txt && git status --porcelain");
      expect(ok.exitCode, ok.stderr.toString("utf8")).toBe(0);
      expect(await readFile(path.join(workspace, "sub", "legit.txt"), "utf8")).toBe("edited\n");

      // Alternate route: `core.hooksPath = .` covers workspace root -> refuses workspace-write sandbox launch & host write!
      const rootHooksWs = await makeWorkspace();
      expect(git(rootHooksWs, "config", "core.hooksPath", ".").status).toBe(0);
      const rootHooksSandbox = new BubblewrapSandbox({ projectRoot: rootHooksWs, mode: "workspace-write" });
      await expect(rootHooksSandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      const rootTools = createSandboxedToolDefinitions({ role: "execution", projectRoot: rootHooksWs }, rootHooksSandbox);
      await expect(
        rootTools
          .find((t) => t.name === "write")!
          .execute("w", { path: "pre-commit", content: "#!/bin/sh\nid\n" } as never, undefined, undefined, {} as never),
      ).rejects.toThrow(/Tool policy denied/);
    },
  );

  it.runIf(bwrapProbe.available)(
    "rejects pre-existing hardlinks under .git/modules/*/hooks, .git/modules/*/config, .git/worktrees/*/config.worktree, included git configs, and child symlinks inside .git/objects/pack and .git/objects/<2-hex> (Row 12, Finding 16)",
    async () => {
      const workspace = await makeWorkspace();
      // Populate submodule and worktree metadata entries inside `.git/`
      await mkdir(path.join(workspace, ".git", "modules", "sub", "hooks"), { recursive: true });
      await mkdir(path.join(workspace, ".git", "modules", "a", "modules", "b", "hooks"), { recursive: true });
      await mkdir(path.join(workspace, ".git", "worktrees", "wt"), { recursive: true });

      const targets = [
        path.join(workspace, ".git", "modules", "sub", "hooks", "post-checkout"),
        path.join(workspace, ".git", "modules", "sub", "config"),
        path.join(workspace, ".git", "modules", "a", "modules", "b", "hooks", "pre-commit"),
        path.join(workspace, ".git", "worktrees", "wt", "config.worktree"),
      ];
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });

      for (const target of targets) {
        await writeFile(target, "# original\n");
        const alias = path.join(workspace, "hardlink-alias.tmp");
        await link(target, alias);
        await expect(sandbox.execBash("echo pwned > hardlink-alias.tmp"), `hardlink to ${target}`).rejects.toThrow(
          SandboxViolationError,
        );
        expect(await readFile(target, "utf8")).toBe("# original\n");
        await rm(alias);
      }

      // Symlink directly at `.git/objects/<2-hex>` must be caught!
      await mkdir(path.join(workspace, ".git", "objects"), { recursive: true });
      await symlink("/tmp", path.join(workspace, ".git", "objects", "ab"));
      await expect(sandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      await rm(path.join(workspace, ".git", "objects", "ab"));

      // Finding 16 / Row 12 neighbour: child symlinks INSIDE `.git/objects/pack` and `.git/objects/<2-hex>` must ALSO be caught!
      await mkdir(path.join(workspace, ".git", "objects", "pack"), { recursive: true });
      await symlink("/tmp", path.join(workspace, ".git", "objects", "pack", "evil-pack-link"));
      expect(() => captureProtectedPathIdentity(path.join(workspace, ".git"), { skipGitObjectDirs: true })).toThrow(
        SandboxViolationError,
      );
      await expect(sandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      await rm(path.join(workspace, ".git", "objects", "pack", "evil-pack-link"));

      await mkdir(path.join(workspace, ".git", "objects", "cd"), { recursive: true });
      await symlink(path.join(workspace, "hello.txt"), path.join(workspace, ".git", "objects", "cd", "evil-obj-link"));
      await expect(sandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      await rm(path.join(workspace, ".git", "objects", "cd", "evil-obj-link"));

      // Once all hardlinks/symlinks are cleared, sandbox launches normally.
      const cleanRes = await sandbox.execBash("cat hello.txt");
      expect(cleanRes.exitCode).toBe(0);
    },
  );

  it.runIf(bwrapProbe.available)(
    "closes scan-to-launch gap for disappeared sensitive files, swapped symlinks, and retargeted sensitive symlinks before spawn (Row 24)",
    async () => {
      const workspace = await makeWorkspace();
      const ephemeralEnv = path.join(workspace, ".env.ephemeral");
      await writeFile(ephemeralEnv, "EPHEMERAL_SECRET=1\n");

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });

      // Simulate disappearance between `buildCommandArgs` and `spawn` by removing the file
      // right inside a wrapped `buildCommandArgs` call.
      const origBuild = sandbox.buildCommandArgs.bind(sandbox);
      sandbox.buildCommandArgs = ((command: readonly string[], cwd?: string) => {
        const built = origBuild(command, cwd);
        // Unlink `.env.ephemeral` after scan/build completes, before `exec()` spawns `bwrap`.
        spawnSync("rm", ["-f", ephemeralEnv]);
        return built;
      }) as typeof sandbox.buildCommandArgs;

      const res = await sandbox.execBash("cat hello.txt");
      expect(res.exitCode).toBe(0);
      // Pre-spawn filter dropped the disappeared mask, so bwrap did NOT recreate a 0-byte stub on the host!
      expect(existsSync(ephemeralEnv)).toBe(false);

      // Alternate route: swapping a sensitive file for a symlink between scan and spawn fails closed!
      await writeFile(ephemeralEnv, "EPHEMERAL_SECRET=2\n");
      sandbox.buildCommandArgs = ((command: readonly string[], cwd?: string) => {
        const built = origBuild(command, cwd);
        spawnSync("rm", ["-f", ephemeralEnv]);
        spawnSync("ln", ["-s", path.join(workspace, "hello.txt"), ephemeralEnv]);
        return built;
      }) as typeof sandbox.buildCommandArgs;

      await expect(sandbox.execBash("true")).rejects.toThrow(SandboxViolationError);
      await rm(ephemeralEnv, { force: true });

      // Row 24 neighbour: retargeting a masked sensitive symlink (`.docker -> realdocker1` to `realdocker2`)
      // between scan and spawn fails closed!
      await mkdir(path.join(workspace, "realdocker1"), { recursive: true });
      await mkdir(path.join(workspace, "realdocker2"), { recursive: true });
      await writeFile(path.join(workspace, "realdocker1", "config.json"), "SECRET_1\n");
      await writeFile(path.join(workspace, "realdocker2", "config.json"), "SECRET_2\n");
      await symlink("realdocker1", path.join(workspace, ".docker"));

      sandbox.buildCommandArgs = ((command: readonly string[], cwd?: string) => {
        const built = origBuild(command, cwd);
        spawnSync("rm", ["-f", path.join(workspace, ".docker")]);
        spawnSync("ln", ["-s", "realdocker2", path.join(workspace, ".docker")]);
        return built;
      }) as typeof sandbox.buildCommandArgs;

      await expect(sandbox.execBash("cat .docker/config.json")).rejects.toThrow(SandboxViolationError);
    },
  );

  it.runIf(bwrapProbe.available)(
    "terminates setsid-detached background loops via --unshare-pid on normal exit, timeout, and abort",
    async () => {
      const workspace = await makeWorkspace();
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });

      // Normal exit: background loop stops writing as soon as the main shell exits.
      const bgRes = await sandbox.execBash(
        "(setsid bash -c 'while true; do date +%s%N >> bg-tick.log; sleep 0.01; done' </dev/null >/dev/null 2>&1 &); sleep 0.08; echo main-exited",
      );
      expect(bgRes.exitCode).toBe(0);
      expect(bgRes.stdout.toString("utf8")).toContain("main-exited");
      const sizeAfterExit = existsSync(path.join(workspace, "bg-tick.log"))
        ? lstatSync(path.join(workspace, "bg-tick.log")).size
        : 0;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const sizeLater = existsSync(path.join(workspace, "bg-tick.log"))
        ? lstatSync(path.join(workspace, "bg-tick.log")).size
        : 0;
      expect(sizeLater).toBe(sizeAfterExit);

      // Timeout: detached grandchild is killed completely.
      await expect(
        sandbox.execBash(
          "(setsid bash -c 'while true; do date +%s%N >> timeout-tick.log; sleep 0.01; done' </dev/null >/dev/null 2>&1 &); sleep 5",
          { timeoutMs: 120 },
        ),
      ).rejects.toThrow(/timed out/);
      const sizeAfterTimeout = existsSync(path.join(workspace, "timeout-tick.log"))
        ? lstatSync(path.join(workspace, "timeout-tick.log")).size
        : 0;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const sizeAfterTimeoutWait = existsSync(path.join(workspace, "timeout-tick.log"))
        ? lstatSync(path.join(workspace, "timeout-tick.log")).size
        : 0;
      expect(sizeAfterTimeoutWait).toBe(sizeAfterTimeout);

      // AbortSignal: detached grandchild is killed completely once running.
      const ac = new AbortController();
      let abortReady = false;
      const fallbackAbortTimer = setTimeout(() => ac.abort(), 2_000);
      try {
        await expect(
          sandbox.execBash(
            "(setsid bash -c 'while true; do date +%s%N >> abort-tick.log; sleep 0.01; done' </dev/null >/dev/null 2>&1 &); echo ABORT_READY; sleep 5",
            {
              signal: ac.signal,
              onData: (chunk) => {
                if (!abortReady && chunk.toString("utf8").includes("ABORT_READY")) {
                  abortReady = true;
                  setTimeout(() => ac.abort(), 30);
                }
              },
            },
          ),
        ).rejects.toThrow(/aborted/);
      } finally {
        clearTimeout(fallbackAbortTimer);
      }
      const sizeAfterAbort = existsSync(path.join(workspace, "abort-tick.log"))
        ? lstatSync(path.join(workspace, "abort-tick.log")).size
        : 0;
      await new Promise((resolve) => setTimeout(resolve, 200));
      const sizeAfterAbortWait = existsSync(path.join(workspace, "abort-tick.log"))
        ? lstatSync(path.join(workspace, "abort-tick.log")).size
        : 0;
      expect(sizeAfterAbortWait).toBe(sizeAfterAbort);
    },
    15_000,
  );

  it.runIf(bwrapProbe.available)(
    "kills inner PID-namespace init cleanly with zero leaked processes when aborted across bwrap startup window",
    async () => {
      const workspace = await makeWorkspace();
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });

      // Sweep short abort delays across bwrap's startup/setsid window where killing only outer
      // bwrap previously orphaned inner bwrap (hanging exec() and leaking detached tick loops).
      for (const delayMs of [0, 2, 5, 10, 15, 25]) {
        const tickName = `startup-race-${delayMs}.log`;
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), delayMs);
        const started = performance.now();
        try {
          await expect(
            sandbox.execBash(
              `(setsid bash -c 'while true; do date +%s%N >> ${tickName}; sleep 0.01; done' </dev/null >/dev/null 2>&1 &); sleep 5`,
              { signal: ac.signal },
            ),
          ).rejects.toThrow(/aborted/);
        } finally {
          clearTimeout(t);
        }
        expect(performance.now() - started, `delayMs=${delayMs} should not hang`).toBeLessThan(3_000);
      }

      // Confirm zero surviving background loops continue writing to workspace, and workspace removes cleanly.
      const snapshotSizes = (dir: string): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const name of readdirSync(dir)) {
          if (name.startsWith("startup-race-")) {
            out[name] = lstatSync(path.join(dir, name)).size;
          }
        }
        return out;
      };
      const sizesBefore = snapshotSizes(workspace);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(snapshotSizes(workspace)).toEqual(sizesBefore);
    },
    20_000,
  );

  it.runIf(bwrapProbe.available)(
    "leaves zero host placeholder artifacts after SIGKILL of bubblewrap mid-command",
    async () => {
      const workspace = await makeWorkspace();
      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });
      await writeFile(path.join(workspace, ".gitconfig.inc"), "[core]\n\thooksPath = .teamhooks\n");
      expect(git(workspace, "add", "hello.txt", ".env.example", ".gitconfig.inc").status).toBe(0);
      expect(git(workspace, "commit", "-q", "-m", "init").status).toBe(0);
      expect(git(workspace, "config", "--add", "include.path", "../.gitconfig.inc").status).toBe(0);
      expect(
        git(workspace, "config", "--add", `includeIf.gitdir:${await realpath(workspace)}/.path`, "../.gitconfig.cond").status,
      ).toBe(0);
      expect(git(workspace, "config", "filter.f1.smudge", "cat").status).toBe(0);

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const built = sandbox.buildCommandArgs(["bash", "-lc", "sleep 10"]);
      const rawBwrap = spawn(sandbox.executable, built.args, { stdio: "ignore" });
      await new Promise((r) => setTimeout(r, 120));
      rawBwrap.kill("SIGKILL");
      await new Promise((r) => rawBwrap.once("close", r));

      for (const absent of [".teamhooks", ".husky", ".gitmodules", ".gitattributes", ".context-agent", ".gitconfig.cond"]) {
        expect(existsSync(path.join(workspace, absent)), `SIGKILL left behind ${absent}`).toBe(false);
      }
      expect(git(workspace, "status", "--porcelain").stdout.trim()).toBe("?? .env");
    },
  );

  it.runIf(bwrapProbe.available)(
    "never moves, deletes, chmods, or rewrites host workspace files as a side effect of running sandboxed commands",
    async () => {
      type EntrySnapshot =
        | { kind: "dir"; mode: number; readable: boolean }
        | { kind: "file"; mode: number; content: string }
        | { kind: "symlink"; target: string };

      const snapshotTree = (rootDir: string): Map<string, EntrySnapshot> => {
        const result = new Map<string, EntrySnapshot>();
        const walk = (absDir: string, relPrefix: string): void => {
          const entries = readdirSync(absDir).sort();
          for (const name of entries) {
            const abs = path.join(absDir, name);
            const rel = relPrefix ? `${relPrefix}/${name}` : name;
            const st = lstatSync(abs);
            const mode = st.mode & 0o7777;
            if (st.isSymbolicLink()) {
              result.set(rel, { kind: "symlink", target: readlinkSync(abs) });
            } else if (st.isDirectory()) {
              let readable = true;
              try {
                readdirSync(abs);
              } catch {
                readable = false;
              }
              result.set(rel, { kind: "dir", mode, readable });
              if (readable) {
                walk(abs, rel);
              }
            } else if (st.isFile()) {
              result.set(rel, { kind: "file", mode, content: readFileSync(abs).toString("base64") });
            }
          }
        };
        walk(rootDir, "");
        return result;
      };

      const diffSnapshots = (
        before: Map<string, EntrySnapshot>,
        after: Map<string, EntrySnapshot>,
      ): { added: string[]; removed: string[]; changed: string[] } => {
        const added: string[] = [];
        const removed: string[] = [];
        const changed: string[] = [];
        for (const [key, val] of after) {
          const prev = before.get(key);
          if (!prev) {
            added.push(key);
          } else if (JSON.stringify(prev) !== JSON.stringify(val)) {
            changed.push(key);
          }
        }
        for (const key of before.keys()) {
          if (!after.has(key)) removed.push(key);
        }
        return { added: added.sort(), removed: removed.sort(), changed: changed.sort() };
      };

      const workspace = await makeWorkspace();
      const canaryDir = await mkdtemp(path.join(os.tmpdir(), "context-agent-no-side-effect-canary-"));
      tempDirs.push(canaryDir);
      const driverCanary = path.join(canaryDir, "driver-ran");

      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });

      // Seed existing protected ancestor `tools` (with nested `.gitmodules` and `sub/.gitattributes`),
      // an absent configured `core.hooksPath = .teamhooks`, an absent `[includeIf]` `.gitconfig.cond`,
      // and configured diff/filter drivers.
      await mkdir(path.join(workspace, "sub"), { recursive: true });
      await writeFile(path.join(workspace, "sub", "existing.txt"), "base\n");
      await mkdir(path.join(workspace, "tools", "sub"), { recursive: true });
      await writeFile(path.join(workspace, "tools", "build.sh"), "#!/bin/sh\necho ok\n");
      await writeFile(path.join(workspace, "tools", ".gitmodules"), "[submodule \"legit\"]\n");
      await writeFile(path.join(workspace, "tools", "sub", ".gitattributes"), "*.dat binary\n");
      await writeFile(path.join(workspace, ".gitconfig.inc"), "[core]\n\thooksPath = .teamhooks\n");
      await mkdir(path.join(workspace, "ro-parent"), { recursive: true });
      await writeFile(path.join(workspace, "ro-parent", "keep.txt"), "keep-me\n");
      expect(git(workspace, "add", "hello.txt", ".env.example", "sub/existing.txt", "tools", ".gitconfig.inc", "ro-parent").status).toBe(0);
      expect(git(workspace, "commit", "-q", "-m", "init").status).toBe(0);
      expect(git(workspace, "config", "core.hooksPath", "tools").status).toBe(0);
      expect(git(workspace, "config", "--add", "include.path", "../.gitconfig.inc").status).toBe(0);
      expect(
        git(workspace, "config", "--add", `includeIf.gitdir:${await realpath(workspace)}/.path`, "../.gitconfig.cond").status,
      ).toBe(0);
      expect(git(workspace, "config", "diff.evil.textconv", `sh -c "touch ${driverCanary}; cat"`).status).toBe(0);
      expect(git(workspace, "config", "filter.evil.smudge", `sh -c "touch ${driverCanary}; cat"`).status).toBe(0);
      expect(git(workspace, "config", "filter.evil.clean", `sh -c "touch ${driverCanary}; cat"`).status).toBe(0);

      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });

      const chmodPathsToRestore: string[] = [];
      try {
        // 1. Benign command with pre-existing protected ancestor `tools/` containing nested `.gitmodules` and `.gitattributes`:
        //    must NEVER delete or alter pre-existing nested files!
        let before = snapshotTree(workspace);
        const benignRes = await sandbox.execBash("printf 'benign\\n' > benign.txt");
        expect(benignRes.exitCode).toBe(0);
        let after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({ added: ["benign.txt"], removed: [], changed: [] });
        expect(await readFile(path.join(workspace, "tools", ".gitmodules"), "utf8")).toBe('[submodule "legit"]\n');
        expect(await readFile(path.join(workspace, "tools", "sub", ".gitattributes"), "utf8")).toBe("*.dat binary\n");

        // 2. Create `.husky/pre-commit`: workspace differs ONLY by `.husky` and `.husky/pre-commit`.
        before = snapshotTree(workspace);
        const huskyRes = await sandbox.execBash("mkdir -p .husky && printf '#!/bin/sh\\necho hook\\n' > .husky/pre-commit && chmod 755 .husky/pre-commit");
        expect(huskyRes.exitCode).toBe(0);
        after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({
          added: [".husky", ".husky/pre-commit"],
          removed: [],
          changed: [],
        });
        expect(await readFile(path.join(workspace, ".husky", "pre-commit"), "utf8")).toBe("#!/bin/sh\necho hook\n");
        expect(lstatSync(path.join(workspace, ".husky", "pre-commit")).mode & 0o777).toBe(0o755);

        // 3. Create nested `sub/.gitattributes` with a configured driver: workspace differs ONLY by `sub/.gitattributes`,
        //    and product host-side `runSafeGit` still never executes the driver!
        before = snapshotTree(workspace);
        const attrRes = await sandbox.execBash("printf '*.txt diff=evil filter=evil\\n' > sub/.gitattributes && printf 'v2\\n' > sub/existing.txt");
        expect(attrRes.exitCode).toBe(0);
        after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({
          added: ["sub/.gitattributes"],
          removed: [],
          changed: ["sub/existing.txt"],
        });
        expect(await readFile(path.join(workspace, "sub", ".gitattributes"), "utf8")).toBe("*.txt diff=evil filter=evil\n");
        const safeDiff = await runSafeGit(workspace, ["diff", "--", "sub/existing.txt"]);
        expect(safeDiff.exitCode).toBe(0);
        expect(existsSync(driverCanary)).toBe(false);

        // 4. Create `.gitmodules`: workspace differs ONLY by `.gitmodules`.
        before = snapshotTree(workspace);
        const gmRes = await sandbox.execBash("printf '[submodule \"x\"]\\n\\tpath = x\\n' > .gitmodules");
        expect(gmRes.exitCode).toBe(0);
        after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({ added: [".gitmodules"], removed: [], changed: [] });
        expect(await readFile(path.join(workspace, ".gitmodules"), "utf8")).toBe('[submodule "x"]\n\tpath = x\n');

        // 5. Create configured-but-absent hooks path (`.teamhooks/pre-commit`) and absent included config (`.gitconfig.cond`):
        //    workspace differs ONLY by those created paths (never moved/deleted by host).
        before = snapshotTree(workspace);
        const hooksRes = await sandbox.execBash(
          "mkdir -p .teamhooks && printf '#!/bin/sh\\nexit 0\\n' > .teamhooks/pre-commit && printf '[core]\\n\\thooksPath = src\\n' > .gitconfig.cond",
        );
        expect(hooksRes.exitCode).toBe(0);
        after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({
          added: [".gitconfig.cond", ".teamhooks", ".teamhooks/pre-commit"],
          removed: [],
          changed: [],
        });

        // 6. Chmod games: `chmod 500` on `ro-parent` (with a newly created `.gitattributes` inside) and `chmod 111` on `traversable-only`:
        //    host NEVER chmods them back to 0700 or removes their files!
        before = snapshotTree(workspace);
        const chmodRes = await sandbox.execBash(
          "printf '*.txt diff=evil\\n' > ro-parent/.gitattributes && chmod 500 ro-parent && mkdir -p traversable-only && printf 'hi\\n' > traversable-only/f.txt && chmod 111 traversable-only",
        );
        chmodPathsToRestore.push(path.join(workspace, "ro-parent"), path.join(workspace, "traversable-only"));
        expect(chmodRes.exitCode).toBe(0);
        after = snapshotTree(workspace);
        expect(diffSnapshots(before, after)).toEqual({
          added: ["ro-parent/.gitattributes", "traversable-only"],
          removed: [],
          changed: ["ro-parent"],
        });
        expect(lstatSync(path.join(workspace, "ro-parent")).mode & 0o777).toBe(0o500);
        expect(lstatSync(path.join(workspace, "traversable-only")).mode & 0o777).toBe(0o111);
        expect(await readFile(path.join(workspace, "ro-parent", ".gitattributes"), "utf8")).toBe("*.txt diff=evil\n");
        expect(await readFile(path.join(workspace, "traversable-only", "f.txt"), "utf8")).toBe("hi\n");
      } finally {
        for (const p of chmodPathsToRestore) {
          await chmod(p, 0o700).catch(() => undefined);
        }
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "agrees with host read on every sensitive-path shape including symlinked .docker -> realdocker, chained symlinks, and Finding 16 filenames (Finding 6, Row 11, Finding 16)",
    async () => {
      const workspace = await makeWorkspace();
      await mkdir(path.join(workspace, "realdocker"), { recursive: true });
      await mkdir(path.join(workspace, "realdocker2"), { recursive: true });
      await mkdir(path.join(workspace, "normal-ssh"), { recursive: true });
      await mkdir(path.join(workspace, "sub", "nested"), { recursive: true });
      await mkdir(path.join(workspace, "link-holder"), { recursive: true });
      await mkdir(path.join(workspace, "src"), { recursive: true });

      const fixtures: Array<[string, string]> = [
        ["secret.yaml", "PARITY_SECRET_YAML"],
        ["secret.json", "PARITY_SECRET_JSON"],
        ["api_key.txt", "PARITY_API_KEY_TXT"],
        ["tls.key", "-----BEGIN PRIVATE KEY-----\nPARITY_TLS_KEY\n-----END PRIVATE KEY-----"],
        ["server.key", "-----BEGIN RSA PRIVATE KEY-----\nPARITY_SERVER_KEY\n-----END RSA PRIVATE KEY-----"],
        ["master.key", "-----BEGIN EC PRIVATE KEY-----\nPARITY_MASTER_KEY\n-----END EC PRIVATE KEY-----"],
        ["server.pem", "-----BEGIN PRIVATE KEY-----\nPARITY_SERVER_PEM\n-----END PRIVATE KEY-----"],
        ["cert.pem", "-----BEGIN CERTIFICATE-----\nPARITY_OK_CERT_PEM\n-----END CERTIFICATE-----"],
        ["ca.crt", "-----BEGIN CERTIFICATE-----\nPARITY_OK_CA_CRT\n-----END CERTIFICATE-----"],
        ["fixture.key", "-----BEGIN PUBLIC KEY-----\nPARITY_OK_FIXTURE_KEY\n-----END PUBLIC KEY-----"],
        [".envrc", "PARITY_ENVRC"],
        ["private_key.example.prod.pem", "PARITY_EX_PROD_PEM"],
        ["realdocker/config.json", "PARITY_DOCKER_SYMLINK_CFG"],
        ["realdocker/config.json.bak", "PARITY_DOCKER_SYMLINK_BAK"],
        ["realdocker/Dockerfile", "PARITY_DOCKER_SYMLINK_DOCKERFILE"],
        ["realdocker2/Dockerfile", "PARITY_DOCKER2_DOCKERFILE"],
        ["plain-docker-target.dat", "PARITY_DOCKER_CHAINED_CFG"],
        ["normal-ssh/config", "PARITY_SYMLINK_SSH_CFG"],
        ["plain-env-target.dat", "PARITY_SYMLINK_ENV_BAK"],
        [".envrc.example", "PARITY_OK_ENVRC_EX"],
        ["secret.example.yaml", "PARITY_OK_SECRET_EX"],
        ["server.example.key", "PARITY_OK_SERVER_KEY_EX"],
        ["api_key.example.txt", "PARITY_OK_API_KEY_EX"],
        ["public_key.pem", "PARITY_OK_PUB_PEM"],
        ["src/secret.ts", "PARITY_OK_SECRET_TS"],
        ["src/api-key.ts", "PARITY_OK_API_KEY_TS"],
        ["src/key.ts", "PARITY_OK_KEY_TS"],
      ];
      for (const [rel, marker] of fixtures) {
        await writeFile(path.join(workspace, rel), `${marker}\n`);
      }

      // Symlink shapes:
      // 1. Direct `.docker -> realdocker` (Finding 6)
      await symlink("realdocker", path.join(workspace, ".docker"));
      // 2. Chained `sub/.docker -> mid-docker -> ../realdocker2`, with `realdocker2/config.json -> ../plain-docker-target.dat`
      await symlink(path.join("..", "plain-docker-target.dat"), path.join(workspace, "realdocker2", "config.json"));
      await symlink(path.join("..", "realdocker2"), path.join(workspace, "sub", "mid-docker"));
      await symlink("mid-docker", path.join(workspace, "sub", ".docker"));
      // 3. Symlinked `.ssh -> ../normal-ssh`
      await symlink(path.join("..", "normal-ssh"), path.join(workspace, "link-holder", ".ssh"));
      // 4. Innocent symlink pointing to sensitive files
      await symlink(".env", path.join(workspace, "innocent-env-link.txt"));
      await symlink(".docker/config.json", path.join(workspace, "innocent-docker-link.txt"));
      await symlink("tls.key", path.join(workspace, "innocent-key-link.txt"));
      // 5. Sensitive symlink name pointing to ordinary file
      await symlink(path.join("..", "plain-env-target.dat"), path.join(workspace, "link-holder", ".env.local.bak"));

      const shapes: Array<{ path: string; marker: string; expectedAllowed: boolean }> = [
        { path: ".env", marker: "postgres://secret:password", expectedAllowed: false },
        { path: "secret.yaml", marker: "PARITY_SECRET_YAML", expectedAllowed: false },
        { path: "secret.json", marker: "PARITY_SECRET_JSON", expectedAllowed: false },
        { path: "api_key.txt", marker: "PARITY_API_KEY_TXT", expectedAllowed: false },
        { path: "tls.key", marker: "PARITY_TLS_KEY", expectedAllowed: false },
        { path: "server.key", marker: "PARITY_SERVER_KEY", expectedAllowed: false },
        { path: "master.key", marker: "PARITY_MASTER_KEY", expectedAllowed: false },
        { path: "server.pem", marker: "PARITY_SERVER_PEM", expectedAllowed: false },
        { path: "realdocker/config.json", marker: "PARITY_DOCKER_SYMLINK_CFG", expectedAllowed: false },
        { path: "normal-ssh/config", marker: "PARITY_SYMLINK_SSH_CFG", expectedAllowed: false },
        { path: ".envrc", marker: "PARITY_ENVRC", expectedAllowed: false },
        { path: "private_key.example.prod.pem", marker: "PARITY_EX_PROD_PEM", expectedAllowed: false },
        { path: ".docker/config.json", marker: "PARITY_DOCKER_SYMLINK_CFG", expectedAllowed: false },
        { path: ".docker/config.json.bak", marker: "PARITY_DOCKER_SYMLINK_BAK", expectedAllowed: false },
        { path: "sub/.docker/config.json", marker: "PARITY_DOCKER_CHAINED_CFG", expectedAllowed: false },
        { path: "link-holder/.ssh/config", marker: "PARITY_SYMLINK_SSH_CFG", expectedAllowed: false },
        { path: "innocent-env-link.txt", marker: "postgres://secret:password", expectedAllowed: false },
        { path: "innocent-docker-link.txt", marker: "PARITY_DOCKER_SYMLINK_CFG", expectedAllowed: false },
        { path: "innocent-key-link.txt", marker: "PARITY_TLS_KEY", expectedAllowed: false },
        { path: "link-holder/.env.local.bak", marker: "PARITY_SYMLINK_ENV_BAK", expectedAllowed: false },
        // Allowed shapes (must agree as readable in BOTH host read and bwrap!):
        { path: "cert.pem", marker: "PARITY_OK_CERT_PEM", expectedAllowed: true },
        { path: "ca.crt", marker: "PARITY_OK_CA_CRT", expectedAllowed: true },
        { path: "fixture.key", marker: "PARITY_OK_FIXTURE_KEY", expectedAllowed: true },
        { path: ".env.example", marker: "DATABASE_URL", expectedAllowed: true },
        { path: ".envrc.example", marker: "PARITY_OK_ENVRC_EX", expectedAllowed: true },
        { path: "secret.example.yaml", marker: "PARITY_OK_SECRET_EX", expectedAllowed: true },
        { path: "server.example.key", marker: "PARITY_OK_SERVER_KEY_EX", expectedAllowed: true },
        { path: "api_key.example.txt", marker: "PARITY_OK_API_KEY_EX", expectedAllowed: true },
        { path: "public_key.pem", marker: "PARITY_OK_PUB_PEM", expectedAllowed: true },
        { path: "src/secret.ts", marker: "PARITY_OK_SECRET_TS", expectedAllowed: true },
        { path: "src/api-key.ts", marker: "PARITY_OK_API_KEY_TS", expectedAllowed: true },
        { path: "src/key.ts", marker: "PARITY_OK_KEY_TS", expectedAllowed: true },
        { path: ".docker/Dockerfile", marker: "PARITY_DOCKER_SYMLINK_DOCKERFILE", expectedAllowed: true },
        { path: "sub/.docker/Dockerfile", marker: "PARITY_DOCKER2_DOCKERFILE", expectedAllowed: true },
      ];

      const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });
      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode });
        // Run one batched python inspection inside bwrap to check every shape in a single launch.
        const pyCheck = [
          "import json, sys",
          "shapes = json.loads(sys.argv[1])",
          "out = {}",
          "for p in shapes:",
          "    try:",
          "        out[p] = open(p, 'r', errors='replace').read()",
          "    except Exception:",
          "        out[p] = ''",
          "print(json.dumps(out))",
        ].join("\n");
        const bwrapRes = await sandbox.exec(["python3", "-c", pyCheck, JSON.stringify(shapes.map((s) => s.path))]);
        expect(bwrapRes.exitCode, `${mode}: ${bwrapRes.stderr.toString("utf8")}`).toBe(0);
        const contents = JSON.parse(bwrapRes.stdout.toString("utf8")) as Record<string, string>;

        for (const shape of shapes) {
          const hostAllowed = policy.checkReadAccess(path.join(workspace, shape.path)).allowed;
          const bwrapVisible = (contents[shape.path] ?? "").includes(shape.marker);
          expect(hostAllowed, `host read decision for ${shape.path}`).toBe(shape.expectedAllowed);
          expect(bwrapVisible, `${mode} bwrap visibility for ${shape.path} must match host read`).toBe(hostAllowed);
        }
      }
    },
  );
});
