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
 * Ensure the output these child processes import exists and matches this run.
 *
 * `npm run verify` builds before testing, so the artifacts are normally already current. Building
 * here as a fallback keeps a bare `vitest` invocation honest, but doing it while the rest of the
 * suite runs rewrites `dist` underneath other tests, so it is only a fallback: a missing build is
 * reported rather than silently skipped, which would pass tests that never start a process.
 */
let buildReady: Promise<void> | undefined;
async function requireBuild(): Promise<void> {
  buildReady ??= (async () => {
    try {
      await readFile(distStore);
      await readFile(distLock);
      return;
    } catch {
      await run("npm", ["run", "build"], { timeout: 300_000 });
    }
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

  it("keeps every append when several processes write to one session note", async () => {
    await requireBuild();
    const root = await temporary();
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, "/project");
    await store.ensureScaffold();

    const script = `
      import { MemoryStore } from ${JSON.stringify(distStore)};
      const [dir, project, index, startAt] = process.argv.slice(2);
      const wait = Number(startAt) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const store = new MemoryStore(dir, project);
      await store.writeSessionNote("shared", "## Notes\\n- entry " + index);
    `;

    const writers = 6;
    const startAt = Date.now() + 500;
    await Promise.all(Array.from({ length: writers }, (_, index) =>
      child(script, root, [memoryDir, "/project", String(index), String(startAt)])));

    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    for (let index = 0; index < writers; index += 1) {
      expect(notes[0].content).toContain(`entry ${index}`);
    }
  }, 120_000);

  it("keeps full-size records intact when processes append at once", async () => {
    await requireBuild();
    const root = await temporary();
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, "/project");
    await store.ensureScaffold();

    // Flush allows about 8K per record, so a short write is not evidence that real ones survive.
    const script = `
      import { MemoryStore } from ${JSON.stringify(distStore)};
      const [dir, project, index, startAt] = process.argv.slice(2);
      const wait = Number(startAt) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const filler = ("line " + index + " ").repeat(900);
      await new MemoryStore(dir, project)
        .appendMemory("workspace", "## BEGIN-" + index + "\\n" + filler + "\\n## END-" + index);
    `;

    const writers = 6;
    const startAt = Date.now() + 500;
    await Promise.all(Array.from({ length: writers }, (_, index) =>
      child(script, root, [memoryDir, "/project", String(index), String(startAt)])));

    const content = await store.readCurated("workspace");
    for (let index = 0; index < writers; index += 1) {
      // Each record must appear whole: a torn write would separate its markers or lose the filler.
      const record = new RegExp(`## BEGIN-${index}\\n(?:line ${index} )+\\n## END-${index}`);
      expect(record.test(content)).toBe(true);
    }
  }, 120_000);

  it("publishes exactly one duplicate consolidation across processes", async () => {
    await requireBuild();
    const root = await temporary();
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, "/project");
    await store.ensureScaffold();
    const snapshot = await store.consolidatedSnapshot();

    const script = `
      import { MemoryStore } from ${JSON.stringify(distStore)};
      const [dir, index, hash, revision, epoch, startAt] = process.argv.slice(2);
      const wait = Number(startAt) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const store = new MemoryStore(dir, "/project");
      const result = await store.commitConsolidation({
        now: Date.now(), epoch: Number(epoch),
        memory: { content: "## Winner\\n- " + index, expectedHash: hash,
          expectedRevision: Number(revision) },
        expectedNoteHashes: {}, recordConsolidation: true,
      });
      console.log(result);
    `;

    const startAt = Date.now() + 500;
    const results = await Promise.all(Array.from({ length: 4 }, (_, index) => child(script, root,
      [memoryDir, String(index), snapshot.hash, String(snapshot.revision), String(snapshot.epoch), String(startAt)])));
    expect(results.filter((result) => result === "committed")).toHaveLength(1);
    expect(results.filter((result) => result === "conflict")).toHaveLength(3);
  }, 120_000);

  it("lets only one process start a consolidation at a time", async () => {
    await requireBuild();
    const root = await temporary();
    const lockFile = path.join(root, ".consolidation-lock");

    // Each child reports whether it won the advisory lock; a live holder should turn the others away.
    const script = `
      import { ConsolidationLock } from ${JSON.stringify(distLock)};
      const [file, startAt] = process.argv.slice(2);
      const wait = Number(startAt) - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      const lock = new ConsolidationLock(file);
      const hold = await lock.acquire();
      if (hold) await new Promise((resolve) => setTimeout(resolve, 400));
      console.log(hold ? "won" : "skipped");
    `;

    const startAt = Date.now() + 500;
    const results = await Promise.all(Array.from({ length: 4 }, () => child(script, root, [lockFile, String(startAt)])));
    // Acquisition is best-effort by design, so this asserts it does its job, not that it is perfect:
    // consolidation is idempotent and a rare double run is safe.
    expect(results.filter((line) => line === "skipped").length).toBeGreaterThan(0);
  }, 120_000);

  it("does not strand note content when a process dies mid-commit", async () => {
    await requireBuild();
    const root = await temporary();
    const memoryDir = path.join(root, "memory");
    const store = new MemoryStore(memoryDir, "/project");
    await store.ensureScaffold();
    const stem = await store.writeSessionNote("s1", "## Notes\n- content that must survive");
    const pending = (await store.listSessionNotes())[0]!;

    // Kill the child while it is committing. Nothing may leave the note unreadable at its own path.
    const script = `
      import { MemoryStore } from ${JSON.stringify(distStore)};
      const [dir, stem, hash, from, to] = process.argv.slice(2);
      const store = new MemoryStore(dir, "/project");
      const snapshot = await store.consolidatedSnapshot();
      setTimeout(() => process.kill(process.pid, "SIGKILL"), 40);
      await store.commitConsolidation({
        now: Date.now(),
        epoch: await store.readEpoch(),
        expectedNoteHashes: { [stem]: hash },
        consumedFrom: { [stem]: Number(from) },
        consumedTo: { [stem]: Number(to) },
        memory: { content: "## M\\n- " + "z".repeat(40000000), expectedHash: snapshot.hash,
          expectedRevision: snapshot.revision },
        recordConsolidation: true,
      });
    `;
    await child(script, root, [memoryDir, stem, pending.hash,
      String(pending.consumedThrough), String(pending.consumedThrough + pending.content.length)]).catch(() => "");

    expect(await store.readSessionNote("s1")).toContain("content that must survive");
    expect((await store.listSessionNotes()).length).toBeGreaterThan(0);

    // A crash after the revision was claimed must be completable, not a permanently wedged base.
    await store.recoverGenerations();
    const afterRecovery = await store.readCurated("workspace");
    const snapshot = await store.consolidatedSnapshot();
    expect(await store.commitConsolidation({
      now: Date.now(),
      memory: { content: "## Next\n- published later", expectedHash: snapshot.hash,
        expectedRevision: snapshot.revision },
      expectedNoteHashes: {},
      recordConsolidation: true,
    })).toBe("committed");
    void afterRecovery;
  }, 120_000);

  it("takes over a consolidation lock left by a process that died", async () => {
    await requireBuild();
    const root = await temporary();
    const lockFile = path.join(root, ".consolidation-lock");
    await writeFile(lockFile, "999999", "utf8");

    const script = `
      import { ConsolidationLock } from ${JSON.stringify(distLock)};
      const [file] = process.argv.slice(2);
      console.log(await new ConsolidationLock(file).acquire() ? "won" : "skipped");
    `;
    expect(await child(script, root, [lockFile])).toBe("won");
  }, 120_000);
});
