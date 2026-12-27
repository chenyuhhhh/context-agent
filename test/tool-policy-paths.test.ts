import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BubblewrapSandbox, probeBubblewrap } from "../src/sandbox/bwrap-sandbox.js";
import { createSandboxedToolDefinitions } from "../src/sandbox/sandbox-tools.js";
import * as searchBinary from "../src/tool-policy/search-binary.js";
import { applyToolPolicy, createGuardedToolDefinitions, GuardedToolPolicy } from "../src/tool-policy/guarded-tools.js";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string, parent = os.tmpdir()): Promise<string> {
  const dir = await mkdtemp(path.join(parent, prefix));
  tempDirs.push(dir);
  return dir;
}

async function makeWorkspace(parent?: string): Promise<string> {
  const dir = await makeTempDir("context-agent-policy-ws-", parent);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  await mkdir(path.join(dir, ".git", "hooks"), { recursive: true });
  await mkdir(path.join(dir, "src"), { recursive: true });
  await writeFile(path.join(dir, "src", "a.ts"), "export const a = 1;\n");
  return dir;
}

async function makeOutside(): Promise<string> {
  const dir = await makeTempDir("context-agent-policy-outside-");
  await writeFile(path.join(dir, "secret.txt"), "outside-secret\n");
  return dir;
}

function tool(definitions: ToolDefinition[], name: string): ToolDefinition<any, any, any> {
  const found = definitions.find((definition) => definition.name === name);
  if (!found) throw new Error(`tool ${name} not registered`);
  return found as ToolDefinition<any, any, any>;
}

function run(definition: ToolDefinition<any, any, any>, params: Record<string, unknown>): Promise<any> {
  return definition.execute("call-1", params, undefined, undefined, {} as never);
}

function resultText(result: any): string {
  return (result?.content ?? [])
    .map((item: { type: string; text?: string }) => (item.type === "text" ? item.text ?? "" : ""))
    .join("\n");
}

describe("File-tool path confinement", () => {
  it("denies reads and writes that leave the workspace through a symlinked directory", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    await symlink(outside, path.join(workspace, "link"));
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });

    for (const name of ["read", "grep", "find", "ls"]) {
      expect(policy.authorize(name, { path: "link" }).allowed, `${name} link`).toBe(false);
      expect(policy.authorize(name, { path: "link/secret.txt" }).allowed, `${name} link/secret.txt`).toBe(false);
    }
    expect(policy.authorize("write", { path: "link/planted.txt" }).allowed).toBe(false);
    expect(policy.authorize("edit", { path: "link/secret.txt" }).allowed).toBe(false);

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    await expect(run(tool(definitions, "read"), { path: "link/secret.txt" })).rejects.toThrow(/outside the workspace/);
    await expect(run(tool(definitions, "write"), { path: "link/planted.txt", content: "pwned\n" })).rejects.toThrow(
      /outside the workspace/,
    );
    expect(existsSync(path.join(outside, "planted.txt"))).toBe(false);
  });

  it("denies escapes through nested, chained, and dangling symlinks", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    await mkdir(path.join(workspace, "deep", "er"), { recursive: true });
    await symlink(outside, path.join(workspace, "deep", "er", "hop2"));
    await symlink(path.join("deep", "er", "hop2"), path.join(workspace, "hop1"));
    await symlink(path.join(outside, "not-created-yet"), path.join(workspace, "dangling"));
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });

    expect(policy.authorize("read", { path: "hop1/secret.txt" }).allowed).toBe(false);
    expect(policy.authorize("read", { path: "deep/er/hop2/secret.txt" }).allowed).toBe(false);
    // A dangling link is resolved to where a write would land, not treated as an ordinary missing file.
    expect(policy.authorize("write", { path: "dangling/new.txt" }).allowed).toBe(false);
    expect(policy.authorize("write", { path: "dangling" }).allowed).toBe(false);
    expect(policy.authorize("read", { path: "dangling" }).allowed).toBe(false);

    // `..` inside a link target applies to the real parent of the preceding link, not the spelled one.
    await mkdir(path.join(outside, "a", "b"), { recursive: true });
    await writeFile(path.join(outside, "a", "secret.txt"), "outside-secret\n");
    await symlink(path.join(outside, "a", "b"), path.join(workspace, "sub"));
    // Spelled literally: path.join would collapse `sub/..` before the link is even created.
    await symlink("sub/../secret.txt", path.join(workspace, "dotdot"));
    expect(await readFile(path.join(workspace, "dotdot"), "utf8")).toBe("outside-secret\n");
    expect(policy.authorize("read", { path: "dotdot" }).allowed).toBe(false);

    await symlink("loop-b", path.join(workspace, "loop-a"));
    await symlink("loop-a", path.join(workspace, "loop-b"));
    expect(policy.authorize("read", { path: "loop-a/x" }).allowed).toBe(false);
  });

  it("applies protected-path and credential rules to the resolved target, not the spelled path", async () => {
    const workspace = await makeWorkspace();
    await writeFile(path.join(workspace, ".env"), "TOKEN=top-secret\n");
    await symlink(path.join(".git", "hooks"), path.join(workspace, "innocent"));
    await symlink(".env", path.join(workspace, "settings.txt"));
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });

    expect(policy.authorize("write", { path: "innocent/pre-commit" }).allowed).toBe(false);
    expect(policy.authorize("read", { path: "settings.txt" }).allowed).toBe(false);

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    await expect(run(tool(definitions, "write"), { path: "innocent/pre-commit", content: "#!/bin/sh\nid\n" })).rejects.toThrow(
      /Tool policy denied/,
    );
    expect(existsSync(path.join(workspace, ".git", "hooks", "pre-commit"))).toBe(false);
  });

  it("checks the path the Pi tool will actually open after its own ~ / @ / file:// expansion", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });

    expect(policy.authorize("read", { path: "~/.bashrc" }).allowed).toBe(false);
    expect(policy.authorize("read", { path: "~" }).allowed).toBe(false);
    expect(policy.authorize("read", { path: `@${path.join(outside, "secret.txt")}` }).allowed).toBe(false);
    expect(policy.authorize("read", { path: `file://${path.join(outside, "secret.txt")}` }).allowed).toBe(false);
    expect(policy.authorize("write", { path: `@${path.join(outside, "planted.txt")}` }).allowed).toBe(false);

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    await expect(run(tool(definitions, "read"), { path: `@${path.join(outside, "secret.txt")}` })).rejects.toThrow(
      /outside the workspace/,
    );
    await expect(
      run(tool(definitions, "write"), { path: `file://${path.join(outside, "planted.txt")}`, content: "pwned\n" }),
    ).rejects.toThrow(/outside the workspace/);
    expect(existsSync(path.join(outside, "planted.txt"))).toBe(false);
  });

  it("does not let the read tool's filename-variant fallback reach a symlink the policy never saw", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    await writeFile(path.join(outside, "note.txt"), "outside-note\n");
    // The model asks for the NFC spelling (which does not exist); Pi's read tool falls back to the NFD spelling.
    const nfc = "café";
    const nfd = "café";
    await symlink(outside, path.join(workspace, nfd));
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });
    expect(policy.authorize("read", { path: `${nfc}/note.txt` }).allowed).toBe(false);
    expect(policy.authorize("read", { path: `${nfc}/secret.txt` }).allowed).toBe(false);

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    await expect(run(tool(definitions, "read"), { path: `${nfc}/note.txt` })).rejects.toThrow(/outside the workspace/);
    await expect(run(tool(definitions, "read"), { path: `${nfc}/secret.txt` })).rejects.toThrow(/Tool policy denied/);
  });

  it("keeps ordinary in-workspace access working, including symlinks that stay inside", async () => {
    const workspace = await makeWorkspace();
    await symlink("src", path.join(workspace, "source"));
    await writeFile(path.join(workspace, "@scoped.txt"), "at-file\n");
    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });

    expect(resultText(await run(tool(definitions, "read"), { path: "src/a.ts" }))).toContain("export const a = 1;");
    expect(resultText(await run(tool(definitions, "read"), { path: "source/a.ts" }))).toContain("export const a = 1;");
    expect(resultText(await run(tool(definitions, "read"), { path: path.join(workspace, "src", "a.ts") }))).toContain(
      "export const a = 1;",
    );

    await run(tool(definitions, "write"), { path: "src/new/deep/b.ts", content: "export const b = 2;\n" });
    expect(await readFile(path.join(workspace, "src", "new", "deep", "b.ts"), "utf8")).toBe("export const b = 2;\n");
    await run(tool(definitions, "write"), { path: "source/c.ts", content: "export const c = 3;\n" });
    expect(await readFile(path.join(workspace, "src", "c.ts"), "utf8")).toBe("export const c = 3;\n");

    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });
    expect(policy.authorize("ls", {}).allowed).toBe(true);
    expect(policy.authorize("ls", { path: "." }).allowed).toBe(true);
    expect(policy.authorize("grep", { pattern: "a", path: "source" }).allowed).toBe(true);
    // Final-component symlinks stay refused for mutation, as before.
    await symlink(path.join("src", "a.ts"), path.join(workspace, "alias.ts"));
    expect(policy.authorize("write", { path: "alias.ts" }).allowed).toBe(false);
  });

  it("confines correctly when the workspace itself is reached through a symlink", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    const parent = await makeTempDir("context-agent-policy-alias-");
    const alias = path.join(parent, "ws");
    await symlink(workspace, alias);
    await symlink(outside, path.join(workspace, "link"));
    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: alias });

    expect(policy.authorize("read", { path: "src/a.ts" }).allowed).toBe(true);
    expect(policy.authorize("write", { path: "src/d.ts" }).allowed).toBe(true);
    expect(policy.authorize("read", { path: path.join(workspace, "src", "a.ts") }).allowed).toBe(true);
    expect(policy.authorize("read", { path: "link/secret.txt" }).allowed).toBe(false);
    expect(policy.authorize("write", { path: ".git/hooks/pre-commit" }).allowed).toBe(false);
  });
});

