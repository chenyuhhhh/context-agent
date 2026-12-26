import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRunMeasurement } from "../src/agent-runtime/local-measurement.js";
import { createLocalEvidenceVerifier } from "../src/agent-runtime/run-manager.js";
import {
  validateWorktreePatch,
  WorktreeManager,
  WorktreePatchPolicyError,
} from "../src/orchestration/worktree-manager.js";
import { BubblewrapSandbox, probeBubblewrap, SandboxViolationError } from "../src/sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../src/sandbox/sandbox-tools.js";
import { resolveGitProtection } from "../src/tool-policy/git-protection.js";
import { createGuardedGrepToolDefinition } from "../src/tool-policy/guarded-grep.js";
import { applyToolPolicy, createGuardedToolDefinitions, GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";
import {
  ALLOWED_INHERITED_GIT_ENV_VARS,
  ALLOWED_SAFE_GIT_SUBCOMMANDS,
  buildSafeGitEnv,
  ensureDiffSafeFlags,
  runSafeGit,
  runSafeGitSync,
} from "../src/tool-policy/safe-git.js";
import {
  DEFAULT_SENSITIVE_HOME_DIRS,
  DEFAULT_SENSITIVE_HOME_FILES,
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

describe("Review 6b Part 1 regressions (D1–D7)", () => {
  it("D1: WorktreeManager.create neutralizes relative includeIf gitdir:worktrees/ and worktree-scoped smudge filters via --no-checkout + worktree-context checkout", async () => {
    const work = await makeTempDir("r6b-d1-wt-");
    const repo = path.join(work, "repo");
    const wtRoot = path.join(work, "wt-state");
    initRepo(repo);

    writeFileSync(path.join(repo, ".gitattributes"), "README.md filter=relflt\n");
    git(repo, ["add", ".gitattributes"]);
    git(repo, ["commit", "-q", "-m", "add filter attr"]);

    // Purely relative gitdir conditional include (matches <repo>/.git/worktrees/<runId>, not <repo>/.git)
    // plus absolute worktree gitdir pattern.
    writeFileSync(
      path.join(repo, ".wt-rel.gitconfig"),
      '[filter "relflt"]\n\tsmudge = /bin/false\n\tclean = /bin/false\n\trequired = true\n',
    );
    git(repo, ["config", "includeIf.gitdir:worktrees/.path", "../.wt-rel.gitconfig"]);
    git(repo, ["config", `includeIf.gitdir:${path.join(realpathSync(repo), ".git", "worktrees")}/.path`, "../.wt-rel.gitconfig"]);

    const wm = new WorktreeManager({ projectRoot: repo, worktreesRoot: wtRoot });
    const handle = await wm.create("run1");
    try {
      expect(await readFile(path.join(handle.worktreePath, "README.md"), "utf8")).toBe("hello\n");

      // Verify worktree cwd inspects driver config in the target worktree context, and `-C` global option is rejected (S-7).
      await writeFile(path.join(handle.worktreePath, "README.md"), "edited\n");
      const wtDiff = await runSafeGit(handle.worktreePath, ["diff", "--", "README.md"]);
      expect(wtDiff.exitCode).toBe(0);
      expect(wtDiff.stdout).toContain("+edited");
      await expect(
        runSafeGit(repo, ["-C", handle.worktreePath, "diff", "--", "README.md"]),
      ).rejects.toThrow(/disallowed global git option/i);
    } finally {
      await handle.cleanup();
    }

    // safe-git itself must refuse `git worktree add` without `--no-checkout`.
    await expect(
      runSafeGit(repo, ["worktree", "add", "--detach", path.join(work, "direct-wt"), "HEAD"]),
    ).rejects.toThrow(/--no-checkout/);
  });

  it("D1: safe-git strips inherited GIT_* env vars, isolates system/global config, neutralizes attributesFile/alternateRefsCommand/gitProxy/URL credential helpers, refuses network subcommands, and places diff safe flags after subcommand anywhere in argv", async () => {
    const work = await makeTempDir("r6b-d1-env-");
    const repo = path.join(work, "repo");
    const otherRepo = path.join(work, "other");
    initRepo(repo);
    initRepo(otherRepo);

    git(otherRepo, ["config", "safe.otheronly", "from_other_gitdir"]);
    const fakeGlobalCfg = path.join(work, "fake-global.gitconfig");
    writeFileSync(fakeGlobalCfg, "[safe]\n\ttestkey = injected_via_global_env\n");

    const saved = {
      GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
      GIT_DIR: process.env.GIT_DIR,
      GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
      GIT_PROXY_COMMAND: process.env.GIT_PROXY_COMMAND,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
    };
    process.env.GIT_CONFIG_GLOBAL = fakeGlobalCfg;
    process.env.GIT_DIR = path.join(otherRepo, ".git");
    process.env.GIT_EXEC_PATH = "/nonexistent-exec-path";
    process.env.GIT_PROXY_COMMAND = "/bin/false";
    process.env.GIT_WORK_TREE = otherRepo;

    try {
      expect(ALLOWED_INHERITED_GIT_ENV_VARS.size).toBe(0);
      const builtEnv = buildSafeGitEnv();
      expect(builtEnv.GIT_CONFIG_GLOBAL).toBe("/dev/null");
      expect(builtEnv.GIT_CONFIG_NOSYSTEM).toBe("1");
      expect(builtEnv.GIT_DIR).toBeUndefined();
      expect(builtEnv.GIT_EXEC_PATH).toBeUndefined();
      expect(builtEnv.GIT_PROXY_COMMAND).toBeUndefined();
      expect(builtEnv.GIT_WORK_TREE).toBeUndefined();

      const globalRes = runSafeGitSync(repo, ["config", "--get", "safe.testkey"]);
      expect(globalRes.exitCode).toBe(1);
      expect(globalRes.stdout.trim()).toBe("");

      const dirRes = runSafeGitSync(repo, ["config", "--get", "safe.otheronly"]);
      expect(dirRes.exitCode).toBe(1);
      expect(dirRes.stdout.trim()).toBe("");
    } finally {
      for (const [key, val] of Object.entries(saved)) {
        if (val === undefined) delete process.env[key];
        else process.env[key] = val;
      }
    }

    // Neutralized core.attributesFile, core.alternateRefsCommand, core.gitProxy, URL-scoped credential helper.
    writeFileSync(path.join(repo, ".custom-attrs"), "*.txt filter=myflt diff=mydiff\n");
    git(repo, ["config", "core.attributesFile", path.join(repo, ".custom-attrs")]);
    git(repo, ["config", "core.alternateRefsCommand", "/bin/false"]);
    git(repo, ["config", "core.gitProxy", "/bin/false"]);
    git(repo, ["config", "credential.https://example.com.helper", "!echo leaked"]);

    expect(runSafeGitSync(repo, ["config", "--get", "core.attributesFile"]).stdout.trim()).toBe("/dev/null");
    expect(runSafeGitSync(repo, ["config", "--get", "core.alternateRefsCommand"]).stdout.trim()).toBe("");
    expect(runSafeGitSync(repo, ["config", "--get", "core.gitProxy"]).stdout.trim()).toBe("");
    const urlCredRes = runSafeGitSync(repo, [
      "config",
      "--get-urlmatch",
      "credential.helper",
      "https://example.com",
    ]);
    expect(urlCredRes.stdout.trim()).toBe("");

    // Network-capable and arbitrary subcommands are refused fail-closed.
    for (const bad of [
      ["fetch", "origin"],
      ["pull"],
      ["push"],
      ["clone", "https://example.com/repo.git"],
      ["ls-remote", "origin"],
      ["submodule", "update"],
      ["credential", "fill"],
    ]) {
      expect(() => runSafeGitSync(repo, bad)).toThrow(/disallowed git subcommand/i);
      await expect(runSafeGit(repo, bad)).rejects.toThrow(/disallowed git subcommand/i);
    }
    expect(() => runSafeGitSync(repo, ["--no-pager", "fetch"])).toThrow(/disallowed global git option/i);
    await expect(runSafeGit(repo, ["--no-pager", "fetch"])).rejects.toThrow(/disallowed global git option/i);
    expect(ALLOWED_SAFE_GIT_SUBCOMMANDS.has("fetch")).toBe(false);
    expect(ALLOWED_SAFE_GIT_SUBCOMMANDS.has("diff")).toBe(true);

    // ensureDiffSafeFlags locates diff/show/log after leading global flags.
    expect(ensureDiffSafeFlags(["--no-pager", "-c", "diff.algorithm=patience", "diff", "--", "a.txt"])).toEqual([
      "--no-pager",
      "-c",
      "diff.algorithm=patience",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "a.txt",
    ]);
    expect(ensureDiffSafeFlags(["-C", repo, "show", "HEAD"])).toEqual([
      "-C",
      repo,
      "show",
      "--no-ext-diff",
      "--no-textconv",
      "HEAD",
    ]);
    // Literal filename `--no-ext-diff` after `--` does not suppress adding the option before `--`.
    expect(ensureDiffSafeFlags(["diff", "--", "--no-ext-diff"])).toEqual([
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "--no-ext-diff",
    ]);
  });

  it.runIf(bwrapProbe.available)(
    "D2: every .git entry in workspace (submodule gitfile, nested standalone repo) and submodule relative core.hooksPath are RO in bwrap and write-denied on host",
    async () => {
      const work = await makeTempDir("r6b-d2-submod-");
      const subOrigin = path.join(work, "sub-origin");
      initRepo(subOrigin);
      const repo = path.join(work, "repo-submod");
      initRepo(repo);
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "sub"]);
      git(repo, ["commit", "-q", "-m", "add submod"]);

      // Relative core.hooksPath inside submodule config must resolve against <repo>/sub, NOT <repo>.
      const subGitDir = path.join(repo, ".git", "modules", "sub");
      await mkdir(path.join(repo, "sub", ".subhooks"), { recursive: true });
      await writeFile(path.join(repo, "sub", ".subhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      git(repo, ["config", "--file", path.join(subGitDir, "config"), "core.hooksPath", ".subhooks"]);

      // Nested standalone git repo inside workspace.
      const nested = path.join(repo, "nested");
      initRepo(nested);

      const profile = resolveGitProtection(repo);
      const relHooks = profile.hooksPaths.map((p) => path.relative(realpathSync(repo), p).split(path.sep).join("/"));
      expect(relHooks).toContain("sub/.subhooks");
      expect(relHooks).not.toContain(".subhooks");

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      for (const cmd of [
        "printf 'gitdir: ./alt-gitdir\\n' > sub/.git",
        "mv sub sub_old && mkdir sub && printf 'gitdir: ./alt\\n' > sub/.git",
        "echo '# added' >> nested/.git/config",
        "mv nested nested_old && mkdir -p nested/.git && echo evil > nested/.git/config",
        "echo '# added' >> sub/.subhooks/pre-commit",
      ]) {
        const res = await sb.execBash(cmd);
        expect(res.exitCode, `bwrap should block: ${cmd}`).not.toBe(0);
      }

      // Host GuardedToolPolicy also denies every one of these paths.
      const policy = new GuardedToolPolicy({
        role: "orchestrator",
        projectRoot: repo,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      for (const forbidden of ["sub/.git", "nested/.git/config", "nested/.git/hooks/pre-commit", "sub/.subhooks/pre-commit"]) {
        expect(policy.authorize("write", { path: forbidden, content: "x\n" }).allowed, `host write ${forbidden}`).toBe(false);
        expect(policy.authorize("edit", { path: forbidden }).allowed, `host edit ${forbidden}`).toBe(false);
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "D2: resolveGitProtection follows symlinks on [include]/[includeIf] targets (in-workspace and outside) so bwrap and GuardedToolPolicy agree",
    async () => {
      const work = await makeTempDir("r6b-d2-includeif-");

      // Case 1: in-workspace symlinked includeIf target.
      const repoIn = path.join(work, "repo-in");
      initRepo(repoIn);
      await mkdir(path.join(repoIn, ".condhooks"), { recursive: true });
      await writeFile(path.join(repoIn, ".condhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      await writeFile(path.join(repoIn, "real-cond.gitconfig"), "[core]\n\thooksPath = .condhooks\n");
      await symlink("real-cond.gitconfig", path.join(repoIn, "link-cond.gitconfig"));
      git(repoIn, ["config", "includeIf.onbranch:other.path", path.join(repoIn, "link-cond.gitconfig")]);

      const profIn = resolveGitProtection(repoIn);
      expect(profIn.hooksPaths.map((p) => path.relative(realpathSync(repoIn), p))).toContain(".condhooks");

      const policyIn = new GuardedToolPolicy({
        role: "orchestrator",
        projectRoot: repoIn,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(policyIn.authorize("write", { path: ".condhooks/pre-commit", content: "#!/bin/sh\nid\n" }).allowed).toBe(false);
      const sbIn = new BubblewrapSandbox({ projectRoot: repoIn, mode: "workspace-write" });
      await expect(sbIn.execBash("echo '# mod' >> .condhooks/pre-commit")).rejects.toThrow(SandboxViolationError);

      // Case 2: outside-workspace symlinked includeIf target setting hooksPath inside workspace.
      const outsideRealCfg = path.join(work, "outside-real.gitconfig");
      const outsideLinkCfg = path.join(work, "outside-link.gitconfig");
      await writeFile(outsideRealCfg, "[core]\n\thooksPath = .outsidecondhooks\n");
      await symlink(outsideRealCfg, outsideLinkCfg);

      const repoOut = path.join(work, "repo-out");
      initRepo(repoOut);
      await mkdir(path.join(repoOut, ".outsidecondhooks"), { recursive: true });
      await writeFile(path.join(repoOut, ".outsidecondhooks", "pre-commit"), "#!/bin/sh\necho ok\n");
      git(repoOut, ["config", "includeIf.onbranch:other.path", outsideLinkCfg]);

      const profOut = resolveGitProtection(repoOut);
      expect(profOut.hooksPaths.map((p) => path.relative(realpathSync(repoOut), p))).toContain(".outsidecondhooks");

      const policyOut = new GuardedToolPolicy({
        role: "orchestrator",
        projectRoot: repoOut,
        sandboxMode: "workspace-write",
        kernelSandboxed: true,
      });
      expect(policyOut.authorize("write", { path: ".outsidecondhooks/pre-commit", content: "x\n" }).allowed).toBe(false);

      const sbOut = new BubblewrapSandbox({ projectRoot: repoOut, mode: "workspace-write" });
      const resOut = await sbOut.execBash("echo '# mod' >> .outsidecondhooks/pre-commit");
      expect(resOut.exitCode).not.toBe(0);
    },
  );

  it.runIf(bwrapProbe.available)(
    "D3: host edit/write refuses nlink > 1 targets, host read/grep/find deny hardlink aliases to sensitive files by (dev, ino), and bwrap fails closed on workspace sensitive files with nlink > 1",
    async () => {
      const work = await makeTempDir("r6b-d3-hardlink-");
      const repo = path.join(work, "repo");
      initRepo(repo);
      await mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
      await mkdir(path.join(repo, "src"), { recursive: true });
      await mkdir(path.join(repo, "sub", ".ssh"), { recursive: true });

      const hookPath = path.join(repo, ".git", "hooks", "pre-commit");
      await writeFile(hookPath, "#!/bin/sh\necho ORIGINAL_HOOK\n");
      await writeFile(path.join(repo, ".env"), "API_TOKEN=DUMMY_SECRET_12345\n");
      await writeFile(path.join(repo, "sub", ".ssh", "id_rsa"), "SSH_HARDLINK_SECRET_777\n");
      await writeFile(path.join(repo, "src", "normal.ts"), "export const ok = 'NORMAL_MARKER';\n");

      linkSync(hookPath, path.join(repo, "src", "hook-alias.txt"));
      linkSync(path.join(repo, ".env"), path.join(repo, "src", "env-alias.txt"));
      linkSync(path.join(repo, "sub", ".ssh", "id_rsa"), path.join(repo, "src", "ssh-alias.txt"));

      const defs = createGuardedToolDefinitions({ role: "orchestrator", projectRoot: repo, sandboxMode: "workspace-write" });
      const editTool = findTool(defs, "edit");
      const writeTool = findTool(defs, "write");
      const readTool = findTool(defs, "read");
      const grepTool = findTool(defs, "grep");
      const findToolDef = findTool(defs, "find");

      // Host edit/write refuses nlink > 1 with "file has multiple hard links".
      await expect(
        execTool(editTool, {
          path: "src/hook-alias.txt",
          edits: [{ oldText: "ORIGINAL_HOOK", newText: "MODIFIED_VIA_HARDLINK" }],
        }),
      ).rejects.toThrow(/file has multiple hard links/);
      await expect(
        execTool(writeTool, { path: "src/hook-alias.txt", content: "OVERWRITTEN\n" }),
      ).rejects.toThrow(/file has multiple hard links/);
      expect(readFileSync(hookPath, "utf8")).toContain("ORIGINAL_HOOK");

      // Host read/grep/find deny hardlink aliases to .env and .ssh/id_rsa by (dev, ino).
      await expect(execTool(readTool, { path: "src/env-alias.txt" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(readTool, { path: "src/ssh-alias.txt" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(findToolDef, { path: "src/env-alias.txt", pattern: "*" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );

      const grepEnv = textOf(await execTool(grepTool, { pattern: "DUMMY_SECRET_12345" }));
      expect(grepEnv).not.toContain("DUMMY_SECRET_12345");
      const grepSsh = textOf(await execTool(grepTool, { pattern: "SSH_HARDLINK_SECRET_777" }));
      expect(grepSsh).not.toContain("SSH_HARDLINK_SECRET_777");
      expect(textOf(await execTool(grepTool, { pattern: "NORMAL_MARKER" }))).toContain("NORMAL_MARKER");

      // Remove hook hardlink so only sensitive-file hardlinks remain: bwrap MUST still refuse launch in BOTH modes!
      await rm(path.join(repo, "src", "hook-alias.txt"));
      for (const mode of ["read-only", "workspace-write"] as const) {
        const sb = new BubblewrapSandbox({ projectRoot: repo, mode });
        await expect(sb.execBash("cat src/env-alias.txt")).rejects.toThrow(SandboxViolationError);
      }

      // Removing env-alias leaves ssh-alias (inside .ssh dir) -> bwrap STILL refuses launch!
      await rm(path.join(repo, "src", "env-alias.txt"));
      await expect(new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" }).execBash("true")).rejects.toThrow(
        SandboxViolationError,
      );

      // Removing ssh-alias lets bwrap launch normally.
      await rm(path.join(repo, "src", "ssh-alias.txt"));
      const okRes = await new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" }).execBash("cat src/normal.ts");
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout.toString("utf8")).toContain("NORMAL_MARKER");
    },
  );

  it.runIf(bwrapProbe.available)(
    "D4: host read/grep/find/ls and bwrap share the same computed mask set for symlinked sensitive dirs (.docker -> realdocker, .ssh -> normal-ssh)",
    async () => {
      const work = await makeTempDir("r6b-d4-parity-");
      const repo = path.join(work, "repo");
      initRepo(repo);

      await mkdir(path.join(repo, "realdocker"), { recursive: true });
      await writeFile(path.join(repo, "realdocker", "config.json"), '{"auth":"DUMMY_DOCKER_SECRET"}\n');
      await writeFile(path.join(repo, "realdocker", "Dockerfile"), "FROM node:22\n# DOCKERFILE_OK\n");
      await symlink("realdocker", path.join(repo, ".docker"));

      await mkdir(path.join(repo, "normal-ssh"), { recursive: true });
      await writeFile(path.join(repo, "normal-ssh", "config"), "Host prod # NORMAL_SSH_SECRET\n");
      await mkdir(path.join(repo, "link-holder"), { recursive: true });
      await symlink(path.join("..", "normal-ssh"), path.join(repo, "link-holder", ".ssh"));

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      const defs = createSandboxedToolDefinitions({ role: "orchestrator", projectRoot: repo }, sb);
      const readTool = findTool(defs, "read");
      const grepTool = findTool(defs, "grep");
      const lsTool = findTool(defs, "ls");
      const findToolDef = findTool(defs, "find");

      // Both canonical `realdocker/config.json` AND symlink `.docker/config.json` are denied on host AND masked in bwrap.
      await expect(execTool(readTool, { path: "realdocker/config.json" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(readTool, { path: ".docker/config.json" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      expect(textOf(await execTool(grepTool, { pattern: "DUMMY_DOCKER_SECRET" }))).not.toContain("DUMMY_DOCKER_SECRET");
      expect((await sb.execBash("cat realdocker/config.json")).stdout.toString("utf8")).not.toContain("DUMMY_DOCKER_SECRET");

      // Benign sibling Dockerfile remains readable through both paths on host and in bwrap.
      expect(textOf(await execTool(readTool, { path: "realdocker/Dockerfile" }))).toContain("DOCKERFILE_OK");
      expect(textOf(await execTool(readTool, { path: ".docker/Dockerfile" }))).toContain("DOCKERFILE_OK");

      // `normal-ssh` targeted by `link-holder/.ssh` is masked in BOTH host read/grep/ls/find AND bwrap.
      await expect(execTool(readTool, { path: "normal-ssh/config" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(lsTool, { path: "normal-ssh" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(execTool(findToolDef, { path: "normal-ssh", pattern: "*" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      expect(textOf(await execTool(findToolDef, { pattern: "*" }))).not.toContain("normal-ssh/config");
      expect(textOf(await execTool(grepTool, { pattern: "NORMAL_SSH_SECRET" }))).not.toContain("NORMAL_SSH_SECRET");
      expect((await sb.execBash("cat normal-ssh/config")).stdout.toString("utf8")).not.toContain("NORMAL_SSH_SECRET");
    },
  );

  it("D4: createLocalEvidenceVerifier and createLocalRunMeasurement enforce shared sensitive classifier and within-root symlink confinement", async () => {
    const work = await makeTempDir("r6b-d4-evidence-");
    const repo = path.join(work, "repo");
    const sibling = path.join(work, "sibling");
    initRepo(repo);
    await mkdir(sibling, { recursive: true });
    await writeFile(path.join(sibling, "plain.txt"), "OUTSIDE_PLAIN\n");
    await writeFile(path.join(sibling, ".env"), "OUTSIDE_ENV=1\n");
    await writeFile(path.join(sibling, "cert.p12"), "PKCS12\n");
    await writeFile(path.join(repo, ".env"), "SECRET=1\n");
    await writeFile(path.join(repo, "server.pem"), "-----BEGIN PRIVATE KEY-----\nABC\n-----END PRIVATE KEY-----\n");
    await writeFile(path.join(repo, "public.pem"), "-----BEGIN CERTIFICATE-----\nPUBLIC\n-----END CERTIFICATE-----\n");
    await link(path.join(repo, ".env"), path.join(repo, "env-hardlink.txt"));
    await symlink(sibling, path.join(repo, "extdir"));

    const verifier = createLocalEvidenceVerifier(repo);
    const ctx = { cwd: repo, activity: { calls: new Map() } };

    // Outside symlink is refused (no existence oracle).
    await expect(verifier({ kind: "file", source: "extdir/plain.txt" }, ctx)).resolves.toMatchObject({
      verified: false,
      issue: "file evidence is outside the project",
    });
    // Sensitive files (including .env, content-sensitive server.pem, and hardlink alias) are excluded.
    await expect(verifier({ kind: "file", source: ".env" }, ctx)).resolves.toMatchObject({
      verified: false,
      issue: "sensitive file evidence is excluded",
    });
    await expect(verifier({ kind: "file", source: "server.pem" }, ctx)).resolves.toMatchObject({
      verified: false,
      issue: "sensitive file evidence is excluded",
    });
    await expect(verifier({ kind: "file", source: "env-hardlink.txt" }, ctx)).resolves.toMatchObject({
      verified: false,
      issue: "sensitive file evidence is excluded",
    });
    // Ordinary files and public certs verify cleanly.
    await expect(verifier({ kind: "file", source: "README.md" }, ctx)).resolves.toMatchObject({ verified: true });
    await expect(verifier({ kind: "file", source: "public.pem" }, ctx)).resolves.toMatchObject({ verified: true });

    // local-measurement excludes sensitive workspace files and sensitive external task paths.
    const measurement = createLocalRunMeasurement(repo, { includeTaskAbsolutePaths: true });
    const req = {
      role: "execution" as const,
      task: `inspect ${path.join(sibling, ".env")} and ${path.join(sibling, "cert.p12")} and ${path.join(sibling, "plain.txt")}`,
      projectId: repo,
      taskId: "t1",
    };
    const snap = await measurement.begin("r1", req);
    await writeFile(path.join(repo, ".env_prod"), "PROD_SECRET=1\n");
    await writeFile(path.join(repo, "added-normal.txt"), "ok\n");
    await writeFile(path.join(sibling, ".env"), "OUTSIDE_ENV=2\n");
    await writeFile(path.join(sibling, "cert.p12"), "PKCS12_V2\n");
    await writeFile(path.join(sibling, "plain.txt"), "OUTSIDE_PLAIN_V2\n");
    const changed = await measurement.changedFiles(snap, "r1", req);
    const changedPaths = changed.map((c) => c.path);
    expect(changedPaths).toContain("added-normal.txt");
    expect(changedPaths).toContain(path.join(sibling, "plain.txt"));
    expect(changedPaths).not.toContain(".env_prod");
    expect(changedPaths).not.toContain(path.join(sibling, ".env"));
    expect(changedPaths).not.toContain(path.join(sibling, "cert.p12"));
  });

  it.runIf(bwrapProbe.available)(
    "D5: classifier covers .env variants, key stores, .htpasswd, content-gated .pem/.key/.crt & service-account JSON, expanded home deny-list, and outside-pointing sensitive workspace symlinks in bwrap",
    async () => {
      // Lexical classifier checks (short-circuit fixed).
      for (const sensitiveName of [
        ".env_prod",
        ".env-local",
        "prod.env",
        "cert.p12",
        "client.pfx",
        "signing.p8",
        "prod.jks",
        "app.keystore",
        "vault.kdbx",
        "deploy.ppk",
        ".htpasswd",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".git-credentials",
      ]) {
        expect(isSensitivePath(sensitiveName), `expected ${sensitiveName} sensitive`).toBe(true);
      }
      for (const allowedName of [
        ".env_example",
        ".env-template",
        "example.env",
        "prod.example.env",
        "cert.example.p12",
        "server.pem",
        "cert.crt",
        "fixture.key",
        "service-account.json",
      ]) {
        expect(isSensitivePath(allowedName), `expected lexical ${allowedName} non-sensitive`).toBe(false);
      }

      // Expanded home deny-list coverage.
      for (const dir of [".azure", ".kube", ".docker", ".claude", ".codex", ".gemini", ".t3", ".pi"]) {
        expect(DEFAULT_SENSITIVE_HOME_DIRS).toContain(dir);
      }
      for (const file of [
        ".config/git/credentials",
        ".git-credentials",
        ".pgpass",
        ".my.cnf",
        ".cargo/credentials",
        ".cargo/credentials.toml",
        ".vault-token",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".bash_history",
        ".zsh_history",
        ".pi/agent/auth.json",
      ]) {
        expect(DEFAULT_SENSITIVE_HOME_FILES).toContain(file);
      }

      // Content-gated .pem/.key/.crt and service-account JSON across host read/grep AND bwrap.
      const work = await makeTempDir("r6b-d5-content-");
      const repo = path.join(work, "repo");
      initRepo(repo);

      await writeFile(path.join(repo, ".env_prod"), "ENV_UNDERSCORE_SECRET\n");
      await writeFile(path.join(repo, ".env-local"), "ENV_DASH_SECRET\n");
      await writeFile(path.join(repo, "prod.env"), "PROD_DOTENV_SECRET\n");
      await writeFile(path.join(repo, "cert.p12"), "P12_SECRET\n");
      await writeFile(path.join(repo, ".htpasswd"), "admin:$apr1$HTPASSWD_SECRET\n");
      await writeFile(
        path.join(repo, "server.pem"),
        "-----BEGIN PRIVATE KEY-----\nSERVER_PEM_SECRET\n-----END PRIVATE KEY-----\n",
      );
      await writeFile(
        path.join(repo, "bundle.crt"),
        "-----BEGIN CERTIFICATE-----\nPUB\n-----END CERTIFICATE-----\n-----BEGIN RSA PRIVATE KEY-----\nCRT_PRIV_SECRET\n-----END RSA PRIVATE KEY-----\n",
      );
      await writeFile(
        path.join(repo, "public.pem"),
        "-----BEGIN CERTIFICATE-----\nPUBLIC_CERT_OK\n-----END CERTIFICATE-----\n",
      );
      await writeFile(
        path.join(repo, "ca.crt"),
        "-----BEGIN CERTIFICATE-----\nCA_CERT_OK\n-----END CERTIFICATE-----\n",
      );
      await writeFile(
        path.join(repo, "test-fixture.key"),
        "-----BEGIN PUBLIC KEY-----\nNON_PRIVATE_KEY_FIXTURE_OK\n-----END PUBLIC KEY-----\n",
      );
      await writeFile(
        path.join(repo, "service-account.json"),
        JSON.stringify({ type: "service_account", private_key: "SA_PRIVATE_KEY_SECRET" }),
      );
      await writeFile(
        path.join(repo, "service-account-meta.json"),
        JSON.stringify({ type: "service_account", client_email: "SA_META_OK@example.com" }),
      );
      // Outside-pointing symlink with sensitive workspace name (.env -> /etc/hosts).
      await symlink("/etc/hosts", path.join(repo, ".env"));

      expect(isFileContentSensitive(path.join(repo, "server.pem"))).toBe(true);
      expect(isFileContentSensitive(path.join(repo, "bundle.crt"))).toBe(true);
      expect(isFileContentSensitive(path.join(repo, "public.pem"))).toBe(false);
      expect(isFileContentSensitive(path.join(repo, "ca.crt"))).toBe(false);
      expect(isFileContentSensitive(path.join(repo, "test-fixture.key"))).toBe(false);
      expect(isFileContentSensitive(path.join(repo, "service-account.json"))).toBe(true);
      expect(isFileContentSensitive(path.join(repo, "service-account-meta.json"))).toBe(false);

      const sb = new BubblewrapSandbox({ projectRoot: repo, mode: "workspace-write" });
      const defs = createSandboxedToolDefinitions({ role: "orchestrator", projectRoot: repo }, sb);
      const readTool = findTool(defs, "read");

      for (const blocked of [
        ".env_prod",
        ".env-local",
        "prod.env",
        "cert.p12",
        ".htpasswd",
        "server.pem",
        "bundle.crt",
        "service-account.json",
        ".env",
      ]) {
        await expect(execTool(readTool, { path: blocked }), `host read ${blocked}`).rejects.toThrow(/Tool policy denied/);
      }

      for (const [allowed, marker] of [
        ["public.pem", "PUBLIC_CERT_OK"],
        ["ca.crt", "CA_CERT_OK"],
        ["test-fixture.key", "NON_PRIVATE_KEY_FIXTURE_OK"],
        ["service-account-meta.json", "SA_META_OK"],
      ] as const) {
        expect(textOf(await execTool(readTool, { path: allowed })), `host read ${allowed}`).toContain(marker);
      }

      // Inside bwrap: .env -> /etc/hosts AND all newly added sensitive files are masked, while public fixtures stay readable.
      const bwrapMasked = await sb.execBash(
        "head -n 1 .env 2>/dev/null; cat .env_prod .env-local prod.env cert.p12 .htpasswd server.pem bundle.crt service-account.json 2>/dev/null; true",
      );
      expect(bwrapMasked.stdout.toString("utf8").trim()).toBe("");

      const bwrapAllowed = await sb.execBash("cat public.pem ca.crt test-fixture.key service-account-meta.json");
      expect(bwrapAllowed.exitCode).toBe(0);
      const allowedOut = bwrapAllowed.stdout.toString("utf8");
      expect(allowedOut).toContain("PUBLIC_CERT_OK");
      expect(allowedOut).toContain("CA_CERT_OK");
      expect(allowedOut).toContain("NON_PRIVATE_KEY_FIXTURE_OK");
      expect(allowedOut).toContain("SA_META_OK");
    },
  );

  it("D6: validateWorktreePatch rejects mode 160000 gitlinks, catches multi-section symlink renames, never skips existing final-component symlinks, and finalize() fails closed on non-zero git add -N / git diff", async () => {
    const work = await makeTempDir("r6b-d6-patch-");
    const repo = path.join(work, "repo");
    initRepo(repo);
    await mkdir(path.join(repo, "sub", "deep"), { recursive: true });
    await writeFile(path.join(repo, "sub", "deep", "keep.txt"), "keep\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "add sub/deep"]);

    // 1. Direct gitlink mode 160000 in patch (new, old, deleted, index modes).
    const gitlinkPatch = [
      "diff --git a/evilsub b/evilsub",
      "new file mode 160000",
      "index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111",
      "--- /dev/null",
      "+++ b/evilsub",
      "@@ -0,0 +1 @@",
      "+Subproject commit 1111111111111111111111111111111111111111",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, gitlinkPatch)).toThrow(WorktreePatchPolicyError);

    // 2. End-to-end nested git repo in WorktreeManager: applyRunPatch rejects the 160000 patch!
    const wm = new WorktreeManager({ projectRoot: repo, worktreesRoot: path.join(work, "wt-state") });
    const hNested = await wm.create("run-nested-git");
    initRepo(path.join(hNested.worktreePath, "inner"));
    await hNested.finalize();
    await expect(wm.applyRunPatch("run-nested-git")).rejects.toThrow(WorktreePatchPolicyError);
    expect(existsSync(path.join(repo, "inner"))).toBe(false);

    // 3. Multi-section same-patch symlink add-then-rename escape.
    const addThenRenamePatch = [
      "diff --git a/sub/deep/lnk b/sub/deep/lnk",
      "new file mode 120000",
      "index 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111",
      "--- /dev/null",
      "+++ b/sub/deep/lnk",
      "@@ -0,0 +1 @@",
      "+../..",
      "\\ No newline at end of file",
      "diff --git a/sub/deep/lnk b/escaped_lnk",
      "similarity index 100%",
      "rename from sub/deep/lnk",
      "rename to escaped_lnk",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, addThenRenamePatch)).toThrow(WorktreePatchPolicyError);

    // 4. Existing workspace final-component symlink to outside file is NEVER skipped.
    const outsideFile = path.join(work, "outside-target.txt");
    await writeFile(outsideFile, "OUTSIDE_ORIGINAL\n");
    symlinkSync(outsideFile, path.join(repo, "extlink.txt"));
    const editSymPatch = [
      "diff --git a/extlink.txt b/extlink.txt",
      "index 0000000..1111111 100644",
      "--- a/extlink.txt",
      "+++ b/extlink.txt",
      "@@ -1 +1 @@",
      "-OUTSIDE_ORIGINAL",
      "+OVERWRITTEN",
      "",
    ].join("\n");
    expect(() => validateWorktreePatch(repo, editSymPatch)).toThrow(WorktreePatchPolicyError);

    // 5. finalize() fails closed on non-zero exit of `git add -N` AND `git diff`.
    const hEmptyInner = await wm.create("run-empty-nested-git");
    mkdirSync(path.join(hEmptyInner.worktreePath, "empty-inner"), { recursive: true });
    spawnSync("git", ["init", "-q"], { cwd: path.join(hEmptyInner.worktreePath, "empty-inner") });
    // Newer git lets the empty repository through `add -N`, and the next step refuses it.
    await expect(hEmptyInner.finalize()).rejects.toThrow(/git (?:add -N|diff --stat) failed/);

    const failingDiffWm = new WorktreeManager({
      projectRoot: repo,
      worktreesRoot: path.join(work, "wt-state-faildiff"),
      gitRunner: async (cwd, args, opts) => {
        if (args[0] === "diff" && args.includes("--full-index")) {
          return { exitCode: 128, stdout: "", stderr: "simulated diff failure" };
        }
        return runSafeGit(cwd, args, opts);
      },
    });
    const hFailDiff = await failingDiffWm.create("run-fail-diff");
    await writeFile(path.join(hFailDiff.worktreePath, "README.md"), "changed\n");
    await expect(hFailDiff.finalize()).rejects.toThrow(/git diff patch capture failed/);
  });

  it("D7: wrapWithPolicy re-runs policy.authorize after acquiring the mutation lease", async () => {
    const work = await makeTempDir("r6b-d7-toctou-");
    const repo = path.join(work, "repo");
    const outside = path.join(work, "outside.txt");
    initRepo(repo);
    await writeFile(path.join(repo, "target.txt"), "initial\n");
    await writeFile(outside, "OUTSIDE_SECRET\n");

    let swapDuringLease = false;
    const defs = applyToolPolicy(
      [createReadToolDefinition(repo), createWriteToolDefinition(repo), createEditToolDefinition(repo)],
      {
        role: "execution",
        projectRoot: repo,
        sandboxMode: "workspace-write",
        acquireMutationLease: async () => {
          if (swapDuringLease) {
            await rm(path.join(repo, "target.txt"));
            await symlink(outside, path.join(repo, "target.txt"));
          }
          return { release: async () => {} };
        },
      },
    );
    const writeTool = findTool(defs, "write");

    swapDuringLease = true;
    await expect(execTool(writeTool, { path: "target.txt", content: "OVERWRITTEN\n" })).rejects.toThrow(
      /Tool policy denied write/,
    );
    expect(await readFile(outside, "utf8")).toBe("OUTSIDE_SECRET\n");
  });
});
