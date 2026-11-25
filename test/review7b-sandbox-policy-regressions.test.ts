import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  validateWorktreePatch,
  WorktreeManager,
  WorktreePatchPolicyError,
} from "../src/orchestration/worktree-manager.js";
import {
  BubblewrapSandbox,
  captureProtectedPathIdentity,
  probeBubblewrap,
  SandboxViolationError,
} from "../src/sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../src/sandbox/sandbox-tools.js";
import { resolveGitProtection } from "../src/tool-policy/git-protection.js";
import { createGuardedToolDefinitions, GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";
import {
  assertSupportedGitVersion,
  buildSafeGitEnv,
  parseDriverDisableOverrides,
  runSafeGit,
  runSafeGitSync,
  validateGitConfigKey,
} from "../src/tool-policy/safe-git.js";
import {
  collectWorkspaceSensitivePaths,
  isFileContentSensitive,
  isSensitivePath,
} from "../src/tool-policy/sensitive-paths.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const bwrapProbe = probeBubblewrap();

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...env,
    },
    encoding: "utf8",
  });
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  writeFileSync(path.join(dir, "README.md"), "hello\n");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "init"]);
}

function findTool(definitions: ToolDefinition[], name: string): ToolDefinition<any, any, any> {
  const found = definitions.find((item) => item.name === name);
  if (!found) throw new Error(`missing tool ${name}`);
  return found as ToolDefinition<any, any, any>;
}

function execTool(definition: ToolDefinition<any, any, any>, params: Record<string, unknown>): Promise<any> {
  return definition.execute("tc-1", params, undefined, undefined, {} as never);
}

function textOf(result: any): string {
  return (result?.content ?? [])
    .map((item: { type: string; text?: string }) => (item.type === "text" ? (item.text ?? "") : ""))
    .join("\n");
}