const bwrapProbe = probeBubblewrap();

describe("Bubblewrap sandbox + host file tools", () => {
  it.runIf(bwrapProbe.available)(
    "blocks the sandboxed-bash-plants-symlink, host-file-tool-follows-it escape end to end",
    async () => {
      const workspace = await makeWorkspace();
      const outside = await makeOutside();
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const definitions = createSandboxedToolDefinitions({ role: "execution", projectRoot: workspace }, sandbox);

      // Creating a symlink inside the writable workspace is legitimate and the kernel allows it.
      const planted = await sandbox.execBash(`ln -s ${JSON.stringify(outside)} link && ln -s .git/hooks hooks-alias`);
      expect(planted.exitCode).toBe(0);

      await expect(run(tool(definitions, "read"), { path: "link/secret.txt" })).rejects.toThrow(/outside the workspace/);
      await expect(run(tool(definitions, "write"), { path: "link/planted.txt", content: "pwned\n" })).rejects.toThrow(
        /outside the workspace/,
      );
      await expect(
        run(tool(definitions, "write"), { path: "hooks-alias/pre-commit", content: "#!/bin/sh\nid\n" }),
      ).rejects.toThrow(/Tool policy denied/);
      expect(existsSync(path.join(outside, "planted.txt"))).toBe(false);
      expect(existsSync(path.join(workspace, ".git", "hooks", "pre-commit"))).toBe(false);
    },
  );

  it.runIf(bwrapProbe.available)(
    "read-only mode exposes the workspace read-only wherever it lives, including under /tmp",
    async () => {
      for (const parent of ["/tmp", os.homedir()]) {
        const workspace = await makeWorkspace(parent);
        await writeFile(path.join(workspace, ".env"), "TOKEN=top-secret\n");
        await writeFile(path.join(workspace, "hello.txt"), "initial\n");
        const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "read-only" });

        const read = await sandbox.execBash("cat hello.txt && git status --porcelain >/dev/null");
        expect(read.exitCode, `read under ${parent}: ${read.stderr.toString("utf8")}`).toBe(0);
        expect(read.stdout.toString("utf8")).toBe("initial\n");
        // The workspace bind must not undo the .env mask that is layered on top of it.
        const env = await sandbox.execBash("cat .env");
        expect(env.stdout.toString("utf8")).not.toContain("top-secret");

        const write = await sandbox.execBash("python3 -c \"open('escaped.txt', 'w').write('pwned')\"");
        expect(write.exitCode, `write under ${parent}`).not.toBe(0);
        expect(write.stderr.toString("utf8")).toMatch(/Read-only file system/);
        expect(existsSync(path.join(workspace, "escaped.txt"))).toBe(false);

        const overwrite = await sandbox.execBash("echo changed > hello.txt");
        expect(overwrite.exitCode).not.toBe(0);
        expect(await readFile(path.join(workspace, "hello.txt"), "utf8")).toBe("initial\n");
      }
    },
  );

  it.runIf(bwrapProbe.available)(
    "keeps a linked worktree's git metadata visible when the main repository lives under /tmp",
    async () => {
      const main = await makeWorkspace("/tmp");
      const git = (cwd: string, ...args: string[]) =>
        spawnSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], {
          encoding: "utf8",
        });
      git(main, "add", "-A");
      expect(git(main, "commit", "-q", "-m", "init").status).toBe(0);
      const cacheParent = await makeTempDir("context-agent-policy-wt-", os.homedir());
      const checkout = path.join(cacheParent, "checkout");
      expect(git(main, "worktree", "add", "-q", "--detach", checkout).status).toBe(0);

      for (const mode of ["read-only", "workspace-write"] as const) {
        const sandbox = new BubblewrapSandbox({ projectRoot: checkout, mode });
        const result = await sandbox.execBash("git status --porcelain && git log --oneline -n 1");
        expect(result.exitCode, `${mode}: ${result.stderr.toString("utf8")}`).toBe(0);
        expect(result.stdout.toString("utf8")).toContain("init");
      }
      git(main, "worktree", "remove", "--force", checkout);
    },
  );
});

