import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryStore } from "../src/memory/memory-store.js";

/**
 * Memory concurrency across real OS processes.
 *
 * The other concurrency tests use several `MemoryStore` instances in one process, which shares an
 * event loop and so cannot prove the file-based lock works between processes — the case it exists
 * for. These spawn actual children against one memory directory.
 */

const run = promisify(execFile);
const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-multiproc-"));
  directories.push(directory);
  return directory;
}

const distStore = path.resolve("dist/memory/memory-store.js");
const distLock = path.resolve("dist/memory/memory-lock.js");

/**
 * Ensure the built output these child processes import exists.
 *
 * `npm run verify` runs tests before build, so a clean checkout has no `dist`. Skipping quietly in
 * that case would report three passing tests that never started a process — so the build is made a
 * precondition and its absence is an error, not a silent pass.
 */
let buildReady: Promise<void> | undefined;
async function requireBuild(): Promise<void> {
  buildReady ??= (async () => {
    try {
      await readFile(distStore);
      await readFile(distLock);
      return;
    } catch {
      // Not built yet.
    }
    await run("npm", ["run", "build"], { timeout: 180_000 });
    await readFile(distStore);
    await readFile(distLock);
  })();
  return buildReady;
}

async function child(script: string, directory: string, args: string[] = []): Promise<string> {
  const file = path.join(directory, `child-${crypto.randomUUID()}.mjs`);
  await writeFile(file, script, "utf8");
  const { stdout } = await run(process.execPath, [file, ...args], { timeout: 60_000 });
  return stdout.trim();
}

describe("memory concurrency across processes", () => {
  it("loses no append when several processes write at once", async () => {
    await requireBuild();
    const root = await temporary();
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, "/project");
    await store.ensureScaffold();

    const script = `
      import { MemoryStore } from ${JSON.stringify(distStore)};
      const [dir, project, index] = process.argv.slice(2);
      const store = new MemoryStore(dir, project);
      await store.appendMemory("workspace", "## W" + index + "\\n- entry " + index);
      console.log("done");
    `;

    const writers = 6;
    await Promise.all(Array.from({ length: writers }, (_, index) =>
      child(script, root, [memoryDir, "/project", String(index)])));

    const content = await store.readCurated("workspace");
    for (let index = 0; index < writers; index += 1) {
      expect(content).toContain(`entry ${index}`);
    }
  }, 120_000);

  it("does not hand the lock to another process while a holder is alive", async () => {
    await requireBuild();
    const root = await temporary();
    const lock = path.join(root, "memory", ".lock");
    const marker = path.join(root, "inside.log");

    // Each child reports the wall-clock window it spent inside the lock. Two processes appending to
    // one file can interleave lines, so the check is on the intervals, not on line order.
    const script = `
      import { withMemoryLock } from ${JSON.stringify(distLock)};
      const [lockPath, label, workMs] = process.argv.slice(2);
      await withMemoryLock(lockPath, async () => {
        const entered = Date.now();
        await new Promise((resolve) => setTimeout(resolve, Number(workMs)));
        console.log(JSON.stringify({ label, entered, exited: Date.now() }));
      }, { staleAfterMs: 100, timeoutMs: 30000, heartbeatMs: 20 });
    `;

    // The first holder stays in the critical section far longer than staleAfterMs.
    const held = child(script, root, [lock, "a", "900"]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const [first, second] = await Promise.all([held, child(script, root, [lock, "b", "50"])]);

    const windows = [first, second].map((line) => JSON.parse(line) as { label: string; entered: number; exited: number });
    windows.sort((left, right) => left.entered - right.entered);
    // A live holder must never be displaced, so the windows cannot overlap.
    expect(windows[1].entered).toBeGreaterThanOrEqual(windows[0].exited);
    void marker;
  }, 120_000);

  it("recovers a lock whose holder was killed mid-critical-section", async () => {
    await requireBuild();
    const root = await temporary();
    const lock = path.join(root, "memory", ".lock");

    // A holder that exits without releasing, leaving the lock directory and owner record behind.
    const crasher = `
      import { withMemoryLock } from ${JSON.stringify(distLock)};
      const [lockPath] = process.argv.slice(2);
      withMemoryLock(lockPath, async () => {
        console.log("holding");
        await new Promise(() => {});
      }, { staleAfterMs: 200, heartbeatMs: 20 });
      setTimeout(() => process.exit(1), 200);
    `;
    await child(crasher, root, [lock]).catch(() => "");

    const script = `
      import { withMemoryLock } from ${JSON.stringify(distLock)};
      const [lockPath] = process.argv.slice(2);
      await withMemoryLock(lockPath, async () => { console.log("acquired"); },
        { staleAfterMs: 200, timeoutMs: 20000, heartbeatMs: 20 });
    `;
    expect(await child(script, root, [lock])).toContain("acquired");
  }, 120_000);
});
