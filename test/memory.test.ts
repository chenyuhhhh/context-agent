import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gatherContext } from "../src/context-engine/gather.js";
import { SessionArchiveIndex } from "../src/memory/archive-index.js";
import { KnowledgeIndex } from "../src/memory/knowledge-index.js";
import { WorkingNoteManager } from "../src/memory/working-notes.js";
import { MemoryStore } from "../src/memory/memory-store.js";
import { DEFAULT_FLUSH_CONFIG, processFlushResponse, shouldFlush } from "../src/memory/flush.js";
import { DEFAULT_CONSOLIDATION_CONFIG, consolidateMemory, evaluateGates } from "../src/memory/consolidate.js";
import { createFlushExtension } from "../src/memory/flush-extension.js";
import { EMPTY_USAGE } from "../src/agent-runtime/results.js";
import { NodeSqliteStore } from "../src/memory/sqlite.js";

const directories: string[] = [];
afterEach(async () => Promise.all(directories.splice(0).map((item) => rm(item, { recursive: true, force: true }))));

async function temporary(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "context-agent-memory-"));
  directories.push(directory); return directory;
}

const sourceRef = { kind: "file" as const, source: "README.md" };

describe("Working Notes", () => {
  it("accepts drafts only through the orchestrator and archives them when the task settles", () => {
    const store = new NodeSqliteStore();
    const entries: Array<{ type: string; data: unknown }> = [];
    const session = { appendCustomEntry(type: string, data?: unknown) { entries.push({ type, data }); return `entry-${entries.length}`; } };
    const notes = new WorkingNoteManager(session, new SessionArchiveIndex(store));
    const input = { projectId: "p", sessionId: "s", taskId: "t", draft: { kind: "observation" as const, content: "The packet is rebuilt", sourceRefs: [sourceRef] } };
    expect(() => notes.accept({ ...input, actor: "research" })).toThrow(/Orchestrator/);
    const note = notes.accept({ ...input, actor: "orchestrator" });
    expect(entries[0].type).toContain("working-note");
    expect(notes.list("t")).toHaveLength(1);
    expect(notes.settle("t")).toEqual([note]);
    expect(notes.list("t")).toHaveLength(0);
    expect(store.searchArchive("p", "packet rebuilt")).toHaveLength(1);
    store.close();
  });
});

describe("Markdown-backed memory", () => {
  it("keeps scopes separate and treats untouched scaffold as empty", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/p1");
    await store.ensureScaffold();
    expect(await store.readCurated("workspace")).toBe("");
    expect(await store.readCurated("global")).toBe("");

    await store.appendMemory("workspace", "## Build\n- packets use SQLite retrieval");
    await store.appendMemory("global", "## Preferences\n- prefer concise summaries");
    expect(await store.readCurated("workspace")).toContain("SQLite retrieval");
    expect(await store.readCurated("global")).toContain("concise summaries");

    const other = new MemoryStore(root, "/p2");
    await other.ensureScaffold();
    expect(await other.readCurated("workspace")).toBe("");
    expect(await other.readCurated("global")).toContain("concise summaries");
  });

  it("rejects flush output that is unusable and stores what is not", () => {
    expect(processFlushResponse("NO_REPLY", DEFAULT_FLUSH_CONFIG).status).toBe("nothing-to-store");
    expect(processFlushResponse("   ", DEFAULT_FLUSH_CONFIG).status).toBe("nothing-to-store");
    expect(processFlushResponse("just prose, no headers", DEFAULT_FLUSH_CONFIG).status).toBe("rejected");
    const accepted = processFlushResponse("## Decisions\n- chose FTS5", DEFAULT_FLUSH_CONFIG);
    expect(accepted).toMatchObject({ status: "accepted", truncated: false });

    const long = `## Decisions\n${"x".repeat(DEFAULT_FLUSH_CONFIG.maxFlushWriteChars)}`;
    const truncated = processFlushResponse(long, DEFAULT_FLUSH_CONFIG);
    expect(truncated).toMatchObject({ status: "accepted", truncated: true });
    if (truncated.status === "accepted") {
      expect([...truncated.content]).toHaveLength(DEFAULT_FLUSH_CONFIG.maxFlushWriteChars);
    }
  });

  it("flushes once per compaction cycle as context approaches the threshold", () => {
    const base = { contextWindow: 100_000, compactThresholdRatio: 0.8, config: DEFAULT_FLUSH_CONFIG, compactionCount: 1 };
    expect(shouldFlush({ ...base, contextTokens: 70_000 })).toBe(false);
    expect(shouldFlush({ ...base, contextTokens: 76_000 })).toBe(true);
    expect(shouldFlush({ ...base, contextTokens: 76_000, lastFlushCompaction: 1 })).toBe(false);
    expect(shouldFlush({ ...base, contextTokens: 76_000, lastFlushCompaction: 0 })).toBe(true);
    expect(shouldFlush({ ...base, contextTokens: 99_000, config: { ...DEFAULT_FLUSH_CONFIG, enabled: false } })).toBe(false);
  });

  it("consolidates session notes into curated memory and removes only what it read", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Technical context\n- note ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }

    const seen: string[] = [];
    const outcome = await consolidateMemory({
      store,
      complete: async (_system, user) => { seen.push(user); return "## Technical context\n- consolidated"; },
    });
    expect(outcome.status).toBe("completed");
    expect(await store.readCurated("workspace")).toContain("consolidated");
    expect(await store.listSessionNotes()).toHaveLength(0);
    expect(seen[0]).toContain("note 1");
  });

  it("skips consolidation until the session and time gates pass", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }
    const tooFew = await consolidateMemory({ store, complete: async () => "## X\n- y" });
    expect(tooFew).toMatchObject({ status: "skipped" });

    const notes = await store.listSessionNotes();
    expect(evaluateGates({ config: DEFAULT_CONSOLIDATION_CONFIG, notes, lastRunMs: Date.now() }).proceed).toBe(false);
  });

  it("leaves memory untouched when consolidation finds nothing worth keeping", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    await store.appendMemory("workspace", "## Existing\n- keep me");
    const old = Date.now() - 3_600_000;
    for (const index of [1, 2, 3, 4, 5]) {
      const stem = await store.writeSessionNote(`session-${index}`, `## Notes\n- ${index}`);
      await utimes(path.join(store.sessionsDir, `${stem}.md`), new Date(old), new Date(old));
    }
    const outcome = await consolidateMemory({ store, complete: async () => "NO_REPLY" });
    expect(outcome.status).toBe("nothing-to-consolidate");
    expect(await store.readCurated("workspace")).toContain("keep me");
    expect(await store.listSessionNotes()).toHaveLength(5);
  });
});

