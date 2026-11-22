#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BubblewrapSandbox, probeBubblewrap } from "../dist/sandbox/bwrap-sandbox.js";

const probe = probeBubblewrap();
if (!probe.available) {
  process.stderr.write(`Bubblewrap sandbox unavailable: ${probe.reason}\n`);
  process.exit(1);
}

const workspace = await mkdtemp(path.join(os.tmpdir(), "context-agent-bwrap-smoke-"));
try {
  spawnSync("git", ["init", "-q"], { cwd: workspace });
  await writeFile(path.join(workspace, "app.txt"), "initial\n");
  await writeFile(path.join(workspace, ".env"), "SECRET_KEY=super-secret-123\n");

  const readOnly = new BubblewrapSandbox({ projectRoot: workspace, mode: "read-only" });
  const roWrite = await readOnly.execBash("python3 -c \"open('pwn.txt','w').write('x')\"");
  if (roWrite.exitCode === 0) throw new Error("read-only bwrap allowed Python file mutation!");

  const rw = new BubblewrapSandbox({ projectRoot: workspace, mode: "workspace-write" });
  const okWrite = await rw.execBash("python3 -c \"open('app.txt','w').write('updated\\n')\"");
  if (okWrite.exitCode !== 0) throw new Error(`workspace-write failed: ${okWrite.stderr.toString("utf8")}`);
  if ((await readFile(path.join(workspace, "app.txt"), "utf8")) !== "updated\n") {
    throw new Error("workspace edit did not persist");
  }

  const hookWrite = await rw.execBash("echo 'evil' > .git/hooks/pre-commit");
  if (hookWrite.exitCode === 0) throw new Error(".git/hooks write-deny was bypassed!");

  const envRead = await rw.execBash("cat .env");
  if (envRead.stdout.toString("utf8").includes("super-secret-123")) {
    throw new Error(".env secret was not masked inside bwrap!");
  }

  const netCheck = await rw.exec(["node", "-e", "require('dns').lookup('example.com', e => process.exit(e ? 0 : 1))"]);
  if (netCheck.exitCode !== 0) throw new Error("unshared network namespace unexpectedly resolved DNS");

  process.stdout.write(`Bubblewrap kernel sandbox smoke passed (${probe.version}).\n`);
} finally {
  await rm(workspace, { recursive: true, force: true });
}
