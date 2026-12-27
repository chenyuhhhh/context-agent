import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import { MemorySearchIndex } from "../src/memory/memory-index.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { searchMemoryStore } from "../src/memory/search.js";

let directory: string;
let store: MemoryStore;
let index: MemorySearchIndex;

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "context-index-"));
  store = new MemoryStore(directory, "workspace");
  await store.ensureScaffold();
  await mkdir(store.sessionsDir, { recursive: true });
  await mkdir(store.topicsDir, { recursive: true });
  index = new MemorySearchIndex(store.searchIndexFile);
});

afterEach(async () => {
  index.close();
  await rm(directory, { recursive: true, force: true });
});

const time = 1_730_000_000;
async function writeNote(stem: string, text: string, when = time): Promise<void> {
  const file = path.join(store.sessionsDir, stem + ".md");
  await writeFile(file, text);
  await utimes(file, when, when);
}

async function expectFreshResults(query: string, includeArchivedNotes = false) {
  const fresh = new MemorySearchIndex();
  const options = { query, includeArchivedNotes, nowMs: (time + 1000) * 1000, limit: 20 };
  try {
    const expected = await fresh.search(store, options);
    const actual = await index.search(store, options);
    expect(actual).toEqual(expected);
    return actual;
  } finally {
    fresh.close();
  }
}

it("preserves full-rebuild tie order, exact Unicode, BM25 and MMR while editing just one document", async () => {
  for (let i = 0; i < 90; i++) await writeNote(String(i), "# Notes\nmarker alpha\n\n## Detail\nmarker β");
  await writeFile(path.join(store.topicsDir, "topic.md"), "# Topic\nmarker");
  await expectFreshResults("marker");
  const db = new DatabaseSync(store.searchIndexFile);
  try {
    // A whole-table rebuild would touch this unchanged file.
    db.exec("CREATE TRIGGER no_rebuild BEFORE DELETE ON memory_chunks WHEN old.path LIKE '%/11.md' BEGIN SELECT RAISE(ABORT,'rewrote an unchanged file'); END");
    await writeNote("0", "# Notes\nmarker ALPHA\n\n## Detail\nmarker β", time + 2);
    await expectFreshResults("marker");
    await rm(path.join(store.sessionsDir, "3.md"));
    await rm(path.join(store.topicsDir, "topic.md"));
    await writeNote("12", "# Notes\nmarker ＡＢＣ");
    await expectFreshResults("marker");
    // NFKC normalizes these two single characters to the same code point. Search must retain the original.
    await writeNote("12", "# Notes\nexact Ａ");
    expect((await expectFreshResults("exact"))[0]?.snippet).toContain("Ａ");
    await writeNote("12", "# Notes\nexact A");
    expect((await expectFreshResults("exact"))[0]?.snippet).toContain(" A");
    expect(await expectFreshResults("topic")).toEqual([]);
  } finally {
    db.close();
  }
});

it("keeps exact slice line offsets, removes consumed chunks and recovers from an aborted index transaction", async () => {
  const stem = await store.writeSessionNote("one", "## First\nmarker old");
  const file = path.join(store.sessionsDir, stem + ".md");
  const original = await readFile(file, "utf8");
  await expectFreshResults("marker", true);
  await store.markConsumed(stem, original.length);
  await writeFile(file, original + "\n\n## New\nmarker pending\n");
  const hits = await expectFreshResults("marker", true);
  expect(hits.map(item => item.source).sort()).toEqual(["session-note", "session-note-archived"]);
  expect(hits.find(item => item.source === "session-note")?.startLine).toBe(original.split("\n").length + 2);
  const db = new DatabaseSync(store.searchIndexFile);
  try {
    db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON memory_chunks BEGIN SELECT RAISE(ABORT,'injected failure'); END");
    await writeNote("two", "# Other\nmarker added");
    await expect(index.search(store, { query: "marker" })).rejects.toThrow("injected failure");
    expect(db.prepare("SELECT count(*) AS n FROM memory_chunks").get()?.n).toBe(2);
    db.exec("DROP TRIGGER fail_insert");
    expect(await expectFreshResults("old")).toHaveLength(0);
    expect(await expectFreshResults("added")).toHaveLength(1);
    index.clear();
    expect(await expectFreshResults("marker", true)).toHaveLength(3);
  } finally {
    db.close();
  }
});

it.runIf(process.platform === "linux")("skips named pipes and interleaves timers while reading large and small notes", async () => {
  execFileSync("mkfifo", [path.join(store.sessionsDir, "not-text.md")]);
  await writeNote("large", "## Larger\n" + "large text\n".repeat(9000));
  for (let i = 0; i < 512; i++) await writeNote("s" + i, "## Small\nmarker value");
  let turns = 0;
  const timer = setInterval(() => turns++, 1);
  try {
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(513);
    expect(notes.find(note => note.stem === "large")?.content.length).toBeGreaterThan(65536);
    expect(turns).toBeGreaterThan(0);
  } finally {
    clearInterval(timer);
  }
}, 20_000);

it("searches a large interactive store from the published worker and honors cancellation", async () => {
  for (let batch = 0; batch < 100; batch++) {
    await Promise.all(Array.from({ length: 20 }, (_, n) => writeNote(String(batch * 20 + n), "# Note\nmarker" + (batch * 20 + n))));
  }
  const search = (signal?: AbortSignal) => searchMemoryStore(store, undefined, { query: "marker1456" }, true, signal);
  const controller = new AbortController();
  const first = search();
  const next = search(controller.signal);
  controller.abort();
  await Promise.all([
    expect(next).rejects.toMatchObject({ name: "AbortError" }),
    expect(first).resolves.toMatchObject([{ snippet: expect.stringContaining("marker1456") }]),
  ]);
  await store.forget("workspace");
  expect(await search()).toEqual([]);
}, 30_000);

it.runIf(process.platform === "linux")("discards an old snapshot if the index inode changed before publication", async () => {
  await writeNote("one", "# Previous\nreplace_token");
  const list = store.listSessionNotes.bind(store);
  let replaced = false;
  store.listSessionNotes = async () => {
    const notes = await list();
    if (!replaced) {
      replaced = true;
      await rm(path.join(store.sessionsDir, "one.md"));
      for (const suffix of ["", "-shm", "-wal"]) {
        const file = store.searchIndexFile + suffix;
        await rename(file, file + ".retired").catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
    return notes;
  };
  expect(await index.search(store, { query: "replace_token" })).toEqual([]);
  const db = new DatabaseSync(store.searchIndexFile, { readOnly: true });
  try {
    expect(db.prepare("SELECT count(*) AS n FROM memory_chunks").get()?.n).toBe(0);
  } finally {
    db.close();
  }
});