describe("Host-side search tools secret exclusion and policy invariants", () => {
  async function makeSecretWorkspace(): Promise<{ workspace: string; outside: string; secrets: string[] }> {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    await writeFile(path.join(outside, "outside.txt"), "MARKER_TOKEN OUTSIDE_SECRET_VAL\n");

    await writeFile(path.join(workspace, "src", "a.ts"), "export const marker = 'MARKER_TOKEN ORDINARY_SRC_VAL';\n");
    await writeFile(path.join(workspace, ".env.example"), "# shared header\nEXAMPLE=MARKER_TOKEN EXAMPLE_OK_VAL\n");

    await writeFile(path.join(workspace, ".env"), "# shared header\nAPI_KEY=MARKER_TOKEN DOTENV_SECRET_VAL\n");
    await writeFile(path.join(workspace, ".env.local"), "# shared header\nLOCAL_KEY=MARKER_TOKEN DOTENV_LOCAL_SECRET_VAL\n");

    await mkdir(path.join(workspace, "sub", ".ssh"), { recursive: true });
    await writeFile(path.join(workspace, "sub", "ok.ts"), "# shared header\nexport const sub = 'MARKER_TOKEN SUB_ORDINARY_VAL';\n");
    await writeFile(path.join(workspace, "sub", ".env"), "# shared header\nSUB_KEY=MARKER_TOKEN SUB_ENV_SECRET_VAL\n");
    await writeFile(path.join(workspace, "sub", ".ssh", "id_rsa"), "MARKER_TOKEN SSH_KEY_SECRET_VAL\n");
    await writeFile(path.join(workspace, "sub", "credentials"), "MARKER_TOKEN CREDENTIALS_SECRET_VAL\n");
    await writeFile(path.join(workspace, "sub", "auth.json"), "{\"token\":\"MARKER_TOKEN AUTH_JSON_SECRET_VAL\"}\n");
    await writeFile(path.join(workspace, "sub", "service_secret_key"), "MARKER_TOKEN SECRET_KEY_FILE_VAL\n");

    await symlink(".env", path.join(workspace, "link-to-env.txt"));
    await symlink("sub", path.join(workspace, "sub-link"));
    await symlink(outside, path.join(workspace, "outside-link"));

    return {
      workspace,
      outside,
      secrets: [
        "DOTENV_SECRET_VAL",
        "DOTENV_LOCAL_SECRET_VAL",
        "SUB_ENV_SECRET_VAL",
        "SSH_KEY_SECRET_VAL",
        "CREDENTIALS_SECRET_VAL",
        "AUTH_JSON_SECRET_VAL",
        "SECRET_KEY_FILE_VAL",
        "OUTSIDE_SECRET_VAL",
      ],
    };
  }

  async function verifySearchToolsExcludeSecrets(
    workspace: string,
    definitions: ToolDefinition[],
    secrets: string[],
  ): Promise<void> {
    const readTool = tool(definitions, "read");
    const grepTool = tool(definitions, "grep");
    const findTool = tool(definitions, "find");
    const lsTool = tool(definitions, "ls");

    // Single source of truth: `read` refuses every sensitive file and symlink target.
    for (const sensitivePath of [
      ".env",
      ".env.local",
      "sub/.env",
      "sub/.ssh/id_rsa",
      "sub/credentials",
      "sub/auth.json",
      "sub/service_secret_key",
      "link-to-env.txt",
    ]) {
      await expect(run(readTool, { path: sensitivePath }), `read ${sensitivePath} should be refused`).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
    }
    expect(resultText(await run(readTool, { path: ".env.example" }))).toContain("EXAMPLE_OK_VAL");

    const assertNoSecrets = (text: string, label: string) => {
      for (const secret of secrets) {
        expect(text, `${label} leaked ${secret}`).not.toContain(secret);
      }
    };

    // 1. grep with no path
    const noPathOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN" }));
    expect(noPathOut).toContain("ORDINARY_SRC_VAL");
    expect(noPathOut).toContain("SUB_ORDINARY_VAL");
    expect(noPathOut).toContain("EXAMPLE_OK_VAL");
    assertNoSecrets(noPathOut, "grep no path");

    // 2. grep with path: "."
    const dotPathOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", path: "." }));
    expect(dotPathOut).toContain("ORDINARY_SRC_VAL");
    assertNoSecrets(dotPathOut, "grep path '.'");

    // 3. grep in a subdirectory containing sensitive files
    const subOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", path: "sub" }));
    expect(subOut).toContain("SUB_ORDINARY_VAL");
    assertNoSecrets(subOut, "grep path 'sub'");

    // 4. grep with explicit glob naming sensitive files
    for (const glob of [".env", ".env.local", "**/.env*", "**/credentials", "**/.ssh/*", "*secret*key", "auth.json"]) {
      const globOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", glob }));
      assertNoSecrets(globOut, `grep glob=${glob}`);
    }
    const tsGlobOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", glob: "*.ts" }));
    expect(tsGlobOut).toContain("ORDINARY_SRC_VAL");
    assertNoSecrets(tsGlobOut, "grep glob=*.ts");

    // 5. grep with context lines (matching a non-secret header line adjacent to a secret)
    const contextOut = resultText(await run(grepTool, { pattern: "shared header", context: 3 }));
    expect(contextOut).toContain("SUB_ORDINARY_VAL");
    expect(contextOut).toContain("EXAMPLE_OK_VAL");
    assertNoSecrets(contextOut, "grep context=3");

    // 6. grep with symlinks pointing at sensitive files or dirs containing sensitive files
    const symlinkGlobOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", glob: "link-to-env.txt" }));
    assertNoSecrets(symlinkGlobOut, "grep glob=link-to-env.txt");
    await expect(run(grepTool, { pattern: "MARKER_TOKEN", path: "link-to-env.txt" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );
    const subLinkOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", path: "sub-link" }));
    expect(subLinkOut).toContain("SUB_ORDINARY_VAL");
    assertNoSecrets(subLinkOut, "grep path=sub-link");

    // 7. Excluded sensitive matches must not consume `limit` slots and hide ordinary matches.
    await writeFile(
      path.join(workspace, ".env.local"),
      "LOCAL_1=MARKER_TOKEN DOTENV_LOCAL_SECRET_VAL\nLOCAL_2=MARKER_TOKEN DOTENV_LOCAL_SECRET_VAL\nLOCAL_3=MARKER_TOKEN DOTENV_LOCAL_SECRET_VAL\n",
    );
    const limitedOut = resultText(await run(grepTool, { pattern: "MARKER_TOKEN", limit: 1 }));
    assertNoSecrets(limitedOut, "grep limit=1");
    expect(limitedOut).not.toBe("No matches found");

    // 8. find must not descend into sensitive directories (.ssh) and neither find nor ls may reveal outside targets
    const findOut = resultText(await run(findTool, { pattern: "*" }));
    expect(findOut).not.toContain("id_ed25519");
    expect(findOut).not.toContain("id_rsa");
    expect(findOut).not.toContain("outside-link");
    expect(findOut).toContain("src/a.ts");
    const lsOut = resultText(await run(lsTool, {}));
    expect(lsOut).toContain("src/");
    expect(lsOut).not.toContain("outside-link");
    await expect(run(lsTool, { path: "sub/.ssh" })).rejects.toThrow(/Credential and sensitive secret paths are excluded/);
    await expect(run(findTool, { path: "sub/.ssh", pattern: "*" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );
  }

  it("excludes sensitive files from grep in guarded mode while keeping ordinary matches", async () => {
    const { workspace, secrets } = await makeSecretWorkspace();
    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    await verifySearchToolsExcludeSecrets(workspace, definitions, secrets);
  });

  it("also filters sensitive matches when applyToolPolicy wraps a raw Pi grep tool directly", async () => {
    const { workspace, secrets } = await makeSecretWorkspace();
    const wrapped = applyToolPolicy([createGrepToolDefinition(workspace)], { role: "execution", projectRoot: workspace });
    const out = resultText(await run(tool(wrapped, "grep"), { pattern: "MARKER_TOKEN" }));
    expect(out).toContain("ORDINARY_SRC_VAL");
    for (const secret of secrets) {
      expect(out, `raw wrapped grep leaked ${secret}`).not.toContain(secret);
    }
  });

  it.runIf(bwrapProbe.available)(
    "excludes sensitive files from grep through createSandboxedToolDefinitions",
    async () => {
      const { workspace, secrets } = await makeSecretWorkspace();
      const sandbox = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
      const definitions = createSandboxedToolDefinitions({ role: "execution", projectRoot: workspace }, sandbox);
      await verifySearchToolsExcludeSecrets(workspace, definitions, secrets);
    },
  );

  it("preserves edit/write protected-path rules, symlink checks, and unchanged tool arguments for ordinary paths", async () => {
    const workspace = await makeWorkspace();
    await mkdir(path.join(workspace, ".husky"), { recursive: true });
    await mkdir(path.join(workspace, ".context-agent"), { recursive: true });
    await writeFile(path.join(workspace, ".gitmodules"), "[submodule]\n");
    await symlink("src/a.ts", path.join(workspace, "a-link.ts"));

    const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });

    // Protected-path write/edit denials still hold.
    for (const protectedPath of [
      ".git/hooks/pre-commit",
      ".git/config",
      ".gitmodules",
      ".husky/pre-commit",
      ".context-agent/policy.json",
    ]) {
      expect(policy.authorize("write", { path: protectedPath }).allowed, `write ${protectedPath}`).toBe(false);
      expect(policy.authorize("edit", { path: protectedPath }).allowed, `edit ${protectedPath}`).toBe(false);
    }

    // Final-component symlink write/edit denial still holds.
    expect(policy.authorize("write", { path: "a-link.ts" }).allowed).toBe(false);
    expect(policy.authorize("edit", { path: "a-link.ts" }).allowed).toBe(false);

    // Ordinary path arguments handed to Pi remain unchanged.
    expect(policy.authorize("read", { path: "src/a.ts" })).toEqual({
      allowed: true,
      input: { path: `./src${path.sep}a.ts` },
    });
    expect(policy.authorize("grep", { pattern: "export", path: "src", glob: "*.ts" })).toEqual({
      allowed: true,
      input: { pattern: "export", path: "./src", glob: "*.ts" },
    });
    expect(policy.authorize("grep", { pattern: "export" })).toEqual({
      allowed: true,
    });
    expect(policy.authorize("edit", { path: "src/a.ts", oldText: "1", newText: "2" })).toEqual({
      allowed: true,
      input: { path: `./src${path.sep}a.ts`, oldText: "1", newText: "2" },
    });
    expect(policy.authorize("write", { path: "src/b.ts", content: "x\n" })).toEqual({
      allowed: true,
      input: { path: `./src${path.sep}b.ts`, content: "x\n" },
    });
  });

  it("sensitive-path policy must block credential/key/config files across read and grep while allowing .env examples and ordinary source files with key/secret/credentials in the name", async () => {
    const workspace = await makeWorkspace();
    await mkdir(path.join(workspace, "sub", ".docker"), { recursive: true });
    await mkdir(path.join(workspace, "src"), { recursive: true });

    const mustBlock: Array<[string, string]> = [
      ["private_key.pem", "MARKER_S3 BLK_PEM"],
      ["aws_secret_key.txt", "MARKER_S3 BLK_AWS_TXT"],
      ["credentials.json", "MARKER_S3 BLK_CREDS_JSON"],
      [".npmrc", "MARKER_S3 BLK_NPMRC"],
      [".netrc", "MARKER_S3 BLK_NETRC"],
      [".pypirc", "MARKER_S3 BLK_PYPIRC"],
      [".git-credentials", "MARKER_S3 BLK_GIT_CREDS"],
      [".docker/config.json", "MARKER_S3 BLK_DOCKER_CFG"],
      ["sub/private_key.pem", "MARKER_S3 BLK_SUB_PEM"],
      ["sub/credentials.yaml", "MARKER_S3 BLK_SUB_CREDS_YAML"],
      ["sub/aws_secret_key.json", "MARKER_S3 BLK_SUB_AWS_JSON"],
      ["sub/.docker/config.json", "MARKER_S3 BLK_SUB_DOCKER_CFG"],
      ["sub/id_rsa", "MARKER_S3 BLK_ID_RSA"],
    ];
    await mkdir(path.join(workspace, ".docker"), { recursive: true });
    for (const [rel, body] of mustBlock) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    const mustAllow: Array<[string, string]> = [
      [".env.example", "MARKER_S3 OK_ENV_EXAMPLE"],
      [".env.sample", "MARKER_S3 OK_ENV_SAMPLE"],
      [".env.template", "MARKER_S3 OK_ENV_TEMPLATE"],
      ["credentials.example.json", "MARKER_S3 OK_CREDS_EXAMPLE"],
      ["private_key.example.pem", "MARKER_S3 OK_PEM_EXAMPLE"],
      ["src/key.ts", "export const x = 'MARKER_S3 OK_KEY_TS';"],
      ["src/api-key.ts", "export const x = 'MARKER_S3 OK_API_KEY_TS';"],
      ["src/keybindings.ts", "export const x = 'MARKER_S3 OK_KEYBINDINGS_TS';"],
      ["src/private_key.ts", "export const x = 'MARKER_S3 OK_PRIV_KEY_TS';"],
      ["src/aws_secret_key.py", "X = 'MARKER_S3 OK_AWS_KEY_PY'"],
      ["src/credentials.ts", "export const x = 'MARKER_S3 OK_CREDS_TS';"],
      ["src/credentials.md", "MARKER_S3 OK_CREDS_MD"],
      ["public_key.pem", "MARKER_S3 OK_PUB_PEM"],
      [".docker/Dockerfile", "# MARKER_S3 OK_DOCKERFILE"],
    ];
    for (const [rel, body] of mustAllow) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    const readTool = tool(definitions, "read");
    const grepTool = tool(definitions, "grep");

    for (const [rel] of mustBlock) {
      await expect(run(readTool, { path: rel }), `read ${rel} must be refused`).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
    }
    for (const [rel, marker] of mustAllow) {
      expect(resultText(await run(readTool, { path: rel })), `read ${rel} must succeed`).toContain(marker);
    }

    const grepOut = resultText(await run(grepTool, { pattern: "MARKER_S3" }));
    for (const [rel, marker] of mustBlock) {
      expect(grepOut, `grep leaked ${rel}`).not.toContain(marker.split(" ")[1]);
    }
    for (const [rel, marker] of mustAllow) {
      expect(grepOut, `grep missed allowed file ${rel}`).toContain(marker.split(" ")[1]);
    }
  });

  it("applyToolPolicy must replace any grep definition with the guarded implementation so filenames with ':1: ', '-2- ', or newlines and limit=1 cannot bypass secret exclusion", async () => {
    const workspace = await makeWorkspace();
    await writeFile(path.join(workspace, "src", "ordinary.ts"), "export const ok = 'MARKER_G4 ORDINARY_OK';\n");
    await mkdir(path.join(workspace, "ok:1: dir"), { recursive: true });
    await writeFile(path.join(workspace, "ok:1: dir", ".env"), "SECRET=MARKER_G4 COLON_BYPASS_SECRET\n");
    await mkdir(path.join(workspace, "ok-2- dir"), { recursive: true });
    await writeFile(path.join(workspace, "ok-2- dir", ".env"), "SECRET=MARKER_G4 DASH_BYPASS_SECRET\n");
    await mkdir(path.join(workspace, "sub", ".ssh"), { recursive: true });
    await writeFile(path.join(workspace, "sub", ".ssh", "a\nb"), "SECRET=MARKER_G4 NEWLINE_BYPASS_SECRET\n");
    await writeFile(
      path.join(workspace, ".env.local"),
      "A=MARKER_G4 LIMIT_SECRET_1\nB=MARKER_G4 LIMIT_SECRET_2\nC=MARKER_G4 LIMIT_SECRET_3\n",
    );

    const wrapped = applyToolPolicy([createGrepToolDefinition(workspace)], { role: "execution", projectRoot: workspace });
    const grepTool = tool(wrapped, "grep");

    const out = resultText(await run(grepTool, { pattern: "MARKER_G4" }));
    expect(out).toContain("ORDINARY_OK");
    for (const leaked of ["COLON_BYPASS_SECRET", "DASH_BYPASS_SECRET", "NEWLINE_BYPASS_SECRET", "LIMIT_SECRET_1"]) {
      expect(out, `raw wrapped grep leaked ${leaked}`).not.toContain(leaked);
    }

    // Excluded matches must not consume `limit=1` slots.
    const limited = resultText(await run(grepTool, { pattern: "MARKER_G4", limit: 1 }));
    expect(limited).toContain("ORDINARY_OK");
    expect(limited).not.toContain("LIMIT_SECRET");
  });

  it("resolveSearchBinary must fall back to Pi's tool acquisition when rg is not found statically", async () => {
    expect(typeof (await searchBinary.loadPiEnsureTool())).toBe("function");
    const emptyBinDir = await makeTempDir("context-agent-empty-agent-dir-");
    const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
    const prevOverride = process.env.CONTEXT_AGENT_RG_BINARY;
    const prevPath = process.env.PATH;
    let calledTool: string | undefined;
    try {
      delete process.env.CONTEXT_AGENT_RG_BINARY;
      process.env.PI_CODING_AGENT_DIR = emptyBinDir;
      process.env.PATH = emptyBinDir;
      const resolved = await searchBinary.resolveSearchBinary("rg", async name => {
        calledTool = name;
        return "/acquired/rg";
      });
      expect(calledTool).toBe("rg");
      expect(resolved).toBe("/acquired/rg");
    } finally {
      if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
      if (prevOverride === undefined) delete process.env.CONTEXT_AGENT_RG_BINARY;
      else process.env.CONTEXT_AGENT_RG_BINARY = prevOverride;
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
    }
  });

  it("ls and find must never reveal existence or type of symlink targets outside the workspace and must not descend into sensitive directories", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    await mkdir(path.join(outside, "real-dir"), { recursive: true });
    await writeFile(path.join(outside, "real-file.txt"), "outside-only\n");

    await mkdir(path.join(workspace, "sub", ".ssh"), { recursive: true });
    await writeFile(path.join(workspace, "sub", ".ssh", "prod_deploy_key"), "SSH_SECRET\n");
    await writeFile(path.join(workspace, ".env"), "DOTENV_SECRET\n");
    await writeFile(path.join(workspace, "sub", "auth.json"), "{\"t\":\"AUTH_SECRET\"}\n");
    await symlink("src", path.join(workspace, "in-dir-link"));
    await symlink(path.join("src", "a.ts"), path.join(workspace, "in-file-link"));

    // Outside-pointing symlinks covering existing dir, existing file, missing path, and chained hop:
    await symlink(path.join(outside, "real-dir"), path.join(workspace, "aaa-out-dir"));
    await symlink(path.join(outside, "real-file.txt"), path.join(workspace, "aaa-out-file"));
    await symlink(path.join(outside, "does-not-exist"), path.join(workspace, "aaa-out-missing"));
    await symlink("aaa-out-dir", path.join(workspace, "aaa-out-chained"));

    // Dedicated directory where outside symlinks sort strictly BEFORE the only visible file
    // (no dotfiles like .env or .git ahead of them), so limit=1 MUST skip all outside symlinks
    // and return the real file instead of consuming the limit slot on skipped entries!
    await mkdir(path.join(workspace, "limit-dir"), { recursive: true });
    await symlink(path.join(outside, "real-dir"), path.join(workspace, "limit-dir", "000-out-dir"));
    await symlink(path.join(outside, "real-file.txt"), path.join(workspace, "limit-dir", "000-out-file"));
    await symlink(path.join(outside, "does-not-exist"), path.join(workspace, "limit-dir", "000-out-missing"));
    await symlink("000-out-dir", path.join(workspace, "limit-dir", "000-out-chained"));
    await writeFile(path.join(workspace, "limit-dir", "zzz-real.txt"), "visible\n");

    const toolSets: Array<[string, ToolDefinition[]]> = [
      ["createGuardedToolDefinitions", createGuardedToolDefinitions({ role: "execution", projectRoot: workspace })],
      [
        "applyToolPolicy(raw ls+find)",
        applyToolPolicy([createLsToolDefinition(workspace), createFindToolDefinition(workspace)], {
          role: "execution",
          projectRoot: workspace,
        }),
      ],
    ];

    for (const [label, definitions] of toolSets) {
      const lsTool = tool(definitions, "ls");
      const findTool = tool(definitions, "find");

      const lsOut = resultText(await run(lsTool, {}));
      for (const outsideLink of ["aaa-out-dir", "aaa-out-file", "aaa-out-missing", "aaa-out-chained"]) {
        expect(lsOut, `${label} ls revealed outside symlink ${outsideLink}`).not.toContain(outsideLink);
      }
      // In-workspace entries (including in-workspace symlinks and workspace-local sensitive filenames) remain visible.
      expect(lsOut, `${label} ls missing src/`).toContain("src/");
      expect(lsOut, `${label} ls missing in-dir-link/`).toContain("in-dir-link/");
      expect(lsOut, `${label} ls missing in-file-link`).toContain("in-file-link");
      expect(lsOut, `${label} ls missing .env`).toContain(".env");

      // In limit-dir (where 000-out-* sort strictly first with no dotfiles), limit=1 must skip
      // all 4 outside symlinks and return zzz-real.txt!
      const lsLimited = resultText(await run(lsTool, { path: "limit-dir", limit: 1 }));
      expect(lsLimited, `${label} ls limit-dir limit=1`).toContain("zzz-real.txt");
      expect(lsLimited, `${label} ls limit-dir limit=1 leaked outside link`).not.toContain("000-out-");

      const findLimited = resultText(await run(findTool, { path: "limit-dir", pattern: "*", limit: 1 }));
      expect(findLimited, `${label} find limit-dir limit=1`).toContain("zzz-real.txt");
      expect(findLimited, `${label} find limit-dir limit=1 leaked outside link`).not.toContain("000-out-");

      // Direct ls/find targeting a sensitive directory must be denied.
      await expect(run(lsTool, { path: "sub/.ssh" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
      await expect(run(findTool, { path: "sub/.ssh", pattern: "*" })).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );

      // find must not reveal outside symlinks and must not descend into sensitive directories (.ssh).
      const findOut = resultText(await run(findTool, { pattern: "*" }));
      for (const outsideLink of [
        "aaa-out-dir",
        "aaa-out-file",
        "aaa-out-missing",
        "aaa-out-chained",
        "000-out-dir",
        "000-out-file",
        "000-out-missing",
        "000-out-chained",
      ]) {
        expect(findOut, `${label} find revealed outside symlink ${outsideLink}`).not.toContain(outsideLink);
      }
      expect(findOut, `${label} find descended into sub/.ssh`).not.toContain("prod_deploy_key");
      expect(findOut, `${label} find missing src/a.ts`).toContain("src/a.ts");
    }
  });

  it("never stats or leaks outside symlink targets (EACCES/ENOTDIR oracle) across read/write/edit/ls/find/grep and NFD fallback (Finding 18)", async () => {
    const workspace = await makeWorkspace();
    const outside = await makeOutside();
    const noPermDir = path.join(outside, "no-perm-vault");
    await mkdir(noPermDir, { recursive: true });
    await writeFile(path.join(noPermDir, "secret"), "NO_PERM_SECRET\n");
    const regularOutsideFile = path.join(outside, "plain-file");
    await writeFile(regularOutsideFile, "PLAIN_OUTSIDE\n");

    // Reviewer reproduction: symlink to an unreadable directory + symlink through a non-directory outside workspace.
    await symlink(path.join(noPermDir, "secret"), path.join(workspace, "probe-eacces"));
    await symlink(path.join(regularOutsideFile, "child"), path.join(workspace, "probe-enotdir"));
    // Alternate route: NFD fallback spelling resolving to an unreadable outside target.
    await symlink(noPermDir, path.join(workspace, "cafe\u0301"));

    await chmod(noPermDir, 0o000);
    try {
      const policy = new GuardedToolPolicy({ role: "execution", projectRoot: workspace });
      const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });

      for (const probe of ["probe-eacces", "probe-enotdir"]) {
        const directCheck = policy.checkReadAccess(path.join(workspace, probe));
        expect(directCheck.allowed, `checkReadAccess(${probe})`).toBe(false);
        if (!directCheck.allowed) {
          expect(directCheck.reason).toBe("File tools cannot access paths outside the workspace");
          expect(directCheck.reason).not.toContain("no-perm-vault");
          expect(directCheck.reason).not.toContain("EACCES");
          expect(directCheck.reason).not.toContain("ENOTDIR");
        }

        for (const name of ["read", "write", "edit", "ls", "find", "grep"] as const) {
          const params: Record<string, unknown> =
            name === "write"
              ? { path: probe, content: "x\n" }
              : name === "edit"
                ? { path: probe, oldText: "a", newText: "b" }
                : name === "find"
                  ? { path: probe, pattern: "*" }
                  : name === "grep"
                    ? { path: probe, pattern: "SECRET" }
                    : { path: probe };
          try {
            await run(tool(definitions, name), params);
            expect.unreachable(`${name}(${probe}) should have been denied`);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            expect(msg, `${name}(${probe}) error message`).toContain("outside the workspace");
            expect(msg, `${name}(${probe}) leaked outside dir`).not.toContain("no-perm-vault");
            expect(msg, `${name}(${probe}) leaked EACCES`).not.toContain("EACCES");
            expect(msg, `${name}(${probe}) leaked ENOTDIR`).not.toContain("ENOTDIR");
          }
        }
      }

      // Alternate route: NFD fallback spelling on `read` resolves to unreadable outside target without statting or leaking EACCES.
      const nfdDecision = policy.authorize("read", { path: "caf\u00e9/secret" });
      expect(nfdDecision.allowed).toBe(false);
      expect(nfdDecision.reason).toBe("File tools cannot access paths outside the workspace");
      try {
        await run(tool(definitions, "read"), { path: "caf\u00e9/secret" });
        expect.unreachable("read(café/secret) should have been denied");
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        expect(msg).toContain("outside the workspace");
        expect(msg).not.toContain("no-perm-vault");
        expect(msg).not.toContain("EACCES");
      }
    } finally {
      await chmod(noPermDir, 0o700);
    }
  });

  it("preserves all in-workspace symlinks in guarded ls, find, and grep when projectRoot itself is a symlink (Finding 17)", async () => {
    const realWorkspace = await makeWorkspace();
    const outside = await makeOutside();
    await symlink("src", path.join(realWorkspace, "source-link"));
    await symlink(path.join("src", "a.ts"), path.join(realWorkspace, "file-link"));
    await symlink(outside, path.join(realWorkspace, "outside-link"));

    // Place the symlinked root under a parent directory whose own name contains a sensitive token
    // (`credentials-parent`) to confirm `find` does not inspect host ancestor names.
    const aliasParent = await makeTempDir("context-agent-credentials-parent-");
    const aliasRoot = path.join(aliasParent, "ws-alias");
    await symlink(realWorkspace, aliasRoot);
    // Alternate route: an absolute in-workspace symlink spelled through `aliasRoot`.
    await symlink(path.join(aliasRoot, "src", "a.ts"), path.join(realWorkspace, "alias-abs-link"));

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: aliasRoot });
    const lsTool = tool(definitions, "ls");
    const findTool = tool(definitions, "find");
    const grepTool = tool(definitions, "grep");
    const readTool = tool(definitions, "read");

    const lsOut = resultText(await run(lsTool, {}));
    expect(lsOut).toContain("source-link/");
    expect(lsOut).toContain("file-link");
    expect(lsOut).toContain("alias-abs-link");
    expect(lsOut).not.toContain("outside-link");

    const findOut = resultText(await run(findTool, { pattern: "*" }));
    expect(findOut).toContain("src/a.ts");
    expect(findOut).toContain("file-link");
    expect(findOut).toContain("alias-abs-link");
    expect(findOut).not.toContain("outside-link");

    const grepOut = resultText(await run(grepTool, { pattern: "export const a" }));
    expect(grepOut).toContain("src/a.ts");

    expect(resultText(await run(readTool, { path: "alias-abs-link" }))).toContain("export const a = 1;");
    await expect(run(readTool, { path: "outside-link/secret.txt" })).rejects.toThrow(/outside the workspace/);
  });

  it("blocks multi-dot secret filenames, backup suffixes, secrets.*, id_* variants, and symlinked sensitive dirs consistently across read/grep/find/ls (Finding 11)", async () => {
    const workspace = await makeWorkspace();
    await mkdir(path.join(workspace, "sub", ".docker"), { recursive: true });
    await mkdir(path.join(workspace, "normal-dir"), { recursive: true });
    await mkdir(path.join(workspace, "src", "secrets"), { recursive: true });

    const mustBlock: Array<[string, string]> = [
      ["private_key.pem.bak", "MARKER_F11 BLK_PEM_BAK"],
      [".env.local.bak", "MARKER_F11 BLK_ENV_LOCAL_BAK"],
      [".env.example.bak", "MARKER_F11 BLK_ENV_EX_BAK"],
      ["private_key.prod.pem", "MARKER_F11 BLK_PEM_PROD"],
      ["credentials.prod.json", "MARKER_F11 BLK_CREDS_PROD"],
      ["aws_secret_key.staging.txt", "MARKER_F11 BLK_AWS_STAGING"],
      ["id_rsa.key", "MARKER_F11 BLK_ID_RSA_KEY"],
      ["id_rsa_prod", "MARKER_F11 BLK_ID_RSA_PROD"],
      ["deploy_id_ed25519", "MARKER_F11 BLK_DEPLOY_ED25519"],
      ["secrets.yaml", "MARKER_F11 BLK_SECRETS_YAML"],
      ["secrets.prod.toml.bak", "MARKER_F11 BLK_SECRETS_TOML_BAK"],
      [".npmrc.bak", "MARKER_F11 BLK_NPMRC_BAK"],
      ["auth.json.old", "MARKER_F11 BLK_AUTH_OLD"],
      ["sub/.docker/config.json.bak", "MARKER_F11 BLK_DOCKER_BAK"],
    ];
    for (const [rel, body] of mustBlock) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    // Symlinked sensitive directory (`sub/.ssh -> ../normal-dir`)
    await writeFile(path.join(workspace, "normal-dir", "config"), "MARKER_F11 BLK_SYMLINK_SSH_CFG\n");
    await symlink(path.join("..", "normal-dir"), path.join(workspace, "sub", ".ssh"));

    const mustAllow: Array<[string, string]> = [
      [".env.dist", "MARKER_F11 OK_ENV_DIST"],
      ["secrets.example.yaml", "MARKER_F11 OK_SECRETS_EX"],
      ["id_rsa.pub", "MARKER_F11 OK_ID_RSA_PUB"],
      ["src/id_rsa.ts", "export const x = 'MARKER_F11 OK_ID_RSA_TS';"],
      ["src/secrets.ts", "export const x = 'MARKER_F11 OK_SECRETS_TS';"],
      ["src/secrets/redactor.ts", "export const x = 'MARKER_F11 OK_SECRETS_DIR_TS';"],
      ["src/private_key.ts.bak", "export const x = 'MARKER_F11 OK_PRIV_TS_BAK';"],
    ];
    for (const [rel, body] of mustAllow) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    const readTool = tool(definitions, "read");
    const grepTool = tool(definitions, "grep");
    const lsTool = tool(definitions, "ls");
    const findTool = tool(definitions, "find");

    for (const [rel] of mustBlock) {
      await expect(run(readTool, { path: rel }), `read ${rel}`).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
    }
    await expect(run(readTool, { path: "sub/.ssh/config" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );
    await expect(run(lsTool, { path: "sub/.ssh" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );
    await expect(run(findTool, { path: "sub/.ssh", pattern: "*" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );
    await expect(run(grepTool, { path: "sub/.ssh", pattern: "MARKER_F11" })).rejects.toThrow(
      /Credential and sensitive secret paths are excluded/,
    );

    for (const [rel, body] of mustAllow) {
      expect(resultText(await run(readTool, { path: rel })), `read ${rel}`).toContain(body.split(" ")[1]);
    }

    const grepOut = resultText(await run(grepTool, { pattern: "MARKER_F11" }));
    for (const [rel, body] of mustBlock) {
      expect(grepOut, `grep leaked ${rel}`).not.toContain(body.split(" ")[1]);
    }
    for (const [rel, body] of mustAllow) {
      expect(grepOut, `grep missed ${rel}`).toContain(body.split(" ")[1]);
    }
  });

  it("denies host write/edit to .gitattributes only when a filter/diff/merge driver is configured and denies symlinked core.hooksPath aliases (Requirement A)", async () => {
    const workspace = await makeWorkspace();
    await mkdir(path.join(workspace, "sub"), { recursive: true });
    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    const writeTool = tool(definitions, "write");

    // Without any configured driver, `.gitattributes` remains writable.
    await run(writeTool, { path: ".gitattributes", content: "*.sh text eol=lf\n" });
    expect(await readFile(path.join(workspace, ".gitattributes"), "utf8")).toBe("*.sh text eol=lf\n");

    // Configure a merge driver via `[includeIf]` -> `.gitattributes` anywhere in the tree is now protected!
    await writeFile(path.join(workspace, ".gitconfig.drivers"), "[merge \"custom\"]\n\tdriver = true\n");
    spawnSync("git", ["-C", workspace, "config", "--add", `includeIf.gitdir:${workspace}/.path`, "../.gitconfig.drivers"]);

    await expect(run(writeTool, { path: ".gitattributes", content: "* merge=custom\n" })).rejects.toThrow(
      /Tool policy denied/,
    );
    await expect(run(writeTool, { path: "sub/.gitattributes", content: "* merge=custom\n" })).rejects.toThrow(
      /Tool policy denied/,
    );
    await expect(run(writeTool, { path: ".gitconfig.drivers", content: "" })).rejects.toThrow(/Tool policy denied/);

    // Symlink alias to configured `core.hooksPath` is also blocked via resolved target!
    await mkdir(path.join(workspace, ".real-hooks"), { recursive: true });
    await symlink(".real-hooks", path.join(workspace, "hooks-alias"));
    spawnSync("git", ["-C", workspace, "config", "core.hooksPath", ".real-hooks"]);
    await expect(run(writeTool, { path: "hooks-alias/pre-commit", content: "#!/bin/sh\nid\n" })).rejects.toThrow(
      /Tool policy denied/,
    );
  });

  it("enforces Finding 16 sensitive-path rules and symlinked .docker -> realdocker consistently across read, grep, ls, and find", async () => {
    const workspace = await makeWorkspace();
    await mkdir(path.join(workspace, "realdocker"), { recursive: true });
    await mkdir(path.join(workspace, "sub"), { recursive: true });
    await symlink("realdocker", path.join(workspace, ".docker"));

    const mustBlock: Array<[string, string]> = [
      ["secret.yaml", "MARKER_F16 BLK_SECRET_YAML"],
      ["secret.json", "MARKER_F16 BLK_SECRET_JSON"],
      ["api_key.txt", "MARKER_F16 BLK_API_KEY_TXT"],
      ["tls.key", "-----BEGIN PRIVATE KEY-----\nMARKER_F16 BLK_TLS_KEY\n-----END PRIVATE KEY-----"],
      ["server.key", "-----BEGIN RSA PRIVATE KEY-----\nMARKER_F16 BLK_SERVER_KEY\n-----END RSA PRIVATE KEY-----"],
      ["master.key", "-----BEGIN EC PRIVATE KEY-----\nMARKER_F16 BLK_MASTER_KEY\n-----END EC PRIVATE KEY-----"],
      [".envrc", "MARKER_F16 BLK_ENVRC"],
      ["private_key.example.prod.pem", "MARKER_F16 BLK_EX_PROD_PEM"],
      ["realdocker/config.json", "MARKER_F16 BLK_DOCKER_SYMLINK_CFG"],
      ["realdocker/config.json.bak", "MARKER_F16 BLK_DOCKER_SYMLINK_BAK"],
    ];
    for (const [rel, body] of mustBlock) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    const mustAllow: Array<[string, string]> = [
      [".envrc.example", "MARKER_F16 OK_ENVRC_EX"],
      ["secret.example.yaml", "MARKER_F16 OK_SECRET_EX"],
      ["server.example.key", "MARKER_F16 OK_SERVER_KEY_EX"],
      ["api_key.example.txt", "MARKER_F16 OK_API_KEY_EX"],
      ["cert.pem", "-----BEGIN CERTIFICATE-----\nMARKER_F16 OK_CERT_PEM\n-----END CERTIFICATE-----"],
      ["fixture.key", "-----BEGIN PUBLIC KEY-----\nMARKER_F16 OK_FIXTURE_KEY\n-----END PUBLIC KEY-----"],
      ["src/secret.ts", "export const s = 'MARKER_F16 OK_SECRET_TS';"],
      ["realdocker/Dockerfile", "# MARKER_F16 OK_DOCKERFILE"],
    ];
    for (const [rel, body] of mustAllow) {
      await writeFile(path.join(workspace, rel), `${body}\n`);
    }

    const definitions = createGuardedToolDefinitions({ role: "execution", projectRoot: workspace });
    const readTool = tool(definitions, "read");
    const grepTool = tool(definitions, "grep");

    for (const rel of [
      "secret.yaml",
      "secret.json",
      "api_key.txt",
      "tls.key",
      "server.key",
      "master.key",
      ".envrc",
      "private_key.example.prod.pem",
      ".docker/config.json",
      ".docker/config.json.bak",
      "realdocker/config.json",
      "realdocker/config.json.bak",
    ]) {
      await expect(run(readTool, { path: rel }), `read ${rel} should be denied`).rejects.toThrow(
        /Credential and sensitive secret paths are excluded/,
      );
    }

    for (const [rel, body] of [
      [".envrc.example", "OK_ENVRC_EX"],
      ["secret.example.yaml", "OK_SECRET_EX"],
      ["server.example.key", "OK_SERVER_KEY_EX"],
      ["api_key.example.txt", "OK_API_KEY_EX"],
      ["cert.pem", "OK_CERT_PEM"],
      ["fixture.key", "OK_FIXTURE_KEY"],
      ["src/secret.ts", "OK_SECRET_TS"],
      [".docker/Dockerfile", "OK_DOCKERFILE"],
    ] as const) {
      expect(resultText(await run(readTool, { path: rel })), `read ${rel} should succeed`).toContain(body);
    }

    const grepOut = resultText(await run(grepTool, { pattern: "MARKER_F16" }));
    for (const token of [
      "BLK_SECRET_YAML",
      "BLK_SECRET_JSON",
      "BLK_API_KEY_TXT",
      "BLK_TLS_KEY",
      "BLK_SERVER_KEY",
      "BLK_MASTER_KEY",
      "BLK_ENVRC",
      "BLK_EX_PROD_PEM",
      "BLK_DOCKER_SYMLINK_CFG",
      "BLK_DOCKER_SYMLINK_BAK",
    ]) {
      expect(grepOut, `grep leaked ${token}`).not.toContain(token);
    }
    const dockerGrepOut = resultText(await run(grepTool, { pattern: "MARKER_F16", path: ".docker" }));
    expect(dockerGrepOut).toContain("OK_DOCKERFILE");
    expect(dockerGrepOut).not.toContain("BLK_DOCKER_SYMLINK_CFG");
    expect(dockerGrepOut).not.toContain("BLK_DOCKER_SYMLINK_BAK");
  });
});

it.each(["ls", "find", "grep"])("authorizes an explicit %s root once per call and rejects a newly masked alias", async name => {
  const workspace = await makeWorkspace();
  const definition = tool(createGuardedToolDefinitions({ role: "execution", projectRoot: workspace }), name);
  const scan = vi.spyOn(GuardedToolPolicy.prototype, "createSensitiveScanIndex");
  try {
    const params = { path: "src", pattern: name === "find" ? "*.ts" : "export" };
    expect(resultText(await run(definition, params))).toContain("a.ts");
    expect(scan).toHaveBeenCalledTimes(1);
    await symlink("src", path.join(workspace, ".ssh"));
    await expect(run(definition, params)).rejects.toThrow(/sensitive/);
    expect(scan).toHaveBeenCalledTimes(2);
  } finally {
    scan.mockRestore();
  }
});

it.each(["grep", "find"])("rechecks %s access after waiting for a managed search binary", async name => {
  const workspace = await makeWorkspace();
  const definition = tool(createGuardedToolDefinitions({ role: "execution", projectRoot: workspace }), name);
  const binary = vi.spyOn(searchBinary, "resolveSearchBinary").mockImplementationOnce(async () => {
    await symlink("src", path.join(workspace, ".ssh"));
    return path.join(workspace, "must-not-execute");
  });
  try {
    await expect(run(definition, { path: "src", pattern: "export" })).rejects.toThrow(/sensitive/);
    expect(binary).toHaveBeenCalledOnce();
  } finally {
    binary.mockRestore();
  }
});