describe("Flush extension", () => {
  interface Handlers { [key: string]: (event: unknown, ctx?: unknown) => unknown }

  function fakePi(handlers: Handlers) {
    return { on: (event: string, handler: (e: unknown, c?: unknown) => unknown) => { handlers[event] = handler; } };
  }

  const message = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 });

  it("flushes the messages compaction is about to discard", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const seen: string[] = [];
    const runner = { complete: async (_system: string, user: string) => { seen.push(user); return { text: "## Decisions\n- picked FTS5", usage: EMPTY_USAGE }; } };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers) as never);

    handlers.input?.({ text: "do the thing" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("discarded work")], turnPrefixMessages: [] },
      signal: undefined,
    });

    expect(seen[0]).toContain("discarded work");
    expect(seen[0]).toContain("<conversation>");
    const notes = await store.listSessionNotes();
    expect(notes).toHaveLength(1);
    expect(notes[0].content).toContain("picked FTS5");
  });

  it("does not call the model when nothing happened since the last flush", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    let calls = 0;
    const runner = { complete: async () => { calls += 1; return { text: "## Notes\n- something", usage: EMPTY_USAGE }; } };

    const handlers: Handlers = {};
    createFlushExtension({ store, runner: runner as never, sessionId: "s1" })(fakePi(handlers) as never);

    const compact = () => handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("work")], turnPrefixMessages: [] }, signal: undefined,
    });

    await compact();
    expect(calls).toBe(0);

    handlers.input?.({ text: "go" });
    await compact();
    expect(calls).toBe(1);

    await compact();
    expect(calls).toBe(1);
  });

  it("stores nothing when the model declines to persist", async () => {
    const root = await temporary();
    const store = new MemoryStore(root, "/project");
    await store.ensureScaffold();
    const runner = { complete: async () => ({ text: "NO_REPLY", usage: EMPTY_USAGE }) };

    const handlers: Handlers = {};
    const events: string[] = [];
    createFlushExtension({ store, runner: runner as never, sessionId: "s1", onFlush: (e) => events.push(e.status) })(fakePi(handlers) as never);

    handlers.input?.({ text: "go" });
    await handlers.session_before_compact?.({
      preparation: { messagesToSummarize: [message("routine work")], turnPrefixMessages: [] }, signal: undefined,
    });

    expect(events).toEqual(["nothing-to-store"]);
    expect(await store.listSessionNotes()).toHaveLength(0);
  });
});