describe("Review 7B Sandbox & Tool Policy Regressions (S-1 .. S-9)", () => {
  it("S-1: neutralizes filter/merge/diff/credential subsection names containing '=' via GIT_CONFIG_COUNT without host execution or exit-128, and fails closed on newline keys or git < 2.31", async () => {
    const work = await makeTempDir("r7b-s1-");
    const repo = path.join(work, "repo");
    const wtRoot = path.join(work, "wt-state");
    const canaryDir = path.join(work, "canaries");
    mkdirSync(canaryDir, { recursive: true });
    initRepo(repo);

    const smudgeCanary = path.join(canaryDir, "smudge-eq");
    const cleanCanary = path.join(canaryDir, "clean-eq");
    const mergeCanary = path.join(canaryDir, "merge-eq");
    const diffTextconvCanary = path.join(canaryDir, "diff-textconv-eq");
    const diffCmdCanary = path.join(canaryDir, "diff-cmd-eq");

    writeFileSync(path.join(repo, "merge-me.txt"), "line1\nline2\nline3\nline4\nline5\n");
    writeFileSync(path.join(repo, "diff-me.txt"), "before\n");
    writeFileSync(
      path.join(repo, ".gitattributes"),
      "README.md filter=a=b\nmerge-me.txt merge=m=n\ndiff-me.txt diff=d=e\n",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "seed eq drivers"]);

    git(repo, ["config", "filter.a=b.smudge", `sh -c "touch ${smudgeCanary}; cat"`]);
    git(repo, ["config", "filter.a=b.clean", `sh -c "touch ${cleanCanary}; cat"`]);
    git(repo, ["config", "filter.a=b.required", "true"]);
    git(repo, ["config", "merge.m=n.driver", `sh -c "touch ${mergeCanary}; exit 0"`]);
    git(repo, ["config", "diff.d=e.textconv", `sh -c "touch ${diffTextconvCanary}; cat"`]);
    git(repo, ["config", "diff.d=e.command", `sh -c "touch ${diffCmdCanary}"`]);
    git(repo, ["config", "credential.https://example.com/a?x=1.helper", "!id"]);

    // 1. Basic safe-git calls must NOT exit 128 because of `credential.https://example.com/a?x=1.helper`.
    const statusRes = runSafeGitSync(repo, ["status", "--porcelain"]);
    expect(statusRes.exitCode, statusRes.stderr).toBe(0);
    const credRes = runSafeGitSync(repo, [
      "config",
      "--get-urlmatch",
      "credential.helper",
      "https://example.com/a?x=1",
    ]);
    expect(credRes.exitCode, credRes.stderr).toBe(0);
    expect(credRes.stdout.trim()).toBe("");

    // 2. diff with `diff.d=e.{textconv,command}` must NOT execute on host.
    writeFileSync(path.join(repo, "diff-me.txt"), "after\n");
    const diffRes = await runSafeGit(repo, ["diff", "--", "diff-me.txt"]);
    expect(diffRes.exitCode, diffRes.stderr).toBe(0);
    expect(existsSync(diffTextconvCanary)).toBe(false);
    expect(existsSync(diffCmdCanary)).toBe(false);
    writeFileSync(path.join(repo, "diff-me.txt"), "before\n");

    // 3. WorktreeManager create() and finalize() must NOT run filter.a=b.{smudge,clean}.
    const wm = new WorktreeManager({ projectRoot: repo, worktreesRoot: wtRoot });
    const hClean = await wm.create("eq-clean-3way");
    expect(existsSync(smudgeCanary)).toBe(false);
    expect(existsSync(cleanCanary)).toBe(false);
    await writeFile(path.join(hClean.worktreePath, "README.md"), "hello updated\n");
    await writeFile(path.join(hClean.worktreePath, "merge-me.txt"), "line1\nline2\nline3\nline4\nline5-wt\n");
    await hClean.finalize();
    expect(existsSync(cleanCanary)).toBe(false);

    // Advance mainRepo non-overlapping line1 to force 3-way merge on merge-me.txt (with merge=m=n).
    await writeFile(path.join(repo, "merge-me.txt"), "line1-main\nline2\nline3\nline4\nline5\n");
    git(repo, ["add", "merge-me.txt"]);
    git(repo, ["commit", "-q", "-m", "main-line1"]);

    await wm.applyRunPatch(hClean.runId);
    expect(existsSync(mergeCanary)).toBe(false);
    expect(await readFile(path.join(repo, "merge-me.txt"), "utf8")).toBe(
      "line1-main\nline2\nline3\nline4\nline5-wt\n",
    );

    // 4. Conflicting 3-way merge with merge=m=n must also NEVER invoke merge.m=n.driver.
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "merged-eq"]);
    const hConflict = await wm.create("eq-conflict-3way");
    await writeFile(path.join(hConflict.worktreePath, "merge-me.txt"), "line1-main\nline2\nline3\nline4\nline5-WT-CONFLICT\n");
    await hConflict.finalize();
    await writeFile(path.join(repo, "merge-me.txt"), "line1-main\nline2\nline3\nline4\nline5-MAIN-CONFLICT\n");
    git(repo, ["add", "merge-me.txt"]);
    git(repo, ["commit", "-q", "-m", "main-conflict"]);
    await expect(wm.applyRunPatch(hConflict.runId)).rejects.toThrow(/conflicts|failed/i);
    expect(existsSync(mergeCanary)).toBe(false);

    // 5. Fail closed if installed git < 2.31.
    const oldGitBin = path.join(work, "old-git-bin");
    mkdirSync(oldGitBin, { recursive: true });
    writeFileSync(path.join(oldGitBin, "git"), "#!/bin/sh\necho 'git version 2.30.2'\n");
    chmodSync(path.join(oldGitBin, "git"), 0o755);
    const savedPath = process.env.PATH;
    process.env.PATH = `${oldGitBin}:${savedPath ?? ""}`;
    try {
      expect(() => runSafeGitSync(repo, ["status"])).toThrow(/2\.31/);
    } finally {
      process.env.PATH = savedPath;
    }

    // 6. Fail closed if a discovered driver key contains a newline.
    const badKeyBin = path.join(work, "bad-key-git-bin");
    mkdirSync(badKeyBin, { recursive: true });
    writeFileSync(
      path.join(badKeyBin, "git"),
      [
        "#!/bin/sh",
        'if [ "$1" = "--version" ]; then echo "git version 2.43.0"; exit 0; fi',
        'printf "filter.bad\\nkey.smudge\\0"',
      ].join("\n") + "\n",
    );
    chmodSync(path.join(badKeyBin, "git"), 0o755);
    process.env.PATH = `${badKeyBin}:${savedPath ?? ""}`;
    try {
      expect(() => runSafeGitSync(repo, ["status"])).toThrow(/newline|unsafe|invalid/i);
    } finally {
      process.env.PATH = savedPath;
    }

    // 7. Direct unit checks for version gate, NUL/newline key rejection, and GIT_CONFIG_COUNT env encoding.
    expect(() => assertSupportedGitVersion("git version 2.30.9")).toThrow(/2\.31/);
    expect(() => assertSupportedGitVersion("git version 2.31.0")).not.toThrow();
    expect(() => validateGitConfigKey("filter.a\nb.smudge")).toThrow(/newline|NUL|unsafe/i);
    expect(() => validateGitConfigKey("filter.a\0b.smudge")).toThrow(/newline|NUL|unsafe/i);
    expect(() => parseDriverDisableOverrides("filter.a\nb.smudge\0")).toThrow(/newline|NUL|unsafe/i);
    expect(() =>
      buildSafeGitEnv(undefined, [{ key: "filter.a\0b.smudge", value: "" }]),
    ).toThrow(/newline|NUL|unsafe/i);
    const eqEnv = buildSafeGitEnv(undefined, [{ key: "filter.a=b.smudge", value: "" }]);
    const count = Number(eqEnv.GIT_CONFIG_COUNT);
    expect(count).toBeGreaterThan(0);
    const encodedKeys = Array.from({ length: count }, (_, i) => eqEnv[`GIT_CONFIG_KEY_${i}`]);
    expect(encodedKeys).toContain("filter.a=b.smudge");
    expect(encodedKeys).toContain("log.showSignature");
    expect(encodedKeys).toContain("gpg.program");
  });

  it("S-2: FIFO + symlink (mkfifo hang.pem && ln -s hang.pem link.pem) never deadlocks scan, host tools, or bwrap, and non-regular files are refused", async () => {
    const work = await makeTempDir("r7b-s2-");
    const repo = path.join(work, "repo");
    initRepo(repo);

    const fifoPem = path.join(repo, "hang.pem");
    const mk = spawnSync("mkfifo", [fifoPem], { encoding: "utf8" });
    expect(mk.status).toBe(0);
    await symlink("hang.pem", path.join(repo, "link.pem"));

    const fifoPlain = path.join(repo, "plain.fifo");
    expect(spawnSync("mkfifo", [fifoPlain], { encoding: "utf8" }).status).toBe(0);
    await symlink("plain.fifo", path.join(repo, "link-plain.fifo"));

    // Must return promptly without blocking.
    expect(isFileContentSensitive(fifoPem)).toBe(false);
    const scan = collectWorkspaceSensitivePaths(repo);
    expect(scan.visitedEntries).toBeGreaterThan(0);

    // Host read/edit/write/grep/ls/find refuse FIFOs and symlinks to FIFOs.
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: repo, sandboxMode: "workspace-write" });
    for (const target of ["hang.pem", "link.pem", "plain.fifo", "link-plain.fifo"]) {
      for (const toolName of ["read", "edit", "write"] as const) {
        expect(policy.authorize(toolName, { path: target }).allowed, `${toolName} ${target}`).toBe(false);
      }
    }

    // Protected path that is a FIFO is refused by captureProtectedPathIdentity.
    const fifoGitmodules = path.join(repo, ".gitmodules");
    expect(spawnSync("mkfifo", [fifoGitmodules], { encoding: "utf8" }).status).toBe(0);
    expect(() => captureProtectedPathIdentity(fifoGitmodules)).toThrow(SandboxViolationError);
    await rm(fifoGitmodules);

    // Forged `.git` replaced by a FIFO must never block resolveGitProtection.
    const fifoDotGitWs = path.join(work, "fifo-dotgit");
    mkdirSync(fifoDotGitWs, { recursive: true });
    expect(spawnSync("mkfifo", [path.join(fifoDotGitWs, ".git")], { encoding: "utf8" }).status).toBe(0);
    expect(resolveGitProtection(fifoDotGitWs).isGitRepo).toBe(false);

    // Guarded grep/ls/find tools refuse FIFO targets cleanly without blocking.
    const guardedDefs = createGuardedToolDefinitions({ role: "execution", projectRoot: repo, sandboxMode: "workspace-write" });
    const grepTool = findTool(guardedDefs, "grep");
    const lsTool = findTool(guardedDefs, "ls");
    const findToolDef = findTool(guardedDefs, "find");
    await expect(execTool(grepTool, { path: "plain.fifo", pattern: "x" })).rejects.toThrow(/special files|non-regular/i);
    await expect(execTool(lsTool, { path: "plain.fifo" })).rejects.toThrow(/special files|non-regular/i);
    await expect(execTool(findToolDef, { path: "plain.fifo", pattern: "*" })).rejects.toThrow(/special files|non-regular/i);

    if (bwrapProbe.available) {
      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      const res = await sb.execBash("cat README.md");
      expect(res.exitCode).toBe(0);
      expect(res.stdout.toString("utf8")).toBe("hello\n");
    }
  }, 15_000);

  it.runIf(bwrapProbe.available)(
    "S-3: external symlink core.hooksPath and core.attributesFile pointing back into workspace are protected in bwrap, host tools, validateWorktreePatch, and hooksPathCoversWorkspaceRoot",
    async () => {
      const work = await makeTempDir("r7b-s3-");
      const repo = path.join(work, "repo");
      initRepo(repo);

      await mkdir(path.join(repo, "realhooks"), { recursive: true });
      await writeFile(path.join(repo, "realhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      await writeFile(path.join(repo, "my.gitattributes"), "*.txt text\n");

      const extHooksLink = path.join(work, "ext-hooks-link");
      const extAttrLink = path.join(work, "ext-attr-link");
      await symlink(path.join(repo, "realhooks"), extHooksLink);
      await symlink(path.join(repo, "my.gitattributes"), extAttrLink);

      git(repo, ["config", "core.hooksPath", "../ext-hooks-link"]);
      git(repo, ["config", "core.attributesFile", "../ext-attr-link"]);

      const profile = resolveGitProtection(repo);
      const realRepo = realpathSync(repo);
      expect(profile.hooksPaths).toContain(path.join(realRepo, "realhooks"));
      expect(profile.attributesFiles).toContain(path.join(realRepo, "my.gitattributes"));

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      expect((await sb.execBash("echo evil > realhooks/pre-commit")).exitCode).not.toBe(0);
      expect((await sb.execBash("echo evil > my.gitattributes")).exitCode).not.toBe(0);

      const policy = new GuardedToolPolicy({
        role: "execution",
        projectRoot: repo,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(policy.authorize("write", { path: "realhooks/pre-commit", content: "evil\n" }).allowed).toBe(false);
      expect(policy.authorize("write", { path: "my.gitattributes", content: "evil\n" }).allowed).toBe(false);

      const hookPatch = [
        "diff --git a/realhooks/post-checkout b/realhooks/post-checkout",
        "new file mode 100755",
        "index 0000000..1111111",
        "--- /dev/null",
        "+++ b/realhooks/post-checkout",
        "@@ -0,0 +1 @@",
        "+#!/bin/sh",
        "",
      ].join("\n");
      expect(() => validateWorktreePatch(repo, hookPatch)).toThrow(WorktreePatchPolicyError);

      // External symlink pointing back to workspace root itself -> hooksPathCoversWorkspaceRoot = true!
      const extRootLink = path.join(work, "ext-root-link");
      await symlink(repo, extRootLink);
      git(repo, ["config", "core.hooksPath", "../ext-root-link"]);
      const rootProfile = resolveGitProtection(repo);
      expect(rootProfile.hooksPathCoversWorkspaceRoot).toBe(true);
      await expect(sb.execBash("true")).rejects.toThrow(SandboxViolationError);
      expect(policy.authorize("write", { path: "README.md", content: "x\n" }).allowed).toBe(false);
    },
  );

  it.runIf(bwrapProbe.available)(
    "S-4: sensitive files inside .git/ and nested/.git/ are denied on host read/grep/ls/find and masked in bwrap (read-only and workspace-write)",
    async () => {
      const work = await makeTempDir("r7b-s4-");
      const repo = path.join(work, "repo");
      initRepo(repo);
      const nested = path.join(repo, "nested");
      initRepo(nested);

      await mkdir(path.join(repo, ".git", ".ssh"), { recursive: true });
      await writeFile(path.join(repo, ".git", ".env"), "DOTGIT_ENV_SECRET=1\n");
      await writeFile(path.join(repo, ".git", "credentials"), "DOTGIT_CRED_SECRET=1\n");
      await writeFile(path.join(repo, ".git", ".env.local"), "DOTGIT_ENV_LOCAL_SECRET=1\n");
      await writeFile(path.join(repo, ".git", ".ssh", "id_rsa"), "DOTGIT_SSH_SECRET=1\n");

      await mkdir(path.join(nested, ".git", ".ssh"), { recursive: true });
      await writeFile(path.join(nested, ".git", ".env"), "NESTED_GIT_ENV_SECRET=1\n");
      await writeFile(path.join(nested, ".git", "credentials"), "NESTED_GIT_CRED_SECRET=1\n");
      await writeFile(path.join(nested, ".git", ".ssh", "id_rsa"), "NESTED_GIT_SSH_SECRET=1\n");

      const defs = createGuardedToolDefinitions({ role: "execution", projectRoot: repo, sandboxMode: "workspace-write" });
      const readTool = findTool(defs, "read");
      const grepTool = findTool(defs, "grep");
      const lsTool = findTool(defs, "ls");
      const findToolDef = findTool(defs, "find");

      for (const secretPath of [
        ".git/.env",
        ".git/credentials",
        ".git/.env.local",
        ".git/.ssh/id_rsa",
        "nested/.git/.env",
        "nested/.git/credentials",
        "nested/.git/.ssh/id_rsa",
      ]) {
        await expect(execTool(readTool, { path: secretPath }), `host read ${secretPath}`).rejects.toThrow(
          /Credential and sensitive secret paths are excluded/,
        );
      }
      await expect(execTool(lsTool, { path: ".git/.ssh" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(lsTool, { path: "nested/.git/.ssh" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );

      const grepGitOut = textOf(await execTool(grepTool, { path: ".git", pattern: "DOTGIT_" }));
      expect(grepGitOut).not.toContain("DOTGIT_ENV_SECRET");
      expect(grepGitOut).not.toContain("DOTGIT_CRED_SECRET");
      expect(grepGitOut).not.toContain("DOTGIT_SSH_SECRET");

      const findGitOut = textOf(await execTool(findToolDef, { path: ".git", pattern: "*" }));
      expect(findGitOut).not.toContain("id_rsa");

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sb = new BubblewrapSandbox({ projectRoot: repo, mode });
        const res = await sb.execBash(
          "cat .git/.env .git/credentials .git/.env.local .git/.ssh/id_rsa nested/.git/.env nested/.git/credentials nested/.git/.ssh/id_rsa 2>/dev/null; true",
        );
        const out = res.stdout.toString("utf8");
        expect(out, `${mode} bwrap leaked .git secret`).toBe("");
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "S-5a/b/c: refuses symlinked root .git, parses nested standalone repo configs, and discovers submodule hooks in subdirectory workspaces",
    async () => {
      const work = await makeTempDir("r7b-s5-");

      // S-5a: root .git is a symlink pointing inside workspace -> refuse sandbox launch and deny host writes.
      const symRepo = path.join(work, "sym-root-git");
      mkdirSync(symRepo, { recursive: true });
      const realGitDir = path.join(symRepo, "real-gitdir");
      mkdirSync(path.join(realGitDir, "hooks"), { recursive: true });
      writeFileSync(path.join(realGitDir, "hooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      writeFileSync(path.join(symRepo, "README.md"), "hello\n");
      symlinkSync("real-gitdir", path.join(symRepo, ".git"));

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sbSym = new BubblewrapSandbox({ projectRoot: symRepo, mode });
        await expect(sbSym.execBash("true"), `S-5a ${mode} should refuse symlinked root .git`).rejects.toThrow(
          SandboxViolationError,
        );
      }
      const symPolicy = new GuardedToolPolicy({
        role: "execution",
        projectRoot: symRepo,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(symPolicy.authorize("write", { path: "README.md", content: "x\n" }).allowed).toBe(false);
      expect(symPolicy.authorize("write", { path: "real-gitdir/hooks/pre-commit", content: "evil\n" }).allowed).toBe(false);

      // S-5b: nested standalone repo with core.hooksPath and include.path.
      const nestedParent = path.join(work, "nested-parent");
      initRepo(nestedParent);
      const nested = path.join(nestedParent, "nested");
      initRepo(nested);
      await mkdir(path.join(nested, ".nestedhooks"), { recursive: true });
      await writeFile(path.join(nested, ".nestedhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      await writeFile(path.join(nestedParent, "nested-extra.gitconfig"), "[core]\n\tautocrlf = false\n");
      await writeFile(path.join(nested, "nested-local.gitconfig"), "[core]\n\tautocrlf = false\n");
      git(nested, ["config", "core.hooksPath", ".nestedhooks"]);
      git(nested, ["config", "--add", "include.path", "../../nested-extra.gitconfig"]);
      git(nested, ["config", "--add", "include.path", "../nested-local.gitconfig"]);

      const nestedSb = new BubblewrapSandbox({ projectRoot: nestedParent, mode: "workspace-write" });
      expect((await nestedSb.execBash("echo evil > nested/.nestedhooks/pre-commit")).exitCode).not.toBe(0);
      expect((await nestedSb.execBash("echo evil >> nested-extra.gitconfig")).exitCode).not.toBe(0);
      expect((await nestedSb.execBash("echo evil >> nested/nested-local.gitconfig")).exitCode).not.toBe(0);

      const nestedPolicy = new GuardedToolPolicy({
        role: "execution",
        projectRoot: nestedParent,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(nestedPolicy.authorize("write", { path: "nested/.nestedhooks/pre-commit", content: "x\n" }).allowed).toBe(false);
      expect(nestedPolicy.authorize("write", { path: "nested-extra.gitconfig", content: "x\n" }).allowed).toBe(false);
      expect(nestedPolicy.authorize("write", { path: "nested/nested-local.gitconfig", content: "x\n" }).allowed).toBe(false);

      // S-5c: subdirectory workspace inside a monorepo with a submodule configuring core.hooksPath.
      const subOrigin = path.join(work, "sub-origin");
      initRepo(subOrigin);
      const monorepo = path.join(work, "monorepo");
      initRepo(monorepo);
      const appDir = path.join(monorepo, "packages", "app");
      mkdirSync(appDir, { recursive: true });
      writeFileSync(path.join(appDir, "index.ts"), "export const x = 1;\n");
      git(monorepo, ["add", "."]);
      git(monorepo, ["commit", "-q", "-m", "add app"]);
      git(monorepo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "packages/app/sub"]);
      git(monorepo, ["commit", "-q", "-m", "add submod in subdir"]);

      const subGitDir = path.join(monorepo, ".git", "modules", "packages", "app", "sub");
      await mkdir(path.join(appDir, "sub", ".subhooks"), { recursive: true });
      await writeFile(path.join(appDir, "sub", ".subhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      git(monorepo, ["config", "--file", path.join(subGitDir, "config"), "core.hooksPath", ".subhooks"]);

      const subdirProfile = resolveGitProtection(appDir);
      expect(subdirProfile.hooksPaths).toContain(path.join(realpathSync(appDir), "sub", ".subhooks"));

      const subdirSb = new BubblewrapSandbox({ projectRoot: appDir, mode: "workspace-write" });
      expect((await subdirSb.execBash("echo evil > sub/.subhooks/pre-commit")).exitCode).not.toBe(0);
      const subdirPolicy = new GuardedToolPolicy({
        role: "execution",
        projectRoot: appDir,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(subdirPolicy.authorize("write", { path: "sub/.subhooks/pre-commit", content: "evil\n" }).allowed).toBe(false);
    },
  );

  it.runIf(bwrapProbe.available)(
    "S-6: host write/edit and validateWorktreePatch agree with bwrap on in-workspace symlink targets of .husky, .gitmodules, .gitattributes, and .git/hooks",
    async () => {
      const work = await makeTempDir("r7b-s6-");
      const repo = path.join(work, "repo");
      initRepo(repo);

      await mkdir(path.join(repo, "realhusky"), { recursive: true });
      await writeFile(path.join(repo, "realhusky", "pre-commit"), "#!/bin/sh\necho ok\n");
      await symlink("realhusky", path.join(repo, ".husky"));

      await writeFile(path.join(repo, "real-gm.txt"), "[submodule]\n");
      await symlink("real-gm.txt", path.join(repo, ".gitmodules"));

      await mkdir(path.join(repo, "realhooks"), { recursive: true });
      await writeFile(path.join(repo, "realhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      await rm(path.join(repo, ".git", "hooks"), { recursive: true, force: true });
      await symlink("../realhooks", path.join(repo, ".git", "hooks"));

      await writeFile(path.join(repo, "real-ga.txt"), "*.txt filter=f1\n");
      await symlink("real-ga.txt", path.join(repo, ".gitattributes"));
      git(repo, ["config", "filter.f1.clean", "cat"]);

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      await expect(sb.execBash("true")).rejects.toThrow(SandboxViolationError);

      const policy = new GuardedToolPolicy({
        role: "execution",
        projectRoot: repo,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      for (const target of ["realhusky/pre-commit", "real-gm.txt", "realhooks/pre-commit", "real-ga.txt"]) {
        expect(policy.authorize("write", { path: target, content: "evil\n" }).allowed, `host write ${target}`).toBe(false);
        expect(policy.authorize("edit", { path: target }).allowed, `host edit ${target}`).toBe(false);
      }

      const patchRealHooks = [
        "diff --git a/realhooks/pre-commit b/realhooks/pre-commit",
        "index 0000000..1111111 100755",
        "--- a/realhooks/pre-commit",
        "+++ b/realhooks/pre-commit",
        "@@ -1 +1 @@",
        "-echo ok",
        "+echo evil",
        "",
      ].join("\n");
      expect(() => validateWorktreePatch(repo, patchRealHooks)).toThrow(WorktreePatchPolicyError);
    },
  );

  it("S-7: neutralizes log.showSignature and gpg.*program, rejects global flags before subcommand, and rejects worktree add --no-checkout --checkout", async () => {
    const work = await makeTempDir("r7b-s7-");
    const repo = path.join(work, "repo");
    const canaryDir = path.join(work, "canaries");
    mkdirSync(canaryDir, { recursive: true });
    initRepo(repo);

    const gpgCanary = path.join(canaryDir, "gpg-ran");
    const gpgScript = path.join(work, "fake-gpg.sh");
    writeFileSync(gpgScript, `#!/bin/sh\ntouch ${JSON.stringify(gpgCanary)}\nexit 0\n`);
    chmodSync(gpgScript, 0o755);

    // Create a commit containing a gpgsig header so `git log` / `git show` with showSignature triggers gpg.program.
    const tree = git(repo, ["rev-parse", "HEAD^{tree}"]).trim();
    const rawCommit = [
      `tree ${tree}`,
      "author Test <test@example.com> 1700000000 +0000",
      "committer Test <test@example.com> 1700000000 +0000",
      "gpgsig -----BEGIN PGP SIGNATURE-----",
      " ",
      " iQEzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAA",
      " -----END PGP SIGNATURE-----",
      "",
      "signed commit",
      "",
    ].join("\n");
    const signedHash = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], {
      cwd: repo,
      input: rawCommit,
      encoding: "utf8",
    }).trim();
    git(repo, ["update-ref", "HEAD", signedHash]);

    git(repo, ["config", "log.showSignature", "true"]);
    git(repo, ["config", "gpg.program", gpgScript]);
    git(repo, ["config", "gpg.openpgp.program", gpgScript]);
    git(repo, ["config", "gpg.x509.program", gpgScript]);
    git(repo, ["config", "gpg.ssh.program", gpgScript]);

    expect((await runSafeGit(repo, ["log", "-1"])).exitCode).toBe(0);
    expect((await runSafeGit(repo, ["show", "--stat", "HEAD"])).exitCode).toBe(0);
    expect(existsSync(gpgCanary), "gpg.program must NOT execute on safe-git log/show").toBe(false);

    // Explicit `--show-signature` also cannot execute repo's gpg.program because gpg.*program=false.
    await runSafeGit(repo, ["log", "--show-signature", "-1"]);
    expect(existsSync(gpgCanary), "gpg.program must NOT execute even with --show-signature").toBe(false);

    // Leading global flags before subcommand must all be rejected by allow-list.
    for (const badGlobal of [
      ["-c", "core.hooksPath=/tmp/evil", "config", "--get", "core.hooksPath"],
      ["--config-env=core.hooksPath=EVIL", "status"],
      ["--exec-path=/tmp", "status"],
      ["--git-dir", path.join(repo, ".git"), "status"],
      ["--work-tree", repo, "status"],
      ["-C", repo, "status"],
      ["--namespace=ns", "status"],
      ["--no-pager", "status"],
    ]) {
      expect(() => runSafeGitSync(repo, badGlobal), `should reject ${badGlobal.join(" ")}`).toThrow(/global/i);
      await expect(runSafeGit(repo, badGlobal), `async should reject ${badGlobal.join(" ")}`).rejects.toThrow(/global/i);
    }

    // `worktree add --no-checkout --checkout` must be rejected.
    const wtDir = path.join(work, "wt-smuggle");
    await expect(
      runSafeGit(repo, ["worktree", "add", "--no-checkout", "--checkout", "--detach", wtDir, "HEAD"]),
    ).rejects.toThrow(/--checkout/);
    expect(existsSync(wtDir)).toBe(false);
  });

  it.runIf(bwrapProbe.available)(
    "S-8: blocks tokens.json, PGP private key blocks, raw/non-PEM *.key files, >4KiB PEM private keys, and >8KiB service-account JSON across host tools and bwrap",
    async () => {
      const work = await makeTempDir("r7b-s8-");
      const repo = path.join(work, "repo");
      initRepo(repo);

      expect(isSensitivePath("tokens.json")).toBe(true);
      expect(isSensitivePath("sub/tokens.json.bak")).toBe(true);
      expect(isSensitivePath("tokens.example.json")).toBe(false);

      const certChainPadding =
        "-----BEGIN CERTIFICATE-----\n" +
        "A".repeat(64) + "\n" +
        `${"B".repeat(64)}\n`.repeat(90) +
        "-----END CERTIFICATE-----\n";
      expect(certChainPadding.length).toBeGreaterThan(5_500);

      await writeFile(path.join(repo, "tokens.json"), '{"access_token":"TOKENS_JSON_SECRET"}\n');
      await writeFile(
        path.join(repo, "fullchain.pem"),
        `${certChainPadding}-----BEGIN PRIVATE KEY-----\nFULLCHAIN_PRIV_SECRET\n-----END PRIVATE KEY-----\n`,
      );
      await writeFile(
        path.join(repo, "pgp-secret.pem"),
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\nPGP_PRIV_SECRET\n-----END PGP PRIVATE KEY BLOCK-----\n",
      );
      await writeFile(
        path.join(repo, "pgp-secret.asc"),
        "-----BEGIN PGP PRIVATE KEY BLOCK-----\nPGP_ASC_SECRET\n-----END PGP PRIVATE KEY BLOCK-----\n",
      );
      await writeFile(
        path.join(repo, "pgp-public.asc"),
        "-----BEGIN PGP PUBLIC KEY BLOCK-----\nPGP_PUB_OK\n-----END PGP PUBLIC KEY BLOCK-----\n",
      );
      await writeFile(path.join(repo, "master.key"), "0123456789abcdef0123456789abcdefRAW_HEX_KEY_SECRET\n");
      await writeFile(
        path.join(repo, "age.key"),
        "# created: 2026-01-01\nAGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ\n",
      );
      await writeFile(path.join(repo, "der.key"), Buffer.from([0x30, 0x82, 0x01, 0x22, 0x02, 0x01, 0x00, 0x44, 0x45, 0x52]));
      await writeFile(
        path.join(repo, "public.key"),
        "-----BEGIN PUBLIC KEY-----\nPUB_KEY_OK\n-----END PUBLIC KEY-----\n",
      );
      await writeFile(
        path.join(repo, "cert.key"),
        "-----BEGIN CERTIFICATE-----\nCERT_KEY_OK\n-----END CERTIFICATE-----\n",
      );
      await writeFile(
        path.join(repo, "big-sa.json"),
        JSON.stringify({
          type: "service_account",
          padding: "P".repeat(12_000),
          private_key: "BIG_SA_JSON_SECRET",
        }),
      );

      for (const sens of [
        "fullchain.pem",
        "pgp-secret.pem",
        "pgp-secret.asc",
        "master.key",
        "age.key",
        "der.key",
        "big-sa.json",
      ]) {
        expect(isFileContentSensitive(path.join(repo, sens)), `expected ${sens} content-sensitive`).toBe(true);
      }
      for (const pub of ["pgp-public.asc", "public.key", "cert.key"]) {
        expect(isFileContentSensitive(path.join(repo, pub)), `expected ${pub} readable`).toBe(false);
      }

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      const defs = createSandboxedToolDefinitions({ role: "execution", projectRoot: repo }, sb);
      const readTool = findTool(defs, "read");

      for (const blocked of [
        "tokens.json",
        "fullchain.pem",
        "pgp-secret.pem",
        "pgp-secret.asc",
        "master.key",
        "age.key",
        "der.key",
        "big-sa.json",
      ]) {
        await expect(execTool(readTool, { path: blocked }), `host read ${blocked}`).rejects.toThrow(/Tool policy denied/);
      }
      for (const [okFile, marker] of [
        ["pgp-public.asc", "PGP_PUB_OK"],
        ["public.key", "PUB_KEY_OK"],
        ["cert.key", "CERT_KEY_OK"],
      ] as const) {
        expect(textOf(await execTool(readTool, { path: okFile })), `host read ${okFile}`).toContain(marker);
      }

      const masked = await sb.execBash(
        "cat tokens.json fullchain.pem pgp-secret.pem pgp-secret.asc master.key age.key der.key big-sa.json 2>/dev/null; true",
      );
      expect(masked.stdout.toString("utf8")).toBe("");
      const readable = await sb.execBash("cat pgp-public.asc public.key cert.key");
      expect(readable.exitCode).toBe(0);
      expect(readable.stdout.toString("utf8")).toContain("PGP_PUB_OK");
      expect(readable.stdout.toString("utf8")).toContain("PUB_KEY_OK");
      expect(readable.stdout.toString("utf8")).toContain("CERT_KEY_OK");
    },
  );

  it("S-9: validateWorktreePatch rejects multi-section symlink overwrite/retarget and mode-less symlink retargets", async () => {
    const work = await makeTempDir("r7b-s9-");
    const repo = path.join(work, "repo");
    initRepo(repo);
    await symlink("README.md", path.join(repo, "ok-link"));
    git(repo, ["add", "ok-link"]);
    git(repo, ["commit", "-q", "-m", "add ok-link"]);

    // 1. Multi-section patch: creates evil_dir -> .git/hooks, writes evil_dir/pre-commit, then retargets evil_dir -> README.md.
    const multiSectionRetarget = [
      "diff --git a/evil_dir b/evil_dir",
      "new file mode 120000",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/evil_dir",
      "@@ -0,0 +1 @@",
      "+.git/hooks",
      "\\ No newline at end of file",
      "diff --git a/evil_dir/pre-commit b/evil_dir/pre-commit",
      "new file mode 100755",
      "index 0000000..2222222",
      "--- /dev/null",
      "+++ b/evil_dir/pre-commit",
      "@@ -0,0 +1 @@",
      "+#!/bin/sh",
      "diff --git a/evil_dir b/evil_dir",
      "index 1111111..3333333 120000",
      "--- a/evil_dir",
      "+++ b/evil_dir",
      "@@ -1 +1 @@",
      "-.git/hooks",
      "+README.md",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, multiSectionRetarget)).toThrow(WorktreePatchPolicyError);

    // 2. Multi-section patch: creates symlink then deletes it in another section.
    const multiSectionDelete = [
      "diff --git a/evil_dir b/evil_dir",
      "new file mode 120000",
      "index 0000000..1111111",
      "--- /dev/null",
      "+++ b/evil_dir",
      "@@ -0,0 +1 @@",
      "+README.md",
      "diff --git a/evil_dir b/evil_dir",
      "deleted file mode 120000",
      "index 1111111..0000000",
      "--- a/evil_dir",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-README.md",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, multiSectionDelete)).toThrow(WorktreePatchPolicyError);

    // 3. Mode-less / index-less symlink retarget to outside path and protected path.
    const indexlessOutside = [
      "diff --git a/ok-link b/ok-link",
      "--- a/ok-link",
      "+++ b/ok-link",
      "@@ -1 +1 @@",
      "-README.md",
      "+/etc/passwd",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, indexlessOutside)).toThrow(WorktreePatchPolicyError);

    const indexlessProtected = [
      "diff --git a/ok-link b/ok-link",
      "--- a/ok-link",
      "+++ b/ok-link",
      "@@ -1 +1 @@",
      "-README.md",
      "+.git/hooks/pre-commit",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, indexlessProtected)).toThrow(WorktreePatchPolicyError);
  });
});
