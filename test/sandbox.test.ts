import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BubblewrapSandbox,
  captureProtectedPathIdentity,
  probeBubblewrap,
  SandboxViolationError,
} from "../src/sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../src/sandbox/sandbox-tools.js";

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
});
